#!/usr/bin/env python3
"""Android-only shutdown. Never target a guest without matching registry and boot ID."""
import json
import re
import socket
import subprocess
import time
from pathlib import Path

REGISTRY=Path("test/.minitools-devices.json")


def adb(*args, timeout=20):
    return subprocess.run(["adb",*args],capture_output=True,text=True,timeout=timeout)


def inventory():
    p=adb("devices")
    if p.returncode:
        raise RuntimeError("Android inventory failed")
    return dict(re.findall(r"(?m)^(emulator-\d+)\s+(\S+)",p.stdout))


def console_closed(serial):
    try:
        with socket.create_connection(("127.0.0.1",int(serial.split("-")[1])),timeout=1):
            return False
    except ConnectionRefusedError:
        return True
    except OSError:
        return False


def main():
    rows=json.loads(REGISTRY.read_text()) if REGISTRY.is_file() else []
    targets=[r for r in rows if r.get("platform")=="android" and r.get("name")=="Vivian_API33"]
    live=inventory()
    if not targets:
        if live:
            raise RuntimeError("No ownership evidence; refusing shutdown")
        print("[ANDROID_CLEANUP] no_guest=true",flush=True)
        return 0
    if len(targets)!=1:
        raise RuntimeError("Ambiguous ownership")
    r=targets[0]
    serial=r["id"]
    if not re.fullmatch(r"emulator-\d+",serial):
        raise RuntimeError("Invalid serial")
    if serial in live:
        boot=adb("-s",serial,"shell","cat","/proc/sys/kernel/random/boot_id")
        name=adb("-s",serial,"emu","avd","name")
        if (boot.returncode or name.returncode or not r.get("token")
                or boot.stdout.strip()!=r["token"] or not name.stdout.splitlines()
                or name.stdout.splitlines()[0].strip()!="Vivian_API33"):
            raise RuntimeError("Ownership mismatch; refusing shutdown")
        try:
            result=adb("-s",serial,"shell","reboot","-p",timeout=30)
            print("[ANDROID_CLEANUP] command_exit="+str(result.returncode),flush=True)
        except subprocess.TimeoutExpired:
            print("[ANDROID_CLEANUP] command_timeout=true",flush=True)
    deadline=time.monotonic()+180
    while time.monotonic()<deadline:
        if serial not in inventory() and console_closed(serial):
            print("[SHUTDOWN] confirmed "+serial,flush=True)
            return 0
        time.sleep(2)
    raise RuntimeError("Physical shutdown not confirmed")


if __name__=="__main__":
    try:
        raise SystemExit(main())
    except Exception as e:
        print("[ANDROID_CLEANUP] FAIL "+type(e).__name__+": "+str(e)[:160],flush=True)
        raise SystemExit(1)
