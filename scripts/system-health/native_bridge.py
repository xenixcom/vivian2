"""Isolated diagnostic bridge; original driver and exit status remain authoritative."""
import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import signal
import stat
import subprocess
import tempfile
import time


def require(ok):
    if not ok:
        raise ValueError('DIAGNOSTIC_CONTRACT')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def bounded(argv, cwd, env, seconds, cap):
    require(0 < seconds <= 120 and 0 < cap <= 4*1024*1024)
    wall, mono = time.time_ns()/1e6, time.monotonic_ns()/1e6
    data = bytearray()
    status = 'ERROR'
    p = None
    try:
        p = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             start_new_session=True)
        deadline = time.monotonic()+seconds
        with selectors.DefaultSelector() as sel:
            sel.register(p.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline-time.monotonic()
                if remaining <= 0 or not sel.select(remaining):
                    status = 'TIMEOUT'; break
                chunk = os.read(p.stdout.fileno(), min(65536, cap+1-len(data)))
                if not chunk:
                    try:
                        status = 'OK' if p.wait(timeout=max(.001, deadline-time.monotonic())) == 0 else 'ERROR'
                    except subprocess.TimeoutExpired:
                        status = 'TIMEOUT'
                    break
                data.extend(chunk)
                if len(data) > cap:
                    del data[cap:]; status = 'TRUNCATED'; break
    except OSError:
        status = 'ERROR'
    finally:
        if p is not None:
            if status != 'OK':
                try: os.killpg(p.pid, signal.SIGKILL)
                except ProcessLookupError: pass
            p.wait(timeout=3)
            p.stdout.close()
    return {'status':status, 'bytes':bytes(data), 'wallBefore':wall,
            'wallAfter':time.time_ns()/1e6, 'monoBefore':mono,
            'monoAfter':time.monotonic_ns()/1e6}


def read_regular(path, cap):
    with os.fdopen(os.open(path, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK), 'rb') as f:
        before = os.fstat(f.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_size <= cap)
        data = f.read(cap+1)
        after = os.fstat(f.fileno())
        require(len(data)==before.st_size==after.st_size and before.st_mtime_ns==after.st_mtime_ns)
        return data


def safe_dir(path, parent):
    require(not path.is_symlink() and path.is_dir() and path.resolve().parent==parent.resolve())
    return path


def write_private(path, data):
    with os.fdopen(os.open(path, os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW, 0o600), 'wb') as f:
        f.write(data)


def read_proc(path, cap):
    with open(path, 'rb') as f:
        data=f.read(cap+1); require(len(data)<=cap); return data


def host_snapshot():
    result = {'boot':read_proc('/proc/sys/kernel/random/boot_id',128).decode().strip(),
              'monoMs':time.monotonic_ns()/1e6}
    try:
        fields = list(map(int, read_proc('/proc/stat',1024*1024).decode().splitlines()[0].split()[1:]))
        require(len(fields)>=8 and min(fields)>=0)
        result.update(cpuTotalTicks=sum(fields[:8]), cpuIdleTicks=fields[3]+fields[4])
    except Exception: pass
    for name,key in [('cpu','cpuPressureUs'),('memory','memoryPressureUs')]:
        try:
            line = read_proc('/proc/pressure/'+name,4096).decode().splitlines()[0]
            result[key] = int(re.search(r'\btotal=(\d+)\b',line)[1])
        except Exception: pass
    return result


def owner_record(row):
    record = row['linux']; dev = record['device']
    require(row['id']==dev['id'] and re.fullmatch(r'emulator-\d+',dev['id']) and
            re.fullmatch(r'[a-f0-9]{32}',record['token']) and
            re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',dev['boot']))
    return {'serial':dev['id'],'boot':dev['boot'],'token':record['token'],'fingerprint':digest(encode(row))}


def current_registry(driver):
    rows=json.loads(read_regular(driver.REGISTRY,128*1024))
    require(isinstance(rows,list) and len(rows)==1)
    return rows[0]


COLLECTION_PHASES = frozenset({
    'REPORT_BINDING', 'OWNER_RECORD', 'OWNER_INITIAL', 'EVENT_READ',
    'GUEST_CLOCK', 'GUEST_LOGCAT', 'OWNER_FINAL', 'PRIVATE_WRITE',
})


class CollectionError(RuntimeError):
    def __init__(self, phase):
        self.phase = phase if phase in COLLECTION_PHASES else 'UNKNOWN'
        super().__init__('COLLECTION_FAILED')


@contextmanager
def phase(name):
    try:
        yield
    except Exception:
        raise CollectionError(name) from None


def owner_verifier_ok(result):
    # Frozen observe() emits one MODULE_SCHEMA JSON record per owned sink,
    # then the verifier prints a single terminal marker on successful verify().
    if result.get('status') != 'OK':
        return False
    try:
        lines = result['bytes'].decode('ascii').splitlines()
        if len(lines) != 3 or lines[-1] != 'CROSS_PROCESS_MATCH':
            return False
        for line in lines[:2]:
            if not line.startswith('MODULE_SCHEMA '):
                return False
            record = json.loads(line[len('MODULE_SCHEMA '):])
            if not isinstance(record, dict) or set(record) != {'keys','indexPresent','indexType'}:
                return False
            keys = record['keys']
            present = record['indexPresent']
            if (not isinstance(keys,list) or not all(isinstance(k,str) for k in keys)
                    or keys != sorted(set(keys)) or not isinstance(present,bool)
                    or present != ('index' in keys)
                    or record['indexType'] != ('number' if present else 'undefined')):
                return False
        return True
    except (KeyError, TypeError, ValueError, AttributeError):
        return False


def verify_full(driver,row,run=bounded):
    require(current_registry(driver)==row)
    with tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP']) as d:
        p=Path(d)/'owner.json'; write_private(p,encode(row['linux']))
        r=run(['node','test/core/experimental/linux-owner-emulator-test.mjs','verify',str(p)],driver.ROOT,driver.ENV,90,4096)
        require(owner_verifier_ok(r))
    require(current_registry(driver)==row)


def collect(driver,number,row,acoustic,before,prior_keys,run=bounded,host=host_snapshot):
    start=time.monotonic_ns()/1e6
    try: after=host()
    except Exception: after=None
    with phase('REPORT_BINDING'):
        round_dir=safe_dir(driver.EVIDENCE/f'round-{number}',driver.EVIDENCE)
        reports=list(round_dir.glob('a01-*')); require(len(reports)==1)
        report=safe_dir(reports[0],round_dir); require(re.fullmatch(r'a01-[A-Za-z0-9_-]{1,100}',report.name))
    with phase('OWNER_RECORD'):
        identity=owner_record(row)
    with phase('OWNER_INITIAL'):
        verify_full(driver,row,run)
    def guard():
        require(current_registry(driver)==row)
        r=run(['adb','-s',identity['serial'],'shell','cat','/proc/sys/kernel/random/boot_id'],driver.ROOT,driver.ENV,5,128)
        require(r['status']=='OK' and r['bytes'].decode().strip()==identity['boot'])
    def guest(args,seconds,cap):
        guard(); r=run(['adb','-s',identity['serial'],*args],driver.ROOT,driver.ENV,seconds,cap); guard(); return r
    with phase('EVENT_READ'):
        events=read_regular(report/'events.jsonl',256*1024)
    with phase('GUEST_CLOCK'):
        clock=guest(['shell','date','+%s.%N'],5,256)
    with phase('GUEST_LOGCAT'):
        log=guest(['logcat','-b','main','-b','system','-d','-v','epoch','-t','4000'],10,2*1024*1024)
    with phase('OWNER_FINAL'):
        verify_full(driver,row,run); guard()
    with phase('PRIVATE_WRITE'):
        folder=round_dir/'system-health'; folder.mkdir(mode=0o700)
        raw=log.pop('bytes'); clock_raw=clock.pop('bytes')
        meta={'schema':1,'round':number,'reportName':report.name,'owner':identity,
              'originalAcousticGate':'PASS_OR_WARNING' if acoustic else 'FAIL_OR_NOT_TESTED',
              'originalTestResult':None,'originalStatusMeaning':'EXACT_ACOUSTIC_STATUS_NOT_COLLECTED',
              'beforeHost':before,'afterHost':after,'priorKeys':prior_keys,
              'clock':clock,'log':log,'captureSha256':digest(read_regular(report/'capture.wav',64*1024*1024)),
              'eventsSha256':digest(events),'rawLogSha256':digest(raw),'clockSha256':digest(clock_raw),
              'collectorElapsedMs':time.monotonic_ns()/1e6-start}
        write_private(folder/'hal.log',raw); write_private(folder/'guest-clock.txt',clock_raw)
        write_private(folder/'metadata.json',encode(meta))
    return folder


def bridge(driver,observer,host=host_snapshot):
    original=driver.trial
    def wrapped(number):
        try: before=host()
        except Exception: before=None
        result=original(number)
        try: observer(number,result,before)
        except CollectionError as exc:
            print('SYSTEM_HEALTH_COLLECTION UNAVAILABLE',number,exc.phase,flush=True)
        except Exception:
            print('SYSTEM_HEALTH_COLLECTION UNAVAILABLE',number,'UNKNOWN',flush=True)
        return result
    driver.trial=wrapped
    try: return driver.main()
    finally: driver.trial=original


ALLOWED={'metadata.json':256*1024,'hal.log':2*1024*1024,'guest-clock.txt':256,'diagnosis.json':2*1024*1024}


def archive_sidecar(agent,folder,number,base_sha,diagnostic_sha):
    require(number in (1,2) and all(re.fullmatch(r'[a-f0-9]{40}',s) for s in (base_sha,diagnostic_sha)))
    agent.private(); require(agent.gh(f'{agent.API}/git/ref/heads/{agent.BRANCH}').get('ref')=='refs/heads/'+agent.BRANCH)
    require(not folder.is_symlink() and folder.is_dir() and {p.name for p in folder.iterdir()}==set(ALLOWED))
    meta=json.loads(read_regular(folder/'metadata.json',ALLOWED['metadata.json']))
    report=meta['reportName']; require(meta['round']==number and re.fullmatch(r'a01-[A-Za-z0-9_-]{1,100}',report))
    original=agent.gh(f'{agent.API}/contents/.remote-session/evidence/{report}/manifest.json?ref={agent.BRANCH}')
    require(original.get('encoding')=='base64')
    original=json.loads(base64.b64decode(original['content']))
    require(original.get('complete') is True and str(original.get('run'))==str(agent.RUN) and str(original.get('attempt'))==str(agent.ATTEMPT) and original.get('report_dir')==report)
    files={x['name']:x['sha256'] for x in original['files']}
    require(files.get('capture.wav')==meta['captureSha256'] and files.get('events.jsonl')==meta['eventsSha256'])
    require(digest(read_regular(folder/'hal.log',ALLOWED['hal.log']))==meta['rawLogSha256'] and digest(read_regular(folder/'guest-clock.txt',ALLOWED['guest-clock.txt']))==meta['clockSha256'])
    prefix=f'.remote-session/system-health/round-{number}'
    manifest={'schema':1,'run':str(agent.RUN),'attempt':str(agent.ATTEMPT),'round':number,'baseSha':base_sha,'diagnosticSha':diagnostic_sha,'files':[],'complete':True}
    def put_read(path,data):
        agent.private(); agent.put_private(f'{agent.API}/contents/{path}',{'branch':agent.BRANCH,'message':'Private diagnostic evidence','content':base64.b64encode(data).decode()})
        agent.private(); r=agent.gh(f'{agent.API}/contents/{path}?ref={agent.BRANCH}')
        require(r.get('encoding')=='base64' and base64.b64decode(r['content'])==data)
    for name,cap in ALLOWED.items():
        data=read_regular(folder/name,cap); item={'name':name,'bytes':len(data),'sha256':digest(data),'parts':[]}
        for i in range(0,len(data),240000):
            part=data[i:i+240000]; path=f'{prefix}/{name}.part-{i//240000:04d}'
            put_read(path,part); item['parts'].append({'path':path,'bytes':len(part),'sha256':digest(part)})
        manifest['files'].append(item)
    put_read(prefix+'/manifest.json',encode(manifest))
    return manifest
