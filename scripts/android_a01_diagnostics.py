#!/usr/bin/env python3
"""Test-only APK proof and bounded private Android launch diagnostics."""
import hashlib
import re
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from html.parser import HTMLParser

MARKER = b"VIVIAN_A01_HARNESS_DIAG"
MAX_PRIVATE = 512 * 1024
SERIAL = re.compile(rb"^\+ adb -s (emulator-[0-9]+) shell am start -W -n io\.labx\.vivian/\.MainActivity\s*$", re.M)


class Scripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.sources = []

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            data = dict(attrs)
            if data.get("type") == "module" and data.get("src"):
                self.sources.append(data["src"])


def verify_apk(path):
    with zipfile.ZipFile(path) as apk:
        prefix = "assets/public/"
        parser = Scripts()
        parser.feed(apk.read(prefix + "index.html").decode("utf-8"))
        names = set(apk.namelist())
        entries = [prefix + src.lstrip("./") for src in parser.sources
                   if not src.startswith(("http:", "https:", "//"))]
        if not entries or not all(name in names for name in entries):
            raise ValueError("APK module entry missing")
        # Vite may factor shared modules into chunks. This proves presence, not execution.
        if not any(MARKER in apk.read(name) for name in names
                   if name.startswith(prefix) and name.endswith(".js")):
            raise ValueError("APK test harness marker missing")
    with Path(path).open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return digest


def find_serial(data):
    matches = SERIAL.findall(data)
    return matches[-1].decode("ascii") if matches and len(set(matches)) == 1 else None


def snapshot(serial, commands, limit=MAX_PRIVATE, env=None):
    if not re.fullmatch(r"emulator-[0-9]+", serial):
        return b""
    result = bytearray()
    for name, args in commands:
        try:
            proc = subprocess.run(["adb", "-s", serial, *args], stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, timeout=5, check=False, env=env)
            source = proc.stdout
            selection = "tail" if name == "recent_logcat" else "head"
            remaining = max(0, limit - len(result))
            size = min(len(source), 128 * 1024, remaining)
            while True:
                header = (f"\n[PRIVATE_DIAG] {name} exit={proc.returncode} "
                          f"source_bytes={len(source)} stored_bytes={size} "
                          f"selection={selection} truncated={str(size < len(source)).lower()}\n").encode()
                if len(header) + size <= remaining:
                    break
                if size == 0:
                    header = b""
                    break
                size = max(0, min(size - 1, remaining - len(header)))
            if not header:
                break
            raw = (source[-size:] if selection == "tail" else source[:size]) if size else b""
        except (OSError, subprocess.TimeoutExpired):
            header, raw = f"\n[PRIVATE_DIAG] {name} unavailable\n".encode(), b""
            if len(header) > max(0, limit - len(result)):
                break
        result.extend(header + raw)
        if len(result) >= limit:
            break
    return bytes(result)


def owned_snapshot(serial, boot_id, commands, limit=MAX_PRIVATE, env=None):
    """Read only a verified boot; never sample a recycled emulator serial."""
    if not re.fullmatch(r"emulator-[0-9]+", serial or "") or not boot_id:
        return b""
    try:
        probe = subprocess.run(["adb", "-s", serial, "shell", "cat",
                                "/proc/sys/kernel/random/boot_id"],
                               capture_output=True, timeout=5, check=False, env=env)
        if probe.returncode or probe.stdout.decode(errors="replace").strip() != boot_id:
            return b"[PRIVATE_DIAG] ownership mismatch; skipped\n"
    except (OSError, subprocess.TimeoutExpired):
        return b"[PRIVATE_DIAG] ownership unavailable; skipped\n"
    return snapshot(serial, commands, limit, env=env)


def run_case(output, log):
    output, log = Path(output), Path(log)
    diagnostics = bytearray()
    serial = None
    sampled = False
    with output.open("wb") as stream:
        child = subprocess.Popen(["./run", "test", "android", "--test", "A-01", "--fast"],
                                 stdout=stream, stderr=subprocess.STDOUT)
        while child.poll() is None:
            try:
                data = log.read_bytes() if log.is_file() else b""
                serial = find_serial(data)
                if serial and not sampled and b"checkpoint=app_pid_verified" in data:
                    sampled = True
                    diagnostics.extend(snapshot(serial, [
                        ("live_activity", ["shell", "dumpsys", "activity", "activities"]),
                        ("live_window", ["shell", "dumpsys", "window", "windows"]),
                    ], MAX_PRIVATE // 2))
            except OSError:
                pass
            time.sleep(1)
        rc = child.wait()
    if log.is_file():
        serial = find_serial(log.read_bytes())
        if serial:
            diagnostics.extend(snapshot(serial, [
                ("webview_provider", ["shell", "dumpsys", "webviewupdate"]),
                ("recent_logcat", ["logcat", "-d", "-t", "1500", "-v", "threadtime"]),
            ], MAX_PRIVATE - len(diagnostics)))
        # Original test log and exit status remain intact. No raw diagnostics on stdout.
        with log.open("ab") as file:
            file.write(b"\n[PRIVATE_DIAG] launch diagnostics (best effort)\n")
            file.write(f"[PRIVATE_DIAG] live_sample_attempted={sampled}\n".encode())
            file.write(diagnostics[:MAX_PRIVATE])
            file.write(b"\n[PRIVATE_DIAG] end\n")
    return rc if rc >= 0 else 128 - rc


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "verify-apk":
        try:
            print("[A01_APK] harness_present=true sha256=" + verify_apk(sys.argv[2]))
            return 0
        except Exception:
            print("[A01_APK] harness_present=false")
            return 1
    if len(sys.argv) == 4 and sys.argv[1] == "run":
        return run_case(sys.argv[2], sys.argv[3])
    return 2


if __name__ == "__main__":
    sys.exit(main())
