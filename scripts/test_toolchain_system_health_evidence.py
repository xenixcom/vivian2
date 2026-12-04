"""Offline private archive contract fixtures; no real transport or emulator."""
import base64
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import toolchain_system_health_evidence as h

SHA = "a"*40
UUID = "11111111-2222-4333-8444-555555555555"
REF = h.digest(b"tone")
CLI = b"[PASS+WARNING] Audio loopback (details in run.log)\n[SYSTEM_HEALTH] capture=OBSERVED hal=INCOMPLETE\n"


class Agent:
    API, BRANCH, RUN, ATTEMPT = "repos/mock/private", "fixture", "123", "1"
    def __init__(self):
        self.data = {}
        self.writes = []
        self.corrupt = ""
        self.is_private = True
        self.original = {"complete": True, "run": self.RUN, "attempt": self.ATTEMPT,
                         "source_sha": SHA, "host": "linux", "target": "android",
                         "files": [{"name": "cli.log", "sha256": h.digest(CLI), "bytes": len(CLI)}]}
    def private(self):
        if not self.is_private:
            raise ValueError("not private")
    def gh(self, endpoint):
        self.private()
        key = endpoint.split("?ref=")[0]
        if key.endswith(h.ORIGINAL+"/manifest.json"):
            raw = h.encode(self.original)
        else:
            raw = self.data[key]
            if self.corrupt and key.endswith(self.corrupt):
                raw += b"corrupt"
        return {"encoding": "base64", "content": base64.b64encode(raw).decode()}
    def put_private(self, endpoint, body):
        self.private()
        assert endpoint not in self.data
        self.data[endpoint] = base64.b64decode(body["content"])
        self.writes.append(endpoint)


class HealthEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.parent = self.root/"reports"
        self.parent.mkdir()
        self.folder = self.parent/("system-health-"+UUID)
        self.folder.mkdir()
        self.dest = self.root/"staged"
        self.agent = Agent()
        self.raw = {"capture.wav": b"wav", "events.txt": b"events",
                    "hal.log": b"private log", "guest-clock.txt": b"1700000000.000"}
        scope = {"sessionId": UUID, "captureId": UUID, "bootId": UUID, "sourceSha": SHA}
        self.d = {"schemaVersion": 1, "kind": "MINITEST_SYSTEM_HEALTH", "host": "linux",
                  "platform": "android", "scope": scope, "ownerBinding": "GUEST_BOOT_ID",
                  "ownerFingerprint": "b"*64, "originalTestResult": "PASS_WITH_WARNING",
                  "referenceSha256": REF, "pcm": {"scope": dict(scope), "originalTestResult": "PASS_WITH_WARNING"},
                  "coverage": {"capture": "OBSERVED", "hal": "INCOMPLETE", "frameClock": "UNAVAILABLE", "hostPressure": "UNAVAILABLE"},
                  "hal": {"status": "INCOMPLETE"}, "association": {"exactFrameCorrelation": "UNAVAILABLE"},
                  "findings": [{"confidence": "SUSPECTED"}], "files": {}}
        self.save()
    def save(self):
        for name, raw in self.raw.items():
            (self.folder/name).write_bytes(raw)
        self.d["files"] = {k: {"bytes": len(v), "sha256": h.digest(v)} for k,v in self.raw.items()}
        (self.folder/"diagnosis.json").write_bytes(h.encode(self.d))
    def collect(self, before=None, cli=CLI):
        return h.collect(self.parent, before or set(), self.dest, SHA, "linux", "android", cli, REF)
    def archive(self):
        return h.archive(self.agent, self.dest, SHA, "linux", "android", CLI, REF)
    def test_complete_readback(self):
        self.raw["hal.log"] = b"x"*(h.CHUNK+1)
        self.save()
        self.assertEqual(self.collect(), "COLLECTED")
        self.assertEqual(self.archive(), "COMPLETE")
        self.assertTrue(self.agent.writes[-1].endswith("/manifest.json"))
        m = json.loads(self.agent.data[self.agent.writes[-1]])
        self.assertEqual(m["original_manifest_sha256"], h.digest(h.encode(self.agent.original)))
        self.assertEqual(m["original_acoustic_status"], "PASS_WITH_WARNING")
        self.assertEqual(len(next(f for f in m["files"] if f["name"]=="hal.log")["parts"]), 2)
    def test_missing_or_stale(self):
        with self.assertRaises(ValueError):
            self.collect({self.folder.name})
    def test_multiple(self):
        (self.parent/"system-health-other").mkdir()
        with self.assertRaises(ValueError):
            self.collect()
    def test_extra_file(self):
        (self.folder/"extra").write_bytes(b"extra")
        with self.assertRaises(ValueError):
            self.collect()
    def test_missing_file(self):
        (self.folder/"hal.log").unlink()
        with self.assertRaises(ValueError):
            self.collect()
    def test_symlink(self):
        p=self.folder/"hal.log";p.unlink();p.symlink_to(self.folder/"events.txt")
        with self.assertRaises(OSError):
            self.collect()
    def test_oversize(self):
        with patch.dict(h.CAPS, {"hal.log": 1}):
            with self.assertRaises(ValueError):
                self.collect()
    def test_tamper(self):
        (self.folder/"capture.wav").write_bytes(b"bad")
        with self.assertRaises(ValueError):
            self.collect()
    def test_wrong_source(self):
        self.d["scope"]["sourceSha"]="c"*40;self.save()
        with self.assertRaises(ValueError):
            self.collect()
    def test_wrong_acoustic_status(self):
        self.d["originalTestResult"]="PASS";self.d["pcm"]["originalTestResult"]="PASS";self.save()
        with self.assertRaises(ValueError):
            self.collect()
    def test_forged_exact_match(self):
        self.d["findings"]=[{"confidence":"CORROBORATED"}];self.save()
        with self.assertRaises(ValueError):
            self.collect()
    def test_duplicate_marker(self):
        with self.assertRaises(ValueError):
            self.collect(cli=CLI+CLI)
    def test_unavailable_no_fresh_data(self):
        cli=b"[SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE\n"
        self.assertEqual(self.collect({self.folder.name},cli), "UNAVAILABLE")
        self.assertFalse(self.dest.exists())
    def test_unavailable_with_partial_data(self):
        with self.assertRaises(ValueError):
            self.collect(cli=b"[SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE\n")
    def test_private_guard(self):
        self.collect();self.agent.is_private=False
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(self.agent.writes)
    def test_foreign_original_manifest(self):
        self.collect();self.agent.original["run"]="999"
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(self.agent.writes)
    def test_wrong_original_cli_hash(self):
        self.collect();self.agent.original["files"][0]["sha256"]="0"*64
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(self.agent.writes)
    def test_corrupt_chunk(self):
        self.collect();self.agent.corrupt="hal.log.part-0000"
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(any(x.endswith("/manifest.json") for x in self.agent.writes))

if __name__ == "__main__":
    unittest.main()
