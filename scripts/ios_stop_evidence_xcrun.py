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
    try:
        records = json.loads(Path(".minitools-devices.json").read_text())
        if not isinstance(records, list) or not all(isinstance(r, dict) for r in records):
            raise ValueError("invalid ownership registry")
    except FileNotFoundError:
        emit(out, "ownership", status="unavailable", reason="registry_missing")
        return
    except Exception:
        emit(out, "ownership", status="unavailable", reason="registry_unreadable_or_invalid")
        return
    matches = [r for r in records if r.get("platform") == "ios" and r.get("id") == device]
    if len(matches) != 1 or not matches[0].get("token"):
        emit(out, "ownership", status="unverified")
        return
    try:
        marker = query(["simctl", "spawn", device, "launchctl", "getenv", "MINITOOLS_OWNER"], 3).decode().strip()
    except Exception:
        emit(out, "ownership", status="unavailable", reason="marker_probe_failed")
        return
    if marker != matches[0]["token"]:
        emit(out, "ownership", status="mismatch")
        return
    emit(out, "ownership", status="verified")
    if os.environ.get("VIVIAN_IOS_A03_PCM_DIAGNOSTIC") == "1":
        try:
            container = Path(query(["simctl", "get_app_container", device, APP, "data"], 3).decode().strip()).resolve(strict=True)
            root = (Path.home() / "Library/Developer/CoreSimulator/Devices" / device / "data/Containers/Data/Application").resolve(strict=True)
            if container.parent != root or not UUID.fullmatch(container.name):
                raise ValueError("unexpected app container")
            folder = container / "Documents/vivian-test"
            if folder.resolve(strict=True) != folder or not folder.is_dir():
                raise ValueError("unexpected test directory")
            raw, stable = snapshot(folder / "sdk-pcm-startup.jsonl")
            if not stable or len(raw) > 4096 or not raw.endswith(b"\n"):
                raise ValueError("invalid diagnostic size or stability")
            rows = [json.loads(line) for line in raw.splitlines()]
            fields = {"inputRate", "inputChannels", "observedFrames", "firstNonzeroFrame",
                      "firstAbsAbove32Over32768Frame"}
            if not 1 <= len(rows) <= 2 or any(
                not isinstance(row, dict) or set(row) != fields or
                any(type(value) is not int for value in row.values()) or
                row["inputRate"] <= 0 or row["inputChannels"] not in (1, 2) or
                row["observedFrames"] < 0 or any(
                    not -1 <= row[key] < row["observedFrames"]
                    for key in ("firstNonzeroFrame", "firstAbsAbove32Over32768Frame"))
                for row in rows):
                raise ValueError("invalid diagnostic counters")
            emit(out, "sdk_pcm_startup", status="observed", records=rows)
        except Exception as error:
            emit(out, "sdk_pcm_startup", status="unavailable", reason=type(error).__name__)
        return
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

# Only fixed status tokens are public; JSONL contents remain private.
def evidence_summary(path):
    result = {"file": "missing", "ownership": "not_observed",
              "cache_snapshot": "not_observed", "native_log": "not_observed"}
    allowed = {
        "ownership": {"verified", "unverified", "mismatch", "unavailable"},
        "cache_snapshot": {"observed", "not_needed_formal_wav_exists", "unavailable_or_ambiguous", "unavailable"},
        "native_log": {"observed", "unavailable"},
    }
    try:
        with Path(path).open("rb") as stream:
            raw = stream.read(5 * 1024 * 1024 + 1)
        if len(raw) > 5 * 1024 * 1024 or not raw or not raw.endswith(b"\n"):
            raise ValueError("incomplete or oversized evidence")
        seen = {}
        for line in raw.splitlines():
            item = json.loads(line)
            if not isinstance(item, dict):
                raise ValueError("invalid evidence record")
            kind = item.get("kind")
            if kind in allowed:
                status = item.get("status")
                if kind in seen or status not in allowed[kind]:
                    raise ValueError("invalid or duplicate status")
                seen[kind] = status
            elif kind not in {"diagnostic", "cache_snapshot_part"}:
                raise ValueError("unknown evidence kind")
        if seen.get("ownership") != "verified" and any(k in seen for k in ("cache_snapshot", "native_log")):
            raise ValueError("observation without verified ownership")
        result.update(seen)
        result["file"] = "retained"
    except FileNotFoundError:
        pass
    except Exception:
        result["file"] = "invalid_or_unavailable"
    return result

def self_test():
    import tempfile
    import io
    from unittest.mock import patch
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
    # Exercise actual collection logic without xcrun or a real simulator.
    def observed(registry, responses=()):
        out = io.StringIO()
        kwargs = {"side_effect": registry} if isinstance(registry, Exception) else {"return_value": registry}
        with patch.object(Path, "read_text", **kwargs), patch(__name__ + ".query", side_effect=responses) as probe:
            collect(ident, out)
        return [json.loads(line) for line in out.getvalue().splitlines()], probe.call_count
    record = json.dumps([{"platform": "ios", "id": ident, "token": "fixture-owner"}])
    for registry, reason in [(FileNotFoundError(), "registry_missing"), ("not-json", "registry_unreadable_or_invalid"), ("{}", "registry_unreadable_or_invalid")]:
        rows, calls = observed(registry)
        assert rows == [{"kind": "ownership", "status": "unavailable", "reason": reason}]
        assert calls == 0
    rows, calls = observed("[]")
    assert rows == [{"kind": "ownership", "status": "unverified"}] and calls == 0
    rows, calls = observed(record, [b"other-owner"])
    assert rows == [{"kind": "ownership", "status": "mismatch"}] and calls == 1
    rows, calls = observed(record, [TimeoutError()])
    assert rows == [{"kind": "ownership", "status": "unavailable", "reason": "marker_probe_failed"}] and calls == 1
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        evidence = folder / "evidence.jsonl"
        assert evidence_summary(evidence)["file"] == "missing"
        def save_rows(rows):
            evidence.write_text("".join(json.dumps(row) + "\n" for row in rows))
            return evidence_summary(evidence)
        assert save_rows(rows) == {"file": "retained", "ownership": "unavailable", "cache_snapshot": "not_observed", "native_log": "not_observed"}
        formal = folder / "capture.wav"
        formal.write_bytes(b"RIFFfixture")
        with patch.object(Path, "glob", return_value=[formal]):
            verified, calls = observed(record, [b"fixture-owner", b"Vivian Recorder: fixture"])
            assert calls == 2
            assert save_rows(verified) == {"file": "retained", "ownership": "verified", "cache_snapshot": "not_needed_formal_wav_exists", "native_log": "observed"}
            failed_log, calls = observed(record, [b"fixture-owner", TimeoutError()])
            assert calls == 2 and save_rows(failed_log)["native_log"] == "unavailable"
        assert save_rows([{"kind": "native_log", "status": "observed"}])["file"] == "invalid_or_unavailable"
        assert save_rows(verified + verified)["file"] == "invalid_or_unavailable"
        assert save_rows([{"kind": "ownership", "status": "unexpected"}])["file"] == "invalid_or_unavailable"
        evidence.write_text("{")
        assert evidence_summary(evidence)["file"] == "invalid_or_unavailable"
    print("IOS_STOP_EVIDENCE_SELF_TEST PASS")
    print("IOS_OWNERSHIP_AND_DIAGNOSTIC_STATUS_PASS")

if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    elif len(sys.argv) == 3 and sys.argv[1] == "--summary":
        for key, value in evidence_summary(sys.argv[2]).items():
            print("IOS_STOP_EVIDENCE_STATUS", key, value)
    else:
        main(sys.argv[1:])
