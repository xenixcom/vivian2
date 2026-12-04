"""Offline evidence tests; no runner, emulator, or network access."""
import base64
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import toolchain_selftest_evidence as evidence
# Keep the existing offline CI test entrypoint inclusive of diagnostic archive fixtures.
from test_toolchain_system_health_evidence import HealthEvidenceTests
from test_toolchain_a01_health_evidence import A01HealthEvidenceTests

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

if __name__ == "__main__":
    unittest.main()
