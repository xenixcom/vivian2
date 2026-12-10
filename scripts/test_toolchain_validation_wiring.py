"""Static checks for the unified validation entry, no actual device or network."""
from pathlib import Path
import subprocess
import unittest
import re
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import toolchain_validation_cleanup as resources
from unittest.mock import patch
import tempfile
import json

ROOT = Path(__file__).resolve().parents[1] / ".github/workflows"
WORKFLOW = ROOT / "vivian-validation.yml"
PLATFORMS = ("linux-android", "macos-android", "macos-ios")

def jobs():
    text = WORKFLOW.read_text().split("\njobs:\n", 1)[1]
    return dict((p, re.split(r"\n  [a-z-]+:\n", text.split("  " + p + ":\n", 1)[1], maxsplit=1)[0])
                for p in PLATFORMS)

def block(source, name):
    return source.split("      - name: " + name + "\n", 1)[1].split("      - name: ", 1)[0]

class Wiring(unittest.TestCase):
    def test_dispatch_selects_one_platform(self):
        source = WORKFLOW.read_text()
        trigger = source.split("\npermissions:", 1)[0]
        self.assertIn("workflow_dispatch:", trigger)
        self.assertNotIn("\n  push:", trigger)
        self.assertNotIn("refs/heads/", source)
        for platform, job in jobs().items():
            self.assertIn("inputs.platform == '" + platform + "'", job)
            self.assertIn("github.event.repository.private == false", job)

    def test_selftest_archive_and_cleanup_separate(self):
        for platform, job in jobs().items():
            target = "ios" if platform.endswith("ios") else "android"
            selftest = block(job, "Independent full Self-Test")
            archive = block(job, "Archive Self-Test evidence privately")
            cleanup = block(job, "Confirm Self-Test cleanup")
            for step in (selftest, archive, cleanup):
                self.assertIn("inputs.mode == 'selftest'", step)
            self.assertIn("toolchain_selftest_evidence.py run " + target, selftest)
            self.assertNotIn("GH_TOKEN", selftest)
            self.assertIn("toolchain_selftest_evidence.py archive " + target, archive)
            self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", archive)
            self.assertIn("always()", archive)
            self.assertIn("devices clear all", cleanup)
            self.assertIn("registry not empty", cleanup)
            self.assertLess(job.index("Confirm Self-Test cleanup"), job.index("Archive Self-Test evidence privately"))

    def test_product_case_and_retained_regression_independent(self):
        for platform, job in jobs().items():
            target = "ios" if platform.endswith("ios") else "android"
            product = block(job, "Execute selected product case")
            archive = block(job, "Archive product evidence privately")
            self.assertIn("inputs.mode == 'product'", product)
            self.assertIn("inputs.case", product)
            self.assertIn("product_case_evidence.py run " + target, product)
            self.assertNotIn("GH_TOKEN", product)
            self.assertIn("product_case_evidence.py archive " + target, archive)
            self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", archive)
            self.assertIn("always()", archive)
            self.assertIn('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', job)
        repeat = block(jobs()["linux-android"], "Two independent CLI sessions on one emulator")
        self.assertIn("inputs.mode == 'retained'", repeat)
        self.assertIn("python3 scripts/linux_fast_regression.py", repeat)

    def test_resource_checks_and_teardown(self):
        for platform, job in jobs().items():
            target = "ios" if platform.endswith("ios") else "android"
            self.assertIn("toolchain_validation_cleanup.py baseline " + target, job)
            self.assertIn("toolchain_validation_cleanup.py verify " + target, block(job, "Confirm Self-Test cleanup"))
            if platform == "linux-android":
                final = block(job, "Verify final resources before audio teardown")
                self.assertLess(final.index("toolchain_validation_cleanup.py verify"), final.index("pulseaudio --kill"))
                self.assertIn("VALIDATION_PA_STARTED", final)
                self.assertIn("steps.product.outcome", final)
            else:
                self.assertIn("toolchain_validation_cleanup.py verify " + target, block(job, "Verify final resources"))

    def test_resource_probe_rejects_running_devices_and_bad_inventory(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(resources, "ROOT", Path(tmp)):
            for data in ("", "List of devices attached\nemulator-5554 offline", "List of devices attached\nphysical device"):
                with self.subTest(data=data), self.assertRaises(ValueError):
                    resources.snapshot("darwin", "android", lambda *args: data)
            for state in ("Booted", "Booting", "Shutting Down"):
                with self.subTest(state=state), self.assertRaises(ValueError):
                    resources.snapshot("darwin", "ios", lambda *args: json.dumps({"devices":{"iOS":[{"state":state}]}}))
            result = resources.snapshot("darwin", "ios", lambda *args: json.dumps({"devices":{"iOS":[{"state":"Shutdown"}]}}) if args[0]=="xcrun" else "BlackHole 2ch")
            self.assertEqual(result, {"routes":["BlackHole 2ch","BlackHole 2ch"]})

    def test_shell_blocks_parse(self):
        for filename, job in jobs().items():
            lines = job.splitlines()
            for i,line in enumerate(lines):
                if line == "        run: |":
                    body = []
                    for row in lines[i+1:]:
                        if row.startswith("          "):
                            body.append(row[10:])
                        elif not row:
                            body.append("")
                        else:
                            break
                    result = subprocess.run(["bash", "-n"], input="\n".join(body)+"\n",
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, filename + ": " + result.stderr)

if __name__ == "__main__":
    unittest.main()
