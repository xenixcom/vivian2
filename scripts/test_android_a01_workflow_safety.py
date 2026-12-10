"""Offline checks for expensive Android A-01 workflow safety (no emulator/network)."""
from pathlib import Path
import tempfile
import zipfile
from unittest.mock import patch
import android_a01_diagnostics as diag
import subprocess
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/vivian-validation.yml"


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
        source = WORKFLOW.read_text()
        cls.source = source.split("\n  macos-android:\n", 1)[1].split("\n  macos-ios:\n", 1)[0]

    def test_private_mailbox_checked_before_provision(self):
        check = step_body(self.source, "Verify private evidence destination")
        self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", check)
        self.assertIn(".private == true and .permissions.push == true", check)
        self.assertLess(self.source.index("Verify private evidence destination"),
                        self.source.index("Provision Android SDK and emulator"))

    def test_archive_runs_after_case_even_on_failure(self):
        product = step_body(self.source, "Execute selected product case")
        archive = step_body(self.source, "Archive product evidence privately")
        self.assertIn("product_case_evidence.py run android", product)
        self.assertNotIn("GH_TOKEN:", product)
        self.assertIn("always()", archive)
        self.assertIn("steps.product.outcome == 'failure'", archive)
        self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", archive)
        self.assertIn("product_case_evidence.py archive android", archive)
        self.assertLess(self.source.index("Execute selected product case"),
                        self.source.index("Archive product evidence privately"))

    def test_preflight_shell_parses(self):
        script = block_script(step_body(self.source, "Verify private evidence destination"))
        result = subprocess.run(["bash", "-n"], input=script, text=True,
                                capture_output=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)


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

if __name__ == "__main__":
    unittest.main()
