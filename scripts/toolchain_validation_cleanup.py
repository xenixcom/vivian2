#!/usr/bin/env python3
"""Disposable runner read-only resource checks, separate from MiniTest verdict."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def require(ok):
    if not ok:
        raise ValueError("resource verification failed")


def query(*args):
    return subprocess.run(args, cwd=ROOT, capture_output=True, check=True,
                          timeout=30, text=True).stdout.strip()


def snapshot(host, target, run=query):
    require(host in ("linux", "darwin"))
    require(target == "android" or (host == "darwin" and target == "ios"))
    if target == "android":
        lines = run("adb", "devices").splitlines()
        require(lines and lines[0].strip() == "List of devices attached")
        # A dedicated CI runner must not have any preexisting Android device.
        require(not any(line.strip() for line in lines[1:]))
    else:
        groups = json.loads(run("xcrun", "simctl", "list", "devices", "-j"))["devices"]
        require(isinstance(groups, dict) and bool(groups))
        devices = [d for rows in groups.values() for d in rows]
        require(bool(devices) and all(d["state"] == "Shutdown" for d in devices))
    registry = ROOT / "test/.minitools-devices.json"
    require(not registry.is_symlink() and
            (not registry.exists() or json.loads(registry.read_text()) == []))
    if host == "linux":
        identity = json.loads(run("node", "--input-type=module", "-e",
            "import {serverIdentity} from './test/core/experimental/linux-live-audio-identity.mjs'; console.log(JSON.stringify(serverIdentity()));"))
        modules = run("pactl", "list", "short", "modules")
        require(not re.search(r"sink_name=vivian_[a-f0-9]{32}_(?:in|out)\b", modules))
        return {"server": identity, "routes": [run("pactl", "get-default-" + k)
                                                for k in ("source", "sink")]}
    return {"routes": [run("SwitchAudioSource", "-c", "-t", k) for k in ("input", "output")]}


def main():
    try:
        action, target = sys.argv[1:]
        require(os.environ.get("GITHUB_ACTIONS") == "true")
        host = sys.platform
        state = Path(os.environ["RUNNER_TEMP"]) / "vivian-validation-baseline.json"
        current = snapshot(host, target)
        require(all(current["routes"]))
        if action == "baseline":
            with state.open("x") as out:
                json.dump(current, out)
            print("VALIDATION_BASELINE PASS")
        elif action == "verify":
            require(not state.is_symlink() and json.loads(state.read_text()) == current)
            print("VALIDATION_RESOURCES PASS")
        else:
            return 1
        return 0
    except Exception:
        print("VALIDATION_RESOURCES FAIL")
        return 1


if __name__ == "__main__":
    sys.exit(main())
