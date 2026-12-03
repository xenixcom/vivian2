"""Experiment-only passive, bounded PulseAudio signal observation.
No recording clients, routing writes, guest commands or raw properties emitted.
"""
import argparse
import json
import pathlib
import re
import signal
import subprocess
import threading
import time

stop = threading.Event()
def end(*_):
    stop.set()
signal.signal(signal.SIGTERM, end)
signal.signal(signal.SIGINT, end)
start = time.monotonic()
lock = threading.Lock()
def emit(kind, data):
    with lock:
        print("SIGNAL_OBSERVATION", json.dumps(dict(t_ms=round((time.monotonic()-start)*1000), utc_ms=time.time_ns()//1000000, kind=kind, data=data), separators=(",",":")), flush=True)
def call(*args):
    return subprocess.check_output(["pactl",*args],stderr=subprocess.DEVNULL,timeout=3).decode()
def inv(kind):
    v=json.loads(call("--format=json","list",kind))
    if not isinstance(v,list): raise ValueError("inventory")
    return v
def route(n):
    if n=="echo_in" or n=="echo_in.monitor" or (n.startswith("vivian_") and (n.endswith("_in") or n.endswith("_in.monitor"))): return "input"
    if n=="echo_out" or n=="echo_out.monitor" or (n.startswith("vivian_") and (n.endswith("_out") or n.endswith("_out.monitor"))): return "output"
    return "other"
def actor(p):
    b=str(p.get("application.process.binary","")).lower()
    if "qemu" in b or "emulator" in b:return "emulator"
    if b in ("paplay","parec","pacat","pactl"):return b
    return "other"
def snapshot():
    sources=inv("sources");sinks=inv("sinks");clients=inv("clients")
    def devices(xs):
        return [dict(index=x.get("index"),route=route(x.get("name","")),state=x.get("state"),mute=x.get("mute"),spec=x.get("sample_specification"),module=x.get("owner_module")) for x in xs]
    def streams(kind,key,ds):
        by={x["index"]:x["name"] for x in ds}
        return [dict(index=x.get("index"),client=x.get("client"),actor=actor(x.get("properties",{})),device=x.get(key),route=route(by.get(x.get(key),"")),corked=x.get("corked"),mute=x.get("mute"),spec=x.get("sample_specification"),buffer_usec=x.get("buffer_usec"),latency_usec=x.get("source_usec",x.get("sink_usec"))) for x in inv(kind)]
    return dict(default_source=route(call("get-default-source").strip()),default_sink=route(call("get-default-sink").strip()),sources=devices(sources),sinks=devices(sinks),clients=[dict(index=x.get("index"),actor=actor(x.get("properties",{}))) for x in clients if actor(x.get("properties",{}))!="pactl"],record=streams("source-outputs","source",sources),play=streams("sink-inputs","sink",sinks))
def subscribe(proc):
    for line in proc.stdout:
        m=re.fullmatch(r"Event '(new|change|remove)' on (sink-input|source-output|sink|source|client|server|module) #([0-9]+)\s*",line)
        if m and m[2]!="client":emit("event",dict(event=m[1],object=m[2],index=int(m[3])))
        if stop.is_set():break
def main():
    p=argparse.ArgumentParser()
    p.add_argument("--seconds",type=int,default=180)
    p.add_argument("--log",type=pathlib.Path)
    a=p.parse_args()
    assert 1<=a.seconds<=600
    proc=subprocess.Popen(["stdbuf","-oL","pactl","subscribe"],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
    thread=threading.Thread(target=subscribe,args=(proc,),daemon=True);thread.start()
    pos=0;last=None;counts=0;failures=0
    emit("observer_start",{})
    try:
        while not stop.is_set() and time.monotonic()-start<a.seconds:
            try:
                data=snapshot();counts+=1
                # Stream latency can vary; preserve full observations at bounded cadence.
                emit("snapshot",data)
            except Exception as e:
                failures+=1;emit("probe_unknown",type(e).__name__)
            if a.log and a.log.is_file():
                with a.log.open(errors="replace") as f:
                    f.seek(pos)
                    for line in f:
                        if "Could not init `pa' audio driver" in line:emit("driver_init_error",{})
                        elif "[A-01] checkpoint=" in line:
                            m=re.search(r"\[A-01\] checkpoint=([a-z_]+)",line)
                            if m:emit("checkpoint",m[1])
                        elif "[SESSION_RESULT]" in line:emit("session_result",{})
                    pos=f.tell()
            if proc.poll() is not None and last!=proc.returncode:
                last=proc.returncode;emit("subscription_ended",last)
            stop.wait(0.75)
    finally:
        proc.terminate()
        try:proc.wait(timeout=3)
        except subprocess.TimeoutExpired:proc.kill();proc.wait()
        emit("observer_end",dict(snapshots=counts,failures=failures))
if __name__=="__main__":main()
