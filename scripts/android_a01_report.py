#!/usr/bin/env python3
"""Allowlisted status-only summary for public Android A-01 Actions logs."""
import hashlib
from pathlib import Path
import re
import sys


def launch_observation(log):
    """Classify only the exact A-01 launch command response; not a verdict."""
    trace = re.compile(r"^\+ adb -s emulator-[0-9]+ shell am start -W -n io\.labx\.vivian/\.MainActivity[ \t]*$")
    lines = log.splitlines()
    starts = [i for i, line in enumerate(lines) if trace.fullmatch(line)]
    if len(starts) != 1:
        return "ambiguous" if starts else "not_observed"
    statuses = []
    for line in lines[starts[0] + 1:]:
        if line.startswith(("+ ", "[")):
            break
        match = re.fullmatch(r"Status:[ \t]*(.+?)[ \t]*", line)
        if match:
            statuses.append(match.group(1))
    if len(statuses) != 1:
        return "ambiguous" if statuses else "not_observed"
    return statuses[0] if statuses[0] in {"ok", "timeout"} else "other"


def summarize(output: bytes, run_log: bytes, child_exit: int):
    text = output.decode("utf-8", errors="replace")
    # Appended device diagnostics are not harness checkpoints.
    log = run_log.decode("utf-8", errors="replace").split("\n[PRIVATE_DIAG] launch diagnostics (best effort)\n", 1)[0]
    combined = text + "\n" + log
    def exact(pattern):
        matches = re.findall(pattern, combined, re.MULTILINE)
        return matches[-1] if matches else None
    test = exact(r"^\[TEST_RESULT\] platform=android status=(PASS|PASS_WITH_WARNING|FAIL|NOT_TESTED) exitCode=\d+\s*$")
    cleanup = exact(r"^\[CLEANUP\] platform=android status=(PASS|FAIL)\s*$")
    session = exact(r"^\[SESSION_RESULT\] platform=android status=(PASS|PASS_WITH_WARNING|FAIL|NOT_TESTED) exitCode=\d+\s*$")
    prepared = bool(re.search(r"^\[PASS\] Android ready:", combined, re.MULTILINE))
    reached_a01 = bool(re.search(r"^\[A-01\] evidence:", combined, re.MULTILINE))
    assertion_pass = "[PASS] A-01: Recorder API, data event, idle and PCM16 WAV verified" in combined
    categories = {
        "android_boot_timeout": r"Android boot timeout",
        "emulator_not_connected": r"Emulator did not connect",
        "app_start_failed": r"A-01: no ready event",
        "start_not_resolved": r"A-01: no start_resolved event",
        "stop_not_resolved": r"A-01: no stop_resolved event",
        "wav_not_saved": r"A-01: no wav_saved event",
        "invalid_wav": r"A-01: invalid or unexpected PCM16 WAV",
        "capture_mismatch": r"A-01: data (?:event metadata|duration)",
        "fixture_read_failures": r"A-01: (?:no [a-z_]+ event \(fixture read failures=|fixture\.events final read failed exit=)",
    }
    flags = [key for key, pattern in categories.items() if re.search(pattern, combined)]
    # Never expose free-form A-01 logs; only explicitly permitted checkpoints.
    checkpoint_pattern = (
        r"^\[A-01\] checkpoint=("
        r"app_start_returned|app_pid_verified|ready_received|"
        r"start_request_returned|recording_verified|audio_play_returned|"
        r"stop_request_returned|stop_resolved_received|wav_saved_received|"
        r"final_events_read|wav_read_returned|assertions_passed"
        r")\s*$"
    )
    checkpoints = re.findall(checkpoint_pattern, log, re.MULTILINE)
    last_checkpoint = checkpoints[-1] if checkpoints else None
    # Only a fixed set of boolean/categorical diagnostics is emitted. Never
    # echo arbitrary failure messages, paths, process arguments or event values.
    assertion_patterns = {
        "start_state_mismatch": r"A-01: start did not reach recording",
        "quality_mismatch": r"A-01: medium options mismatch",
        "error_evidence": r"A-01: error evidence present",
        "stop_state_mismatch": r"A-01: data count, stop return or idle mismatch",
        "wav_duration_mismatch": r"A-01: data duration does not match PCM frames",
        "wav_metadata_mismatch": r"A-01: data event metadata does not match WAV",
        "target_not_selected": r"Use ./run test to select Vivian",
    }
    assertion_codes = [
        key for key, pattern in assertion_patterns.items()
        if re.search(pattern, combined)
    ]
    exit_codes = sorted({
        int(m.group(1)) for m in re.finditer(
            r"\[FAIL\] (?:Error: )?exit=(\d{1,3})(?:\b|$)",
            combined
        )
    })
    # Signal-style exit code 142 may be an externally timed-out subprocess,
    # but does not identify the subprocess or prove the cause.
    timeout_like_142 = 142 in exit_codes
    return {
        "child_exit": child_exit, "run_log_present": bool(run_log),
        "run_log_bytes": len(run_log),
        "run_log_sha256": hashlib.sha256(run_log).hexdigest() if run_log else None,
        "android_ready": prepared, "a01_entered": reached_a01,
        "a01_assertion_pass": assertion_pass, "test_result": test,
        "cleanup_result": cleanup, "session_result": session,
        "known_failure_flags": flags,
        "last_checkpoint": last_checkpoint,
        "am_start_reported_status": launch_observation(log),
        "app_start_returned": "app_start_returned" in checkpoints,
        "app_pid_verified": "app_pid_verified" in checkpoints,
        "app_ready_received": "ready_received" in checkpoints,
        "known_assertion_flags": assertion_codes,
        "reported_exit_codes": exit_codes,
        "timeout_like_exit_142": timeout_like_142,
    }


def main():
    output_path, log_path, exit_code = sys.argv[1:]
    output = Path(output_path).read_bytes() if Path(output_path).is_file() else b""
    run_log = Path(log_path).read_bytes() if Path(log_path).is_file() else b""
    info = summarize(output, run_log, int(exit_code))
    for key, value in info.items():
        print(f"[A01_STATUS] {key}={value}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
