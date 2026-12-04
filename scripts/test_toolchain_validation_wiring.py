"""Static checks for six exact validation refs, no actual device or network."""
from pathlib import Path
import subprocess
import unittest
import re

ROOT = Path(__file__).resolve().parents[1] / ".github/workflows"
WORKFLOWS = {
    "linux-android": "vivian-linux-fast-regression.yml",
    "macos-ios": "vivian-ios-a01-recheck.yml",
    "macos-android": "vivian-android-a01-once.yml",
}

def block(source, name):
    return source.split("      - name: " + name + "\n", 1)[1].split("      - name: ", 1)[0]

class Wiring(unittest.TestCase):
    def test_exact_push_refs_and_own_path(self):
        for platform, filename in WORKFLOWS.items():
            with self.subTest(platform=platform):
                text = (ROOT / filename).read_text()
                trigger = text.split("\npermissions:", 1)[0]
                self.assertNotIn("experiment/linux-host-audio", trigger)
                self.assertIn("validation/toolchain-" + platform + "-selftest", trigger)
                self.assertIn("validation/toolchain-" + platform + "-a01", trigger)
                self.assertIn(".github/workflows/" + filename, trigger)
                for other in WORKFLOWS:
                    if other != platform:
                        self.assertNotIn("validation/toolchain-" + other + "-", trigger)
                self.assertIn("github.event.repository.private == false", text)

    def test_selftest_archive_and_cleanup_separate(self):
        for platform, filename in WORKFLOWS.items():
            text = (ROOT / filename).read_text()
            target = "ios" if platform.endswith("ios") else "android"
            selftest = block(text, "Independent full Self-Test")
            archive = block(text, "Archive Self-Test evidence privately")
            cleanup = block(text, "Confirm Self-Test cleanup")
            for step in (selftest, archive, cleanup):
                self.assertIn("refs/heads/validation/toolchain-" + platform + "-selftest", step)
            self.assertIn("toolchain_selftest_evidence.py run " + target, selftest)
            self.assertNotIn("GH_TOKEN", selftest)
            self.assertIn("toolchain_selftest_evidence.py archive " + target, archive)
            self.assertIn("secrets.REMOTE_MAILBOX_TOKEN", archive)
            self.assertIn("always()", archive)
            self.assertIn("devices clear all", cleanup)
            self.assertIn("test \"$rc\" -eq 0", cleanup)
            self.assertIn("registry not empty", cleanup)
            self.assertLess(text.index("Confirm Self-Test cleanup"), text.index("Archive Self-Test evidence privately"))

    def test_a01_gate_and_unchanged_entry(self):
        for platform, filename in WORKFLOWS.items():
            text = (ROOT / filename).read_text()
            name, entry = {
                "linux-android": ("Two independent CLI sessions on one emulator", "python3 scripts/linux_fast_regression.py"),
                "macos-ios": ("Execute unchanged Vivian A-01 on iOS", "./run test ios --test A-01"),
                "macos-android": ("Execute Android A-01 using unchanged MiniTools", "python3 scripts/android_a01_diagnostics.py run"),
            }[platform]
            a01 = block(text, name)
            self.assertIn("refs/heads/validation/toolchain-" + platform + "-a01", a01)
            self.assertNotIn("refs/heads/validation/toolchain-" + platform + "-selftest", a01)
            self.assertIn(entry, a01)
            self.assertLess(text.index("Verify private A-01 evidence destination"), text.index("Independent full Self-Test") if "linux" not in platform else text.index("Independent full Self-Test")) if "linux" not in platform else self.assertLess(text.index("Verify private evidence destination"), text.index("Independent full Self-Test"))
            self.assertIn('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', text)

    def test_ios_optional_summary_does_not_change_verdict(self):
        text = (ROOT / WORKFLOWS["macos-ios"]).read_text()
        body = block(text, "Execute unchanged Vivian A-01 on iOS")
        self.assertIn("evidence_summary(diagnostic)", body)
        self.assertIn("IOS_STOP_EVIDENCE_STATUS", body)
        self.assertIn("sys.exit(0 if rc==0 and api and cleanup else 1)", body)

    def test_shell_blocks_parse(self):
        for filename in WORKFLOWS.values():
            lines = (ROOT / filename).read_text().splitlines()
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
