#!/usr/bin/env python3
"""Actual independent CLI invocations; raw output is private evidence."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from android_deployment_verdict import installed_base_path
import toolchain_a01_health_evidence as health

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "test/reports/android"
REGISTRY = ROOT / "test/.minitools-devices.json"
APK = ROOT / "android/app/build/outputs/apk/debug/app-debug.apk"
EVIDENCE = Path(os.environ["RUNNER_TEMP"]) / "l06c-evidence"
ENV = {k: v for k, v in os.environ.items() if k not in
       ("PULSE_SERVER", "QEMU_PA_SERVER", "VIVIAN_BUILD_REUSE", "VIVIAN_EXPERIMENT_PA_ROUTES",
        "VIVIAN_EXPERIMENT_ECHO_BOOT", "VIVIAN_EXPERIMENT_NO_WINDOW", "VIVIAN_EXPERIMENT_AUTO_GPU")}
def require(ok, label):
    if not ok:
        raise RuntimeError(label)

def run(*argv, timeout=30):
    p = subprocess.run(argv, cwd=ROOT, env=ENV, capture_output=True, timeout=timeout)
    require(p.returncode == 0, "bounded command failed: " + argv[0])
    return p.stdout

def devices():
    return [line for line in run("adb", "devices").decode().splitlines() if line.startswith("emulator-")]

def routes():
    return [run("pactl", "get-default-" + k).strip() for k in ("source", "sink")]

def modules():
    return [line for line in run("pactl", "list", "short", "modules").decode().splitlines()
            if re.search(r"sink_name=vivian_[a-f0-9]{32}_(?:in|out)\b", line)]

def owner():
    rows = json.loads(REGISTRY.read_text())
    require(len(rows) == 1 and "linux" in rows[0], "exactly one retained owner required")
    record = rows[0]["linux"]
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as d:
        path = Path(d) / "owner.json"
        path.write_text(json.dumps(record))
        path.chmod(0o600)
        run("node", "test/core/experimental/linux-owner-emulator-test.mjs", "verify", str(path), timeout=90)
    return rows[0]

def installed_matches(record):
    serial = record["id"]
    path = installed_base_path(run("adb", "-s", serial, "shell", "pm", "path", "io.labx.vivian").decode())
    with tempfile.TemporaryDirectory() as d:
        local = Path(d) / "base.apk"
        run("adb", "-s", serial, "pull", path, str(local), timeout=120)
        return hashlib.sha256(local.read_bytes()).digest() == hashlib.sha256(APK.read_bytes()).digest()

def trial(number):
    folder = EVIDENCE / f"round-{number}"
    folder.mkdir(mode=0o700)
    BASE.mkdir(parents=True, exist_ok=True)
    before = {p.name for p in BASE.glob("a01-*")}
    try:
        health_before = health.inventory(BASE)
    except Exception:
        health_before = None
    (BASE / "run.log").unlink(missing_ok=True)
    cli = folder / "cli.log"
    rc = None
    try:
        with cli.open("wb") as out:
            p = subprocess.run(["./run", "test", "android", "--fast", "--test", "A-01"],
                               cwd=ROOT, env=ENV, stdout=out, stderr=subprocess.STDOUT, timeout=1000)
            rc = p.returncode
    finally:
        if (BASE / "run.log").is_file():
            shutil.copyfile(BASE / "run.log", folder / "run.log")
        else:
            shutil.copyfile(cli, folder / "run.log")
        added = [p for p in BASE.glob("a01-*") if p.name not in before]
        for p in added:
            shutil.move(str(p), folder / p.name)
        try:
            health_status = health.stage(BASE, health_before, folder / "system-health")
        except Exception:
            health_status = "INCOMPLETE"
        print("A01_HEALTH_COLLECTION", number, health_status, flush=True)
    log = (folder / "run.log").read_text(errors="replace")
    reports = list(folder.glob("a01-*"))
    api = len(reports) == 1 and "[A-01] checkpoint=assertions_passed" in log
    print("FAST_ROUND_API", number, "PASS" if api else "FAIL", flush=True)
    print("FAST_ROUND_CLI", number, rc, flush=True)
    acoustic = False
    if api:
        acoustic = True
        for ch in range(2):
            try:
                result = json.loads(run("node", "test/core/audio.ts", "compare", "test/core/assets/tone.wav",
                                        str(reports[0] / "capture.wav"), "--channel", str(ch), timeout=60))
                print("FAST_AUDIO", json.dumps({"trial": number, "ch": ch, "status": result["status"],
                                               "measurement": result["measurement"]}), flush=True)
                acoustic &= result["status"] in ("PASS", "PASS_WITH_WARNING")
            except Exception:
                print("FAST_AUDIO_ANALYSIS_FAILED", number, ch, flush=True)
                acoustic = False
    require(rc == 0 and api, "CLI or API failed")
    require("[FAST] retained android " in log and "[CLEANUP] platform=android status=PASS" in log, "retention not confirmed")
    require("+ node build-vivian.mjs android " in log and "[VIVIAN_BUILD] reuse=verified" not in log and
            "BUILD SUCCESSFUL" in log and re.search(r"\+ adb -s emulator-\d+ install -r ", log), "actual build/install trace missing")
    require(("[REUSE] reused android " in log) == (number == 2), "reuse marker mismatch")
    current = owner()
    require(installed_matches(current), "installed APK hash mismatch")
    print("FAST_BUILD_INSTALL", number, "PASS", flush=True)
    return current, acoustic

def main():
    require(os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_OS") == "Linux", "Linux CI only")
    EVIDENCE.mkdir(mode=0o700)
    require(not devices() and not REGISTRY.exists() and not modules(), "unexpected preexisting resources")
    original = routes()
    lifecycle = False
    acoustic = False
    cleanup = False
    try:
        first, audio1 = trial(1)
        second, audio2 = trial(2)
        require(first == second, "retained owner identity changed")
        print("FAST_SAME_BOOT_RESOURCES_PASS", flush=True)
        lifecycle = True
        acoustic = audio1 and audio2
    except Exception as exc:
        # No raw subprocess output, arbitrary exception text or capture data in public logs.
        print("FAST_TEST_FAILED", type(exc).__name__,
              str(exc) if type(exc) is RuntimeError else "see private evidence", flush=True)
    finally:
        try:
            if REGISTRY.exists():
                run("node", "test/run.ts", "devices", "clear", "all", timeout=240)
            require(not devices() and not modules(), "device or audio resource remains")
            require(not REGISTRY.exists() or json.loads(REGISTRY.read_text()) == [], "owner record remains")
            require(routes() == original, "default routes changed")
            cleanup = True
        except Exception:
            print("FAST_CLEANUP_FAILED_NO_FORCED_TERMINATION", flush=True)
    print("FAST_CLEANUP", "PASS" if cleanup else "FAIL", flush=True)
    print("FAST_LIFECYCLE", "PASS" if lifecycle and cleanup else "FAIL", flush=True)
    print("FAST_ACOUSTIC", "PASS_OR_WARNING" if acoustic else "FAIL_OR_NOT_TESTED", flush=True)
    return 0 if lifecycle and cleanup and acoustic else 1

if __name__ == "__main__":
    raise SystemExit(main())
