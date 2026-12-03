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

ROOT = Path(__file__).resolve().parents[1]
REPO = os.environ["GITHUB_REPOSITORY"]
RUN = os.environ["GITHUB_RUN_ID"]
ATTEMPT = os.environ["GITHUB_RUN_ATTEMPT"]
MAILBOX = "xenixcom/mailbox"
BRANCH = f"remote-session/vivian/{RUN}-{ATTEMPT}"
API = f"repos/{MAILBOX}"
APP = "io.labx.vivian"
AVD = "Vivian_API33"
DEADLINE = time.monotonic() + 90 * 60
MAX_BATCH = 100
HEARTBEAT = 60
heartbeat_seq = 0
phase = "initializing"
MAX_COMMANDS = 8
CHILD_ENV = {k: v for k, v in os.environ.items()
             if k not in ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN")}
last_test = None
dirty = False
device = None
boot_id = None


def gh(endpoint, method="GET", body=None, missing=False):
    args = ["gh", "api", "--method", method, endpoint]
    if body is not None:
        args += ["--input", "-"]
    p = subprocess.run(args, input=json.dumps(body) if body is not None else None,
                       capture_output=True, text=True, timeout=30)
    if p.returncode:
        if missing and "HTTP 404" in p.stderr:
            return None
        raise RuntimeError(f"Private mailbox API {method} failed")
    return json.loads(p.stdout)


def private():
    if gh(API).get("private") is not True:
        raise RuntimeError("Remote session requires a private mailbox")


def publish(name, data):
    private()
    payload = base64.b64encode(json.dumps(data, ensure_ascii=False).encode()).decode()
    gh(f"{API}/contents/.remote-session/{name}", "PUT",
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


def progress():
    global heartbeat_seq
    heartbeat_seq += 1
    log = ROOT / "test/reports/android/run.log"
    tail = ""
    if phase in ("prepare", "a01") and log.is_file():
        with log.open("rb") as f:
            f.seek(max(0, log.stat().st_size - 12000))
            tail = f.read(12000).decode(errors="replace")
    publish(f"heartbeat-{heartbeat_seq:04d}.json", {
        "phase": phase, "at": time.time(), "device": device,
        "boot_id": boot_id, "remaining_seconds": max(0, int(DEADLINE-time.monotonic())),
        "log_tail": tail})
    print("Remote session heartbeat", flush=True)


def invoke(args, timeout=60, cwd=ROOT, binary=False):
    # No shell expansion; mailbox credential is not passed to child commands.
    remaining = int(DEADLINE - time.monotonic())
    if remaining <= 0:
        raise RuntimeError("Session time exhausted")
    p = subprocess.Popen(args, cwd=cwd, env=CHILD_ENV, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE)
    end = time.monotonic() + min(timeout, remaining)
    try:
        while True:
            left = end - time.monotonic()
            if left <= 0:
                raise subprocess.TimeoutExpired(args, timeout)
            try:
                out, err = p.communicate(timeout=min(HEARTBEAT, left))
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() >= end:
                    raise
                progress()
    except Exception:
        p.terminate()
        try:
            p.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            p.kill()
            p.communicate()
        raise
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
    global device, boot_id
    registry = ROOT / "test/.minitools-devices.json"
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
    boot_id = token


def digest(data):
    return hashlib.sha256(data).hexdigest()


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


def a01():
    global last_test, dirty
    last_test = None
    result = invoke(["./run", "test", "android", "--test", "A-01", "--fast", "--verbose"],
                    timeout=1500)
    log = ROOT / "test/reports/android/run.log"
    content = log.read_text(errors="replace") if log.exists() else ""
    result["run_log_tail"] = content[-48000:]
    result["retained"] = "[FAST] retained android " in content
    last_test = result["exit"]
    dirty = False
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


def execute(cmd):
    global dirty
    op = cmd.get("op")
    if op == "shutdown":
        return {"op": op, "ok": True}
    if op == "read":
        data = source(cmd).read_bytes()
        if len(data) > 48000:
            raise ValueError("source too large")
        return {"op": op, "ok": True, "sha256": digest(data), "content": data.decode()}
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
        return {"op": op, "ok": True, "before": digest(data), "after": digest(updated)}
    if op == "a01":
        verify_device()
        result = a01()
        verify_device()
    elif op == "build":
        dirty = True
        result = invoke(["node", "test/build-vivian.mjs", "android", "../android/gradlew"], 900)
    elif op == "adb_protocol":
        verify_device()
        result = adb_protocol()
        verify_device()
    elif op == "status":
        verify_device()
        result = {"exit": 0, "pid": adb("shell", "pidof", "-s", APP),
                  "uptime": adb("shell", "cat", "/proc/uptime")}
    elif op in {"launch", "activity", "logcat", "webview", "events", "screenshot", "deploy"}:
        verify_device()
        if op == "launch":
            result = adb("shell", "am", "start", "-W", "-n", APP + "/.MainActivity")
            if "Status: ok" not in result["stdout"]:
                result["launch_unconfirmed"] = True
        elif op == "activity":
            result = adb("shell", "dumpsys", "activity", "activities")
        elif op == "logcat":
            result = adb("logcat", "-d", "-t", "1200")
        elif op == "webview":
            result = adb("shell", "dumpsys", "webviewupdate")
        elif op == "events":
            result = adb("exec-out", "run-as", APP, "cat", "files/vivian-test/events.txt")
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
    return {"op": op, "ok": result["exit"] == 0 and not result.get("launch_unconfirmed"),
            "boot_id": boot_id, **result}


def main():
    global phase
    private()
    base = gh(f"{API}/git/ref/heads/main")["object"]["sha"]
    gh(f"{API}/git/refs", "POST",
       {"ref": f"refs/heads/{BRANCH}", "sha": base})
    publish("started.json", {"run": RUN, "attempt": ATTEMPT, "sha": os.environ["GITHUB_SHA"]})
    try:
        phase = "prepare"
        progress()
        initial = invoke(["node", "--experimental-strip-types", "../scripts/android_remote_prepare.mts"],
                         timeout=1800, cwd=ROOT / "test")
        publish("prepare.json", initial)
        if initial["exit"]:
            raise RuntimeError("MiniTools preparation failed")
        verify_device()
    except Exception as e:
        publish("failed.json", {"error": str(e), "last_a01_exit": last_test})
        raise
    publish("ready.json", {"run": RUN, "attempt": ATTEMPT, "boot_id": boot_id,
                           "device": device, "initial_a01": None})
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
        for item in commands:
            if time.monotonic() >= DEADLINE:
                break
            private()
            try:
                phase = item.get("op", "invalid") if isinstance(item, dict) else "invalid"
                progress()
                result = execute(item)
            except Exception as e:
                result = {"op": item.get("op") if isinstance(item, dict) else None,
                          "ok": False, "error": str(e)}
            results.append(result)
            if result["op"] == "shutdown" or not result["ok"]:
                break
        # Split each result into its own file so the Contents API can return it.
        for i, result in enumerate(results, 1):
            publish(f"result-{n}-{i}.json", result)
        publish(f"result-{n}.json", {"count": len(results), "ok":
                len(results) == len(commands) and all(r["ok"] for r in results),
                "ops": [r["op"] for r in results]})
        if results and results[-1]["op"] == "shutdown":
            break
        phase = "idle"
        next_heartbeat = time.monotonic()
    publish("finished.json", {"last_a01_exit": last_test, "changed_since_test": dirty})
    return 0 if last_test == 0 and not dirty else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        # Public Actions logs must not contain private mailbox data or diagnostics.
        print("Remote session failed; inspect private mailbox if available.", flush=True)
        raise SystemExit(1) from None
