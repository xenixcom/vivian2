#!/usr/bin/env python3
"""Archive each independent A01 report using existing private manifest verification."""
import os
from pathlib import Path
import android_remote_session as agent
from archive_android_a01_once import verify_manifest

def main(expected_rounds=3):
    root=Path(os.environ["RUNNER_TEMP"])/"l06c-evidence"
    rounds=sorted(root.glob("round-*"))
    if not rounds:
        print("L06C_ARCHIVE no_reports")
        return 1
    agent.private()
    base=agent.gh(f"{agent.API}/git/ref/heads/main")["object"]["sha"]
    agent.gh(f"{agent.API}/git/refs","POST",{"ref":f"refs/heads/{agent.BRANCH}","sha":base})
    complete=True
    for folder in rounds:
        try:
            if not list(folder.glob("a01-*")):
                (folder/("a01-precase-"+folder.name)).mkdir()
            r=agent.archive_a01_evidence(folder,set())
            verify_manifest(r)
            ok=r["archive_complete"] is True
            print("L06C_ARCHIVE",folder.name,"complete="+str(ok).lower(),flush=True)
            complete=complete and ok
        except Exception:
            print("L06C_ARCHIVE",folder.name,"complete=false",flush=True)
            complete=False
    return 0 if complete and len(rounds)==expected_rounds else 1

if __name__=="__main__":
    try: raise SystemExit(main())
    except Exception:
        print("L06C_ARCHIVE_FAILED")
        raise SystemExit(1)
