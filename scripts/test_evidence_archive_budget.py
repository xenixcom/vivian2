"""Offline budget and lossless archive checks; no GitHub or device required."""
import base64
import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from test_android_remote_session import agent


class EvidenceBudgetTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, {}, clear=True).start()

    def test_defaults_and_explicit_large_recording_budget(self):
        self.assertEqual(agent.evidence_budget(), {"max_file_bytes": 64_000_000,
                         "max_total_bytes": 128_000_000, "chunk_bytes": 750_000})
        with patch.dict(os.environ, {"VIVIAN_EVIDENCE_MAX_FILE_BYTES": "1000000000",
                                    "VIVIAN_EVIDENCE_MAX_TOTAL_BYTES": "3000000000"}):
            self.assertEqual(agent.evidence_budget()["max_total_bytes"], 3_000_000_000)

    def test_invalid_budgets_fail_closed(self):
        for raw in ("", "0", "-1", "1.5", "NaN", "10MB", " 100", "1e8"):
            with self.subTest(raw=raw), patch.dict(os.environ, {"VIVIAN_EVIDENCE_MAX_FILE_BYTES": raw}):
                with self.assertRaisesRegex(ValueError, "Invalid evidence budget"):
                    agent.evidence_budget()
        with patch.dict(os.environ, {"VIVIAN_EVIDENCE_MAX_TOTAL_BYTES": "1"}):
            with self.assertRaisesRegex(ValueError, "Invalid evidence budget"):
                agent.evidence_budget()

    def test_36mb_report_lossless_roundtrip(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            report = base / "a03-large"
            report.mkdir()
            # Deterministic nonempty binary files; transport test, not acoustic validation.
            sizes = {"capture.wav": 3_600_000, "pause-first.wav": 1_800_000,
                     "pause-second.wav": 1_800_000, "paused-stimulus.wav": 5_650_000,
                     "ref-before.wav": 1_764_044, "ref-after.wav": 1_764_044,
                     "ref-joined.wav": 3_528_044, "segment-before.wav": 1_800_000,
                     "segment-after.wav": 1_800_000, "segment-joined.wav": 3_600_000}
            block = bytes(range(256))
            def write(path, size):
                path.write_bytes((block * ((size + 255) // 256))[:size])
            for name, size in sizes.items():
                write(report / name, size)
            write(base / "run.log", 10_000_000)
            (report / "evidence.json").write_text(json.dumps({"schema": 1, "case": "A-03",
                "status": "NOT_TESTED", "required": list(sizes)}))
            stored = {}
            def put(endpoint, body):
                self.assertNotIn(endpoint, stored)
                stored[endpoint] = base64.b64decode(body["content"])
            def get(endpoint, *args, **kwargs):
                return {"encoding": "base64", "content": base64.b64encode(stored[endpoint.split("?ref=")[0]]).decode()}
            with patch.object(agent, "private"), patch.object(agent, "put_private", side_effect=put), patch.object(agent, "gh", side_effect=get):
                result = agent.archive_a01_evidence(base, set(), case_id="A-03")
                agent.verify_archive_readback(result)
                self.assertTrue(result["archive_complete"])
                self.assertTrue(result["archive_readback_verified"])
                self.assertEqual(result["declared_status"], "NOT_TESTED")
                total = sum(f["bytes"] for f in result["archive_files"])
                self.assertGreater(total, 36_000_000)
                self.assertTrue(list(stored)[-1].endswith("/manifest.json"))
                manifest = json.loads(stored[list(stored)[-1]])
                self.assertEqual(manifest["archive_budget"], result["archive_budget"])
                for f in manifest["files"]:
                    original = (base / f["name"] if f["name"] == "run.log" else report / f["name"]).read_bytes()
                    recovered = b"".join(stored[f"{agent.API}/contents/{p['path']}"] for p in f["parts"])
                    self.assertEqual(recovered, original)
                    self.assertEqual(hashlib.sha256(recovered).hexdigest(), f["sha256"])
                print(f"[ARCHIVE_ROUNDTRIP] bytes={total} files={len(result['archive_files'])} chunks={len(stored)-1}")
                result.pop("archive_readback_verified")
                manifest["archive_budget"]["max_total_bytes"] += 1
                stored[list(stored)[-1]] = json.dumps(manifest).encode()
                with self.assertRaisesRegex(ValueError, "budget mismatch"):
                    agent.verify_archive_readback(result)
                self.assertNotIn("archive_readback_verified", result)

    def test_custom_total_and_file_budget_reject_before_upload(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            report = base / "a01-budget"
            report.mkdir()
            (base / "run.log").write_bytes(b"l" * 60)
            (report / "capture.wav").write_bytes(b"w" * 60)
            for file_limit, total_limit in ((50, 200), (100, 110)):
                with self.subTest(file_limit=file_limit), patch.dict(os.environ, {
                        "VIVIAN_EVIDENCE_MAX_FILE_BYTES": str(file_limit),
                        "VIVIAN_EVIDENCE_MAX_TOTAL_BYTES": str(total_limit)}), patch.object(agent, "put_private") as put:
                    with self.assertRaisesRegex(ValueError, "safety limit"):
                        agent.archive_a01_evidence(base, set())
                    put.assert_not_called()

    def test_growing_file_rejected_before_excess_chunk_upload(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            report = base / "a01-growth"
            report.mkdir()
            wav = report / "capture.wav"
            wav.write_bytes(b"a" * (agent.EVIDENCE_CHUNK_BYTES + 5))
            calls = []
            def put(endpoint, body):
                calls.append(endpoint)
                with wav.open("ab") as stream:
                    stream.write(b"extra")
            with patch.object(agent, "put_private", side_effect=put):
                with self.assertRaisesRegex(RuntimeError, "grew during archive"):
                    agent.archive_a01_evidence(base, set())
            self.assertEqual(len(calls), 1)
            self.assertFalse(any(p.endswith("manifest.json") for p in calls))
