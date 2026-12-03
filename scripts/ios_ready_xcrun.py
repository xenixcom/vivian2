#!/usr/bin/env python3
"""Experiment-only xcrun adapter; read-only service gate after bootstatus."""
import os
import subprocess
import sys
import time

REAL = "/usr/bin/xcrun"

def is_target(args, uid):
    return bool(uid) and args == ["simctl", "bootstatus", uid, "-b"]

def probe(uid, timeout):
    try:
        r = subprocess.run([REAL,"simctl","spawn",uid,"launchctl","list"],
                           capture_output=True,timeout=timeout)
        rows=r.stdout.splitlines()
        return r.returncode==0 and any(row.split()[:3]==[b"PID",b"Status",b"Label"] for row in rows) and len(rows)>1
    except subprocess.TimeoutExpired:
        return False

def main():
    args=sys.argv[1:]
    uid=os.environ.get("VIVIAN_IOS_UDID")
    if not is_target(args,uid):
        os.execv(REAL,[REAL,*args])
    r=subprocess.run([REAL,*args],timeout=240)
    if r.returncode:
        return r.returncode
    start=time.monotonic()
    deadline=start+150
    consecutive=0
    attempts=0
    while time.monotonic()<deadline:
        remaining=deadline-time.monotonic()
        if remaining<1:
            break
        attempts+=1
        t=time.monotonic()
        ok=probe(uid,min(20,remaining))
        consecutive=consecutive+1 if ok else 0
        print(f"[IOS_SERVICE_READY] attempt={attempts} ok={ok} seconds={time.monotonic()-t:.2f} consecutive={consecutive}",flush=True)
        if consecutive>=2:
            print(f"[IOS_SERVICE_READY] confirmed elapsed={time.monotonic()-start:.2f}",flush=True)
            return 0
        time.sleep(min(3,max(0,deadline-time.monotonic())))
    print("[IOS_SERVICE_READY] not confirmed",flush=True)
    return 1

if __name__=="__main__":
    try:
        sys.exit(main())
    except subprocess.TimeoutExpired:
        print("[IOS_SERVICE_READY] bootstatus timeout",flush=True)
        sys.exit(1)
