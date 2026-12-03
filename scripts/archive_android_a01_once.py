#!/usr/bin/env python3
"""Archive one A-01's raw evidence privately; public stdout contains status only.

The existing Remote Agent owns chunking, SHA256, and manifest-last semantics.
This wrapper is solely for the one-time A-01 workflow, not MiniTools Core.
"""
import base64
import hashlib
import json
import sys

import android_remote_session as agent



def verify_manifest(result):
    """Read back the private manifest; do not mistake PUT acknowledgment for retrieval."""
    path = result["archive_manifest"]
    if not (path.startswith(".remote-session/evidence/a01-") and
            path.endswith("/manifest.json") and ".." not in path):
        raise ValueError("Invalid private manifest path")
    record = agent.gh(f"{agent.API}/contents/{path}?ref={agent.BRANCH}")
    if record.get("encoding") != "base64":
        raise ValueError("Private manifest is not base64 content")
    remote = json.loads(base64.b64decode(record["content"], validate=False))
    local_files = result["archive_files"]
    if (remote.get("schema") != 1 or
        str(remote.get("run")) != str(agent.RUN) or
        str(remote.get("attempt")) != str(agent.ATTEMPT) or
        remote.get("complete") is not result["archive_complete"] or
        not isinstance(remote.get("files"), list) or
        len(remote["files"]) != len(local_files)):
        raise ValueError("Private manifest metadata mismatch")
    for written, expected in zip(remote["files"], local_files):
        if any(written.get(k) != expected.get(k)
               for k in ("name", "bytes", "sha256")):
            raise ValueError("Private manifest file fingerprint mismatch")
        parts = written.get("parts")
        if not isinstance(parts, list):
            raise ValueError("Private manifest parts mismatch")
        prefix = path.rsplit("/", 1)[0] + "/"
        hasher = hashlib.sha256()
        total = 0
        for index, part in enumerate(parts):
            chunk_path = part.get("path")
            if (not isinstance(chunk_path, str) or
                    chunk_path != f"{prefix}{written['name']}.part-{index:04d}" or
                    not isinstance(part.get("bytes"), int) or
                    part["bytes"] < 0 or
                    not isinstance(part.get("sha256"), str)):
                raise ValueError("Invalid private part metadata")
            response = agent.gh(f"{agent.API}/contents/{chunk_path}?ref={agent.BRANCH}")
            if response.get("encoding") != "base64":
                raise ValueError("Private part not retrievable")
            data = base64.b64decode(response["content"])
            if len(data) != part["bytes"] or hashlib.sha256(data).hexdigest() != part["sha256"]:
                raise ValueError("Private part fingerprint mismatch")
            hasher.update(data)
            total += len(data)
        if total != written["bytes"] or hasher.hexdigest() != written["sha256"]:
            raise ValueError("Private file fingerprint mismatch")
    return True


def archive():
    """Fail closed if mailbox access or private evidence archival is incomplete."""
    agent.private()
    base = agent.gh(f"{agent.API}/git/ref/heads/main")["object"]["sha"]
    agent.gh(f"{agent.API}/git/refs", "POST",
             {"ref": f"refs/heads/{agent.BRANCH}", "sha": base})
    report_base = agent.ROOT / "test/reports/android"
    # A failed prepareSession can produce run.log before A-01 creates its
    # evidence directory. Keep that log privately, but never call it complete.
    existing = sorted(p for p in report_base.glob("a01-*") if p.is_dir())
    if not existing and (report_base / "run.log").is_file():
        (report_base / f"a01-precase-{agent.RUN}-{agent.ATTEMPT}").mkdir()
    result = agent.archive_a01_evidence(report_base, set())
    verify_manifest(result)
    return bool(result.get("archive_complete")), result


def main():
    try:
        complete, result = archive()
        # "retained" means at least one file was archived; it is not an
        # A-01 assertion and never overrides an incomplete manifest.
        retained = bool(result.get("archive_manifest") and result.get("archive_files"))
        print(f"[A01_ARCHIVE] complete={str(complete).lower()}")
        print(f"[A01_ARCHIVE] retained={str(retained).lower()}")
        return 0 if complete else 1
    except Exception:
        # Neither GitHub CLI stderr nor raw evidence can enter public logs.
        print("[A01_ARCHIVE] complete=false")
        print("[A01_ARCHIVE] retained=false")
        return 1


if __name__ == "__main__":
    sys.exit(main())
