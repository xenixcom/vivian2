"""Offline evidence tests; no runner, emulator, or network access."""
import base64
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import toolchain_selftest_evidence as evidence
# Keep the existing offline CI test entrypoint inclusive of diagnostic archive fixtures.
from test_toolchain_system_health_evidence import HealthEvidenceTests, CLI
from test_toolchain_a01_health_evidence import A01HealthEvidenceTests
from test_toolchain_delivery_cli import DeliveryCLITests

SHA = "a" * 40


class FakeAgent:
    API = "repos/mock/private"
    BRANCH = "test-run"
    RUN, ATTEMPT = "123", "1"

    def __init__(self):
        self.objects = {}
        self.writes = []
        self.corrupt = None
        self.is_private = True

    def private(self):
        if not self.is_private:
            raise ValueError("not private")

    def put_private(self, endpoint, body):
        self.private()
        assert endpoint not in self.objects
        self.objects[endpoint] = base64.b64decode(body["content"])
        self.writes.append(endpoint)

    def gh(self, endpoint, method="GET", body=None):
        self.private()
        if method == "POST":
            return {}
        if endpoint.endswith("/git/ref/heads/main"):
            return {"object": {"sha": SHA}}
        key = endpoint.split("?ref=")[0]
        raw = self.objects[key]
        if self.corrupt and key.endswith(self.corrupt):
            raw += b"corrupt"
        return {"encoding": "base64", "content": base64.b64encode(raw).decode()}


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.agent = FakeAgent()
        for name in evidence.NAMES:
            (self.folder / name).write_bytes(b"sample")
        (self.folder / "metadata.json").write_text(json.dumps({
            "schema": 1, "source_sha": SHA, "host": "linux", "target": "android",
            "child_exit": 0, "verified_status": "PASS"}))

    def archive(self):
        return evidence.archive(self.agent, self.folder, SHA, "linux", "android")

    def manifest(self):
        return json.loads(self.agent.objects[self.agent.API + "/contents/" +
                                             evidence.PREFIX + "/manifest.json"])

    def test_complete_and_readback(self):
        (self.folder / "cli.log").write_bytes(b"x" * (evidence.CHUNK + 1))
        self.assertEqual(self.archive(), (True, "PASS"))
        self.assertTrue(self.manifest()["complete"])
        self.assertTrue(self.agent.writes[-1].endswith("/manifest.json"))
        self.assertEqual(len(next(x for x in self.manifest()["files"] if x["name"] == "cli.log")["parts"]), 2)

    def test_partial_retained_but_not_complete(self):
        (self.folder / "report.json").unlink()
        self.assertEqual(self.archive(), (False, "PASS"))
        self.assertEqual(self.manifest()["omitted"], ["report.json"])

    def test_test_failure_distinct_from_archive(self):
        meta = json.loads((self.folder / "metadata.json").read_text())
        meta.update(child_exit=1, verified_status="FAIL")
        (self.folder / "metadata.json").write_text(json.dumps(meta))
        self.assertEqual(self.archive(), (True, "FAIL"))

    def test_wrong_source_fails(self):
        meta = json.loads((self.folder / "metadata.json").read_text())
        meta["source_sha"] = "b" * 40
        (self.folder / "metadata.json").write_text(json.dumps(meta))
        self.assertEqual(self.archive(), (False, "FAIL"))

    def test_corrupt_chunk_fails(self):
        self.agent.corrupt = "cli.log.part-0000"
        with self.assertRaises(ValueError):
            self.archive()

    def test_corrupt_manifest_fails(self):
        self.agent.corrupt = "manifest.json"
        with self.assertRaises(ValueError):
            self.archive()

    def test_private_guard(self):
        self.agent.is_private = False
        with self.assertRaises(ValueError):
            self.archive()
        self.assertEqual(self.agent.writes, [])

    def test_symlink_not_archived(self):
        (self.folder / "run.log").unlink()
        (self.folder / "run.log").symlink_to(self.folder / "cli.log")
        self.assertEqual(self.archive(), (False, "PASS"))
        self.assertIn("run.log", self.manifest()["omitted"])

    def test_oversize_omitted(self):
        with patch.object(evidence, "MAX_FILE", 1024):
            (self.folder / "run.log").write_bytes(b"x" * 1025)
            self.assertEqual(self.archive(), (False, "PASS"))
            self.assertIn("run.log", self.manifest()["omitted"])

    def test_no_or_multiple_new_reports(self):
        a, b = self.folder / "a.json", self.folder / "b.json"
        self.assertFalse(evidence.copy_new_report({a}, {a}, self.folder))
        self.assertFalse(evidence.copy_new_report(set(), {a,b}, self.folder))
        a.write_bytes(b"new report")
        self.assertTrue(evidence.copy_new_report(set(), {a}, self.folder))
        self.assertEqual((self.folder / "report.json").read_bytes(), b"new report")

    def test_public_failure_does_not_emit_exception(self):
        stdout = io.StringIO()
        with patch("sys.argv", ["script", "run", "android"]), \
             patch.object(evidence, "folder_path", return_value=self.folder), \
             patch.object(evidence, "collect", side_effect=ValueError("private raw detail")), \
             contextlib.redirect_stdout(stdout):
            self.assertEqual(evidence.main(), 1)
        self.assertEqual(stdout.getvalue(), "SELFTEST_EVIDENCE FAIL\n")


class CollectTests(unittest.TestCase):
    """Real Git/filesystem and health collection; device and Node child results simulated."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "checkout"
        self.root.mkdir()
        self.runner = Path(temp.name) / "runner"
        self.runner.mkdir()
        self.parent = self.root / "test/reports/android"
        self.parent.mkdir(parents=True)
        self.reports = self.root / "test/reports/self-test"
        self.reports.mkdir()
        tone = self.root / "test/core/assets/tone.wav"
        tone.parent.mkdir(parents=True)
        tone.write_bytes(b"tone")
        self.real_run = subprocess.run
        for args in (["init", "-q"], ["add", "test/core/assets/tone.wav"],
                     ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                      "commit", "-qm", "synthetic fixture"]):
            self.real_run(["git", *args], cwd=self.root, check=True, capture_output=True)
        self.sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.root).decode().strip()
        self.enterContext(patch.dict(os.environ, {
            "GITHUB_ACTIONS": "true", "GITHUB_SHA": self.sha, "RUNNER_TEMP": str(self.runner),
            **dict.fromkeys(("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN",
                             "VIVIAN_TEST_TARGET"), "synthetic-value")}, clear=False))
        self.enterContext(patch.object(evidence, "ROOT", self.root))
        self.enterContext(patch.object(evidence.sys, "platform", "linux"))
        self.health = HealthEvidenceTests()
        self.health.setUp()
        self.addCleanup(self.health.doCleanups)
        self.health.d["scope"]["sourceSha"] = self.sha
        self.health.d["pcm"]["scope"] = dict(self.health.d["scope"])
        self.health.save()
        self.calls = []
        self.fast = False
        self.verbose = False
        self.child_exit = 0
        self.verifier_exit = 0
        self.verifier_stdout = b"SELFTEST_VERIFIED PASS_WITH_WARNING"
        self.report_count = 1
        self.health_present = True
        self.log_present = True
        self.tamper = False
        self.enterContext(patch.object(evidence.subprocess, "run", side_effect=self.run_child))

    def run_child(self, args, **kwargs):
        if args[0] == "git":
            return self.real_run(args, **kwargs)
        self.calls.append(args)
        self.assertEqual(kwargs["cwd"], self.root)
        for key in ("GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN", "VIVIAN_TEST_TARGET"):
            self.assertNotIn(key, kwargs["env"])
        if args == ["node", "--experimental-strip-types", "test/run.ts", "config"]:
            return subprocess.CompletedProcess(args, 0, json.dumps({"fast": self.fast, "verbose": self.verbose}).encode(), b"")
        if args == ["./run", "test", "self", "test", "android"]:
            for i in range(self.report_count):
                (self.reports / f"new-{i}.json").write_bytes(b"synthetic report")
            if self.log_present:
                (self.parent / "run.log").write_bytes(b"synthetic run log")
            if self.health_present:
                shutil.copytree(self.health.folder, self.parent / self.health.folder.name)
            kwargs["stdout"].write(CLI if self.health_present else b"[PASS] Audio loopback\n")
            kwargs["stderr"].write(b"synthetic private child stderr")
            if self.tamper:
                (self.root / "test/core/assets/tone.wav").write_bytes(b"tamper")
            return subprocess.CompletedProcess(args, self.child_exit)
        expected = ["node", "--experimental-strip-types", "scripts/verify_toolchain_selftest.mjs",
                    "linux", "android", str(evidence.folder_path()), str(self.child_exit)]
        self.assertEqual(args, expected)
        return subprocess.CompletedProcess(args, self.verifier_exit, self.verifier_stdout, b"synthetic private verifier stderr")

    def cli(self):
        stdout = io.StringIO()
        with patch.object(sys, "argv", ["script", "run", "android"]), contextlib.redirect_stdout(stdout):
            rc = evidence.main()
        return rc, stdout.getvalue()

    def meta(self):
        return json.loads((evidence.folder_path() / "metadata.json").read_text())

    def test_collect_fresh_report_and_health(self):
        (self.reports / "old.json").write_bytes(b"old")
        (self.parent / "system-health-stale").mkdir()
        self.assertEqual(self.cli(), (0, "SELFTEST_HEALTH_COLLECTION COLLECTED\nSELFTEST_STAGE PASS_WITH_WARNING\n"))
        folder = evidence.folder_path()
        self.assertEqual(set(p.name for p in folder.iterdir()), set(evidence.NAMES) | {"system-health"})
        self.assertEqual((folder / "report.json").read_bytes(), b"synthetic report")
        self.assertEqual(self.meta(), {"schema": 1, "source_sha": self.sha, "host": "linux", "target": "android",
                                     "child_exit": 0, "verified_status": "PASS_WITH_WARNING"})
        self.assertEqual(len(self.calls), 3)

    def test_missing_health_does_not_change_original_verdict(self):
        self.health_present = False
        self.assertEqual(self.cli(), (0, "SELFTEST_HEALTH_COLLECTION UNAVAILABLE\nSELFTEST_STAGE PASS_WITH_WARNING\n"))
        self.assertFalse((evidence.folder_path() / "system-health").exists())

    def test_invalid_health_does_not_change_original_verdict(self):
        (self.health.folder / "capture.wav").write_bytes(b"tamper")
        self.assertEqual(self.cli(), (0, "SELFTEST_HEALTH_COLLECTION INCOMPLETE\nSELFTEST_STAGE PASS_WITH_WARNING\n"))
        self.assertFalse((evidence.folder_path() / "system-health").exists())

    def test_stale_log_rejected_before_child(self):
        log = self.parent / "run.log"
        log.write_bytes(b"stale")
        self.assertEqual(self.cli(), (1, "SELFTEST_STAGE FAIL\n"))
        self.assertEqual(self.calls, [])
        self.assertEqual(log.read_bytes(), b"stale")

    def test_fast_config_rejected(self):
        self.fast = True
        self.assertEqual(self.cli(), (1, "SELFTEST_STAGE FAIL\n"))
        self.assertEqual(len(self.calls), 1)

    def test_verbose_config_rejected(self):
        self.verbose = True
        self.assertEqual(self.cli(), (1, "SELFTEST_STAGE FAIL\n"))
        self.assertEqual(len(self.calls), 1)

    def test_multiple_reports_rejected(self):
        self.report_count = 2
        self.assertEqual(self.cli()[0], 1)
        self.assertEqual(self.meta()["verified_status"], "FAIL")
        self.assertEqual(len(self.calls), 2)

    def test_missing_run_log_rejected(self):
        self.log_present = False
        self.assertEqual(self.cli()[0], 1)
        self.assertEqual(len(self.calls), 2)

    def test_verifier_rejection_preserves_failure_and_redacts_output(self):
        self.child_exit = 1
        self.verifier_exit = 1
        self.verifier_stdout = b"private verifier detail"
        self.assertEqual(self.cli(), (1, "SELFTEST_HEALTH_COLLECTION COLLECTED\nSELFTEST_STAGE FAIL\n"))
        self.assertEqual(self.meta()["child_exit"], 1)
        self.assertEqual(self.meta()["verified_status"], "FAIL")

    def test_dirty_source_after_child_rejected(self):
        self.tamper = True
        self.assertEqual(self.cli()[0], 1)
        self.assertEqual(len(self.calls), 2)

    def test_existing_stage_not_overwritten(self):
        folder = evidence.folder_path()
        folder.mkdir()
        (folder / "sentinel").write_bytes(b"keep")
        self.assertEqual(self.cli(), (1, "SELFTEST_EVIDENCE FAIL\n"))
        self.assertEqual((folder / "sentinel").read_bytes(), b"keep")
        self.assertEqual(self.calls, [])

if __name__ == "__main__":
    unittest.main()
