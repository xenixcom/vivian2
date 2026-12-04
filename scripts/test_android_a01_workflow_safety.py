"""Offline checks for expensive Android A-01 workflow safety (no emulator/network)."""
from pathlib import Path
import tempfile
import zipfile
from unittest.mock import patch
import android_a01_diagnostics as diag
import subprocess
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/vivian-android-a01-once.yml"


def step_body(source, name):
    marker = f"      - name: {name}\n"
    assert source.count(marker) == 1, f"Missing or ambiguous step: {name}"
    return source.split(marker, 1)[1].split("      - name: ", 1)[0]


def block_script(step):
    lines = step.splitlines()
    index = lines.index("        run: |")
    return "\n".join(line[10:] for line in lines[index + 1:] if line.startswith("          ")) + "\n"


class WorkflowSafety(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = WORKFLOW.read_text()

    def test_private_mailbox_read_and_write_checked_before_expensive_provision(self):
        source = self.source
        check = step_body(source, "Verify private A-01 evidence destination")
        self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", check)
        self.assertIn(".private == true and .permissions.push == true", check)
        self.assertLess(source.index("Verify private A-01 evidence destination"),
                        source.index("Provision Android SDK and emulator"))
        self.assertLess(source.index("Verify private A-01 evidence destination"),
                        source.index("Provision host audio tools"))

    def test_archive_runs_after_a01_before_emulator_cleanup_and_is_private(self):
        source = self.source
        a01 = step_body(source, "Execute Android A-01 using unchanged MiniTools")
        archive = step_body(source, "Archive A-01 raw evidence to private mailbox")
        self.assertIn("python3 scripts/android_a01_report.py", a01)
        self.assertIn("exit \"$rc\"", a01)
        self.assertIn("if: always()", archive)
        self.assertIn("steps.a01.outcome != 'skipped'", archive)
        self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", archive)
        self.assertIn("python3 scripts/archive_android_a01_once.py", archive)
        self.assertLess(source.index("Execute Android A-01 using unchanged MiniTools"),
                        source.index("Archive A-01 raw evidence to private mailbox"))
        self.assertLess(source.index("Archive A-01 raw evidence to private mailbox"),
                        source.index("Shut down retained Android emulator"))
        self.assertNotIn("GH_TOKEN:", a01)

    def test_shell_blocks_parse_without_executing_commands(self):
        for name in ("Verify private A-01 evidence destination", "Session summary",
                     "Execute Android A-01 using unchanged MiniTools"):
            with self.subTest(step=name):
                script = block_script(step_body(self.source, name))
                self.assertTrue(script.strip())
                result = subprocess.run(["bash", "-n"], input=script, text=True,
                                        capture_output=True, check=False)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_summary_does_not_publish_raw_log_or_wav(self):
        summary = step_body(self.source, "Session summary")
        self.assertIn("steps.archive.outcome", summary)
        self.assertNotIn("events.jsonl", summary)
        self.assertNotIn("capture.wav", summary)
        self.assertNotIn("run.log", summary)


class LaunchDiagnostics(unittest.TestCase):
    def test_apk_checks_module_and_harness(self):
        with tempfile.TemporaryDirectory() as folder:
            apk = Path(folder) / "app.apk"
            for marker in (b"not a harness", diag.MARKER):
                with zipfile.ZipFile(apk, "w") as archive:
                    archive.writestr("assets/public/index.html", '<script type="module" src="/assets/index.js"></script>')
                    archive.writestr("assets/public/assets/index.js", marker)
                if marker == diag.MARKER:
                    self.assertRegex(diag.verify_apk(apk), r"^[a-f0-9]{64}$")
                else:
                    with self.assertRaises(ValueError):
                        diag.verify_apk(apk)

    def test_serial_requires_exact_unambiguous_launch_trace(self):
        trace = b"+ adb -s emulator-5554 shell am start -W -n io.labx.vivian/.MainActivity \n"
        self.assertEqual(diag.find_serial(trace), "emulator-5554")
        self.assertIsNone(diag.find_serial(trace + trace.replace(b"5554", b"5556")))
        self.assertIsNone(diag.find_serial(b"+ adb -s device shell am start -W -n io.labx.vivian/.MainActivity\n"))

    def test_snapshot_is_bounded_and_read_only_targeted(self):
        with patch.object(diag.subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, b"x" * 10000)
            result = diag.snapshot("emulator-5554", [("sample", ["shell", "dumpsys", "activity"])], 200)
            self.assertLessEqual(len(result), 200)
            _, header, raw = result.split(b"\n", 2)
            self.assertIn(b"source_bytes=10000", header)
            self.assertIn(f"stored_bytes={len(raw)} ".encode(), header)
            self.assertIn(b"selection=head truncated=true", header)
            self.assertTrue(raw and raw == b"x" * len(raw))
            self.assertEqual(run.call_args.args[0], ["adb", "-s", "emulator-5554", "shell", "dumpsys", "activity"])
            self.assertEqual(diag.snapshot("unknown", [], 200), b"")

    def test_recent_logcat_retains_tail_with_explicit_truncation(self):
        source = b"OLD_START\n" + b"x" * (140 * 1024) + b"\nLATEST_END"
        with patch.object(diag.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, source)):
            result = diag.snapshot("emulator-5554", [("recent_logcat", ["logcat", "-d"])])
            _, header, raw = result.split(b"\n", 2)
            self.assertEqual(len(raw), 128 * 1024)
            self.assertEqual(raw, source[-128 * 1024:])
            self.assertIn(f"source_bytes={len(source)} ".encode(), header)
            self.assertIn(b"stored_bytes=131072 selection=tail truncated=true", header)
            self.assertNotIn(b"OLD_START", raw)
            self.assertTrue(raw.endswith(b"LATEST_END"))
            small = diag.snapshot("emulator-5554", [("recent_logcat", ["logcat", "-d"])], 200)
            _, header, raw = small.split(b"\n", 2)
            self.assertLessEqual(len(small), 200)
            self.assertIn(f"stored_bytes={len(raw)} ".encode(), header)
            self.assertTrue(raw.endswith(b"LATEST_END"))
            self.assertEqual(diag.snapshot("emulator-5554", [("recent_logcat", ["logcat", "-d"])], 1), b"")

    def test_untruncated_snapshot_reports_exact_size(self):
        with patch.object(diag.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"short")):
            result = diag.snapshot("emulator-5554", [("recent_logcat", ["logcat", "-d"])])
            self.assertIn(b"source_bytes=5 stored_bytes=5 selection=tail truncated=false", result)
            self.assertTrue(result.endswith(b"short"))

    def test_workflow_wires_private_diagnostics_before_reporter(self):
        source = WORKFLOW.read_text()
        self.assertIn("android_a01_diagnostics.py verify-apk", source)
        body = step_body(source, "Execute Android A-01 using unchanged MiniTools")
        self.assertLess(body.index("android_a01_diagnostics.py run"), body.index("android_a01_report.py"))
        self.assertNotIn("cat test/reports/android/run.log", body)


if __name__ == "__main__":
    unittest.main()
