#!/usr/bin/env python3
"""Bounded two-build experiment on the MiniTools-owned retained Android guest."""
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from android_deployment_verdict import REVISIONS, apk_hash, signing_digest, marker, fresh_progress, verdict, installed_base_path

ROOT = Path(__file__).resolve().parents[1]
APP = "io.labx.vivian"
APK = ROOT / "android/app/build/outputs/apk/debug/app-debug.apk"
ENTRY = ROOT / "test/app/deployment-entry.ts"
REGISTRY = ROOT / "test/.minitools-devices.json"
EVIDENCE = "files/vivian-deployment/evidence.json"


def emit(**data):
    print("[DEPLOYMENT] " + json.dumps(data, sort_keys=True), flush=True)


def run(args, timeout=60, required=True):
    start = time.monotonic()
    result = subprocess.run(args, cwd=ROOT, capture_output=True, text=True,
                            timeout=timeout, errors="replace")
    if required and result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} exit={result.returncode}")
    return result, round(time.monotonic()-start, 3)


def owned(previous=None):
    rows = [r for r in json.loads(REGISTRY.read_text())
            if r.get("platform") == "android" and r.get("name") == "Vivian_API33"]
    if len(rows) != 1 or not re.fullmatch(r"emulator-\d+", rows[0].get("id", "")):
        raise RuntimeError("ambiguous ownership")
    serial = rows[0]["id"]
    boot = run(["adb", "-s", serial, "shell", "cat", "/proc/sys/kernel/random/boot_id"], 20)[0].stdout.strip()
    name = run(["adb", "-s", serial, "emu", "avd", "name"], 20)[0].stdout.splitlines()
    if not name or name[0].strip() != "Vivian_API33" or not boot or boot != rows[0].get("token"):
        raise RuntimeError("ownership mismatch")
    identity = (serial, boot)
    if previous is not None and identity != previous:
        raise RuntimeError("ownership changed")
    return identity


def adb(identity, *args, timeout=60, required=True):
    return run(["adb", "-s", identity[0], *args], timeout, required)


def build(identity, revision):
    owned(identity)
    stages = {}
    # No APK reuse hit or clean; Gradle workspace and daemon are retained.
    for label, args in [
        ("typescript", ["npx", "--no-install", "tsc", "-p", "test/tsconfig.app.json"]),
        ("vite", ["npm", "run", "build", "--", "--mode", "deployment-test"]),
        ("capacitor", ["npx", "--no-install", "cap", "sync", "android"]),
        ("gradle", ["./android/gradlew", "-p", "android", ":app:assembleDebug", "--console=plain"]),
    ]:
        try:
            p, seconds = run(args, 900)
        except Exception:
            emit(stage=label, revision=revision, status="FAIL")
            raise
        stages[label] = seconds
        emit(stage=label, revision=revision, seconds=seconds, status="PASS")
        owned(identity)
    digest = apk_hash(APK, revision)
    signer = Path(os.environ["ANDROID_HOME"]) / "build-tools/36.0.0/apksigner"
    signature = signing_digest(run([str(signer), "verify", "--print-certs", str(APK)], 60)[0].stdout)
    return digest, signature, stages


def installed_hash(identity):
    p, _ = adb(identity, "shell", "pm", "path", APP, timeout=30)
    try:
        path = installed_base_path(p.stdout)
    except ValueError:
        lines = [s.strip()[8:] for s in p.stdout.splitlines() if s.strip().startswith("package:")]
        emit(stage="installed_inventory", package_count=len(lines),
             base_count=sum(s.endswith("/base.apk") for s in lines),
             randomized_prefix=any("/~~" in s for s in lines),
             expected_app=all(APP in s for s in lines) if lines else False,
             unexpected_characters=any(not re.fullmatch(r"/[A-Za-z0-9_./=+~-]+", s) for s in lines))
        raise RuntimeError("unexpected installed APK inventory") from None
    emit(stage="installed_inventory", package_count=1, status="PASS")
    with tempfile.TemporaryDirectory() as folder:
        local = Path(folder) / "base.apk"
        p, _ = adb(identity, "pull", path, str(local), timeout=120, required=False)
        if p.returncode or not local.is_file():
            return "unavailable"
        with local.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()


def pid(identity):
    p, _ = adb(identity, "shell", "pidof", "-s", APP, timeout=15, required=False)
    value = p.stdout.strip()
    return value if p.returncode == 0 and value.isdigit() else None


def launch(identity, revision, prior_nonce):
    owned(identity)
    # No app data clear; remove only the deployment-specific marker after stopping app.
    adb(identity, "shell", "am", "force-stop", APP, timeout=30)
    adb(identity, "shell", "run-as", APP, "rm", "-f", EVIDENCE, timeout=30)
    p, seconds = adb(identity, "shell", "am", "start", "-W", "-n", APP+"/.MainActivity",
                     timeout=120, required=False)
    status = re.findall(r"(?m)^Status:\s*(\S+)\s*$", p.stdout)
    if p.returncode or status not in (["ok"], ["timeout"]):
        raise RuntimeError("launch command not accepted")
    start = time.monotonic()
    previous = None
    first_ready = None
    while time.monotonic()-start < 90:
        before = pid(identity)
        raw, _ = adb(identity, "shell", "-T", "run-as", APP, "cat", EVIDENCE,
                     timeout=15, required=False)
        after = pid(identity)
        if before and before == after and raw.returncode == 0:
            try:
                current = marker(raw.stdout, revision)
            except (ValueError, TypeError):
                previous = None
            else:
                if current["nonce"] == prior_nonce:
                    raise RuntimeError("stale nonce")
                if first_ready is None:
                    first_ready = round(time.monotonic()-start, 3)
                if previous and previous[0] == after and fresh_progress(previous[1], current, prior_nonce):
                    owned(identity)
                    return dict(pid=after, nonce=current["nonce"], marker_sequence=current["sequence"],
                                launch_status=status[0], launch_seconds=seconds,
                                first_marker_after_launch_seconds=first_ready,
                                fresh_marker=True)
                previous = (after, current)
        else:
            previous = None
        time.sleep(3)
    raise RuntimeError("fresh marker timeout")


def cycle(identity, revision, prior_nonce, prior_signing=None):
    digest, signing, stages = build(identity, revision)
    if prior_signing is not None and signing != prior_signing:
        raise RuntimeError("signing changed before install")
    owned(identity)
    adb(identity, "shell", "am", "force-stop", APP, timeout=30)
    p, seconds = adb(identity, "install", "-r", str(APK), timeout=120)
    if "Success" not in p.stdout.splitlines():
        raise RuntimeError("install success missing")
    emit(stage="install", revision=revision, status="PASS", seconds=seconds)
    owned(identity)
    installed = installed_hash(identity)
    if installed not in (digest, "unavailable"):
        raise RuntimeError("installed APK mismatch")
    emit(stage="installed_hash", revision=revision, status="unavailable" if installed == "unavailable" else "verified")
    live = launch(identity, revision, prior_nonce)
    record = dict(revision=revision, real_build=True, apk_sha256=digest,
                  signing_sha256=signing, installed_sha256=installed,
                  serial=identity[0], boot_id=identity[1], install_success=True,
                  install_seconds=seconds, build_seconds=stages,
                  ownership_verified=True, **live)
    emit(record=record)
    return record


def main():
    records = []
    original = ENTRY.read_text()
    try:
        identity = owned()
        if original.count(REVISIONS[0]) != 1 or REVISIONS[1] in original:
            raise RuntimeError("revision anchor mismatch")
        records.append(cycle(identity, REVISIONS[0], None))
        ENTRY.write_text(original.replace(REVISIONS[0], REVISIONS[1]))
        records.append(cycle(identity, REVISIONS[1], records[0]["nonce"], records[0]["signing_sha256"]))
        owned(identity)
        accepted = verdict(records)
        emit(deployment_acceptance="PASS" if accepted else "FAIL",
             evidence_integrity="PASS" if accepted else "FAIL", completed=len(records))
        return 0 if accepted else 1
    except Exception as error:
        emit(deployment_acceptance="FAIL", completed=len(records),
             last_good_revision=records[-1]["revision"] if records else None,
             error_type=type(error).__name__, error=str(error)[:240])
        return 1
    finally:
        ENTRY.write_text(original)


if __name__ == "__main__":
    raise SystemExit(main())
