#!/usr/bin/env python3
"""Independent private A01 diagnostic evidence. Original verdict/manifest unchanged."""
import base64
import json
import os
from pathlib import Path
import re
import sys
import toolchain_system_health_evidence as h

CAPS = dict(h.CAPS)
CAPS["events.jsonl"] = CAPS.pop("events.txt")
PREFIX = ".remote-session/evidence/system-health-a01"
REPORT = re.compile(r"a01-[A-Za-z0-9_-]{1,100}")
SIDE = "health-a01-"


def inventory(parent):
    if not parent.exists() and not parent.is_symlink():
        return set()
    h.check_directory(parent)
    return {p.name for p in parent.glob(SIDE + "*")}


def marker(log):
    lines = [x for x in log.decode("utf-8", errors="replace").splitlines()
             if x.startswith("[A01_SYSTEM_HEALTH]")]
    if not lines:
        return None
    h.require(len(lines) == 1)
    m = re.fullmatch(r"\[A01_SYSTEM_HEALTH\] capture=(OBSERVED|INCOMPLETE|UNAVAILABLE) hal=(INCOMPLETE|UNAVAILABLE)", lines[0])
    h.require(m is not None)
    return {"capture": m[1], "hal": m[2]}


def stage(parent, before, dest):
    """Only a new per-session sidecar is eligible; never select by timestamp."""
    h.require(isinstance(before, set))
    added = inventory(parent) - before
    if not added:
        return "UNAVAILABLE"
    h.require(len(added) == 1)
    name = next(iter(added))
    h.require(name.startswith(SIDE) and h.UUID.fullmatch(name[len(SIDE):]))
    folder = parent / name
    h.check_directory(folder)
    h.require(set(p.name for p in folder.iterdir()) == set(CAPS))
    data = {n: h.read(folder / n, cap) for n, cap in CAPS.items()}
    d = json.loads(data["diagnosis.json"])
    h.require(name == SIDE + d["scope"]["sessionId"])
    dest.mkdir(mode=0o700)
    for n, raw in data.items():
        with os.fdopen(os.open(dest / n, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as f:
            f.write(raw)
    return "COLLECTED"


def validate(folder, report, log, sha, host, target, reference_hash):
    h.check_directory(folder)
    h.check_directory(report)
    h.require(REPORT.fullmatch(report.name) and set(p.name for p in folder.iterdir()) == set(CAPS))
    data = {n: h.read(folder / n, cap) for n, cap in CAPS.items()}
    d = json.loads(data["diagnosis.json"])
    scope = d["scope"]
    h.require(d["schemaVersion"] == 1 and d["kind"] == "A01_SYSTEM_HEALTH")
    h.require(h.SHA.fullmatch(sha) and host in ("linux", "darwin") and
              (target == "android" or (host == "darwin" and target == "ios")))
    h.require(d["host"] == host and d["platform"] == target and scope["sourceSha"] == sha and scope["captureId"] == report.name)
    h.require(all(h.UUID.fullmatch(scope[k]) for k in ("sessionId", "bootId")))
    h.require(h.HASH.fullmatch(d["ownerFingerprint"]) and d["ownerBinding"] ==
              ("GUEST_BOOT_ID" if target == "android" else "SIMULATOR_OWNER_MARKER"))
    api_lines = [x for x in log.decode("utf-8", errors="replace").splitlines()
                 if x == "[A-01] checkpoint=assertions_passed"]
    h.require(len(api_lines) <= 1 and d["originalApiStatus"] == ("PASS" if api_lines else "FAIL"))
    h.require(d["originalAcousticStatus"] is None and d["originalStatusMeaning"] == "ACOUSTIC_GATE_EXTERNAL")
    h.require("originalTestResult" not in d and "originalTestResult" not in d["pcm"] and d["pcm"]["scope"] == scope)
    h.require(d["referenceSha256"] == reference_hash and h.HASH.fullmatch(reference_hash))
    h.require(not {"decision", "action", "retry", "exitCode"} & d.keys())
    c = d["coverage"]
    h.require(c["frameClock"] == "UNAVAILABLE" and c["hostPressure"] == "UNAVAILABLE")
    h.require(c["capture"] in ("OBSERVED", "INVALID", "INCOMPLETE", "UNAVAILABLE"))
    h.require(c["hal"] in ("INCOMPLETE", "UNAVAILABLE") and d["hal"]["status"] == c["hal"])
    h.require(d["association"]["exactFrameCorrelation"] == "UNAVAILABLE")
    h.require(not any(f["confidence"] == "CORROBORATED" for f in d["findings"]))
    if target == "ios":
        h.require(c["hal"] == "UNAVAILABLE" and not data["hal.log"] and not data["guest-clock.txt"])
    h.require(marker(log) == {"capture": "OBSERVED" if c["capture"] == "OBSERVED" else "INCOMPLETE", "hal": c["hal"]})
    h.require(set(d["files"]) == set(CAPS) - {"diagnosis.json"})
    for n in d["files"]:
        h.require(d["files"][n] == {"bytes": len(data[n]), "sha256": h.digest(data[n])})
    for n in ("capture.wav", "events.jsonl"):
        h.require(data[n] == h.read(report / n, CAPS[n]))
    return d, data


def archive(agent, folder, original_base, sha, host, target, reference_hash):
    """Bind to an existing independently verified original archive on this run branch."""
    h.check_directory(original_base)
    log = h.read(original_base / "run.log", 16_000_000)
    m = marker(log)
    if m is None or m["capture"] == "UNAVAILABLE":
        h.require(not folder.exists() and not folder.is_symlink())
        return "UNAVAILABLE"
    reports = list(original_base.glob("a01-*"))
    h.require(len(reports) == 1)
    report = reports[0]
    d, data = validate(folder, report, log, sha, host, target, reference_hash)
    original_path = ".remote-session/evidence/" + report.name + "/manifest.json"
    prefix = PREFIX + "/" + report.name
    def get(path):
        agent.private()
        r = agent.gh(f"{agent.API}/contents/{path}?ref={agent.BRANCH}")
        h.require(r["encoding"] == "base64")
        return base64.b64decode(r["content"])
    def put(name, raw):
        agent.private()
        path = prefix + "/" + name
        agent.put_private(f"{agent.API}/contents/{path}", {
            "branch": agent.BRANCH, "message": "Private A01 System Health evidence",
            "content": base64.b64encode(raw).decode()})
        h.require(get(path) == raw)
    original_raw = get(original_path)
    original = json.loads(original_raw)
    h.require(original["schema"] == 1 and original["complete"] is True and
              str(original["run"]) == str(agent.RUN) and str(original["attempt"]) == str(agent.ATTEMPT)
              and original["report_dir"] == report.name)
    entries = original["files"]
    h.require(len(entries) == 3 and {x["name"] for x in entries} == {"run.log", "capture.wav", "events.jsonl"})
    for entry in entries:
        n = entry["name"]
        raw = log if n == "run.log" else data[n]
        h.require(entry["bytes"] == len(raw) and entry["sha256"] == h.digest(raw))
    files = []
    for n, raw in data.items():
        parts = []
        for i in range(0, len(raw), h.CHUNK):
            chunk = raw[i:i+h.CHUNK]
            part = f"{n}.part-{i//h.CHUNK:04d}"
            put(part, chunk)
            parts.append({"name": part, "bytes": len(chunk), "sha256": h.digest(chunk)})
        files.append({"name": n, "bytes": len(raw), "sha256": h.digest(raw), "parts": parts})
    manifest = {"schema": 1, "run": str(agent.RUN), "attempt": str(agent.ATTEMPT),
                "source_sha": sha, "host": host, "target": target, "complete": True,
                "original_manifest": original_path, "original_manifest_sha256": h.digest(original_raw),
                "original_api_status": d["originalApiStatus"], "original_acoustic_status": None,
                "scope": d["scope"], "coverage": d["coverage"], "files": files}
    put("manifest.json", h.encode(manifest))
    return "COMPLETE"


ROOT = Path(__file__).resolve().parents[1]


def context(target):
    from toolchain_selftest_evidence import identity, target_check
    h.require(os.environ.get("GITHUB_ACTIONS") == "true")
    host = sys.platform
    target_check(host, target)
    return {"run": os.environ["GITHUB_RUN_ID"], "attempt": os.environ["GITHUB_RUN_ATTEMPT"],
            "sha": identity(ROOT), "host": host, "target": target}


def snapshot_path(target):
    return Path(os.environ["RUNNER_TEMP"]) / ("a01-health-before-" + target + ".json")


def snapshot(target):
    meta = context(target)
    meta["before"] = sorted(inventory(ROOT / "test/reports" / target))
    with os.fdopen(os.open(snapshot_path(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as f:
        f.write(h.encode(meta))


def deliver(target, mode):
    import android_remote_session as agent
    meta = context(target)
    h.require(os.environ.get("A01_ORIGINAL_ARCHIVE") == "success")
    reference = h.digest(h.read(ROOT / "test/core/assets/tone.wav", 16_000_000))
    if mode == "single":
        h.require(meta["host"] == "darwin" and target == "android")
        parent = ROOT / "test/reports" / target
        saved = json.loads(h.read(snapshot_path(target), 262144))
        before = saved.pop("before")
        h.require(saved == meta and isinstance(before, list) and all(isinstance(n, str) for n in before))
        folder = Path(os.environ["RUNNER_TEMP"]) / "a01-health-staged"
        stage(parent, set(before), folder)
        pairs = [(folder, parent)]
    elif mode == "ios":
        h.require(meta["host"] == "darwin" and target == "ios")
        parent = ROOT / "test/reports" / target
        saved = json.loads(h.read(snapshot_path(target), 262144))
        before = saved.pop("before")
        h.require(saved == meta and isinstance(before, list) and all(isinstance(n, str) for n in before))
        original = Path(os.environ["RUNNER_TEMP"]) / "l06c-evidence/round-1"
        h.check_directory(original)
        folder = original / "system-health"
        stage(parent, set(before), folder)
        pairs = [(folder, original)]
    else:
        h.require(mode == "repeat" and meta["host"] == "linux" and target == "android")
        root = Path(os.environ["RUNNER_TEMP"]) / "l06c-evidence"
        h.check_directory(root)
        rounds = sorted(root.glob("round-*"))
        h.require([p.name for p in rounds] == ["round-1", "round-2"])
        pairs = [(p / "system-health", p) for p in rounds]
    complete = True
    for index, (folder, original) in enumerate(pairs, 1):
        try:
            status = archive(agent, folder, original, meta["sha"], meta["host"], target, reference)
        except Exception:
            status = "INCOMPLETE"
        print("A01_HEALTH_DELIVERY", index, status, flush=True)
        complete = complete and status == "COMPLETE"
    return 0 if complete else 1


def main():
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "snapshot":
            snapshot(sys.argv[2])
            return 0
        if len(sys.argv) == 4 and sys.argv[1] == "deliver":
            return deliver(sys.argv[2], sys.argv[3])
    except Exception:
        pass
    print("A01_HEALTH_EVIDENCE INCOMPLETE", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
