#!/usr/bin/env python3
"""Hosted macOS experiment only: two real .app replacements, fail-closed evidence."""
import hashlib
import json
import os
import plistlib
import re
import subprocess
import sys
import time
from pathlib import Path
from android_deployment_verdict import REVISIONS, marker, fresh_progress

APP = "io.labx.vivian"
ROOT = Path(__file__).resolve().parents[1]
BUNDLE = ROOT / "ios/build/Build/Products/Debug-iphonesimulator/App.app"
FIXTURE = ROOT / "test/app/deployment-entry.ts"
UUID = re.compile(r"[0-9a-fA-F-]{36}")
LOG = Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "ios-deployment.log"

def command(args, timeout=60, required=True):
    start = time.monotonic()
    result = subprocess.run(args, cwd=ROOT, capture_output=True, timeout=timeout)
    with LOG.open("ab") as log:
        log.write(("\nCOMMAND "+repr(args)+"\n").encode())
        log.write(result.stdout + b"\n" + result.stderr)
    if required and result.returncode:
        raise RuntimeError("command failed: "+args[0]+" "+args[1]+" exit="+str(result.returncode))
    return result, round(time.monotonic()-start,3)

def sim(*args, timeout=60, required=True):
    return command(["xcrun","simctl",*args],timeout,required)[0]

def output(r):
    return r.stdout.decode().strip()

def devices():
    return [d for entries in json.loads(output(sim("list","devices","-j")))["devices"].values() for d in entries]

def owned():
    records = json.loads((ROOT/"test/.minitools-devices.json").read_text())
    matches = [r for r in records if r.get("platform")=="ios"]
    if len(matches)!=1:
        raise ValueError("expected one iOS ownership record")
    r=matches[0]
    if not UUID.fullmatch(r["id"]) or not UUID.fullmatch(r["token"]):
        raise ValueError("invalid ownership record")
    if r["id"]!=os.environ["VIVIAN_IOS_UDID"] or r["name"]!=os.environ["MINITOOLS_IOS"]:
        raise ValueError("unexpected simulator")
    verify(r)
    return r

def verify(r):
    matches=[d for d in devices() if d["udid"]==r["id"]]
    if len(matches)!=1 or matches[0]["state"]!="Booted" or matches[0]["name"]!=r["name"]:
        raise ValueError("simulator is not the owned boot")
    if output(sim("spawn",r["id"],"launchctl","getenv","MINITOOLS_OWNER"))!=r["token"]:
        raise ValueError("boot ownership mismatch")

def web_hash(bundle, revision):
    with (bundle/"Info.plist").open("rb") as f:
        if plistlib.load(f).get("CFBundleIdentifier")!=APP:
            raise ValueError("wrong bundle id")
    public=bundle/"public"
    files=sorted(p for p in public.rglob("*") if p.is_file())
    if not files or any(p.is_symlink() for p in public.rglob("*")):
        raise ValueError("invalid web bundle")
    digest=hashlib.sha256()
    scripts=[]
    for p in files:
        raw=p.read_bytes()
        name=p.relative_to(public).as_posix().encode()
        digest.update(len(name).to_bytes(8,"big")+name+len(raw).to_bytes(8,"big")+raw)
        if p.suffix==".js":
            scripts.append(raw)
    if not any(revision.encode() in s for s in scripts):
        raise ValueError("missing revision")
    if any(b"VIVIAN_A01_HARNESS_DIAG" in s or any(other!=revision and other.encode() in s for other in REVISIONS) for s in scripts):
        raise ValueError("unexpected fixture")
    return digest.hexdigest()

def container(r, kind):
    p=Path(output(sim("get_app_container",r["id"],APP,kind)))
    if not p.is_absolute() or not p.is_dir() or p.is_symlink():
        raise ValueError("invalid app container")
    # simctl returns simulator paths rooted in the selected device.
    if r["id"].lower() not in [part.lower() for part in p.parts]:
        raise ValueError("container outside selected simulator")
    return p

def stop(r):
    result=sim("terminate",r["id"],APP,required=False)
    if result.returncode and not re.search(r"not running|no such process|found nothing to terminate",result.stderr.decode(errors="replace"),re.I):
        raise RuntimeError("terminate failed")

def parse_pid(raw):
    # Observed iOS label: UIKitApplication:io.labx.vivian[2812][rb-legacy].
    # Keep exact bundle boundary and reject multiple live matches.
    pids=[]
    for line in raw.splitlines():
        fields=line.split()
        if len(fields)==3 and re.fullmatch(r"UIKitApplication:"+re.escape(APP)+r"(?:\[[^\[\]]+\])*",fields[2]) and fields[0].isdigit() and int(fields[0])>0:
            pids.append(int(fields[0]))
    return pids[0] if len(pids)==1 else None

def process_pid(r):
    return parse_pid(output(sim("spawn",r["id"],"launchctl","list")))

def run_revision(r, revision, prior=None):
    verify(r)
    times={}
    for stage,args in [
        ("typescript",["npx","--no-install","tsc","-p","test/tsconfig.app.json"]),
        ("vite",["npm","run","build","--","--mode","deployment-test"]),
        ("capacitor",["npx","--no-install","cap","sync","ios"]),
        ("xcode",["xcodebuild","-project","ios/App/App.xcodeproj","-scheme","App","-configuration","Debug","-sdk","iphonesimulator","-derivedDataPath","ios/build","CODE_SIGNING_ALLOWED=NO","build"])]:
        _,times[stage]=command(args,900)
        print("[IOS_DEPLOY] "+json.dumps({"revision":revision,"stage":stage,"seconds":times[stage],"status":"PASS"}),flush=True)
    verify(r)
    expected=web_hash(BUNDLE,revision)
    stop(r)
    # Install over the existing app; no uninstall/erase/reset.
    _,install_seconds=command(["xcrun","simctl","install",r["id"],str(BUNDLE)],120)
    verify(r)
    installed=web_hash(container(r,"app"),revision)
    if installed!=expected:
        raise ValueError("installed web bundle mismatch")
    print("[IOS_DEPLOY] "+json.dumps({"revision":revision,"stage":"installed_hash","status":"verified","install_seconds":install_seconds}),flush=True)
    data=container(r,"data")
    docs=data/"Documents"
    if docs.is_symlink():
        raise ValueError("symlink Documents")
    docs.mkdir(exist_ok=True)
    # Prove ordinary application data survives replacement independently of runtime marker.
    sentinel=docs/"vivian-deployment-retention.txt"
    if sentinel.is_symlink():
        raise ValueError("symlink sentinel")
    if prior is None:
        sentinel.write_text(r["token"])
    elif sentinel.read_text()!=r["token"]:
        raise ValueError("app data not preserved")
    evidence=docs/"vivian-deployment"/"evidence.json"
    if evidence.parent.is_symlink() or evidence.is_symlink():
        raise ValueError("symlink evidence")
    evidence.unlink(missing_ok=True)
    launch,launch_seconds=command(["xcrun","simctl","launch",r["id"],APP],120)
    match=re.fullmatch(re.escape(APP)+r":\s*(\d+)",output(launch))
    if not match:
        raise ValueError("launch PID missing")
    pid=int(match[1])
    deadline=time.monotonic()+90
    first=None
    first_seconds=None
    launched=time.monotonic()
    observations={"missing":0,"invalid":0,"pid_mismatch":0,"valid":0}
    print("[IOS_DEPLOY] "+json.dumps({"revision":revision,"stage":"launch","pid":pid,"seconds":launch_seconds}),flush=True)
    while time.monotonic()<deadline:
        verify(r)
        before=process_pid(r)
        try:
            if evidence.is_symlink() or evidence.parent.is_symlink():
                raise RuntimeError("symlink evidence")
            sample=marker(evidence.read_bytes(),revision)
        except OSError:
            observations["missing"]+=1
            time.sleep(2)
            continue
        except ValueError:
            observations["invalid"]+=1
            time.sleep(2)
            continue
        after=process_pid(r)
        if before==pid==after:
            observations["valid"]+=1
            if first is None:
                first=sample
                first_seconds=round(time.monotonic()-launched,3)
            elif fresh_progress(first,sample,prior and prior["nonce"]):
                verify(r)
                result={"revision":revision,"udid":r["id"],"boot_owner":r["token"],"pid":pid,"web_sha256":expected,"installed_web_sha256":installed,"nonce":sample["nonce"],"sequence":sample["sequence"],"build_seconds":times,"install_seconds":install_seconds,"launch_seconds":launch_seconds,"first_marker_seconds":first_seconds,"fresh_marker":True,"ownership_verified":True,"data_retained":prior is not None}
                print("[IOS_DEPLOY] "+json.dumps(result),flush=True)
                return result
        else:
            observations["pid_mismatch"]+=1
        time.sleep(2)
    print("[IOS_DEPLOY] "+json.dumps({"revision":revision,"stage":"marker","observations":observations}),flush=True)
    raise RuntimeError("fresh PID-correlated marker not confirmed")

def verdict(a,b):
    return (a["revision"],b["revision"])==REVISIONS and all(
        r["fresh_marker"] and r["ownership_verified"] and r["web_sha256"]==r["installed_web_sha256"] for r in (a,b)
    ) and a["udid"]==b["udid"] and a["boot_owner"]==b["boot_owner"] and a["web_sha256"]!=b["web_sha256"] and a["nonce"]!=b["nonce"] and b["data_retained"] is True

def deploy():
    r=owned()
    original=FIXTURE.read_text()
    anchor="const revision = '"+REVISIONS[0]+"';"
    if original.count(anchor)!=1:
        raise ValueError("fixture anchor mismatch")
    try:
        a=run_revision(r,REVISIONS[0])
        FIXTURE.write_text(original.replace(anchor,"const revision = '"+REVISIONS[1]+"';"))
        b=run_revision(r,REVISIONS[1],a)
        if not verdict(a,b):
            raise ValueError("deployment verdict failed")
        print("[IOS_DEPLOY] completed=2 deployment_acceptance=PASS evidence_integrity=PASS",flush=True)
    finally:
        FIXTURE.write_text(original)

def cleanup():
    uid=os.environ["VIVIAN_IOS_UDID"]
    matches=[d for d in devices() if d["udid"]==uid]
    if len(matches)==1 and matches[0]["state"]=="Shutdown":
        print("[IOS_CLEANUP] confirmed Shutdown",flush=True)
        return
    r=owned()
    sim("shutdown",r["id"],timeout=60,required=False)
    deadline=time.monotonic()+120
    while time.monotonic()<deadline:
        matches=[d for d in devices() if d["udid"]==uid]
        if len(matches)==1 and matches[0]["state"]=="Shutdown":
            print("[IOS_CLEANUP] confirmed Shutdown",flush=True)
            return
        time.sleep(2)
    raise RuntimeError("shutdown not confirmed")

if __name__=="__main__":
    try:
        {"deploy":deploy,"cleanup":cleanup}[sys.argv[1]]()
    except Exception as e:
        # Full details private only.
        with LOG.open("a") as log:
            log.write("\nFAIL "+repr(e)+"\n")
        print("[IOS_EXPERIMENT] failure_type="+type(e).__name__,flush=True)
        sys.exit(1)
