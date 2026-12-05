"""Offline Linux remote bootstrap and ownership guards; no emulator or network."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from test_android_remote_session import agent


class LinuxRemoteTests(unittest.TestCase):
    def test_bootstrap_delegates_real_case(self):
        ok = {'exit': 0, 'case_verified': True, 'archive_complete': True,
              'archive_readback_verified': True, 'retained': True}
        with patch.dict('os.environ', {'VIVIAN_REMOTE_BOOTSTRAP_CASE': 'A-02'}), patch.object(agent, 'test_case', return_value=ok) as run, patch.object(agent, 'last_test_case', None), patch.object(agent, 'last_test', None):
            self.assertEqual(agent.bootstrap_linux()['exit'], 0)
            run.assert_called_once_with('A-02')
            self.assertEqual(agent.last_test_case, 'A-02')

    def test_bootstrap_rejects_missing_retention_or_archive(self):
        for missing in ('retained', 'archive_complete', 'archive_readback_verified', 'case_verified'):
            data = dict(exit=0, case_verified=True, archive_complete=True, archive_readback_verified=True, retained=True)
            data[missing] = False
            with patch.object(agent, 'test_case', return_value=data), patch.object(agent, 'integrity_failed', False), patch.object(agent, 'last_test_case', None), patch.object(agent, 'last_test', None):
                self.assertEqual(agent.bootstrap_linux()['exit'], 1)
                self.assertTrue(agent.integrity_failed)

    def test_bootstrap_rejects_managed_mode(self):
        with patch.dict('os.environ', {'VIVIAN_REMOTE_MANAGED_AUDIO': '1'}), patch.object(agent, 'test_case') as run:
            with self.assertRaises(ValueError): agent.bootstrap_linux()
            run.assert_not_called()

    def test_linux_owner_verified_and_change_rejected(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            registry = root / 'test/.minitools-devices.json'
            registry.parent.mkdir()
            record = {'platform':'android', 'id':'emulator-5554', 'name':agent.AVD, 'token':'boot', 'linux':{'token':'owner'}}
            registry.write_text(json.dumps([record]))
            def adb(*args):
                return {'exit':0, 'stdout': 'boot' if 'cat' in args else agent.AVD+'\nOK'}
            def verify(argv, **kwargs):
                self.assertEqual(argv[:3], ['node','test/core/experimental/linux-owner-emulator-test.mjs','verify'])
                self.assertEqual(json.loads(Path(argv[3]).read_text()), record['linux'])
                return {'exit':0,'stdout':'CROSS_PROCESS_MATCH\n'}
            with patch.object(agent, 'ROOT', root), patch.object(agent, 'LINUX_REMOTE', True), patch.object(agent, 'device', None), patch.object(agent, 'boot_id', None), patch.object(agent, 'linux_owner_sha256', None), patch.object(agent, 'adb', side_effect=adb), patch.object(agent, 'invoke', side_effect=verify) as check:
                agent.verify_device()
                self.assertEqual(agent.boot_id, 'boot')
                self.assertIsNotNone(agent.linux_owner_sha256)
                agent.verify_device()
                self.assertEqual(check.call_count, 2)
                record['linux']['token'] = 'changed'
                registry.write_text(json.dumps([record]))
                with self.assertRaisesRegex(RuntimeError, 'fingerprint changed'): agent.verify_device()

    def test_linux_patch_blocked_when_owner_invalid(self):
        with patch.object(agent,'LINUX_REMOTE',True), patch.object(agent,'verify_device',side_effect=RuntimeError('lost owner')), patch.object(agent,'source') as source:
            with self.assertRaises(RuntimeError): agent.execute({'op':'patch'})
            source.assert_not_called()


if __name__ == '__main__': unittest.main()
