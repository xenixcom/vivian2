#!/usr/bin/env python3
"""Private Self-Test evidence; CI only, no changes to MiniTest/A-01 verdicts."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import toolchain_system_health_evidence as health

ROOT = Path(__file__).resolve().parents[1]
PREFIX = ".remote-session/evidence/self-test"
NAMES = ("metadata.json", "cli.log", "stderr.log", "report.json", "run.log")
MAX_FILE = 16_000_000
MAX_TOTAL = 20_000_000
CHUNK = 500_000


def require(ok):
    if not ok:
        raise ValueError("Self-Test evidence contract failed")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path):
    require(not path.is_symlink() and path.is_file())
    require(path.stat().st_size <= MAX_FILE)
    return path.read_bytes()


def reports(root):
    folder = root / "test/reports/self-test"
    require(not folder.is_symlink())
    return set(folder.glob("*.json"))


def copy_new_report(before, after, folder):
    added = after - before
    if len(added) != 1:
        return False
    (folder / "report.json").write_bytes(regular(added.pop()))
    return True


def identity(root):
    sha = os.environ["GITHUB_SHA"]
    require(re.fullmatch(r"[0-9a-f]{40}", sha))
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root).decode().strip()
    require(actual == sha)
    require(subprocess.run(["git", "diff", "--quiet", "HEAD", "--"], cwd=root,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0)
    return sha


def target_check(host, target):
    require(host in ("linux", "darwin") and
            (target == "android" or (host == "darwin" and target == "ios")))


def folder_path():
    return Path(os.environ["RUNNER_TEMP"]) / "vivian-selftest-evidence"


def collect(target, root, folder):
    host = sys.platform
    target_check(host, target)
    require(os.environ.get("GITHUB_ACTIONS") == "true")
    sha = identity(root)
    folder.mkdir(mode=0o700)
    rc = 1
    status = "FAIL"
    try:
        before = reports(root)
        log = root / "test/reports" / target / "run.log"
        # Disposable stage only: never destroy or mistake a previous run.log for new evidence.
        require(not log.exists() and not log.is_symlink())
        try:
            health_before = health.inventory(log.parent)
        except Exception:
            health_before = None
        env = {k: v for k, v in os.environ.items() if k not in
               ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN", "VIVIAN_TEST_TARGET")}
        cfg = subprocess.run(["node", "--experimental-strip-types", "test/run.ts", "config"], cwd=root, env=env,
                             capture_output=True, check=True, timeout=30)
        config = json.loads(cfg.stdout)
        require(config["fast"] is False and config["verbose"] is False)
        with (folder / "cli.log").open("xb") as out, (folder / "stderr.log").open("xb") as err:
            rc = subprocess.run(["./run", "test", "self", "test", target], cwd=root,
                                env=env, stdout=out, stderr=err, check=False).returncode
        # Diagnostic delivery is independent of the original functional verdict.
        try:
            require(health_before is not None)
            health_status = health.collect(log.parent, health_before, folder / "system-health",
                                           sha, host, target, regular(folder / "cli.log"),
                                           digest(regular(root / "test/core/assets/tone.wav")))
        except Exception:
            health_status = "INCOMPLETE"
        print("SELFTEST_HEALTH_COLLECTION " + health_status, flush=True)
        fresh = copy_new_report(before, reports(root), folder)
        if log.exists() or log.is_symlink():
            (folder / "run.log").write_bytes(regular(log))
        require(fresh and (folder / "run.log").is_file())
        require(identity(root) == sha)
        # Never echo raw verifier assertion messages or report data.
        p = subprocess.run(["node", "--experimental-strip-types", "scripts/verify_toolchain_selftest.mjs",
                            host, target, str(folder), str(rc)], cwd=root, env=env,
                           capture_output=True, check=False, timeout=30)
        if p.returncode == 0 and p.stdout.strip() in (
                b"SELFTEST_VERIFIED PASS", b"SELFTEST_VERIFIED PASS_WITH_WARNING"):
            status = p.stdout.decode().strip().split()[-1]
    except Exception:
        status = "FAIL"
    finally:
        (folder / "metadata.json").write_text(json.dumps({
            "schema": 1, "source_sha": sha, "host": host, "target": target,
            "child_exit": rc, "verified_status": status}, sort_keys=True))
    return status


def archive(agent, folder, sha, host, target, *, prefix=PREFIX, names=NAMES):
    target_check(host, target)
    require(re.fullmatch(r"[0-9a-f]{40}", sha))
    require(not folder.is_symlink() and folder.is_dir())
    selected = {}
    omitted = []
    total = 0
    for name in names:
        path = folder / name
        if not path.exists() and not path.is_symlink():
            omitted.append(name)
            continue
        try:
            data = regular(path)
            require(total + len(data) <= MAX_TOTAL)
        except (OSError, ValueError):
            omitted.append(name)
            continue
        selected[name] = data
        total += len(data)
    # Archive completeness is separate from the actual test verdict.
    complete = not omitted
    try:
        meta = json.loads(selected["metadata.json"])
        require(meta["schema"] == 1 and meta["source_sha"] == sha and
                meta["host"] == host and meta["target"] == target)
        require(meta["verified_status"] in ("PASS", "PASS_WITH_WARNING", "FAIL"))
        status = meta["verified_status"]
        if status != "FAIL":
            require(meta["child_exit"] == 0)
    except (KeyError, ValueError, TypeError):
        complete, status = False, "FAIL"
    agent.private()
    base = agent.gh(f"{agent.API}/git/ref/heads/main")["object"]["sha"]
    agent.gh(f"{agent.API}/git/refs", "POST",
             {"ref": f"refs/heads/{agent.BRANCH}", "sha": base})
    def put(name, data):
        agent.private()
        agent.put_private(f"{agent.API}/contents/{prefix}/{name}", {
            "branch": agent.BRANCH, "message": "Private Self-Test evidence",
            "content": base64.b64encode(data).decode()})
    def get(name):
        agent.private()
        result = agent.gh(f"{agent.API}/contents/{prefix}/{name}?ref={agent.BRANCH}")
        require(result["encoding"] == "base64")
        return base64.b64decode(result["content"])
    files = []
    for name, data in selected.items():
        parts = []
        for index, start in enumerate(range(0, len(data), CHUNK)):
            chunk = data[start:start + CHUNK]
            part = f"{name}.part-{index:04d}"
            put(part, chunk)
            parts.append({"name": part, "bytes": len(chunk), "sha256": digest(chunk)})
        files.append({"name": name, "bytes": len(data), "sha256": digest(data), "parts": parts})
    manifest = {"schema": 1, "run": agent.RUN, "attempt": agent.ATTEMPT,
                "source_sha": sha, "host": host, "target": target, "complete": complete,
                "verified_status": status, "omitted": omitted, "files": files}
    raw = json.dumps(manifest, sort_keys=True).encode()
    put("manifest.json", raw)
    require(get("manifest.json") == raw)
    for entry in files:
        hasher = hashlib.sha256()
        size = 0
        for part in entry["parts"]:
            data = get(part["name"])
            require(len(data) == part["bytes"] and digest(data) == part["sha256"])
            hasher.update(data)
            size += len(data)
        require(size == entry["bytes"] and hasher.hexdigest() == entry["sha256"])
    return complete, status


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        require(len(sys.argv) == 3)
        target = sys.argv[2]
        if action == "run":
            status = collect(target, ROOT, folder_path())
            print("SELFTEST_STAGE " + status, flush=True)
            return 0 if status in ("PASS", "PASS_WITH_WARNING") else 1
        if action == "archive":
            import android_remote_session as agent
            complete, status = archive(agent, folder_path(), os.environ["GITHUB_SHA"],
                                       sys.platform, target)
            print("SELFTEST_ARCHIVE_READBACK " + ("PASS" if complete else "INCOMPLETE"))
            delivery = "INCOMPLETE"
            if complete:
                try:
                    delivery = health.archive(agent, folder_path() / "system-health",
                                              os.environ["GITHUB_SHA"], sys.platform, target,
                                              regular(folder_path() / "cli.log"),
                                              digest(regular(ROOT / "test/core/assets/tone.wav")))
                except Exception:
                    pass
            print("SELFTEST_HEALTH_DELIVERY " + delivery, flush=True)
            # Independent evidence-delivery gate, not a change to the test verdict.
            return 0 if complete and status in ("PASS", "PASS_WITH_WARNING") and delivery == "COMPLETE" else 1
    except Exception:
        pass
    print("SELFTEST_EVIDENCE FAIL")
    return 1


if __name__ == "__main__":
    sys.exit(main())
