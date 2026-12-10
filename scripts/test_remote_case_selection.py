"""Offline generic remote case contract checks; no real device or mailbox."""
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from test_android_remote_session import agent


class RemoteCaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.base = self.root / 'test/reports/android'
        self.base.mkdir(parents=True)
        self.store = {}
        for key, value in [('ROOT', self.root), ('last_test', None), ('last_test_case', None), ('dirty', True), ('integrity_failed', False)]:
            p = patch.object(agent, key, value)
            p.start()
            self.addCleanup(p.stop)
        self.verify = patch.object(agent, 'verify_device')
        self.verify.start()
        self.addCleanup(self.verify.stop)
        p = patch.object(agent, 'private')
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(agent, 'put_private', side_effect=self.put)
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(agent, 'gh', side_effect=self.get)
        p.start()
        self.addCleanup(p.stop)

    def put(self, url, body):
        self.assertNotIn(url, self.store)
        self.store[url] = body['content']

    def get(self, url, *args, **kwargs):
        return {'encoding': 'base64', 'content': self.store[url.split('?')[0]]}

    def write_case(self, case='A-02', status='PASS', required=('events.jsonl',), declaration=True, missing=False, marker=None):
        report = self.base / (case.lower().replace('-', '') + '-fresh')
        report.mkdir()
        if not missing:
            for name in required:
                if '/' not in name:
                    (report / name).write_text('observed evidence')
        if declaration:
            (report / 'evidence.json').write_text(json.dumps({'schema': 1, 'case': case, 'status': status, 'required': list(required)}))
        (self.base / 'run.log').write_text(f'[TEST_CASE] {marker or case} selected=true\n[TEST_RESULT] platform=android status={status} exitCode=0\n[FAST] retained android emulator-5554\n[CLEANUP] platform=android status=PASS\n[SESSION_RESULT] platform=android status={status} exitCode=0\n')

    def execute_case(self, case='A-02', *, child_exit=0, **kwargs):
        def invoke(argv, **opts):
            self.assertEqual(argv, ['./run', 'test', 'android', '--test', case, '--fast', '--verbose'])
            self.write_case(case, **kwargs)
            if child_exit:
                log = self.base / 'run.log'
                log.write_text(log.read_text().replace('exitCode=0', f'exitCode={child_exit}'))
            return {'exit': child_exit, 'stdout': '', 'stderr': ''}
        with patch.object(agent, 'invoke', side_effect=invoke):
            return agent.execute({'op': 'test', 'case': case})

    def test_a02_no_wav_required(self):
        result = self.execute_case()
        self.assertTrue(result['ok'])
        self.assertTrue(result['archive_readback_verified'])
        self.assertEqual(result['case'], 'A-02')
        self.assertEqual(agent.last_test_case, 'A-02')
        self.assertEqual({f['name'] for f in result['archive_files']}, {'run.log', 'events.jsonl', 'evidence.json'})

    def test_future_case_different_evidence(self):
        result = self.execute_case('D-12', required=('vectors.json', 'metrics.csv'))
        self.assertTrue(result['ok'])
        self.assertEqual(result['case'], 'D-12')

    def test_warning_preserved(self):
        result = self.execute_case('L-01', status='PASS_WITH_WARNING', required=('metrics.json',))
        self.assertTrue(result['ok'])
        self.assertEqual(result['declared_status'], 'PASS_WITH_WARNING')

    def test_failed_case_evidence_preserved(self):
        result = self.execute_case('D-12', status='FAIL', child_exit=1)
        self.assertFalse(result['ok'])
        self.assertFalse(result['case_verified'])
        self.assertEqual(result['test_exit'], 1)
        self.assertTrue(result['archive_complete'])
        self.assertTrue(result['archive_readback_verified'])
        self.assertEqual(result['declared_status'], 'FAIL')
        self.assertFalse(agent.integrity_failed)

    def test_incomplete_case_evidence_preserved(self):
        result = self.execute_case('A-03', status='INCOMPLETE', child_exit=1,
                                   required=('events.jsonl', 'capture.wav'))
        self.assertFalse(result['ok'])
        self.assertFalse(result['case_verified'])
        self.assertEqual(result['test_exit'], 1)
        self.assertTrue(result['archive_complete'])
        self.assertTrue(result['archive_readback_verified'])
        self.assertEqual(result['declared_status'], 'INCOMPLETE')

    def test_incomplete_cannot_pass_on_zero_exit(self):
        result = self.execute_case('A-03', status='INCOMPLETE', child_exit=0)
        self.assertFalse(result['ok'])
        self.assertFalse(result['case_verified'])
        self.assertTrue(result['archive_readback_verified'])

    def test_unknown_status_rejected(self):
        result = self.execute_case('D-12', status='UNKNOWN')
        self.assertFalse(result['ok'])
        self.assertFalse(result['archive_complete'])
        self.assertEqual(self.store, {})

    def test_missing_declaration(self):
        result = self.execute_case(declaration=False)
        self.assertFalse(result['ok'])
        self.assertFalse(result['archive_complete'])

    def test_missing_required_file(self):
        self.assertFalse(self.execute_case(missing=True)['ok'])

    def test_wrong_selection_marker(self):
        self.assertFalse(self.execute_case(marker='A-03')['ok'])

    def test_reject_path_traversal_in_declaration(self):
        self.assertFalse(self.execute_case(required=('../secret',))['ok'])
        self.assertEqual(self.store, {})

    def test_invalid_case_no_child(self):
        with patch.object(agent, 'invoke') as invoke:
            for case in (None, 'A-02; ls', '../A-02', '--fast', 'A-2', 2):
                with self.assertRaises(ValueError):
                    agent.execute({'op': 'test', 'case': case})
            invoke.assert_not_called()

    def test_a01_alias(self):
        with patch.object(agent, 'a01', return_value={'exit': 0, 'run_log_available': True, 'archive_complete': True}) as old:
            self.assertTrue(agent.execute({'op': 'test', 'case': 'A-01'})['ok'])
            old.assert_called_once()

    def test_managed_mode_rejected(self):
        with patch.dict('os.environ', {'VIVIAN_REMOTE_MANAGED_AUDIO': '1'}):
            with self.assertRaisesRegex(ValueError, 'standalone mode'):
                agent.execute({'op': 'test', 'case': 'A-02'})

    def test_stale_log_rejected(self):
        self.write_case()
        with patch.object(agent, 'invoke', return_value={'exit': 0}):
            self.assertFalse(agent.execute({'op': 'test', 'case': 'A-02'})['ok'])

    def test_corrupt_readback(self):
        def corrupted(url, *args, **kwargs):
            value = self.get(url, *args, **kwargs)
            if 'events.jsonl.part-' in url:
                return {'encoding': 'base64', 'content': base64.b64encode(b'corrupt').decode()}
            return value
        with patch.object(agent, 'gh', side_effect=corrupted):
            self.assertFalse(self.execute_case()['ok'])

    def test_not_tested_marker_rejected(self):
        self.write_case(status='PASS_WITH_WARNING')
        log = self.base / 'run.log'
        with log.open('a') as f:
            f.write('[NOT_TESTED] no evidence\n')
        self.assertFalse(agent.case_log_verified(log, 'A-02', 'PASS_WITH_WARNING'))

    def test_failed_precheck_invalidates_prior_pass(self):
        agent.last_test = 0
        with patch.object(agent, 'verify_device', side_effect=RuntimeError('lost device')):
            with self.assertRaises(RuntimeError):
                agent.execute({'op': 'test', 'case': 'A-02'})
        self.assertIsNone(agent.last_test)


if __name__ == '__main__':
    unittest.main()
