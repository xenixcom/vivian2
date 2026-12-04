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
import run_native_diagnostic as e

class EntryTests(unittest.TestCase):
    def context_env(self):
        return {'GITHUB_ACTIONS':'true','RUNNER_OS':'Linux','GITHUB_RUN_ID':'1','GITHUB_RUN_ATTEMPT':'1','GITHUB_SHA':'a'*40,'GITHUB_REF':'refs/heads/diagnostic/system-health-linux-android'}
    def test_context(self):
        with patch.dict(os.environ,self.context_env(),clear=True):self.assertEqual(e.context(),('1','1','a'*40))
    def test_wrong_branch(self):
        env=self.context_env();env['GITHUB_REF']='refs/heads/main'
        with patch.dict(os.environ,env,clear=True),self.assertRaises(ValueError):e.context()
    def test_credentials_not_forwarded(self):
        with patch.dict(os.environ,{**self.context_env(),'GH_TOKEN':'fixture'},clear=True),self.assertRaises(ValueError):e.run_diagnostic()
    def test_processing_failure_preserves_original(self):
        driver=types.SimpleNamespace(ENV={},EVIDENCE=Path('/fixture'),trial=lambda i:('row',False));calls=[]
        def main():
            try:driver.trial(1);return 7
            finally:calls.append('cleanup')
        driver.main=main
        def collect(*args):calls.append('collect')
        def process(*args):calls.append('process');return {'status':'ERROR','bytes':b'PRIVATE'}
        with patch.dict(os.environ,self.context_env(),clear=True),patch.dict(sys.modules,linux_fast_regression=driver),patch.object(n,'collect',collect),patch.object(n,'bounded',process),patch.object(n,'host_snapshot',lambda:{}),contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(e.run_diagnostic(),7)
        self.assertEqual(calls,['collect','cleanup','process']);self.assertNotIn('PRIVATE',out.getvalue());self.assertIn('INCOMPLETE',out.getvalue())
    def test_diagnosis_binding(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp);m={'round':1,'reportName':'a01-abc','owner':{'boot':'boot','fingerprint':'fingerprint'},'originalAcousticGate':'FAIL_OR_NOT_TESTED','captureSha256':'c','eventsSha256':'e','rawLogSha256':'h','clockSha256':'k'}
            d={'schemaVersion':1,'scope':{'sessionId':'1-1','captureId':'a01-abc','bootId':'boot','sourceSha':e.BASE},'round':1,'ownerFingerprint':'fingerprint','originalAcousticGate':'FAIL_OR_NOT_TESTED','originalTestResult':None,'frameClock':'UNAVAILABLE','evidenceHashes':{'capture':'c','reference':e.REFERENCE,'events':'e','hal':'h','clock':'k'}}
            (p/'metadata.json').write_text(json.dumps(m));(p/'diagnosis.json').write_text(json.dumps(d));e.validate_diagnosis(p,1,'1','1')
            for key,value in [('originalAcousticGate','PASS_OR_WARNING'),('decision','ACCEPT'),('round',2),('evidenceHashes',{})]:
                (p/'diagnosis.json').write_text(json.dumps({**d,key:value}))
                with self.assertRaises(ValueError):e.validate_diagnosis(p,1,'1','1')

if __name__=='__main__':unittest.main(verbosity=2)
