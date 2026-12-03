#!/usr/bin/env python3
"""Prepare diagnostics: public allowlisted milestones, private exact log readback."""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

REPO = "repos/xenixcom/mailbox"
RULES = [
    ("audio_route", r"^\+ SwitchAudioSource .*"),
    ("audio_controls", r"^\[HOST_AUDIO\] confirmed=.*"),
    ("emulator_boot", r"^\+ .*emulator.* -avd Vivian_API33 .*"),
    ("boot_poll", r"^\+ adb -s emulator-\d+ shell getprop sys.boot_completed\s*$"),
    ("android_ready", r"^\[PASS\] Android ready: emulator-\d+$"),
    ("build", r"^\+ node build-vivian\.mjs .*"),
    ("reuse", r"^\[VIVIAN_BUILD\] reuse=verified$"),
    ("install", r"^\+ adb -s emulator-\d+ install -r .*"),
    ("clear", r"^\+ adb -s emulator-\d+ shell pm clear io\.labx\.vivian\s*$"),
    ("boot_timeout", r"^\[FAIL\] Android boot timeout$"),
    ("device_discovery_failure", r"^\[FAIL\] Emulator did not connect.*"),
    ("cleanup_pass", r"^\[CLEANUP\] platform=android status=PASS$"),
    ("cleanup_fail", r"^\[CLEANUP\] platform=android status=FAIL$"),
]


def labels(line):
    return [label for label, pattern in RULES if re.fullmatch(pattern, line)]


class APIError(RuntimeError):
    def __init__(self, status):
        self.status = status
        super().__init__("private evidence API failed")


def api(endpoint, method="GET", data=None, missing=False):
    args = ["gh", "api", "--method", method, endpoint]
    if data is not None:
        args += ["--input", "-"]
    stage = "privacy" if endpoint == REPO else "ref" if "/git/" in endpoint else "content"
    for attempt in range(3):
        try:
            result = subprocess.run(args, input=json.dumps(data) if data is not None else None,
                                    text=True, capture_output=True, timeout=45)
            if result.returncode == 0:
                return json.loads(result.stdout)
            match = re.search(r"\bHTTP (\d{3})\b", result.stderr)
            status = int(match[1]) if match else None
        except (OSError, subprocess.TimeoutExpired):
            status = None
        if missing and status == 404:
            return None
        print(f"[PREPARE_ARCHIVE] stage={stage} method={method} status={status or 'transport'} attempt={attempt+1}",flush=True)
        # Writes may have succeeded despite a lost response. Reconcile before retrying.
        if method != "GET" or status not in (None, 429, 500, 502, 503, 504) or attempt == 2:
            raise APIError(status)
        time.sleep(2**attempt)


def private():
    if api(REPO).get("private") is not True:
        raise RuntimeError("private mailbox required")


def create_branch(branch):
    base = api(REPO+"/git/ref/heads/main")["object"]["sha"]
    endpoint = REPO+"/git/ref/heads/"+branch
    for attempt in range(3):
        private()
        try:
            api(REPO+"/git/refs", "POST", {"ref":"refs/heads/"+branch, "sha":base})
            return
        except APIError as error:
            if error.status not in (None, 409, 422, 429, 500, 502, 503, 504):
                raise
            private()
            existing = api(endpoint, missing=True)
            if existing is not None:
                if existing.get("object",{}).get("sha") == base:
                    return
                raise RuntimeError("archive branch conflict") from None
            if attempt == 2:
                raise
            time.sleep(2**attempt)


def archive(raw, status):
    private()
    run, attempt = os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"]
    branch = f"deployment/vivian/{run}-{attempt}"
    create_branch(branch)
    entries = []
    for i in range(0, len(raw), 480000):
        chunk = raw[i:i+480000]
        name = f"prepare-{i//480000:04d}.log"
        entries.append({"name":name,"bytes":len(chunk),"sha256":hashlib.sha256(chunk).hexdigest()})
        put(branch,name,chunk)
    manifest = {"exit":status,"bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest(),"chunks":entries}
    put(branch,"manifest.json",json.dumps(manifest).encode())
    print("[PREPARE_ARCHIVE] complete=true chunks="+str(len(entries)),flush=True)


def put(branch,name,raw):
    endpoint = REPO+"/contents/.deployment-evidence/"+name
    read_endpoint = endpoint+"?ref="+branch
    payload = {"branch":branch,"message":"Vivian deployment evidence "+name,
               "content":base64.b64encode(raw).decode()}
    for attempt in range(3):
        private()
        try:
            api(endpoint,"PUT",payload)
        except APIError as error:
            if error.status not in (None, 409, 422, 429, 500, 502, 503, 504):
                raise
            private()
            read = api(read_endpoint,missing=True)
            if read is None:
                if attempt == 2:
                    raise
                time.sleep(2**attempt)
                continue
        else:
            private()
            read = api(read_endpoint)
        if read.get("encoding") != "base64" or base64.b64decode(read["content"]) != raw:
            raise RuntimeError("evidence readback mismatch")
        return


def main():
    if len(sys.argv)==2 and sys.argv[1]=="archive":
        path = Path(os.environ["RUNNER_TEMP"])/"deployment-prepare.log"
        status_path = Path(os.environ["RUNNER_TEMP"])/"deployment-prepare.exit"
        status = int(status_path.read_text())
        if not path.is_file():
            print("[PREPARE_ARCHIVE] missing=true",flush=True)
            return 1
        raw = path.read_bytes()
        if len(raw)>16*1024*1024:
            print("[PREPARE_ARCHIVE] size_limit=true",flush=True)
            return 1
        archive(raw,status)
        return 0
    path = Path(os.environ["RUNNER_TEMP"])/"deployment-prepare.log"
    start=time.monotonic()
    seen=set()
    with path.open("w",encoding="utf-8") as log:
        p=subprocess.Popen(["node","--experimental-strip-types","../scripts/android_remote_prepare.mts"],
                           cwd="test",stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                           text=True,errors="replace",bufsize=1)
        for line in p.stdout:
            log.write(line)
            for label in labels(line.rstrip("\r\n")):
                if label not in seen:
                    seen.add(label)
                    print(f"[PREPARE] milestone={label} elapsed_s={time.monotonic()-start:.2f}",flush=True)
        status=p.wait()
    (Path(os.environ["RUNNER_TEMP"])/"deployment-prepare.exit").write_text(str(status))
    print(f"[PREPARE] exit={status} elapsed_s={time.monotonic()-start:.2f}",flush=True)
    return status if status>=0 else 128-status


if __name__=="__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print("[PREPARE] failure_type="+type(e).__name__,flush=True)
        sys.exit(1)
