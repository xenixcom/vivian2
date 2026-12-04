"""Explicit isolated diagnostic entrypoints. Never replace formal driver verdict."""
import json
import os
from pathlib import Path
import re
import sys
import native_bridge as n

BASE='7f5d255d55962643cec6c00bd165ab25a1f45a76'
REFERENCE='759763e2dbfc66aa157eac5bd26b5ad68d9d961bbd79096bc6fddee9acdde433'
HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[1]


def context():
    n.require(os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('RUNNER_OS')=='Linux')
    run,attempt,sha=(os.environ[k] for k in ('GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT','GITHUB_SHA'))
    n.require(all(re.fullmatch(r'\d+',x) for x in (run,attempt)) and re.fullmatch(r'[a-f0-9]{40}',sha))
    n.require(os.environ.get('GITHUB_REF')=='refs/heads/diagnostic/system-health-linux-android')
    return run,attempt,sha


def validate_diagnosis(folder,number,run,attempt):
    m=json.loads(n.read_regular(folder/'metadata.json',n.ALLOWED['metadata.json']))
    d=json.loads(n.read_regular(folder/'diagnosis.json',n.ALLOWED['diagnosis.json']))
    scope={'sessionId':run+'-'+attempt,'captureId':m['reportName'],'bootId':m['owner']['boot'],'sourceSha':BASE}
    n.require(d['schemaVersion']==1 and d['scope']==scope and d['round']==m['round']==number and d['ownerFingerprint']==m['owner']['fingerprint'])
    n.require(d['originalAcousticGate']==m['originalAcousticGate'] and d['originalTestResult'] is None and d['frameClock']=='UNAVAILABLE')
    n.require(d['evidenceHashes']=={'capture':m['captureSha256'],'reference':REFERENCE,'events':m['eventsSha256'],'hal':m['rawLogSha256'],'clock':m['clockSha256']})
    n.require(not {'decision','action','retry','exitCode'} & d.keys())


def run_diagnostic():
    run,attempt,_=context()
    n.require(not any(os.environ.get(k) for k in ('GH_TOKEN','GITHUB_TOKEN','GITHUB_PAT','GH_ENTERPRISE_TOKEN')))
    sys.path.insert(0,str(ROOT/'scripts'))
    import linux_fast_regression as driver
    def observer(number,result,before):
        row,acoustic=result
        n.collect(driver,number,row,acoustic,before,[])
        print('SYSTEM_HEALTH_COLLECTION OBSERVED',number,flush=True)
    rc=n.bridge(driver,observer)
    try:
        p=n.bounded(['node',str(HERE/'process-collected-cli.mjs'),str(ROOT),str(driver.EVIDENCE),run+'-'+attempt,BASE],ROOT,driver.ENV,120,16384)
        # Never relay arbitrary subprocess output to public workflow logs.
        status=p.get('status')
        print('SYSTEM_HEALTH_PROCESS', 'COMPLETE' if status=='OK' else 'INCOMPLETE', status if status in ('OK','ERROR','TIMEOUT','TRUNCATED') else 'UNKNOWN',flush=True)
    except Exception:
        print('SYSTEM_HEALTH_PROCESS INCOMPLETE UNKNOWN',flush=True)
    return rc


def archive_diagnostic():
    run,attempt,sha=context()
    sys.path.insert(0,str(ROOT/'scripts'))
    import android_remote_session as agent
    n.require(str(agent.RUN)==run and str(agent.ATTEMPT)==attempt)
    root=Path(os.environ['RUNNER_TEMP'])/'l06c-evidence'
    complete=True
    for number in (1,2):
        phase='SIDECAR_BINDING'
        try:
            folder=n.safe_dir(n.safe_dir(root/f'round-{number}',root)/'system-health',root/f'round-{number}')
            phase='DIAGNOSIS_BINDING'
            validate_diagnosis(folder,number,run,attempt)
            phase='PRIVATE_DELIVERY'
            n.archive_sidecar(agent,folder,number,BASE,sha)
            print('SYSTEM_HEALTH_ARCHIVE COMPLETE',number,flush=True)
        except Exception:
            complete=False;print('SYSTEM_HEALTH_ARCHIVE INCOMPLETE',number,phase,flush=True)
    return 0 if complete else 1


if __name__=='__main__':
    try:
        n.require(len(sys.argv)==2 and sys.argv[1] in ('run','archive'))
        raise SystemExit(run_diagnostic() if sys.argv[1]=='run' else archive_diagnostic())
    except Exception:
        print('SYSTEM_HEALTH_ENTRY UNAVAILABLE',flush=True);raise SystemExit(1)
