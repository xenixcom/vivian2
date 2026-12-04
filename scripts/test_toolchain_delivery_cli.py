"""Offline CLI delivery regression using real Git/files and simulated gh replies."""
import base64
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import toolchain_a01_health_evidence as a01
import toolchain_selftest_evidence as selftest
import toolchain_system_health_evidence as health
import test_toolchain_a01_health_evidence as fixtures


class DeliveryCLITests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "checkout"
        self.root.mkdir()
        self.runner = Path(temp.name) / "runner"
        self.runner.mkdir()
        self.tone = self.root / "test/core/assets/tone.wav"
        self.tone.parent.mkdir(parents=True)
        self.tone.write_bytes(b"tone")
        self.real_run = subprocess.run
        for args in (["init", "-q"], ["add", "."],
                     ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                      "commit", "-qm", "synthetic fixture"]):
            self.real_run(["git", *args], cwd=self.root, check=True, capture_output=True)
        self.sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.root).decode().strip()
        self.enterContext(patch.dict(os.environ, {
            "PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/tmp"),
            "GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": "fixture/local",
            "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": self.sha,
            "RUNNER_TEMP": str(self.runner), "A01_ORIGINAL_ARCHIVE": "success"}, clear=True))
        spec = importlib.util.spec_from_file_location("android_remote_session", Path(__file__).with_name("android_remote_session.py"))
        self.agent = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.agent)
        self.enterContext(patch.dict(sys.modules, {"android_remote_session": self.agent}))
        self.enterContext(patch.object(a01, "ROOT", self.root))
        self.enterContext(patch.object(selftest, "ROOT", self.root))
        self.enterContext(patch.object(a01.sys, "platform", "linux"))
        self.data, self.calls, self.writes = {}, [], []
        self.private, self.lost, self.corrupt = True, False, ""
        self.enterContext(patch.object(self.agent.subprocess, "run", side_effect=self.transport))
        self.enterContext(patch.object(self.agent.time, "sleep"))

    def transport(self, args, **kwargs):
        if args[0] == "git":
            return self.real_run(args, **kwargs)
        self.assertEqual(args[:3], ["gh", "api", "--method"])
        method, endpoint = args[3:5]
        self.calls.append((method, endpoint))
        key = endpoint.split("?ref=")[0]
        def ok(obj):
            return subprocess.CompletedProcess(args, 0, json.dumps(obj), "")
        def error(code):
            return subprocess.CompletedProcess(args, 1, "", f"HTTP {code}")
        if method == "GET" and key == self.agent.API:
            return ok({"private": self.private})
        self.assertTrue(self.private, "content access on non-private repository")
        if method == "GET" and key.endswith("/git/ref/heads/main"):
            return ok({"object": {"sha": "b" * 40}})
        if method == "POST" and key.endswith("/git/refs"):
            return ok({})
        if method == "GET":
            self.assertTrue(endpoint.endswith("?ref=" + self.agent.BRANCH))
            if key not in self.data:
                return error(404)
            raw = self.data[key] + (b"corrupt" if self.corrupt and key.endswith(self.corrupt) else b"")
            return ok({"encoding": "base64", "content": base64.b64encode(raw).decode()})
        if method == "PUT":
            body = json.loads(kwargs["input"])
            self.assertEqual(body["branch"], self.agent.BRANCH)
            if key in self.data:
                return error(422)
            self.data[key] = base64.b64decode(body["content"])
            self.writes.append(key)
            if self.lost:
                self.lost = False
                return error(503)
            return ok({})
        self.fail(f"unexpected transport operation: {method}")

    def cli(self, module, *args):
        out = io.StringIO()
        with patch.object(sys, "argv", [module.__file__, *args]), contextlib.redirect_stdout(out):
            rc = module.main()
        return rc, out.getvalue()

    def repeat_fixture(self):
        for i in (1, 2):
            f = fixtures.A01HealthEvidenceTests()
            f.setUp()
            self.addCleanup(f.doCleanups)
            name = f"a01-round{i}"
            f.report.rename(f.parent / name)
            f.report = f.parent / name
            f.scope.update(captureId=name, sourceSha=self.sha)
            f.d["pcm"]["scope"] = dict(f.scope)
            f.save()
            dest = self.runner / f"l06c-evidence/round-{i}"
            dest.mkdir(parents=True)
            shutil.copytree(f.report, dest / name)
            shutil.copyfile(f.parent / "run.log", dest / "run.log")
            shutil.copytree(f.side, dest / "system-health")
            self.data[self.agent.API + "/contents/.remote-session/evidence/" + name + "/manifest.json"] = health.encode(f.original)

    def manifests(self):
        return [path for path in self.writes if path.endswith("/manifest.json")]

    def test_snapshot_identity_and_exclusive(self):
        parent = self.root / "test/reports/android"
        parent.mkdir(parents=True)
        (parent / (a01.SIDE + "old")).mkdir()
        self.assertEqual(self.cli(a01, "snapshot", "android")[0], 0)
        saved = json.loads(a01.snapshot_path("android").read_bytes())
        self.assertEqual(saved["sha"], self.sha)
        self.assertEqual(saved["before"], [a01.SIDE + "old"])
        self.assertEqual(self.cli(a01, "snapshot", "android")[0], 1)
        self.assertFalse(self.calls)

    def test_snapshot_dirty_source(self):
        self.tone.write_bytes(b"tamper")
        self.assertEqual(self.cli(a01, "snapshot", "android")[0], 1)
        self.assertFalse(a01.snapshot_path("android").exists())

    def test_repeat_lost_write_response(self):
        self.repeat_fixture()
        self.lost = True
        rc, out = self.cli(a01, "deliver", "android", "repeat")
        self.assertEqual(rc, 0, out)
        self.assertIn("write confirmed by readback", out)
        self.assertEqual(len(self.manifests()), 2)

    def test_repeat_partial_readback(self):
        self.repeat_fixture()
        self.corrupt = "a01-round1/hal.log.part-0000"
        rc, out = self.cli(a01, "deliver", "android", "repeat")
        self.assertEqual(rc, 1, out)
        self.assertIn("1 INCOMPLETE", out)
        self.assertIn("2 COMPLETE", out)
        self.assertEqual(len(self.manifests()), 1)

    def test_original_archive_gate_and_public_guard(self):
        self.repeat_fixture()
        with patch.dict(os.environ, {"A01_ORIGINAL_ARCHIVE": "failure"}):
            self.assertEqual(self.cli(a01, "deliver", "android", "repeat")[0], 1)
        self.assertFalse(self.calls)
        self.private = False
        self.assertEqual(self.cli(a01, "deliver", "android", "repeat")[0], 1)
        self.assertFalse(self.writes)
        self.assertTrue(self.calls)
        self.assertTrue(all(path == self.agent.API for _, path in self.calls))

    def test_selftest_missing_health_preserves_original_archive(self):
        folder = selftest.folder_path()
        folder.mkdir()
        for name in selftest.NAMES:
            (folder / name).write_bytes(b"synthetic")
        (folder / "metadata.json").write_text(json.dumps({"schema": 1, "source_sha": self.sha,
            "host": "linux", "target": "android", "child_exit": 0, "verified_status": "PASS"}))
        rc, out = self.cli(selftest, "archive", "android")
        self.assertEqual(rc, 1, out)
        self.assertIn("SELFTEST_ARCHIVE_READBACK PASS", out)
        self.assertIn("SELFTEST_HEALTH_DELIVERY UNAVAILABLE", out)
        self.assertEqual(len(self.manifests()), 1)
