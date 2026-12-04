"""Offline A01 archive contracts; local files real, private transport mocked."""
import base64
import json
from pathlib import Path
import tempfile
import unittest
import toolchain_a01_health_evidence as a
import toolchain_system_health_evidence as h

SHA = "a"*40
UUID = "11111111-2222-4333-8444-555555555555"
REF = h.digest(b"tone")
LOG = b"[A-01] checkpoint=assertions_passed\n[A01_SYSTEM_HEALTH] capture=OBSERVED hal=INCOMPLETE\n"


class Agent:
    API, BRANCH, RUN, ATTEMPT = "repos/mock/private", "fixture", "123", "1"

    def __init__(self):
        self.data = {}
        self.writes = []
        self.corrupt = ""
        self.is_private = True

    def private(self):
        if not self.is_private:
            raise ValueError("not private")

    def gh(self, endpoint):
        self.private()
        key = endpoint.split("?ref=")[0]
        raw = self.data[key]
        if self.corrupt and key.endswith(self.corrupt):
            raw += b"corrupt"
        return {"encoding": "base64", "content": base64.b64encode(raw).decode()}

    def put_private(self, endpoint, body):
        self.private()
        if endpoint in self.data:
            raise ValueError("immutable")
        self.data[endpoint] = base64.b64decode(body["content"])
        self.writes.append(endpoint)


class A01HealthEvidenceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.parent = self.root/"reports"
        self.parent.mkdir()
        self.report = self.parent/"a01-fixture"
        self.report.mkdir()
        self.side = self.parent/(a.SIDE+UUID)
        self.side.mkdir()
        self.dest = self.root/"staged"
        self.agent = Agent()
        self.original_path = self.agent.API+"/contents/.remote-session/evidence/"+self.report.name+"/manifest.json"
        self.raw = {"capture.wav": b"wav", "events.jsonl": b"events",
                    "hal.log": b"private log", "guest-clock.txt": b"1700000000.000"}
        self.scope = {"sessionId": UUID, "captureId": self.report.name, "bootId": UUID, "sourceSha": SHA}
        self.d = {"schemaVersion": 1, "kind": "A01_SYSTEM_HEALTH", "host": "linux", "platform": "android",
                  "scope": self.scope, "ownerBinding": "GUEST_BOOT_ID", "ownerFingerprint": "b"*64,
                  "originalApiStatus": "PASS", "originalAcousticStatus": None,
                  "originalStatusMeaning": "ACOUSTIC_GATE_EXTERNAL",
                  "referenceSha256": REF, "pcm": {"scope": dict(self.scope)},
                  "coverage": {"capture": "OBSERVED", "hal": "INCOMPLETE", "frameClock": "UNAVAILABLE", "hostPressure": "UNAVAILABLE"},
                  "hal": {"status": "INCOMPLETE"}, "association": {"exactFrameCorrelation": "UNAVAILABLE"},
                  "findings": [{"confidence": "SUSPECTED"}]}
        self.log = LOG
        self.save()

    def save(self):
        for n, raw in self.raw.items():
            (self.side/n).write_bytes(raw)
        self.d["files"] = {n: {"bytes": len(raw), "sha256": h.digest(raw)} for n, raw in self.raw.items()}
        (self.side/"diagnosis.json").write_bytes(h.encode(self.d))
        for n in ("capture.wav", "events.jsonl"):
            (self.report/n).write_bytes(self.raw[n])
        (self.parent/"run.log").write_bytes(self.log)
        self.original = {"schema": 1, "complete": True, "run": self.agent.RUN, "attempt": self.agent.ATTEMPT,
                         "report_dir": self.report.name, "files": [
                            {"name": n, "bytes": len(raw), "sha256": h.digest(raw)}
                            for n, raw in {"run.log": self.log, "capture.wav": self.raw["capture.wav"], "events.jsonl": self.raw["events.jsonl"]}.items()]}
        self.agent.data[self.original_path] = h.encode(self.original)

    def stage(self, before=None):
        return a.stage(self.parent, set() if before is None else before, self.dest)

    def archive(self, host="linux", target="android"):
        return a.archive(self.agent, self.dest, self.parent, SHA, host, target, REF)

    def test_complete_multipart_manifest_last(self):
        self.raw["hal.log"] = b"x"*(h.CHUNK+1)
        self.save()
        self.assertEqual(self.stage(), "COLLECTED")
        self.assertEqual(self.archive(), "COMPLETE")
        self.assertTrue(self.agent.writes[-1].endswith("/manifest.json"))
        m = json.loads(self.agent.data[self.agent.writes[-1]])
        self.assertEqual(m["original_manifest_sha256"], h.digest(self.agent.data[self.original_path]))
        self.assertIsNone(m["original_acoustic_status"])
        self.assertEqual(len(next(f for f in m["files"] if f["name"] == "hal.log")["parts"]), 2)
        self.assertEqual(self.agent.data[self.original_path], h.encode(self.original))

    def test_stale_only_not_collected(self):
        self.assertEqual(self.stage(a.inventory(self.parent)), "UNAVAILABLE")
        self.assertFalse(self.dest.exists())

    def test_multiple_fresh(self):
        (self.parent/(a.SIDE+"22222222-2222-4222-8222-222222222222")).mkdir()
        with self.assertRaises(ValueError):
            self.stage()

    def test_extra_and_missing(self):
        extra = self.side/"extra.txt"
        extra.write_bytes(b"extra")
        with self.assertRaises(ValueError):
            self.stage()
        extra.unlink()
        (self.side/"events.jsonl").unlink()
        with self.assertRaises(ValueError):
            self.stage()

    def test_symlink(self):
        p = self.side/"capture.wav"
        p.unlink()
        p.symlink_to(self.report/"capture.wav")
        with self.assertRaises(OSError):
            self.stage()

    def test_bad_session_name(self):
        self.d["scope"]["sessionId"] = "22222222-2222-4222-8222-222222222222"
        self.save()
        with self.assertRaises(ValueError):
            self.stage()

    def test_original_capture_changed(self):
        self.stage()
        (self.report/"capture.wav").write_bytes(b"other")
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(self.agent.writes)

    def test_diagnosis_file_tamper(self):
        self.stage()
        (self.dest/"hal.log").write_bytes(b"tamper")
        with self.assertRaises(ValueError):
            self.archive()

    def test_wrong_sha(self):
        self.d["scope"]["sourceSha"] = "c"*40
        self.d["pcm"]["scope"]["sourceSha"] = "c"*40
        self.save()
        self.stage()
        with self.assertRaises(ValueError):
            self.archive()

    def test_duplicate_marker(self):
        self.log += b"[A01_SYSTEM_HEALTH] capture=OBSERVED hal=INCOMPLETE\n"
        self.save()
        self.stage()
        with self.assertRaises(ValueError):
            self.archive()

    def test_api_fail_retained(self):
        self.log = LOG.split(b"\n",1)[1]
        self.d["originalApiStatus"] = "FAIL"
        self.save()
        self.stage()
        self.assertEqual(self.archive(), "COMPLETE")
        m = json.loads(self.agent.data[self.agent.writes[-1]])
        self.assertEqual(m["original_api_status"], "FAIL")

    def test_api_verdict_mismatch(self):
        self.d["originalApiStatus"] = "FAIL"
        self.save()
        self.stage()
        with self.assertRaises(ValueError):
            self.archive()

    def test_forged_acoustic(self):
        self.d["originalAcousticStatus"] = "PASS"
        self.save()
        self.stage()
        with self.assertRaises(ValueError):
            self.archive()

    def test_forged_corroboration(self):
        self.d["findings"] = [{"confidence": "CORROBORATED"}]
        self.save()
        self.stage()
        with self.assertRaises(ValueError):
            self.archive()

    def test_original_foreign_attempt(self):
        self.stage()
        self.original["attempt"] = "2"
        self.agent.data[self.original_path] = h.encode(self.original)
        with self.assertRaises(ValueError):
            self.archive()

    def test_original_run_log_mismatch(self):
        self.stage()
        self.original["files"][0]["sha256"] = "0"*64
        self.agent.data[self.original_path] = h.encode(self.original)
        with self.assertRaises(ValueError):
            self.archive()

    def test_corrupt_readback_no_manifest(self):
        self.stage()
        self.agent.corrupt = "hal.log.part-0000"
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(any(n.endswith("/manifest.json") for n in self.agent.writes))

    def test_private_guard(self):
        self.stage()
        self.agent.is_private = False
        with self.assertRaises(ValueError):
            self.archive()
        self.assertFalse(self.agent.writes)

    def test_unavailable_no_sidecar(self):
        self.log = b"[A01_SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE\n"
        self.save()
        self.assertEqual(self.archive(), "UNAVAILABLE")

    def test_unavailable_with_sidecar_rejected(self):
        self.log = b"[A01_SYSTEM_HEALTH] capture=UNAVAILABLE hal=UNAVAILABLE\n"
        self.save()
        self.stage()
        with self.assertRaises(ValueError):
            self.archive()

    def test_ios_no_hal_or_clock(self):
        self.d.update(host="darwin", platform="ios", ownerBinding="SIMULATOR_OWNER_MARKER")
        self.d["coverage"]["hal"] = self.d["hal"]["status"] = "UNAVAILABLE"
        self.log = LOG.replace(b"hal=INCOMPLETE", b"hal=UNAVAILABLE")
        self.raw["hal.log"] = self.raw["guest-clock.txt"] = b""
        self.save()
        self.stage()
        self.assertEqual(self.archive("darwin", "ios"), "COMPLETE")


if __name__ == "__main__":
    unittest.main()
