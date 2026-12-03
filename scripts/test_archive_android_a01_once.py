"""Offline private A-01 archive wiring tests (no network or emulator)."""
import contextlib
from io import StringIO
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

os.environ.setdefault("GITHUB_REPOSITORY", "xenixcom/vivian")
os.environ.setdefault("GITHUB_RUN_ID", "123")
os.environ.setdefault("GITHUB_RUN_ATTEMPT", "1")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import archive_android_a01_once as wrapper


class ArchiveWiring(unittest.TestCase):
    def test_archive_uses_private_existing_agent_and_run_branch(self):
        calls = []
        def gh(endpoint, method="GET", body=None):
            calls.append((endpoint, method, body))
            if method == "GET":
                return {"object": {"sha": "base-sha"}}
            return {}
        with patch.object(wrapper.agent, "private") as private, \
             patch.object(wrapper.agent, "gh", side_effect=gh), \
             patch.object(wrapper.agent, "archive_a01_evidence",
                          return_value={"archive_complete": True,
                                        "archive_manifest": ".remote-session/evidence/a01-new/manifest.json"}) as evidence, \
             patch.object(wrapper, "verify_manifest", return_value=True) as verify:
            complete, result = wrapper.archive()
        private.assert_called_once_with()
        verify.assert_called_once_with(result)
        evidence.assert_called_once_with(wrapper.agent.ROOT / "test/reports/android", set())
        self.assertTrue(complete)
        self.assertEqual(calls[0][1], "GET")
        self.assertEqual(calls[1][1], "POST")
        self.assertEqual(calls[1][2]["ref"], f"refs/heads/{wrapper.agent.BRANCH}")
        self.assertEqual(result["archive_complete"], True)

    def test_pre_case_failure_archives_log_without_claiming_complete(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "test/reports/android"
            base.mkdir(parents=True)
            (base / "run.log").write_bytes(b"[FAIL] setup failed\\n")
            with (patch.object(wrapper.agent, "ROOT", root),
                  patch.object(wrapper.agent, "private"),
                  patch.object(wrapper.agent, "gh", return_value={"object": {"sha": "base"}}),
                  patch.object(wrapper.agent, "archive_a01_evidence",
                               return_value={"archive_complete": False}) as evidence,
                  patch.object(wrapper, "verify_manifest", return_value=True)):
                complete, _ = wrapper.archive()
            self.assertFalse(complete)
            placeholder = base / f"a01-precase-{wrapper.agent.RUN}-{wrapper.agent.ATTEMPT}"
            self.assertTrue(placeholder.is_dir())
            evidence.assert_called_once_with(base, set())

    def test_existing_a01_report_is_not_replaced_by_placeholder(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "test/reports/android"
            (base / "a01-existing").mkdir(parents=True)
            (base / "run.log").write_bytes(b"[FAIL] recorder failed\\n")
            with (patch.object(wrapper.agent, "ROOT", root),
                  patch.object(wrapper.agent, "private"),
                  patch.object(wrapper.agent, "gh", return_value={"object": {"sha": "base"}}),
                  patch.object(wrapper.agent, "archive_a01_evidence",
                               return_value={"archive_complete": False}) as evidence,
                  patch.object(wrapper, "verify_manifest", return_value=True)):
                complete, _ = wrapper.archive()
            self.assertFalse(complete)
            self.assertEqual(sorted(p.name for p in base.glob("a01-*")),
                             ["a01-existing"])
            evidence.assert_called_once_with(base, set())

    def test_precase_failure_archives_real_log_chunks_and_incomplete_manifest(self):
        import base64
        import hashlib
        import json
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "test/reports/android"
            base.mkdir(parents=True)
            raw_log = b"[FAIL] setup before A-01 evidence directory\\n" + b"x" * 520000
            (base / "run.log").write_bytes(raw_log)
            uploads = []
            def fake_gh(endpoint, method="GET", body=None):
                if method == "GET":
                    if "/contents/" in endpoint:
                        requested = endpoint.split("/contents/", 1)[1].split("?ref=", 1)[0]
                        matching = [data for uploaded, data in uploads
                                    if uploaded.split("/contents/", 1)[1] == requested]
                        if not matching:
                            raise RuntimeError("missing archived file")
                        return {"encoding": "base64",
                                "content": base64.b64encode(matching[-1]).decode()}
                    return {"object": {"sha": "base-sha"}}
                if method == "POST":
                    return {"ref": body["ref"]}
                if method == "PUT":
                    uploads.append((endpoint, base64.b64decode(body["content"])))
                    return {"content": {"sha": "mock"}}
                raise AssertionError(f"Unexpected API method: {method}")
            with (patch.object(wrapper.agent, "ROOT", root),
                  patch.object(wrapper.agent, "private"),
                  patch.object(wrapper.agent, "gh", side_effect=fake_gh)):
                complete, result = wrapper.archive()
            self.assertFalse(complete)
            self.assertFalse(result["archive_complete"])
            self.assertEqual([entry["name"] for entry in result["archive_files"]], ["run.log"])
            self.assertEqual(result["archive_files"][0]["sha256"], hashlib.sha256(raw_log).hexdigest())
            self.assertGreater(len(uploads), 2)
            manifest_endpoint, manifest_raw = uploads[-1]
            self.assertTrue(manifest_endpoint.endswith("/manifest.json"))
            manifest = json.loads(manifest_raw)
            self.assertFalse(manifest["complete"])
            self.assertEqual([entry["name"] for entry in manifest["files"]], ["run.log"])
            chunks = uploads[:-1]
            self.assertEqual(b"".join(blob for _, blob in chunks), raw_log)
            self.assertEqual(sum(len(blob) for _, blob in chunks), len(raw_log))
            for metadata, (endpoint, blob) in zip(manifest["files"][0]["parts"], chunks):
                self.assertTrue(endpoint.endswith(metadata["path"]))
                self.assertEqual(metadata["sha256"], hashlib.sha256(blob).hexdigest())
            self.assertEqual(manifest["files"][0]["sha256"], hashlib.sha256(raw_log).hexdigest())

    def test_tampered_readback_manifest_rejects_archive(self):
        import base64
        import json
        result = {
            "archive_manifest": ".remote-session/evidence/a01-123/manifest.json",
            "archive_complete": False,
            "archive_files": [{"name": "run.log", "bytes": 3, "sha256": "abc"}],
        }
        manifest = {
            "schema": 1, "run": wrapper.agent.RUN,
            "attempt": wrapper.agent.ATTEMPT, "complete": False,
            "files": [{"name": "run.log", "bytes": 3, "sha256": "tampered",
                       "parts": [{"bytes": 3}]}],
        }
        encoded = base64.b64encode(json.dumps(manifest).encode()).decode()
        with patch.object(wrapper.agent, "gh",
                          return_value={"encoding": "base64", "content": encoded}):
            with self.assertRaisesRegex(ValueError, "fingerprint mismatch"):
                wrapper.verify_manifest(result)

    def test_corrupted_private_chunk_fails_closed(self):
        import base64
        import hashlib
        import json
        from unittest.mock import patch
        data = b"good"
        prefix = ".remote-session/evidence/a01-123"
        part_name = f"{prefix}/run.log.part-0000"
        manifest = {
            "schema": 1, "run": wrapper.agent.RUN, "attempt": wrapper.agent.ATTEMPT,
            "complete": False,
            "files": [{"name": "run.log", "bytes": 4,
                       "sha256": hashlib.sha256(data).hexdigest(),
                       "parts": [{"path": part_name, "bytes": 4,
                                  "sha256": hashlib.sha256(data).hexdigest()}]}],
        }
        result = {"archive_manifest": f"{prefix}/manifest.json", "archive_complete": False,
                  "archive_files": [{"name": "run.log", "bytes": 4,
                                     "sha256": hashlib.sha256(data).hexdigest()}]}
        def fake_gh(endpoint):
            blob = json.dumps(manifest).encode() if endpoint.endswith("/manifest.json?ref=" + wrapper.agent.BRANCH) else b"evil"
            return {"encoding": "base64", "content": base64.b64encode(blob).decode()}
        with patch.object(wrapper.agent, "gh", side_effect=fake_gh):
            with self.assertRaisesRegex(ValueError, "part fingerprint mismatch"):
                wrapper.verify_manifest(result)

    def test_missing_readback_manifest_fails_closed(self):
        result = {
            "archive_manifest": ".remote-session/evidence/a01-123/manifest.json",
            "archive_complete": False,
            "archive_files": [],
        }
        with patch.object(wrapper.agent, "gh", side_effect=RuntimeError("404")):
            with self.assertRaisesRegex(RuntimeError, "404"):
                wrapper.verify_manifest(result)

    def test_missing_wav_cannot_report_complete(self):
        with patch.object(wrapper, "archive",
                          return_value=(False, {"archive_complete": False})):
            stdout = StringIO()
            with contextlib.redirect_stdout(stdout):
                code = wrapper.main()
        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue().strip(), "[A01_ARCHIVE] complete=false\n[A01_ARCHIVE] retained=false")

    def test_partial_archive_reports_retained_but_still_fails(self):
        with patch.object(wrapper, "archive",
                          return_value=(False, {
                              "archive_complete": False,
                              "archive_manifest": ".remote-session/evidence/a01-precase/manifest.json",
                              "archive_files": [{"name": "run.log"}],
                          })):
            stdout = StringIO()
            with contextlib.redirect_stdout(stdout):
                code = wrapper.main()
        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(),
                         "[A01_ARCHIVE] complete=false\n[A01_ARCHIVE] retained=true\n")

    def test_private_upload_error_does_not_leak_sensitive_data(self):
        with patch.object(wrapper, "archive",
                          side_effect=RuntimeError("secret_token ABC private/logs")):
            stdout = StringIO()
            with contextlib.redirect_stdout(stdout):
                code = wrapper.main()
        self.assertEqual(code, 1)
        self.assertNotIn("ABC", stdout.getvalue())
        self.assertEqual(stdout.getvalue().strip(), "[A01_ARCHIVE] complete=false\n[A01_ARCHIVE] retained=false")

    def test_success_outputs_only_fixed_status_and_private_manifest_location(self):
        manifest = ".remote-session/evidence/a01-123/manifest.json"
        with patch.object(wrapper, "archive",
                          return_value=(True, {"archive_complete": True,
                                               "archive_manifest": manifest,
                                               "archive_files": [{"name": "run.log"}]})):
            stdout = StringIO()
            with contextlib.redirect_stdout(stdout):
                code = wrapper.main()
        self.assertEqual(code, 0)
        self.assertEqual(stdout.getvalue(),
                         "[A01_ARCHIVE] complete=true\n[A01_ARCHIVE] retained=true\n")


if __name__ == "__main__":
    unittest.main()
