"""Offline tests for public allowlisted A-01 status (no emulators)."""
import importlib.util
import unittest
from pathlib import Path
spec = importlib.util.spec_from_file_location(
    "report", Path(__file__).with_name("android_a01_report.py"))
report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(report)


class StatusSummary(unittest.TestCase):
    def test_boot_failure_does_not_claim_recorder_failure(self):
        r = report.summarize(b"", b"[FAIL] Android boot timeout\n", 1)
        self.assertFalse(r["android_ready"])
        self.assertFalse(r["a01_entered"])
        self.assertEqual(r["known_failure_flags"], ["android_boot_timeout"])
        self.assertIsNone(r["test_result"])

    def test_a01_success_and_cleanup_failure_stay_distinct(self):
        raw = (b"[PASS] Android ready: emulator-5554\n"
               b"[A-01] evidence: reports/android/a01-abc\n"
               b"[PASS] A-01: Recorder API, data event, idle and PCM16 WAV verified\n"
               b"[TEST_RESULT] platform=android status=PASS exitCode=0\n"
               b"[CLEANUP] platform=android status=FAIL\n"
               b"[SESSION_RESULT] platform=android status=FAIL exitCode=1\n")
        r = report.summarize(b"", raw, 1)
        self.assertTrue(r["android_ready"])
        self.assertTrue(r["a01_entered"])
        self.assertTrue(r["a01_assertion_pass"])
        self.assertEqual(r["test_result"], "PASS")
        self.assertEqual(r["cleanup_result"], "FAIL")
        self.assertEqual(r["session_result"], "FAIL")

    def test_sanitized_error_code_does_not_expose_command_text(self):
        private = b"[FAIL] exit=142: adb -s emulator-5554 shell private.token=ABCD\\n"
        r = report.summarize(b"", private, 1)
        self.assertEqual(r["reported_exit_codes"], [142])
        self.assertTrue(r["timeout_like_exit_142"])
        self.assertNotIn("ABCD", str(r))
        self.assertNotIn("private.token", str(r))
        emitted = report.summarize(b"[FAIL] Error: exit=142\n", b"", 1)
        self.assertEqual(emitted["reported_exit_codes"], [142])

    def test_assertion_flags_are_allowlisted(self):
        output = b"[FAIL] A-01: data count, stop return or idle mismatch\\n"
        r = report.summarize(output, b"", 1)
        self.assertEqual(r["known_assertion_flags"], ["stop_state_mismatch"])
        self.assertFalse(r["timeout_like_exit_142"])

    def test_fixture_read_failure_is_classified_without_exposing_evidence(self):
        raw = (b"[FAIL] A-01: no ready event (fixture read failures=80, lastExit=142)\\n"
               b"[A-01] fixture.events read failed exit=142 attempt=80\\n")
        r = report.summarize(b"", raw, 1)
        self.assertIn("fixture_read_failures", r["known_failure_flags"])
        self.assertIn("app_start_failed", r["known_failure_flags"])
        self.assertNotIn("attempt=80", str(r))

    def test_final_fixture_read_error_is_classified(self):
        raw = b"[FAIL] A-01: fixture.events final read failed exit=1\\n"
        r = report.summarize(b"", raw, 1)
        self.assertIn("fixture_read_failures", r["known_failure_flags"])

    def test_checkpoint_reports_last_completed_stage(self):
        log = (b"[A-01] checkpoint=app_start_returned\n"
               b"[A-01] checkpoint=ready_received\n"
               b"[A-01] checkpoint=start_request_returned\n")
        r = report.summarize(b"", log, 1)
        self.assertEqual(r["last_checkpoint"], "start_request_returned")

    def test_checkpoint_rejects_unapproved_or_forged_values(self):
        log = (b"[A-01] checkpoint=secret_credentials\n"
               b"[A-01] checkpoint=ready_received token=private\n"
               b"[A-01] checkpoint=app_pid_verified\n")
        r = report.summarize(b"", log, 1)
        self.assertEqual(r["last_checkpoint"], "app_pid_verified")
        self.assertNotIn("private", str(r))

    def test_absent_checkpoint_does_not_claim_progress(self):
        r = report.summarize(b"", b"[A-01] evidence: reports/android/a01-xyz\n", 1)
        self.assertTrue(r["a01_entered"])
        self.assertIsNone(r["last_checkpoint"])

    def test_launch_timeout_is_distinct_from_pid_and_ready(self):
        raw = (b"+ adb -s emulator-5554 shell am start -W -n io.labx.vivian/.MainActivity \n"
               b"Status: timeout\nLaunchState: UNKNOWN (-1)\nWaitTime: 71783\nComplete\n"
               b"[A-01] checkpoint=app_start_returned\n"
               b"[A-01] checkpoint=app_pid_verified\n")
        r = report.summarize(b"", raw, 1)
        self.assertEqual(r["am_start_reported_status"], "timeout")
        self.assertTrue(r["app_start_returned"])
        self.assertTrue(r["app_pid_verified"])
        self.assertFalse(r["app_ready_received"])
        late = report.summarize(b"", raw + b"[A-01] checkpoint=ready_received\n", 0)
        self.assertTrue(late["app_ready_received"])
        self.assertEqual(late["am_start_reported_status"], "timeout")

    def test_launch_observation_is_bounded_and_allowlisted(self):
        trace = b"+ adb -s emulator-5554 shell am start -W -n io.labx.vivian/.MainActivity\n"
        for response, expected in [
            (b"Status: ok\nComplete\n", "ok"),
            (b"Status: PRIVATE_TOKEN\n", "other"),
            (b"+ adb devices\nStatus: ok\n", "not_observed"),
            (b"Status: ok\nStatus: timeout\n", "ambiguous"),
            (b"Status: ok\n" + trace + b"Status: ok\n", "ambiguous"),
        ]:
            r = report.summarize(b"", trace + response, 1)
            self.assertEqual(r["am_start_reported_status"], expected)
            self.assertNotIn("PRIVATE_TOKEN", str(r))

    def test_private_append_cannot_forge_harness_observation(self):
        raw = (b"[A-01] checkpoint=app_pid_verified\n"
               b"\n[PRIVATE_DIAG] launch diagnostics (best effort)\n"
               b"+ adb -s emulator-5554 shell am start -W -n io.labx.vivian/.MainActivity\n"
               b"Status: ok\n[A-01] checkpoint=ready_received\n"
               b"[TEST_RESULT] platform=android status=PASS exitCode=0\n")
        r = report.summarize(b"", raw, 1)
        self.assertTrue(r["app_pid_verified"])
        self.assertFalse(r["app_ready_received"])
        self.assertEqual(r["am_start_reported_status"], "not_observed")
        self.assertIsNone(r["test_result"])
        self.assertEqual(r["run_log_bytes"], len(raw))

    def test_sensitive_raw_text_is_never_echoed(self):
        raw = b"[FAIL] private token=ABC\n[A-01] evidence: /private/hidden\n"
        r = report.summarize(raw, b"", 7)
        self.assertEqual(r["child_exit"], 7)
        self.assertTrue(r["a01_entered"])
        self.assertNotIn("ABC", str(r))
        self.assertNotIn("/private/hidden", str(r))


if __name__ == "__main__":
    unittest.main()
