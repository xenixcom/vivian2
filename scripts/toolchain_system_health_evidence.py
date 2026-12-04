"""Private MiniTest System Health evidence, independent of functional verdict."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat

PREFIX = ".remote-session/evidence/self-test-system-health"
ORIGINAL = ".remote-session/evidence/self-test"
CAPS = {"capture.wav": 16_000_000, "events.txt": 262144,
        "hal.log": 2097152, "guest-clock.txt": 256, "diagnosis.json": 2097152}
CHUNK = 240000
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.I)
SHA = re.compile(r"[a-f0-9]{40}")
HASH = re.compile(r"[a-f0-9]{64}")


def require(ok):
    if not ok:
        raise ValueError("SYSTEM_HEALTH_EVIDENCE_CONTRACT")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


def read(path, cap):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        a = os.fstat(f.fileno())
        require(stat.S_ISREG(a.st_mode) and a.st_size <= cap)
        data = f.read(a.st_size + 1)
        z = os.fstat(f.fileno())
        require(len(data) == a.st_size == z.st_size and a.st_mtime_ns == z.st_mtime_ns)
        return data


def check_directory(path):
    require(path.is_dir() and not path.is_symlink() and path.resolve() == path.absolute())


def inventory(parent):
    if not parent.exists() and not parent.is_symlink():
        return set()
    check_directory(parent)
    return {p.name for p in parent.glob("system-health-*")}


def summary(cli):
    lines = [line for line in cli.decode("utf-8").splitlines() if line.startswith("[SYSTEM_HEALTH]")]
    if not lines:
        return None
    require(len(lines) == 1)
    m = re.fullmatch(r"\[SYSTEM_HEALTH\] capture=(OBSERVED|INCOMPLETE|UNAVAILABLE) hal=(INCOMPLETE|UNAVAILABLE)", lines[0])
    require(m is not None)
    return {"capture": m[1], "hal": m[2]}


def acoustic_status(cli):
    matches = [status for line in cli.decode("utf-8").splitlines()
               for text, status in (("[PASS] Audio loopback", "PASS"),
                                    ("[PASS+WARNING] Audio loopback (details in run.log)", "PASS_WITH_WARNING"),
                                    ("[FAIL] Audio loopback (WAV archived for inspection)", "FAIL"))
               if line == text]
    require(len(matches) == 1)
    return matches[0]


def validate(folder, sha, host, target, marker, reference_hash, original_status):
    check_directory(folder)
    require(set(p.name for p in folder.iterdir()) == set(CAPS))
    data = {name: read(folder / name, cap) for name, cap in CAPS.items()}
    d = json.loads(data["diagnosis.json"])
    scope = d["scope"]
    require(d["schemaVersion"] == 1 and d["kind"] == "MINITEST_SYSTEM_HEALTH")
    require(d["host"] == host and d["platform"] == target and scope["sourceSha"] == sha and SHA.fullmatch(sha))
    require(all(UUID.fullmatch(scope[k]) for k in ("sessionId", "captureId", "bootId")))
    require(HASH.fullmatch(d["ownerFingerprint"]) and d["ownerBinding"] ==
            ("GUEST_BOOT_ID" if target == "android" else "SIMULATOR_OWNER_MARKER"))
    require(d["originalTestResult"] == original_status and original_status in ("PASS", "PASS_WITH_WARNING", "FAIL"))
    require(d["pcm"]["scope"] == scope and d["pcm"]["originalTestResult"] == d["originalTestResult"])
    require(d["referenceSha256"] == reference_hash and HASH.fullmatch(reference_hash))
    require(not {"decision", "action", "retry", "exitCode"} & d.keys())
    coverage = d["coverage"]
    require(coverage["frameClock"] == "UNAVAILABLE" and coverage["hostPressure"] == "UNAVAILABLE")
    require(coverage["capture"] in ("OBSERVED", "INVALID", "INCOMPLETE", "UNAVAILABLE"))
    require(coverage["hal"] in ("INCOMPLETE", "UNAVAILABLE") and d["hal"]["status"] == coverage["hal"])
    require(d["association"]["exactFrameCorrelation"] == "UNAVAILABLE")
    require(not any(f["confidence"] == "CORROBORATED" for f in d["findings"]))
    if target == "ios":
        require(coverage["hal"] == "UNAVAILABLE" and not data["hal.log"] and not data["guest-clock.txt"])
    require(marker == {"capture": "OBSERVED" if coverage["capture"] == "OBSERVED" else "INCOMPLETE",
                       "hal": coverage["hal"]})
    require(set(d["files"]) == set(CAPS) - {"diagnosis.json"})
    for name in d["files"]:
        require(d["files"][name] == {"bytes": len(data[name]), "sha256": digest(data[name])})
    return d, data


def collect(parent, before, destination, sha, host, target, cli, reference_hash):
    marker = summary(cli)
    added = inventory(parent) - before
    if marker is None or marker["capture"] == "UNAVAILABLE":
        require(not added)
        return "UNAVAILABLE"
    require(len(added) == 1)
    name = next(iter(added))
    require(name.startswith("system-health-") and UUID.fullmatch(name[len("system-health-"):]))
    d, data = validate(parent / name, sha, host, target, marker, reference_hash, acoustic_status(cli))
    require(name == "system-health-" + d["scope"]["sessionId"])
    destination.mkdir(mode=0o700)
    for name, raw in data.items():
        with os.fdopen(os.open(destination / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as f:
            f.write(raw)
    return "COLLECTED"


def archive(agent, folder, sha, host, target, cli, reference_hash):
    # The original archive must already exist on this run's private branch.
    def get(prefix, name):
        agent.private()
        r = agent.gh(f"{agent.API}/contents/{prefix}/{name}?ref={agent.BRANCH}")
        require(r["encoding"] == "base64")
        return base64.b64decode(r["content"], validate=False)
    def put(name, raw):
        agent.private()
        agent.put_private(f"{agent.API}/contents/{PREFIX}/{name}", {
            "branch": agent.BRANCH, "message": "Private Self-Test System Health evidence",
            "content": base64.b64encode(raw).decode()})
        require(get(PREFIX, name) == raw)
    original_raw = get(ORIGINAL, "manifest.json")
    original = json.loads(original_raw)
    require(original["complete"] is True and str(original["run"]) == str(agent.RUN) and
            str(original["attempt"]) == str(agent.ATTEMPT) and original["source_sha"] == sha and
            original["host"] == host and original["target"] == target)
    cli_entry = [f for f in original["files"] if f["name"] == "cli.log"]
    require(len(cli_entry) == 1 and cli_entry[0]["sha256"] == digest(cli) and cli_entry[0]["bytes"] == len(cli))
    marker = summary(cli)
    if marker is None or marker["capture"] == "UNAVAILABLE":
        require(not folder.exists() and not folder.is_symlink())
        return "UNAVAILABLE"
    d, data = validate(folder, sha, host, target, marker, reference_hash, acoustic_status(cli))
    files = []
    for name, raw in data.items():
        parts = []
        for i in range(0, len(raw), CHUNK):
            chunk = raw[i:i+CHUNK]
            part = f"{name}.part-{i//CHUNK:04d}"
            put(part, chunk)
            parts.append({"name": part, "bytes": len(chunk), "sha256": digest(chunk)})
        files.append({"name": name, "bytes": len(raw), "sha256": digest(raw), "parts": parts})
    manifest = {"schema": 1, "run": str(agent.RUN), "attempt": str(agent.ATTEMPT),
                "source_sha": sha, "host": host, "target": target, "complete": True,
                "original_manifest_sha256": digest(original_raw), "original_acoustic_status": d["originalTestResult"],
                "scope": d["scope"], "coverage": d["coverage"], "files": files}
    # Complete manifest only after every part has independently read back.
    put("manifest.json", encode(manifest))
    return "COMPLETE"
