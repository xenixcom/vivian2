#!/usr/bin/env python3
"""CI-only xcrun adapter: observe owned iOS device after test, before shutdown."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

REAL = "/usr/bin/xcrun"
APP = "io.labx.vivian"
MAX_WAV = 2 * 1024 * 1024
MAX_LOG = 128 * 1024
UUID = re.compile(r"[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}")

def shutdown_id(args):
    return args[2] if len(args) == 3 and args[:2] == ["simctl", "shutdown"] and UUID.fullmatch(args[2]) else None

def query(args, timeout):
    return subprocess.run([REAL, *args], capture_output=True, timeout=timeout, check=True).stdout

def emit(out, kind, **data):
    out.write(json.dumps({"kind": kind, **data}, ensure_ascii=True) + "\n")
    out.flush()

def snapshot(path):
    # Open only a regular, non-symlinked file; never write to the recording.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_WAV:
            raise ValueError("not a bounded regular WAV")
        data = stream.read(MAX_WAV + 1)
        after = os.fstat(stream.fileno())
    if len(data) > MAX_WAV:
        raise ValueError("snapshot size limit")
    stable = (before.st_size == after.st_size == len(data) and
              before.st_mtime_ns == after.st_mtime_ns)
    return data, stable

def collect(device, out):
    records = json.loads(Path(".minitools-devices.json").read_text())
    matches = [r for r in records if r.get("platform") == "ios" and r.get("id") == device]
    if len(matches) != 1 or not matches[0].get("token"):
        emit(out, "ownership", status="unverified")
        return
    marker = query(["simctl", "spawn", device, "launchctl", "getenv", "MINITOOLS_OWNER"], 3).decode().strip()
    if marker != matches[0]["token"]:
        emit(out, "ownership", status="mismatch")
        return
    emit(out, "ownership", status="verified")
    # Test verdict and normal capture.wav have already been produced (if available).
    # Do not promote an unfinalized cache snapshot to the official test evidence.
    try:
        reports = Path("reports/ios")
        formal = [p for p in reports.glob("a01-*/capture.wav") if p.is_file()]
        if formal:
            emit(out, "cache_snapshot", status="not_needed_formal_wav_exists")
        else:
            container = Path(query(["simctl", "get_app_container", device, APP, "data"], 3).decode().strip()).resolve(strict=True)
            root = (Path.home() / "Library/Developer/CoreSimulator/Devices" / device / "data/Containers/Data/Application").resolve(strict=True)
            if container.parent != root or not UUID.fullmatch(container.name):
                raise ValueError("unexpected app container")
            cache = container / "Library/Caches/recorder"
            if cache.resolve(strict=True) != cache or not cache.is_dir():
                raise ValueError("unexpected recorder cache")
            candidates = list(cache.glob("*.wav"))
            if len(candidates) != 1:
                emit(out, "cache_snapshot", status="unavailable_or_ambiguous", count=len(candidates))
            else:
                data, stable = snapshot(candidates[0])
                emit(out, "cache_snapshot", status="observed", bytes=len(data),
                     stable_size_mtime=stable, sha256=hashlib.sha256(data).hexdigest())
                for i in range(0, len(data), 48000):
                    emit(out, "cache_snapshot_part", offset=i,
                         base64=base64.b64encode(data[i:i+48000]).decode())
    except Exception as error:
        emit(out, "cache_snapshot", status="unavailable", reason=type(error).__name__)
    try:
        raw = query(["simctl", "spawn", device, "log", "show", "--last", "10m",
                     "--style", "compact", "--info", "--predicate",
                     'eventMessage CONTAINS "Vivian Recorder:"'], 5)
        emit(out, "native_log", status="observed", bytes=len(raw), truncated=len(raw)>MAX_LOG,
             text=raw[-MAX_LOG:].decode("utf-8", errors="replace"))
    except Exception as error:
        emit(out, "native_log", status="unavailable", reason=type(error).__name__)

def main(args):
    # Only the explicit disposable CI A01 invocation enables this adapter.
    target = shutdown_id(args)
    destination = os.environ.get("VIVIAN_IOS_STOP_EVIDENCE")
    if target and destination and os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_OS") == "macOS":
        try:
            with open(destination, "x", encoding="utf-8") as out:
                try:
                    collect(target, out)
                except Exception as error:
                    emit(out, "diagnostic", status="unavailable", reason=type(error).__name__)
        except Exception:
            pass  # Diagnostics never suppress or replace the real shutdown.
    os.execv(REAL, [REAL, *args])

def self_test():
    import tempfile
    ident = "01234567-89ab-cdef-0123-456789abcdef"
    assert shutdown_id(["simctl", "shutdown", ident]) == ident
    assert shutdown_id(["simctl", "shutdown", "booted"]) is None
    assert shutdown_id(["simctl", "launch", ident]) is None
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "test.wav"
        p.write_bytes(b"RIFFtest")
        assert snapshot(p) == (b"RIFFtest", True)
        link = Path(tmp) / "link.wav"
        link.symlink_to(p)
        try:
            snapshot(link)
        except OSError:
            pass
        else:
            raise AssertionError("symlink accepted")
        p.write_bytes(b"\0" * (MAX_WAV + 1))
        try:
            snapshot(p)
        except ValueError:
            pass
        else:
            raise AssertionError("oversize accepted")
    print("IOS_STOP_EVIDENCE_SELF_TEST PASS")

if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    else:
        main(sys.argv[1:])
