import base64
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
import native_bridge as n

SCHEMA_WITHOUT_INDEX = b'MODULE_SCHEMA {"keys":["argument","name"],"indexPresent":false,"indexType":"undefined"}\n'
SCHEMA_WITH_INDEX = b'MODULE_SCHEMA {"keys":["argument","index","name"],"indexPresent":true,"indexType":"number"}\n'
OWNER_OUTPUT = SCHEMA_WITHOUT_INDEX + SCHEMA_WITH_INDEX + b'CROSS_PROCESS_MATCH\n'

class NativeTests(unittest.TestCase):
    def test_owner_full_success_output(self):
        self.assertTrue(n.owner_verifier_ok({'status':'OK','bytes':OWNER_OUTPUT}))
        self.assertTrue(n.owner_verifier_ok({'status':'OK','bytes':SCHEMA_WITHOUT_INDEX*2+b'CROSS_PROCESS_MATCH\n'}))
    def test_owner_nonzero_rejected(self):
        for status in ('ERROR','TIMEOUT','TRUNCATED'):
            self.assertFalse(n.owner_verifier_ok({'status':status,'bytes':OWNER_OUTPUT}))
    def test_owner_missing_duplicate_false_marker(self):
        for output in (b'CROSS_PROCESS_MATCH\n',OWNER_OUTPUT.replace(b'CROSS_PROCESS_MATCH\n',b''),OWNER_OUTPUT+b'CROSS_PROCESS_MATCH\n',OWNER_OUTPUT.replace(b'CROSS_PROCESS_MATCH',b'NOT_CROSS_PROCESS_MATCH'),OWNER_OUTPUT+b'extra\n'):
            self.assertFalse(n.owner_verifier_ok({'status':'OK','bytes':output}))
    def test_owner_malformed_schema_rejected(self):
        for output in (OWNER_OUTPUT.replace(b'"indexPresent":false',b'"indexPresent":true'),OWNER_OUTPUT.replace(b'"undefined"',b'"number"'),OWNER_OUTPUT.replace(b'MODULE_SCHEMA ',b'UNEXPECTED ',1),OWNER_OUTPUT.replace(b'{"keys"',b'{"private"',1)):
            self.assertFalse(n.owner_verifier_ok({'status':'OK','bytes':output}))
    def test_collection_phase_redacted(self):
        with self.assertRaises(n.CollectionError) as caught:
            with n.phase('OWNER_INITIAL'):
                raise RuntimeError('PRIVATE')
        self.assertEqual(caught.exception.phase,'OWNER_INITIAL')
        self.assertNotIn('PRIVATE',str(caught.exception))
        self.assertEqual(n.CollectionError('PRIVATE').phase,'UNKNOWN')
    def command(self, code, sec=2, cap=100):
        return n.bounded([sys.executable,'-c',code],Path.cwd(),os.environ,sec,cap)
    def test_process_ok(self):
        r=self.command('print("hello")'); self.assertEqual((r['status'],r['bytes']),('OK',b'hello\n'))
    def test_process_cap(self):
        r=self.command('print("x"*10000)'); self.assertEqual((r['status'],len(r['bytes'])),('TRUNCATED',100))
    def test_process_exact_cap(self):
        r=self.command('import sys;sys.stdout.write("x"*100)'); self.assertEqual((r['status'],len(r['bytes'])),('OK',100))
    def test_process_timeout(self):
        r=self.command('import time;time.sleep(5)',.1); self.assertEqual(r['status'],'TIMEOUT')
    def test_process_failure_no_stderr(self):
        r=self.command('import sys;sys.stderr.write("PRIVATE");sys.exit(1)'); self.assertEqual((r['status'],r['bytes']),('ERROR',b''))
    def test_host_snapshot(self):
        s=n.host_snapshot();self.assertTrue(s['boot']);self.assertGreater(s['cpuTotalTicks'],0)
    def test_regular_and_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'file'; n.write_private(p,b'abc');self.assertEqual(n.read_regular(p,3),b'abc');self.assertEqual(p.stat().st_mode&0o777,0o600)
            with self.assertRaises(Exception):n.read_regular(p,2)
            q=Path(d)/'link';q.symlink_to(p)
            with self.assertRaises(Exception):n.read_regular(q,3)
            with self.assertRaises(Exception):n.write_private(p,b'new')
    def test_bridge_preserves_return_and_finally(self):
        calls=[]; result=object(); d=types.SimpleNamespace()
        def trial(i): calls.append(('trial',i));return result
        def main():
            try: self.assertIs(d.trial(1),result);self.assertIs(d.trial(2),result);return 1
            finally: calls.append(('cleanup',0))
        d.trial=trial;d.main=main
        def observer(i,r,b):calls.append(('observe',i));raise RuntimeError('private')
        with contextlib.redirect_stdout(io.StringIO()):self.assertEqual(n.bridge(d,observer,lambda:{}),1)
        self.assertIs(d.trial,trial);self.assertEqual(calls,[('trial',1),('observe',1),('trial',2),('observe',2),('cleanup',0)])
    def test_bridge_original_exception(self):
        calls=[]; error=RuntimeError('original');d=types.SimpleNamespace()
        def trial(i):raise error
        def main():
            try:d.trial(1)
            finally:calls.append('cleanup')
        d.trial=trial;d.main=main
        with self.assertRaises(RuntimeError) as e:n.bridge(d,lambda *a:calls.append('observe'),lambda:{})
        self.assertIs(e.exception,error);self.assertEqual(calls,['cleanup']);self.assertIs(d.trial,trial)
    def fixture(self,d):
        root=Path(d);e=root/'evidence';e.mkdir();rd=e/'round-1';rd.mkdir();report=rd/'a01-abc';report.mkdir();(report/'capture.wav').write_bytes(b'wav');(report/'events.jsonl').write_bytes(b'events')
        row={'id':'emulator-5554','linux':{'token':'a'*32,'device':{'id':'emulator-5554','boot':'11111111-2222-4333-8444-555555555555'}}};reg=root/'registry.json';reg.write_text(json.dumps([row]));driver=types.SimpleNamespace(ROOT=root,EVIDENCE=e,REGISTRY=reg,ENV={});return driver,row
    def collect(self,d,mode='ok'):
        driver,row=self.fixture(d);calls=[]
        def run(argv,*args):
            calls.append(argv)
            if argv[0]=='node':data=OWNER_OUTPUT if mode!='foreign' else b'no'
            elif 'boot_id' in argv[-1]:data=(row['linux']['device']['boot'] if mode!='boot' else 'other').encode()
            elif 'date' in argv:data=b'1700000000.000\n'
            else:data=b'private raw\n'
            return {'status':'OK','bytes':data}
        with patch.dict(os.environ,RUNNER_TEMP=d):
            if mode!='ok':
                with self.assertRaises(n.CollectionError) as caught:n.collect(driver,1,row,False,{},[],run,lambda:{})
                self.assertEqual(caught.exception.phase,'OWNER_INITIAL' if mode=='foreign' else 'GUEST_CLOCK')
                self.assertFalse((driver.EVIDENCE/'round-1/system-health').exists());self.assertFalse(any('logcat' in x for x in calls));return
            folder=n.collect(driver,1,row,False,{},[],run,lambda:{})
        self.assertEqual((folder/'hal.log').read_bytes(),b'private raw\n');m=json.loads((folder/'metadata.json').read_bytes());self.assertEqual(m['originalAcousticGate'],'FAIL_OR_NOT_TESTED');self.assertIsNone(m['originalTestResult']);self.assertEqual(m['rawLogSha256'],n.digest(b'private raw\n'));self.assertTrue(all(x[1:3]==['-s','emulator-5554'] for x in calls if x[0]=='adb'))
        return folder
    def test_collect(self):
        with tempfile.TemporaryDirectory() as d:self.collect(d)
    def test_collect_owner_rejected(self):
        with tempfile.TemporaryDirectory() as d:self.collect(d,'foreign')
    def test_collect_boot_rejected(self):
        with tempfile.TemporaryDirectory() as d:self.collect(d,'boot')
    def archive_fixture(self,d,corrupt=False,foreign=False):
        folder=self.collect(d);(folder/'diagnosis.json').write_bytes(b'{}');m=json.loads((folder/'metadata.json').read_bytes());a=types.SimpleNamespace(API='repos/private',BRANCH='remote-session/vivian/1-1',RUN='1',ATTEMPT='1');store={};order=[]
        manifest={'complete':True,'run':'2' if foreign else '1','attempt':'1','report_dir':m['reportName'],'files':[{'name':'capture.wav','sha256':m['captureSha256']},{'name':'events.jsonl','sha256':m['eventsSha256']}]}
        a.private=lambda:None
        def get(url):
            if '/git/ref/heads/' in url:return {'ref':'refs/heads/'+a.BRANCH}
            if '/evidence/' in url:return {'encoding':'base64','content':base64.b64encode(n.encode(manifest)).decode()}
            key=url.split('/contents/')[1].split('?')[0];return {'encoding':'base64','content':base64.b64encode(b'bad' if corrupt else store[key]).decode()}
        def put(url,body):
            key=url.split('/contents/')[1];store[key]=base64.b64decode(body['content']);order.append(key)
        a.gh=get;a.put_private=put
        if corrupt or foreign:
            with self.assertRaises(Exception):n.archive_sidecar(a,folder,1,'a'*40,'b'*40)
            self.assertFalse(any(x.endswith('/manifest.json') for x in order));return
        result=n.archive_sidecar(a,folder,1,'a'*40,'b'*40);self.assertTrue(result['complete']);self.assertEqual(len(result['files']),4);self.assertTrue(order[-1].endswith('/manifest.json'))
    def test_archive_readback(self):
        with tempfile.TemporaryDirectory() as d:self.archive_fixture(d)
    def test_archive_corrupt_readback(self):
        with tempfile.TemporaryDirectory() as d:self.archive_fixture(d,corrupt=True)
    def test_archive_foreign_run(self):
        with tempfile.TemporaryDirectory() as d:self.archive_fixture(d,foreign=True)

if __name__=='__main__':unittest.main(verbosity=2)
