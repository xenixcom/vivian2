#!/usr/bin/env python3
"""Private, bounded Android development session; MiniTools owns the emulator."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import time
import tempfile
from concurrent.futures import ThreadPoolExecutor
import android_a01_diagnostics as diagnostics

ROOT = Path(__file__).resolve().parents[1]
REPO = os.environ["GITHUB_REPOSITORY"]
RUN = os.environ["GITHUB_RUN_ID"]
ATTEMPT = os.environ["GITHUB_RUN_ATTEMPT"]
MAILBOX = "xenixcom/mailbox"
BRANCH = f"remote-session/vivian/{RUN}-{ATTEMPT}"
API = f"repos/{MAILBOX}"
APP = "io.labx.vivian"
AVD = "Vivian_API33"
LINUX_REMOTE = os.environ.get("VIVIAN_REMOTE_LINUX") == "1"
DEADLINE = time.monotonic() + (15 if LINUX_REMOTE else 45) * 60
MAX_BATCH = 100
HEARTBEAT = 60
heartbeat_seq = 0
heartbeat_failures = 0
MAX_HEARTBEAT_FAILURES = 3
last_child = None
branch_created = False
failure_reported = False
phase = "initializing"
MAX_COMMANDS = 8
CHILD_ENV = {k: v for k, v in os.environ.items()
             if k not in ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN")}
last_test = None
last_test_case = None
dirty = False
integrity_failed = False
device = None
boot_id = None
linux_owner_sha256 = None


class MailboxError(RuntimeError):
    def __init__(self, method, status=None):
        self.status = status
        super().__init__(f"Private mailbox API {method} failed" +
                         (f" HTTP {status}" if status else ""))


def gh_once(endpoint, method="GET", body=None, missing=False):
    args = ["gh", "api", "--method", method, endpoint]
    if body is not None:
        args += ["--input", "-"]
    p = subprocess.run(args, input=json.dumps(body) if body is not None else None,
                       capture_output=True, text=True, timeout=30)
    if p.returncode:
        if missing and "HTTP 404" in p.stderr:
            return None
        status = re.search(r"HTTP (\d{3})\b", p.stderr)
        raise MailboxError(method, int(status.group(1)) if status else None)
    return json.loads(p.stdout)


def transient(error):
    return isinstance(error, (OSError, subprocess.TimeoutExpired)) or (
        isinstance(error, MailboxError) and
        (error.status is None or error.status in (408, 429, 500, 502, 503, 504)))


def gh(endpoint, method="GET", body=None, missing=False):
    """Retry bounded reads; ambiguous writes require exact readback."""
    for attempt in range(3):
        try:
            return gh_once(endpoint, method, body, missing)
        except (MailboxError, OSError, subprocess.TimeoutExpired) as error:
            if method != "GET" or not transient(error) or attempt == 2:
                raise
            print(f"[MAILBOX] read retry={attempt+1}/2", flush=True)
            time.sleep(2 ** attempt)


def put_private(endpoint, body):
    """Create-only immutable content. Never overwrite a conflicting object."""
    for attempt in range(3):
        private()
        try:
            return gh(endpoint, "PUT", body)
        except (MailboxError, OSError, subprocess.TimeoutExpired) as error:
            if not transient(error) and not (
                    isinstance(error, MailboxError) and error.status in (409, 422)):
                raise
            private()
            existing = gh(endpoint + "?ref=" + BRANCH, missing=True)
            if existing is not None:
                if (existing.get("encoding") == "base64" and
                        base64.b64decode(existing["content"]) == base64.b64decode(body["content"])):
                    print("[MAILBOX] write confirmed by readback", flush=True)
                    return existing
                raise RuntimeError("Private mailbox immutable content conflict") from None
            if attempt == 2:
                raise
            print(f"[MAILBOX] write retry={attempt+1}/2", flush=True)
            time.sleep(2 ** attempt)


def private():
    if gh(API).get("private") is not True:
        raise RuntimeError("Remote session requires a private mailbox")


def publish(name, data):
    payload = base64.b64encode(json.dumps(data, ensure_ascii=False).encode()).decode()
    put_private(f"{API}/contents/.remote-session/{name}",
       {"branch": BRANCH, "message": f"Remote session {RUN}/{ATTEMPT}: {name}",
        "content": payload})


def command(name):
    private()
    value = gh(f"{API}/contents/.remote-session/{name}?ref={BRANCH}", missing=True)
    if value is None:
        return None
    raw = base64.b64decode(value["content"])
    if len(raw) > 128000:
        raise ValueError("command file too large")
    return json.loads(raw)


SAFE_OPS = frozenset(("initializing", "prepare", "idle", "a01", "test", "build", "deploy",
    "launch", "status", "shutdown", "read", "patch", "events", "events.summary",
    "activity", "logcat", "webview", "screenshot", "adb_protocol", "recorder.start",
    "recorder.stop", "audio.status", "logcat.filtered", "fixture.wav"))
CHECKPOINTS = frozenset(("app_start_returned", "app_pid_verified", "ready_received",
    "start_request_returned", "recording_verified", "audio_play_returned",
    "stop_request_returned", "stop_resolved_received", "wav_saved_received",
    "final_events_read", "wav_read_returned", "assertions_passed"))


def safe_op(value):
    return value if isinstance(value, str) and value in SAFE_OPS else "other"


def safe_progress(tail):
    """Return only canonical labels and numeric counters, never input strings."""
    label = None
    for line in tail.splitlines():
        match = re.fullmatch(r"\[A-01\] checkpoint=([a-z_]+)", line)
        if match and match[1] in CHECKPOINTS:
            label = "checkpoint=" + match[1]
        match = re.fullmatch(r"\[A-01\] fixture.events missing file exit=0 attempt=(\d{1,6})", line)
        if match:
            label = "waiting=fixture_file attempt=" + str(int(match[1]))
        match = re.fullmatch(r"\[A-01\] fixture.events read failed exit=(\d{1,3}) attempt=(\d{1,6})", line)
        if match:
            label = f"waiting=fixture_read exit={int(match[1])} attempt={int(match[2])}"
        if re.fullmatch(r"\+ adb -s emulator-\d+ shell getprop sys.boot_completed\s*", line):
            label = "waiting=android_boot"
        if re.fullmatch(r"\+ adb -s emulator-\d+ shell am start -W -n io\.labx\.vivian/\.MainActivity\s*", line):
            label = "command=app_start"
        if line == "[VIVIAN_BUILD] reuse=verified":
            label = "build=reused"
        if re.fullmatch(r"\[PASS\] Android ready: emulator-\d+", line):
            label = "android=ready"
        if line == "[PASS] Vivian test build installed":
            label = "apk=installed"
        if re.fullmatch(r"\[FAIL\] A-01: no ready event(?: \(missing file reads=\d+, fixture read failures=\d+, lastExit=\d+\))?", line):
            label = "failure=harness_ready"
        match = re.fullmatch(r"\[TEST_RESULT\] platform=android status=(PASS|FAIL|NOT_TESTED|PASS_WITH_WARNING) exitCode=(\d{1,3})", line)
        if match:
            label = f"test={match[1]} exit={int(match[2])}"
    return label or "working"


def remaining_seconds():
    return max(0, int(DEADLINE-time.monotonic()))


def live(tail=""):
    state = "WAITING_FOR_COMMAND" if phase == "idle" else safe_progress(tail)
    print(f"[PROGRESS] phase={safe_op(phase)} {state} remaining_s={remaining_seconds()}", flush=True)


def progress():
    global heartbeat_seq
    heartbeat_seq += 1
    log = ROOT / "test/reports/android/run.log"
    tail = ""
    if phase in ("prepare", "a01", "test") and log.is_file():
        with log.open("rb") as f:
            f.seek(max(0, log.stat().st_size - 12000))
            tail = f.read(12000).decode(errors="replace")
    live(tail)
    publish(f"heartbeat-{heartbeat_seq:04d}.json", {
        "phase": phase, "at": time.time(), "device": device,
        "boot_id": boot_id, "remaining_seconds": max(0, int(DEADLINE-time.monotonic())),
        "log_tail": tail})


def heartbeat_during_child():
    """Bound transient telemetry failures without treating them as child failures."""
    global heartbeat_failures
    try:
        progress()
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
        heartbeat_failures += 1
        print(f"[REMOTE_HEARTBEAT] failed consecutive={heartbeat_failures}", flush=True)
        if heartbeat_failures >= MAX_HEARTBEAT_FAILURES:
            raise RuntimeError("Private heartbeat failure budget exhausted") from None
    else:
        heartbeat_failures = 0


def child_result(p, out, err):
    return {"exit": p.returncode,
            "stdout": (out or b"").decode(errors="replace")[-48000:],
            "stderr": (err or b"").decode(errors="replace")[-12000:]}


def report_failure(error):
    """Never let a secondary mailbox failure replace the original exception."""
    global failure_reported
    if failure_reported:
        return
    failure_reported = True
    # Public diagnostics contain only fixed phase labels and exception categories.
    safe_phase = phase if phase in {"initializing", "prepare", "idle", "a01", "test", "build",
                                  "shutdown", "status", "deploy", "launch"} else "other"
    kind = ("timeout" if isinstance(error, subprocess.TimeoutExpired) else
            "mailbox" if isinstance(error, RuntimeError) and
            ("Private mailbox API" in str(error) or "heartbeat failure budget" in str(error))
            else "execution")
    print(f"[REMOTE_FAILURE] phase={safe_phase} kind={kind}", flush=True)
    if not branch_created:
        print("[REMOTE_FAILURE] private_report=unavailable", flush=True)
        return
    payload = {"error": str(error)[:4000], "kind": kind, "phase": safe_phase,
               "last_a01_exit": last_test if last_test_case in (None, "A-01") else None,
               "last_test_case": last_test_case, "last_test_exit": last_test, "last_child": last_child,
               "heartbeat_failures": heartbeat_failures,
               "pending_results": list(pending_results)}
    try:
        payload.update(run_log_evidence(ROOT / "test/reports/android/run.log", 48000))
    except (OSError, ValueError):
        payload["run_log_available"] = False
    try:
        deliver_pending()
    except Exception:
        print("[MAILBOX] pending result delivery failed", flush=True)
    for attempt in range(3):
        try:
            # publish() rechecks mailbox visibility for every attempt.
            publish("failed.json", payload)
            print("[REMOTE_FAILURE] private_report=published", flush=True)
            return
        except Exception:
            # A PUT can have succeeded even if its response was lost.
            try:
                private()
                existing = command("failed.json")
                if existing == payload:
                    print("[REMOTE_FAILURE] private_report=confirmed", flush=True)
                    return
            except Exception:
                pass
            if attempt < 2:
                time.sleep(2)
    print("[REMOTE_FAILURE] private_report=unavailable", flush=True)


def invoke(args, timeout=60, cwd=ROOT, binary=False, monitor=None):
    global last_child
    # No shell expansion; mailbox credential is not passed to child commands.
    remaining = int(DEADLINE - time.monotonic())
    if remaining <= 0:
        raise RuntimeError("Session time exhausted")
    p = subprocess.Popen(args, cwd=cwd, env=CHILD_ENV, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE)
    end = time.monotonic() + min(timeout, remaining)
    next_heartbeat = time.monotonic() + HEARTBEAT
    try:
        while True:
            left = end - time.monotonic()
            if left <= 0:
                raise subprocess.TimeoutExpired(args, timeout)
            try:
                out, err = p.communicate(timeout=min(2 if monitor else HEARTBEAT, left))
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() >= end:
                    raise
                if monitor:
                    monitor()
                if time.monotonic() >= next_heartbeat:
                    heartbeat_during_child()
                    next_heartbeat = time.monotonic() + HEARTBEAT
    except Exception:
        p.terminate()
        try:
            out, err = p.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
        last_child = child_result(p, out, err)
        raise
    if not binary:
        last_child = child_result(p, out, err)
    if binary:
        if p.returncode:
            raise RuntimeError(err.decode(errors="replace")[-2000:])
        return out
    return {"exit": p.returncode,
            "stdout": out.decode(errors="replace")[-48000:],
            "stderr": err.decode(errors="replace")[-12000:]}


def adb(*args, timeout=60, binary=False):
    if not device:
        raise RuntimeError("No verified MiniTools-owned emulator")
    return invoke(["adb", "-s", device, *args], timeout, binary=binary)


def verify_device():
    global device, boot_id, linux_owner_sha256
    registry = ROOT / "test/.minitools-devices.json"
    if LINUX_REMOTE and registry.is_symlink():
        raise RuntimeError("Unsafe Linux ownership registry")
    records = json.loads(registry.read_text())
    matches = [r for r in records if r.get("platform") == "android"
               and r.get("name") == AVD
               and re.fullmatch(r"emulator-\d+", r.get("id", ""))]
    if len(matches) != 1:
        raise RuntimeError("No unique MiniTools ownership record")
    candidate = matches[0]["id"]
    if device is not None and candidate != device:
        raise RuntimeError("Emulator identity changed")
    device = candidate
    actual = adb("shell", "cat", "/proc/sys/kernel/random/boot_id")
    name = adb("emu", "avd", "name")
    token = actual["stdout"].strip()
    lines = name["stdout"].splitlines()
    if actual["exit"] or name["exit"] or not lines or lines[0].strip() != AVD:
        raise RuntimeError("Cannot verify emulator identity")
    if not token or token != matches[0]["token"] or (boot_id is not None and token != boot_id):
        raise RuntimeError("Emulator boot ownership mismatch")
    if LINUX_REMOTE:
        record = matches[0]
        if len(records) != 1 or not isinstance(record.get("linux"), dict):
            raise RuntimeError("No unique retained Linux owner")
        fingerprint = digest(json.dumps(record, sort_keys=True).encode())
        if linux_owner_sha256 is not None and fingerprint != linux_owner_sha256:
            raise RuntimeError("Linux ownership fingerprint changed")
        # Use the existing read-only cross-process PulseAudio/device verifier.
        with tempfile.TemporaryDirectory() as folder:
            saved = Path(folder) / "owner.json"
            saved.write_text(json.dumps(record["linux"]))
            saved.chmod(0o600)
            proof = invoke(["node", "test/core/experimental/linux-owner-emulator-test.mjs", "verify", str(saved)], timeout=90)
        if proof["exit"] != 0 or "CROSS_PROCESS_MATCH" not in proof["stdout"].splitlines():
            raise RuntimeError("Linux owner verification failed")
        linux_owner_sha256 = fingerprint
    boot_id = token


def digest(data):
    return hashlib.sha256(data).hexdigest()


def summarize_events(data, max_events=80):
    """Parse complete fixture JSONL before limiting the private mailbox response."""
    if len(data) > 4_000_000:
        raise ValueError("events file exceeds 4 MB safety limit")
    try:
        lines = data.decode("utf-8").splitlines()
    except UnicodeDecodeError as e:
        raise ValueError("events file is not UTF-8") from e
    counts = {}
    selected = []
    total = 0
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError as e:
            raise ValueError(f"invalid events JSONL line {number}") from e
        if not isinstance(entry, dict) or not isinstance(entry.get("event"), str):
            raise ValueError(f"invalid events entry line {number}")
        event = entry["event"]
        if len(event) > 80:
            raise ValueError(f"event name too long at line {number}")
        if event not in counts and len(counts) >= 100:
            raise ValueError("too many distinct event types")
        counts[event] = counts.get(event, 0) + 1
        total += 1
        if event != "poll":
            # Cap each JSONL entry so the mailbox remains bounded even if a
            # native error payload contains thousands of characters.
            encoded = json.dumps(entry, ensure_ascii=False)
            if len(encoded.encode("utf-8")) > 900:
                selected.append({"line": number, "entry": {
                    "event": event, "at": entry.get("at"),
                    "value_preview": encoded[:500], "value_truncated": True,
                    "entry_sha256": digest(line.encode("utf-8"))}})
            else:
                selected.append({"line": number, "entry": entry})
    # Preserve both beginning and end if non-poll events grow beyond the bound.
    half = max_events // 2
    shown = (selected if len(selected) <= max_events else
             selected[:half] + selected[-(max_events - half):])
    return {"file_bytes": len(data), "sha256": digest(data), "total_events": total,
            "event_counts": counts, "non_poll_total": len(selected),
            "non_poll_returned": len(shown), "non_poll_omitted": len(selected) - len(shown),
            "non_poll_events": shown}


def source(cmd):
    raw = cmd.get("path")
    if not isinstance(raw, str):
        raise ValueError("path required")
    p = (ROOT / raw).resolve()
    roots = [ROOT / "src", ROOT / "test/tests", ROOT / "test/app",
             ROOT / "android/app/src/main", ROOT / "ios/App/App"]
    if not any(p.is_relative_to(r) for r in roots):
        raise ValueError("source path outside allowed project directories")
    if p.suffix not in {".ts", ".vue", ".js", ".css", ".html", ".json",
                        ".kt", ".java", ".swift", ".xml"} or not p.is_file():
        raise ValueError("unsupported source file")
    return p


def run_log_evidence(path, tail_limit=48000):
    """Fingerprint the entire log without placing it in the mailbox response."""
    if not path.is_file():
        return {"run_log_available": False, "run_log_bytes": 0,
                "run_log_sha256": None, "run_log_tail": "",
                "run_log_tail_truncated": False, "retained": False}
    hasher = hashlib.sha256()
    size = 0
    retained = False
    marker = b"[FAST] retained android "
    overlap = b""
    with path.open("rb") as stream:
        while chunk := stream.read(65536):
            hasher.update(chunk)
            size += len(chunk)
            if marker in overlap + chunk:
                retained = True
            overlap = chunk[-(len(marker) - 1):]
        stream.seek(max(0, size - tail_limit))
        tail = stream.read().decode(errors="replace")
    return {"run_log_available": True, "run_log_bytes": size,
            "run_log_sha256": hasher.hexdigest(), "run_log_tail": tail,
            "run_log_tail_truncated": size > tail_limit, "retained": retained}


# Raw chunks stay below the Contents API's small-file readback boundary.
EVIDENCE_CHUNK_BYTES = 750_000
# Defaults are resource budgets, not protocol limits. Only the trusted Runner
# environment can override them; no case declaration or Mailbox command can.
EVIDENCE_MAX_FILE_BYTES = 64_000_000
EVIDENCE_MAX_TOTAL_BYTES = 128_000_000


def evidence_budget():
    def positive(name, default):
        raw = os.environ.get(name, str(default))
        if not re.fullmatch(r"[1-9][0-9]*", raw):
            raise ValueError(f"Invalid evidence budget: {name}")
        return int(raw)
    file_bytes = positive("VIVIAN_EVIDENCE_MAX_FILE_BYTES", EVIDENCE_MAX_FILE_BYTES)
    total_bytes = positive("VIVIAN_EVIDENCE_MAX_TOTAL_BYTES", EVIDENCE_MAX_TOTAL_BYTES)
    if total_bytes < file_bytes:
        raise ValueError("Invalid evidence budget: total must cover single-file budget")
    return {"max_file_bytes": file_bytes, "max_total_bytes": total_bytes,
            "chunk_bytes": EVIDENCE_CHUNK_BYTES}


def evidence_files(report_base, report_dir):
    """Select only new MiniTools A-01 output, never unrelated runner files."""
    base = report_base.resolve(strict=True)
    report = report_dir.resolve(strict=True)
    if report.parent != base or not report.name.startswith("a01-") or report_dir.is_symlink():
        raise ValueError("Unsafe A-01 evidence directory")
    selected = [("run.log", base / "run.log"),
                ("events.jsonl", report / "events.jsonl"),
                ("capture.wav", report / "capture.wav")]
    for name, path in selected:
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError(f"Unsafe A-01 evidence file: {name}")
    return selected


def checked_case(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Z]-[0-9]{2}", value):
        raise ValueError("Invalid test case ID")
    return value


def case_evidence_files(base, report, case_id):
    """Case-owned declaration, not a hardcoded table of required artifacts."""
    if report.is_symlink() or report.resolve(strict=True).parent != base:
        raise ValueError("Unsafe case evidence directory")
    declaration = report / "evidence.json"
    if declaration.is_symlink():
        raise ValueError("Unsafe evidence declaration")
    entries = list(report.iterdir())
    if len(entries) > 32:
        raise ValueError("Too many evidence files")
    for path in entries:
        if (path.is_symlink() or not path.is_file() or path.name in {"run.log", "manifest.json"}
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}", path.name)):
            raise ValueError("Unsafe case evidence file")
    required = None
    declared_status = None
    if declaration.is_file():
        if declaration.stat().st_size > 8192:
            raise ValueError("Evidence declaration too large")
        obj = json.loads(declaration.read_text())
        names = obj.get("required") if isinstance(obj, dict) else None
        if (not isinstance(obj, dict) or obj.get("schema") != 1 or obj.get("case") != case_id
                or obj.get("status") not in ("PASS", "PASS_WITH_WARNING", "FAIL", "INCOMPLETE")
                or not isinstance(names, list) or not 1 <= len(names) <= 31
                or not all(isinstance(n, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}", n)
                           and n not in {"run.log", "manifest.json", "evidence.json"} for n in names)
                or len(set(names)) != len(names)):
            raise ValueError("Invalid case evidence declaration")
        required = {"run.log", "evidence.json", *names}
        declared_status = obj["status"]
    log = base / "run.log"
    if log.is_symlink() or (log.exists() and not log.is_file()):
        raise ValueError("Unsafe run log")
    return [("run.log", log), *((p.name, p) for p in sorted(entries))], required, declared_status


def archive_a01_evidence(report_base, previous_dirs, *, case_id="A-01"):
    """Preserve raw A-01 evidence on the private per-run mailbox branch.

    The manifest is written last; an interrupted archive lacks the manifest
    and cannot be mistaken for a complete delivery.
    """
    base = report_base.resolve(strict=True)
    case_id = checked_case(case_id)
    report_prefix = case_id.lower().replace("-", "") + "-"
    current = {p.name for p in base.iterdir() if p.is_dir() and p.name.startswith(report_prefix)}
    added = current - previous_dirs
    if len(added) != 1:
        raise RuntimeError(f"Expected one new A-01 evidence directory, found {len(added)}")
    report_name = added.pop()
    if not re.fullmatch(re.escape(report_prefix) + r"[A-Za-z0-9_-]+", report_name):
        raise ValueError("Unsafe report name")
    if case_id == "A-01":
        selected = evidence_files(base, base / report_name)
        required, declared_status = {"run.log", "events.jsonl", "capture.wav"}, None
    else:
        selected, required, declared_status = case_evidence_files(base, base / report_name, case_id)
    present = [(name, path, path.stat().st_size) for name, path in selected if path.is_file()]
    total = sum(size for _, _, size in present)
    budget = evidence_budget()
    if total > budget["max_total_bytes"] or any(size > budget["max_file_bytes"] for _, _, size in present):
        raise ValueError(f"{case_id} evidence exceeds configured private archive safety limit: "
                         f"total={total}, largest={max((size for _, _, size in present), default=0)}, "
                         f"budget={budget}")
    manifest = {"schema": 1, "run": RUN, "attempt": ATTEMPT,
                "report_dir": report_name, "files": [], "complete": False,
                "archive_budget": budget}
    if case_id != "A-01":
        manifest.update(case=case_id, declared_status=declared_status)
    prefix = f".remote-session/evidence/{report_name}"
    for name, path, expected_size in present:
        hasher = hashlib.sha256()
        parts = []
        size = 0
        with path.open("rb") as stream:
            index = 0
            while chunk := stream.read(budget["chunk_bytes"]):
                if size + len(chunk) > expected_size:
                    raise RuntimeError(f"Evidence file grew during archive: {name}")
                hasher.update(chunk)
                size += len(chunk)
                chunk_name = f"{prefix}/{name}.part-{index:04d}"
                put_private(f"{API}/contents/{chunk_name}",
                   {"branch": BRANCH, "message": f"Private A-01 evidence {name} part {index}",
                    "content": base64.b64encode(chunk).decode()})
                parts.append({"path": chunk_name, "bytes": len(chunk),
                              "sha256": digest(chunk)})
                index += 1
        if size != expected_size:
            raise RuntimeError(f"A-01 evidence file changed during archive: {name}")
        manifest["files"].append({"name": name, "bytes": size,
                                  "sha256": hasher.hexdigest(), "parts": parts})
    present_names = {item["name"] for item in manifest["files"]}
    manifest["complete"] = required is not None and required <= present_names
    # The marker is published after every expected chunk has been committed.
    put_private(f"{API}/contents/{prefix}/manifest.json",
       {"branch": BRANCH, "message": "Private A-01 evidence manifest",
        "content": base64.b64encode(json.dumps(manifest, ensure_ascii=False).encode()).decode()})
    return {**({"case": case_id, "declared_status": declared_status} if case_id != "A-01" else {}),
            "archive_manifest": f"{prefix}/manifest.json",
            "archive_complete": manifest["complete"],
            "archive_budget": budget,
            "archive_files": [{k: v for k, v in item.items() if k != "parts"}
                              for item in manifest["files"]]}


def verify_archive_readback(result):
    """Verify manifest and every private chunk before accepting an A-01 archive."""
    path = result["archive_manifest"]
    case_id = checked_case(result.get("case", "A-01"))
    report_prefix = case_id.lower().replace("-", "") + "-"
    if not re.fullmatch(r"\.remote-session/evidence/" + re.escape(report_prefix) + r"[A-Za-z0-9_-]+/manifest\.json", path):
        raise ValueError("Invalid archive manifest path")
    private()
    response = gh(f"{API}/contents/{path}?ref={BRANCH}")
    if response.get("encoding") != "base64":
        raise ValueError("Private manifest encoding mismatch")
    manifest = json.loads(base64.b64decode(response["content"]))
    if (manifest.get("schema") != 1 or str(manifest.get("run")) != str(RUN)
            or str(manifest.get("attempt")) != str(ATTEMPT)
            or manifest.get("complete") is not result["archive_complete"]):
        raise ValueError("Private manifest metadata mismatch")
    if case_id != "A-01" and (manifest.get("case") != case_id or manifest.get("declared_status") != result.get("declared_status")):
        raise ValueError("Private case manifest mismatch")
    if "archive_budget" in result and manifest.get("archive_budget") != result["archive_budget"]:
        raise ValueError("Private archive budget mismatch")
    expected = result["archive_files"]
    files = manifest.get("files")
    if not isinstance(files, list) or len(files) != len(expected):
        raise ValueError("Private manifest file count mismatch")
    prefix = path.rsplit("/", 1)[0]
    for item, original in zip(files, expected):
        if any(item.get(k) != original.get(k) for k in ("name", "bytes", "sha256")):
            raise ValueError("Private manifest file fingerprint mismatch")
        hasher = hashlib.sha256()
        total = 0
        for index, part in enumerate(item["parts"]):
            chunk_path = f"{prefix}/{item['name']}.part-{index:04d}"
            if part["path"] != chunk_path:
                raise ValueError("Private chunk path mismatch")
            private()
            response = gh(f"{API}/contents/{chunk_path}?ref={BRANCH}")
            if response.get("encoding") != "base64":
                raise ValueError("Private chunk encoding mismatch")
            data = base64.b64decode(response["content"])
            if len(data) != part["bytes"] or digest(data) != part["sha256"]:
                raise ValueError("Private chunk fingerprint mismatch")
            hasher.update(data)
            total += len(data)
        if total != item["bytes"] or hasher.hexdigest() != item["sha256"]:
            raise ValueError("Private file fingerprint mismatch")
    result["archive_readback_verified"] = True


class A01LaunchMonitor:
    """Best-effort private diagnostics; no changes to test command or verdict."""
    def __init__(self, log, serial, token):
        self.log, self.serial, self.token = log, serial, token
        self.baseline = self.signature()
        self.sampled = False
        self.data = b""
        self.last_live = 0
        self.stop_samples = 0
        self.last_stop_sample = 0
        self.stop_data = b""
        self.stop_future = None
        self.stop_executor = None
        self.stop_seen = False
        self.stop_done = False

    def signature(self):
        try:
            st = self.log.stat()
            return (st.st_ino, st.st_mtime_ns, st.st_size)
        except OSError:
            return None

    def current_tail(self):
        if self.signature() == self.baseline:
            return b""
        try:
            with self.log.open("rb") as stream:
                stream.seek(max(0, self.log.stat().st_size - 256 * 1024))
                return stream.read(256 * 1024)
        except OSError:
            return b""

    def sample(self, commands, limit):
        return diagnostics.owned_snapshot(self.serial, self.token, commands, limit, env=CHILD_ENV)

    def __call__(self):
        tail = self.current_tail()
        now = time.monotonic()
        if now - self.last_live >= 10:
            live(tail[-12000:].decode(errors="replace"))
            self.last_live = now
        if (not self.sampled and self.serial and self.token
                and b"checkpoint=app_pid_verified" in tail
                and b"checkpoint=ready_received" not in tail):
            self.sampled = True
            self.data = self.sample([
                ("live_activity", ["shell", "dumpsys", "activity", "activities"]),
                ("live_window", ["shell", "dumpsys", "window", "windows"]),
                ("live_fixture_inventory", ["shell", "run-as", APP, "ls", "-l", "files/vivian-test"]),
            ], diagnostics.MAX_PRIVATE // 2)
            print("[A01] private_launch_sample=attempted", flush=True)
        self.collect_stop()
        self.stop_seen |= b"checkpoint=stop_request_returned" in tail
        self.stop_done |= b"checkpoint=stop_resolved_received" in tail
        if (self.serial and self.token and self.stop_samples < 3
                and self.stop_seen and not self.stop_done and self.stop_future is None
                and (not self.stop_samples or now - self.last_stop_sample >= 20)):
            self.sample_stop(now)

    def sample_stop(self, now):
        # Separate budget from launch diagnostics; one bounded worker at a time.
        budget = min(65536, diagnostics.MAX_PRIVATE // 4 - len(self.stop_data))
        if budget <= 0:
            return
        gap = now - self.last_stop_sample if self.stop_samples else 0
        self.last_stop_sample = now
        self.stop_samples += 1
        if self.stop_executor is None:
            self.stop_executor = ThreadPoolExecutor(max_workers=1)
        self.stop_future = self.stop_executor.submit(self.capture_stop, self.stop_samples, gap, budget)

    def capture_stop(self, seq, gap, budget):
        host = f"\n[PRIVATE_DIAG] stop sample={seq} gap_s={gap:.3f} load={os.getloadavg()}\n".encode()
        for label, argv in [("host_memory", ["vm_stat"]), ("host_processes", ["ps", "-axo", "pid,pcpu,rss,comm"])]:
            try:
                proc = subprocess.run(argv, env=CHILD_ENV, capture_output=True, timeout=3, check=False)
                host += f"\n[PRIVATE_DIAG] {label} exit={proc.returncode}\n".encode() + proc.stdout[:8192]
            except (OSError, subprocess.TimeoutExpired):
                host += f"\n[PRIVATE_DIAG] {label} unavailable\n".encode()
        host = host[:min(budget, 20000)]
        guest = self.sample([
            ("guest_resources", ["shell", "cat", "/proc/stat", "/proc/meminfo", "/proc/loadavg"]),
            ("guest_pid", ["shell", "pidof", APP]),
            ("stop_logcat", ["logcat", "-d", "-t", "500", "-v", "threadtime"]),
        ], min(65536, max(0, budget - len(host))))
        return (host + guest)[:budget]

    def collect_stop(self, wait=False):
        future = self.stop_future
        if future is None or (not wait and not future.done()):
            return
        try:
            self.stop_data += future.result()
        except Exception:
            self.stop_data += b"\n[PRIVATE_DIAG] stop sample unavailable\n"
        finally:
            self.stop_future = None
        print("[A01] private_stop_sample=attempted", flush=True)

    def close(self):
        self.collect_stop(wait=True)
        if self.stop_executor is not None:
            self.stop_executor.shutdown(wait=True)
            self.stop_executor = None

    def finish(self, exit_code):
        self.close()
        self.data += self.stop_data[:diagnostics.MAX_PRIVATE // 4]
        if not self.serial or not self.token or not self.current_tail():
            return
        if exit_code:
            self.data += self.sample([
                ("webview_provider", ["shell", "dumpsys", "webviewupdate"]),
                ("recent_logcat", ["logcat", "-d", "-t", "1500", "-v", "threadtime"]),
            ], diagnostics.MAX_PRIVATE - len(self.data))
        try:
            with self.log.open("ab") as stream:
                stream.write(b"\n[PRIVATE_DIAG] remote launch diagnostics (best effort)\n")
                stream.write(f"[PRIVATE_DIAG] live_sample_attempted={self.sampled}\n".encode())
                stream.write(f"[PRIVATE_DIAG] stop_samples={self.stop_samples}\n".encode())
                stream.write(self.data[:diagnostics.MAX_PRIVATE])
                stream.write(b"\n[PRIVATE_DIAG] end\n")
        except OSError:
            print("[A01] private_launch_sample=unavailable", flush=True)


def a01():
    global last_test, dirty
    last_test = None
    report_base = ROOT / "test/reports/android"
    previous_dirs = {p.name for p in report_base.glob("a01-*") if p.is_dir()}
    log = report_base / "run.log"
    monitor = A01LaunchMonitor(log, device, boot_id)
    try:
        result = invoke(["./run", "test", "android", "--test", "A-01", "--fast", "--verbose"],
                        timeout=1500, monitor=monitor)
    except BaseException:
        monitor.finish(1)
        raise
    # Capture the child exit code even if evidence publication later fails.
    last_test = result["exit"]
    dirty = False
    monitor.finish(last_test)
    print(f"[A01] child_exit={last_test} remaining_s={remaining_seconds()}", flush=True)
    try:
        result.update(run_log_evidence(log))
    except OSError as e:
        result.update({"run_log_available": False, "run_log_error": str(e)})
    print("[A01] private_archive=begin", flush=True)
    try:
        result.update(archive_a01_evidence(report_base, previous_dirs))
        verify_archive_readback(result)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as e:
        result["archive_complete"] = False
        result["archive_error"] = str(e)
    print("[A01] private_archive=" + ("verified_complete" if result.get("archive_complete") and result.get("archive_readback_verified") else "incomplete"), flush=True)
    return result


def case_log_verified(log, case_id, declared_status):
    if declared_status not in ("PASS", "PASS_WITH_WARNING"):
        return False
    lines = log.read_text(encoding="utf8").splitlines()
    selected = [line for line in lines if re.fullmatch(r"\[TEST_CASE\] .+ selected=true", line)]
    required = (f"[TEST_RESULT] platform=android status={declared_status} exitCode=0",
                f"[SESSION_RESULT] platform=android status={declared_status} exitCode=0",
                "[CLEANUP] platform=android status=PASS")
    return (selected == [f"[TEST_CASE] {case_id} selected=true"]
            and all(lines.count(line) == 1 for line in required)
            and not any(line.startswith("[NOT_TESTED]") for line in lines))


def test_case(case_id):
    global last_test, dirty
    case_id = checked_case(case_id)
    if case_id == "A-01":
        return a01()
    last_test = None
    base = ROOT / "test/reports/android"
    report_prefix = case_id.lower().replace("-", "") + "-"
    previous = {p.name for p in base.glob(report_prefix + "*") if p.is_dir()}
    log = base / "run.log"
    if log.is_symlink() or (log.exists() and not log.is_file()):
        raise ValueError("Unsafe run log")
    before = log.stat() if log.exists() else None
    result = invoke(["./run", "test", "android", "--test", case_id, "--fast", "--verbose"], timeout=1500)
    last_test = result["exit"]
    dirty = False
    result["case"] = case_id
    try:
        if log.is_symlink() or not log.is_file():
            raise ValueError("Run log missing")
        after = log.stat()
        if before is not None and (before.st_ino, before.st_size, before.st_mtime_ns) == (after.st_ino, after.st_size, after.st_mtime_ns):
            raise ValueError("Stale run log")
        result.update(run_log_evidence(log))
        result.update(archive_a01_evidence(base, previous, case_id=case_id))
        verify_archive_readback(result)
        result["case_verified"] = last_test == 0 and case_log_verified(log, case_id, result.get("declared_status"))
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as e:
        result["archive_complete"] = False
        result["archive_error"] = str(e)
    return result


def adb_protocol():
    # Fixed probes; no arbitrary command supplied by the mailbox.
    cases = {
        "exit": "printf stdout; printf stderr >&2; exit 7",
        "missing": "cat /data/local/tmp/vivian-protocol-nonexistent-" + RUN + "-" + ATTEMPT,
        "empty": "cat /dev/null",
        "jsonl": "printf '%s\\n' '{\"event\":\"ready\",\"at\":1}'",
        "binary": "printf '\\000\\012\\015\\377\\101'",
        "app_missing": "run-as " + APP + " cat files/vivian-test/nonexistent-" + RUN + "-" + ATTEMPT,
    }
    results = {}
    for label, script in cases.items():
        results[label] = {}
        for mode in ("exec-out", "shell"):
            argv = ["adb", "-s", device, mode] + (["-T"] if mode == "shell" else [])
            argv += ["sh -c " + shlex.quote(script)]
            p = subprocess.run(argv, env=CHILD_ENV, capture_output=True, timeout=30)
            results[label][mode] = {"exit": p.returncode,
                "stdout_base64": base64.b64encode(p.stdout).decode(),
                "stderr_base64": base64.b64encode(p.stderr).decode(),
                "stdout_sha256": digest(p.stdout)}
    return {"exit": 0, "probes": results}


def launch_probe():
    """Read current process and complete event records; never mutate the fixture."""
    pid = adb("shell", "-T", "pidof", "-s", APP, timeout=10)
    if pid["exit"] or not pid["stdout"].strip().isdigit():
        return None
    exists = adb("shell", "-T", "run-as", APP, "ls",
                 "files/vivian-test/events.txt", timeout=10)
    if exists["exit"]:
        if "No such file or directory" in exists["stderr"] + exists["stdout"]:
            return None
        raise RuntimeError("Launch fixture inventory failed")
    raw = adb("exec-out", "run-as", APP, "cat",
              "files/vivian-test/events.txt", binary=True, timeout=10)
    # Ignore only a concurrent unfinished final write, never malformed full rows.
    complete = raw[:raw.rfind(b"\n") + 1]
    info = summarize_events(complete)
    if any(info["event_counts"].get(k) for k in ("entry_error", "evidence_error")):
        raise ValueError("Launch fixture reported an initialization or evidence error")
    return {"pid": pid["stdout"].strip(), "sha256": info["sha256"],
            "ready": info["event_counts"].get("ready", 0),
            "poll": info["event_counts"].get("poll", 0)}


def launch():
    """Require live harness progress even if Android reports Status: timeout."""
    started = adb("shell", "am", "start", "-W", "-n", APP + "/.MainActivity")
    result = {**started, "launch_command_exit": started["exit"],
              "launch_unconfirmed": True, "launch_verified": False}
    statuses = re.findall(r"(?m)^Status:\s*(\S+)\s*$", started["stdout"])
    result["launch_android_status"] = statuses[0] if len(statuses) == 1 else None
    if started["exit"] or result["launch_android_status"] not in ("ok", "timeout"):
        return result
    end = min(DEADLINE - 15, time.monotonic() + 60)
    previous = None
    while time.monotonic() + 30 < end:
        try:
            current = launch_probe()
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            result["launch_probe_error"] = str(error)
            return result
        if (current and previous and current["pid"] == previous["pid"]
                and current["ready"] == 1 and previous["ready"] == 1
                and current["poll"] > previous["poll"]
                and current["sha256"] != previous["sha256"]):
            verify_device()
            result.update(launch_unconfirmed=False, launch_verified=True,
                          launch_evidence=current)
            return result
        previous = current
        time.sleep(4)
    result["launch_probe_error"] = "No verified live harness progress within launch budget"
    return result


def execute(cmd):
    global dirty, integrity_failed, last_test_case, last_test
    op = cmd.get("op")
    if op == "shutdown":
        return {"op": op, "ok": True}
    if LINUX_REMOTE and op in ("read", "patch", "build"):
        verify_device()
    if op == "read":
        data = source(cmd).read_bytes()
        if len(data) > 48000:
            raise ValueError("source too large")
        return {"op": op, "ok": True, "sha256": digest(data), "content": data.decode(),
                **({"boot_id": boot_id, "linux_owner_sha256": linux_owner_sha256} if LINUX_REMOTE else {})}
    if op == "patch":
        p = source(cmd)
        data = p.read_bytes()
        old, new = cmd["old"], cmd["new"]
        if digest(data) != cmd["sha256"] or not old or data.decode().count(old) != 1:
            raise ValueError("source hash or unique anchor mismatch")
        updated = data.decode().replace(old, new, 1).encode()
        if len(updated) > 48000:
            raise ValueError("source too large")
        p.write_bytes(updated)
        dirty = True
        return {"op": op, "ok": True, "before": digest(data), "after": digest(updated),
                **({"boot_id": boot_id, "linux_owner_sha256": linux_owner_sha256} if LINUX_REMOTE else {})}
    if op in ("a01", "test"):
        case_id = "A-01" if op == "a01" else checked_case(cmd.get("case"))
        if os.environ.get("VIVIAN_REMOTE_MANAGED_AUDIO") == "1":
            raise ValueError("Test requires standalone mode; managed audio session owns MiniTools lock")
        last_test = None
        last_test_case = case_id
        verify_device()
        result = a01() if case_id == "A-01" else test_case(case_id)
        if case_id != "A-01":
            result["case"] = case_id
            result["test_exit"] = result["exit"]
            if not result.get("case_verified") or not result.get("archive_readback_verified") or not result.get("retained"):
                integrity_failed = True
                result["exit"] = 1
        # A passing test without its MiniTools run log is not verifiable.
        if not result.get("run_log_available", False) or not result.get("archive_complete", False):
            integrity_failed = True
            reasons = []
            if not result.get("run_log_available", False):
                reasons.append(result.get("run_log_error", f"{case_id} run log missing"))
            if not result.get("archive_complete", False):
                reasons.append(result.get("archive_error", f"{case_id} raw evidence incomplete"))
            result["evidence_error"] = "; ".join(reasons)
            result.setdefault("a01_exit" if case_id == "A-01" else "test_exit", result["exit"])
            result["exit"] = 1
        # A failing test may shut down its owned emulator during cleanup.
        # Preserve the A-01 exit code and bounded report even when the
        # subsequent ownership check cannot reach that emulator.
        try:
            verify_device()
        except Exception as e:
            integrity_failed = True
            result["postcheck_error"] = str(e)
            result.setdefault("a01_exit" if case_id == "A-01" else "test_exit", result["exit"])
            result["exit"] = 1
    elif op == "build":
        dirty = True
        result = invoke(["node", "test/build-vivian.mjs", "android", "../android/gradlew"], 900)
        if LINUX_REMOTE:
            verify_device()
    elif op == "adb_protocol":
        verify_device()
        result = adb_protocol()
        verify_device()
    elif op in {"recorder.start", "recorder.stop", "audio.status", "logcat.filtered", "fixture.wav"}:
        verify_device()
        if op in {"recorder.start", "recorder.stop"}:
            # Fixed fixture requests; never accept arbitrary shell arguments.
            name = "start" if op == "recorder.start" else "stop"
            pid = adb("shell", "-T", "pidof", "-s", APP, timeout=15)
            if pid["exit"] or not pid["stdout"].strip():
                raise RuntimeError("Vivian is not running")
            evidence = adb("shell", "-T", "run-as", APP, "cat",
                           "files/vivian-test/events.txt", timeout=15)
            if evidence["exit"] or not any(
                json.loads(line).get("event") == "ready"
                for line in evidence["stdout"].splitlines() if line.strip()
            ):
                raise RuntimeError("Vivian fixture not ready")
            result = adb("shell", "-T", "run-as", APP, "touch",
                         "files/vivian-test/" + name + ".request", timeout=15)
        elif op == "audio.status":
            result = {"exit": 0, "queries": {}}
            for label, args in (
                ("volume", ("cmd", "media_session", "volume", "--stream", "3", "--get")),
                ("audio", ("dumpsys", "audio")),
                ("flinger", ("dumpsys", "media.audio_flinger")),
                ("policy", ("dumpsys", "media.audio_policy")),
            ):
                query = adb("shell", "-T", *args, timeout=30)
                result["queries"][label] = query
                if query["exit"]:
                    result["exit"] = 1
        elif op == "logcat.filtered":
            result = adb("logcat", "-d", "-s", "VIVIAN-Capture:V",
                         "VIVIAN-Recorder:V", "VIVIAN-RecorderPlugin:V",
                         "RecorderPlugin:V", "Capacitor:V", "Capacitor/Console:V",
                         "AudioRecord:V", "AudioFlinger:V", "AudioPolicyManager:V",
                         "AndroidRuntime:E", timeout=30)
        else:
            data = adb("shell", "-T", "run-as", APP, "cat",
                       "files/vivian-test/capture.wav", binary=True, timeout=30)
            if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
                raise ValueError("Missing or invalid WAV header")
            # Return metadata plus bounded chunks, not an oversized Contents API file.
            offset = cmd.get("offset", 0)
            if type(offset) is not int or not 0 <= offset < len(data):
                raise ValueError("Invalid WAV offset")
            chunk = data[offset:offset + 240000]
            result = {"exit": 0, "size": len(data), "sha256": digest(data),
                      "offset": offset, "next_offset": offset + len(chunk),
                      "chunk_sha256": digest(chunk),
                      "chunk_base64": base64.b64encode(chunk).decode()}
        verify_device()
    elif op == "status":
        verify_device()
        result = {"exit": 0, "pid": adb("shell", "pidof", "-s", APP),
                  "uptime": adb("shell", "cat", "/proc/uptime")}
    elif op in {"launch", "activity", "logcat", "webview", "events", "events.summary", "screenshot", "deploy"}:
        verify_device()
        if op == "events.summary":
            # Distinguish startup readiness from malformed evidence. Never
            # reinterpret an existing invalid JSONL file as "not ready".
            pid = adb("shell", "-T", "pidof", "-s", APP, timeout=15)
            if pid["exit"] or not pid["stdout"].strip():
                raise RuntimeError("Vivian fixture not ready: app not running")
            exists = adb("shell", "-T", "run-as", APP, "ls",
                         "files/vivian-test/events.txt", timeout=15)
            if exists["exit"]:
                raise RuntimeError("Vivian fixture not ready: events file missing")
            # Read complete bytes; invoke() truncates ordinary stdout to last 48 KB.
            raw = adb("exec-out", "run-as", APP, "cat",
                      "files/vivian-test/events.txt", binary=True, timeout=30)
            result = {"exit": 0, **summarize_events(raw)}
        elif op == "launch":
            result = launch()
        elif op == "activity":
            result = adb("shell", "dumpsys", "activity", "activities")
        elif op == "logcat":
            result = adb("logcat", "-d", "-t", "1200")
        elif op == "webview":
            result = adb("shell", "dumpsys", "webviewupdate")
        elif op == "events":
            result = adb("shell", "-T", "run-as", APP, "cat", "files/vivian-test/events.txt")
        elif op == "screenshot":
            data = adb("exec-out", "screencap", "-p", binary=True)
            if len(data) > 480000:
                raise ValueError("screenshot exceeds mailbox limit")
            result = {"exit": 0, "png_base64": base64.b64encode(data).decode(),
                      "sha256": digest(data)}
        else:
            dirty = True
            apk = ROOT / "android/app/build/outputs/apk/debug/app-debug.apk"
            result = adb("install", "-r", str(apk), timeout=120)
            if result["exit"] == 0:
                result["grant"] = adb("shell", "pm", "grant", APP, "android.permission.RECORD_AUDIO")
                if result["grant"]["exit"]:
                    result["exit"] = result["grant"]["exit"]
    else:
        raise ValueError("unsupported command")
    if op == "test":
        result["case"] = case_id
    if LINUX_REMOTE:
        result["linux_owner_sha256"] = linux_owner_sha256
    return {"op": op, "ok": result["exit"] == 0 and not result.get("launch_unconfirmed"),
            "boot_id": boot_id, **result}



def session_verdict(last_a01_exit, changed_since_test, device_postcheck_failed):
    """Only a verified, unchanged A-01 may pass the remote session."""
    summary = {"last_a01_exit": last_a01_exit,
               "changed_since_test": changed_since_test,
               "device_postcheck_failed": device_postcheck_failed}
    status = 0 if last_a01_exit == 0 and not changed_since_test and not device_postcheck_failed else 1
    return summary, status

pending_results = {}
spool_dir = None


def persist_result(name, data):
    """Private local spool precedes network delivery; never upload public artifacts."""
    global spool_dir
    if spool_dir is None:
        spool_dir = Path(tempfile.mkdtemp(prefix="vivian-private-results-"))
    path = spool_dir / name
    raw = json.dumps(data, ensure_ascii=False).encode()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    pending_results[name] = path
    deliver_pending()


def deliver_pending():
    for name, path in list(pending_results.items()):
        publish(name, json.loads(path.read_bytes()))
        del pending_results[name]
        path.unlink()


def bootstrap_linux():
    global last_test_case, integrity_failed, last_test
    # A real case must enter the existing Core test phase before Linux can retain.
    # Never synthesize markTestsStarted or adopt an unrelated emulator.
    if os.environ.get("VIVIAN_REMOTE_MANAGED_AUDIO") == "1":
        raise ValueError("Linux remote bootstrap requires standalone mode")
    case_id = checked_case(os.environ.get("VIVIAN_REMOTE_BOOTSTRAP_CASE", "A-02"))
    if case_id == "A-01":
        raise ValueError("Bootstrap requires a case with generic evidence declaration")
    last_test = None
    last_test_case = case_id
    result = test_case(case_id)
    if (result.get("exit") != 0 or not result.get("case_verified")
            or not result.get("archive_complete") or not result.get("archive_readback_verified")
            or not result.get("retained")):
        integrity_failed = True
        result["exit"] = 1
    return result


def main():
    global phase, branch_created
    if LINUX_REMOTE and (os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Linux"):
        raise RuntimeError("Linux remote session requires Linux CI")
    private()
    base = gh(f"{API}/git/ref/heads/main")["object"]["sha"]
    gh(f"{API}/git/refs", "POST",
       {"ref": f"refs/heads/{BRANCH}", "sha": base})
    branch_created = True
    publish("started.json", {"run": RUN, "attempt": ATTEMPT, "sha": os.environ["GITHUB_SHA"]})
    try:
        phase = "prepare"
        progress()
        if LINUX_REMOTE:
            initial = bootstrap_linux()
        elif os.environ.get("VIVIAN_REMOTE_MANAGED_AUDIO") == "1":
            initial = {"exit": 0, "mode": "managed_audio", "stdout": "Preparation owned by MiniTools adapter", "stderr": ""}
        else:
            initial = invoke(["node", "--experimental-strip-types", "../scripts/android_remote_prepare.mts"],
                             timeout=1800, cwd=ROOT / "test")
        publish("prepare.json", initial)
        if initial["exit"]:
            raise RuntimeError("MiniTools preparation failed")
        verify_device()
    except Exception as e:
        report_failure(e)
        raise
    ready = {"run": RUN, "attempt": ATTEMPT, "boot_id": boot_id,
             "device": device, "initial_a01": None}
    if LINUX_REMOTE:
        ready.update(initial_test_case=last_test_case, initial_test_exit=last_test,
                     linux_owner_sha256=linux_owner_sha256)
    publish("ready.json", ready)
    phase = "idle"
    next_heartbeat = time.monotonic()
    for n in range(1, MAX_BATCH + 1):
        cmd = None
        while time.monotonic() < DEADLINE:
            cmd = command(f"command-{n}.json")
            if cmd is not None:
                break
            if time.monotonic() >= next_heartbeat:
                progress()
                next_heartbeat = time.monotonic() + HEARTBEAT
            time.sleep(10)
        if cmd is None:
            break
        commands = cmd.get("batch") if isinstance(cmd, dict) else None
        if not isinstance(commands, list) or not 1 <= len(commands) <= MAX_COMMANDS:
            publish(f"result-{n}.json", {"ok": False, "error": "invalid batch"})
            continue
        results = []
        print(f"[BATCH] start number={n} count={len(commands)}", flush=True)
        for item in commands:
            if time.monotonic() >= DEADLINE:
                break
            private()
            try:
                phase = item.get("op", "invalid") if isinstance(item, dict) else "invalid"
                live()
                started = time.monotonic()
                progress()
                result = execute(item)
            except Exception as e:
                result = {"op": item.get("op") if isinstance(item, dict) else None,
                          "ok": False, "error": str(e)}
            results.append(result)
            print(f"[COMMAND] batch={n} index={len(results)} op={safe_op(result.get('op'))} result={'PASS' if result.get('ok') else 'FAIL'}", flush=True)
            persist_result(f"result-{n}-{len(results)}.json", result)
            if result["op"] == "shutdown" or not result["ok"]:
                break
        persist_result(f"result-{n}.json", {"count": len(results), "ok":
                len(results) == len(commands) and all(r["ok"] for r in results),
                "ops": [r["op"] for r in results]})
        if results and results[-1]["op"] == "shutdown":
            break
        phase = "idle"
        next_heartbeat = time.monotonic()
    summary, status = session_verdict(last_test, dirty, integrity_failed)
    if last_test_case not in (None, "A-01"):
        summary.update(last_a01_exit=None, last_test_case=last_test_case, last_test_exit=last_test)
    persist_result("finished.json", summary)
    print(f"[SESSION] exit={status}", flush=True)
    # Independent diagnostics or a failed post-run ownership check are not A01 passes.
    return status


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        # Public Actions logs must not contain private mailbox data or diagnostics.
        report_failure(error)
        raise SystemExit(1) from None
