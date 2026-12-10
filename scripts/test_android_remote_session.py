"""Offline tests for fixed remote audio commands; no emulator or credentials."""
import os
import unittest
from unittest.mock import patch
import importlib.util
from pathlib import Path
import hashlib
import base64

os.environ.setdefault("GITHUB_REPOSITORY", "test/test")
os.environ.setdefault("GITHUB_RUN_ID", "1")
os.environ.setdefault("GITHUB_RUN_ATTEMPT", "1")
spec = importlib.util.spec_from_file_location("agent", Path(__file__).with_name("android_remote_session.py"))
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

def result(out="", code=0):
    return {"exit": code, "stdout": out, "stderr": ""}

class AudioCommands(unittest.TestCase):
    def setUp(self):
        self.verify = patch.object(agent, "verify_device").start()
        self.adb = patch.object(agent, "adb").start()
        patch.object(agent, "integrity_failed", False).start()
        patch.object(agent, "last_test", None).start()
        patch.object(agent, "dirty", False).start()
        self.addCleanup(patch.stopall)

    def test_start_stop_fixed_paths(self):
        for name in ("start", "stop"):
            self.adb.reset_mock()
            self.adb.side_effect = [result("123"), result('{"event":"ready"}\n'), result()]
            r = agent.execute({"op": "recorder." + name, "path": "/ignored"})
            self.assertTrue(r["ok"])
            self.assertEqual(self.adb.call_args.args, ("shell", "-T", "run-as", agent.APP, "touch", "files/vivian-test/" + name + ".request"))

    def test_not_running(self):
        self.adb.side_effect = [result(code=1)]
        with self.assertRaisesRegex(RuntimeError, "not running"):
            agent.execute({"op": "recorder.start"})
        self.assertEqual(self.adb.call_count, 1)

    def test_not_ready(self):
        self.adb.side_effect = [result("123"), result('{"event":"state"}\n')]
        with self.assertRaisesRegex(RuntimeError, "not ready"):
            agent.execute({"op": "recorder.start"})
        self.assertEqual(self.adb.call_count, 2)

    def test_audio_status(self):
        self.adb.side_effect = [result("volume"), result("audio"), result(code=1), result("policy")]
        r = agent.execute({"op": "audio.status"})
        self.assertFalse(r["ok"])
        self.assertEqual(set(r["queries"]), {"volume", "audio", "flinger", "policy"})
        self.assertEqual(self.adb.call_count, 4)

    def test_log_filter(self):
        self.adb.return_value = result("log")
        self.assertTrue(agent.execute({"op": "logcat.filtered", "tags": ["*"]})["ok"])
        self.assertIn("VIVIAN-Capture:V", self.adb.call_args.args)
        self.assertNotIn("*", self.adb.call_args.args)

    def test_events_transport(self):
        self.adb.return_value = result(code=1)
        self.assertFalse(agent.execute({"op": "events"})["ok"])
        self.assertEqual(self.adb.call_args.args[:2], ("shell", "-T"))

    def test_events_summary_reads_all_bytes_not_truncated_stdout(self):
        rows = ['{"event":"ready","at":1}']
        rows += ['{"event":"poll","at":2,"value":{"stopPending":false}}'] * 1400
        rows += ['{"event":"stop_invoked","at":3}',
                 '{"event":"data","at":4,"value":{"size":100}}',
                 '{"event":"stop_resolved","at":5,"value":{"state":{"state":"idle"}}}']
        raw = ("\n".join(rows) + "\n").encode()
        self.assertGreater(len(raw), 48000)
        self.adb.side_effect = [result("123"), result("events.txt"), raw]
        output = agent.execute({"op": "events.summary"})
        self.assertTrue(output["ok"])
        self.assertEqual(output["file_bytes"], len(raw))
        self.assertEqual(output["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(output["total_events"], 1404)
        self.assertEqual(output["event_counts"]["poll"], 1400)
        self.assertEqual([e["entry"]["event"] for e in output["non_poll_events"]],
                         ["ready", "stop_invoked", "data", "stop_resolved"])
        self.assertEqual(output["non_poll_omitted"], 0)
        self.assertEqual(self.adb.call_args.args[:2], ("exec-out", "run-as"))

    def test_events_summary_classifies_app_not_running(self):
        self.adb.return_value = result(code=1)
        with self.assertRaisesRegex(RuntimeError, "fixture not ready: app not running"):
            agent.execute({"op": "events.summary"})
        self.assertEqual(self.adb.call_count, 1)

    def test_events_summary_classifies_missing_file(self):
        self.adb.side_effect = [result("123"), result(code=1)]
        with self.assertRaisesRegex(RuntimeError, "fixture not ready: events file missing"):
            agent.execute({"op": "events.summary"})
        self.assertEqual(self.adb.call_count, 2)

    def test_events_summary_rejects_existing_invalid_jsonl(self):
        self.adb.side_effect = [result("123"), result("events.txt"), b"bad\\n"]
        with self.assertRaisesRegex(ValueError, "invalid events JSONL line 1"):
            agent.execute({"op": "events.summary"})
        self.assertEqual(self.adb.call_count, 3)

    def test_events_summary_bound_preserves_early_and_late_events(self):
        raw = "".join('{"event":"state","at":%d}\n' % i for i in range(130)).encode()
        data = agent.summarize_events(raw, max_events=20)
        self.assertEqual(data["non_poll_total"], 130)
        self.assertEqual(data["non_poll_returned"], 20)
        self.assertEqual(data["non_poll_omitted"], 110)
        self.assertEqual([e["entry"]["at"] for e in data["non_poll_events"]],
                         list(range(10)) + list(range(120, 130)))

    def test_events_summary_rejects_invalid_or_oversized_evidence(self):
        for data, message in ((b"bad\n", "JSONL line 1"),
                              (b'{"event":1}\n', "entry line 1"),
                              (b"x" * 4_000_001, "4 MB")):
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValueError, message):
                    agent.summarize_events(data)

    def test_events_summary_caps_large_payloads_and_event_types(self):
        import json
        raw = (json.dumps({"event": "error", "at": 42, "value": "x" * 5000}) + "\n").encode()
        info = agent.summarize_events(raw)
        self.assertEqual(info["event_counts"], {"error": 1})
        entry = info["non_poll_events"][0]["entry"]
        self.assertTrue(entry["value_truncated"])
        self.assertEqual(entry["entry_sha256"], hashlib.sha256(raw.strip()).hexdigest())
        self.assertLess(len(str(info)), 2000)
        many = "".join(json.dumps({"event": "kind_" + str(i)}) + "\n"
                       for i in range(101)).encode()
        with self.assertRaisesRegex(ValueError, "distinct event types"):
            agent.summarize_events(many)

    def test_wav_chunks(self):
        data = b"RIFF" + bytes(4) + b"WAVE" + bytes(500000)
        self.adb.return_value = data
        chunks = []
        offset = 0
        while offset < len(data):
            r = agent.execute({"op": "fixture.wav", "offset": offset})
            self.assertTrue(r["ok"])
            self.assertEqual(r["sha256"], hashlib.sha256(data).hexdigest())
            chunk = base64.b64decode(r["chunk_base64"])
            self.assertEqual(r["chunk_sha256"], hashlib.sha256(chunk).hexdigest())
            self.assertLessEqual(len(chunk), 240000)
            chunks.append(chunk)
            offset = r["next_offset"]
        self.assertEqual(b"".join(chunks), data)

    def test_invalid_wav(self):
        self.adb.return_value = b"not wav"
        with self.assertRaisesRegex(ValueError, "WAV header"):
            agent.execute({"op": "fixture.wav"})

    def test_invalid_offset(self):
        self.adb.return_value = b"RIFF" + bytes(4) + b"WAVE" + bytes(40)
        for offset in (-1, True, 52, "0"):
            with self.assertRaisesRegex(ValueError, "offset"):
                agent.execute({"op": "fixture.wav", "offset": offset})

    def test_a01_keeps_report_if_postcheck_fails(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "0"}):
            with patch.object(agent, "a01", return_value={
                "exit": 0, "run_log_available": True, "run_log_tail": "[PASS] A-01 evidence"
            }), patch.object(agent, "verify_device", side_effect=[
                None, RuntimeError("Emulator ownership unavailable")
            ]):
                r = agent.execute({"op": "a01"})
        self.assertFalse(r["ok"])
        self.assertEqual(r["a01_exit"], 0)
        self.assertEqual(r["exit"], 1)
        self.assertIn("[PASS] A-01 evidence", r["run_log_tail"])
        self.assertIn("ownership unavailable", r["postcheck_error"])
        self.assertTrue(agent.integrity_failed)

    def test_a01_keeps_test_failure_when_postcheck_fails(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "0"}):
            with patch.object(agent, "a01", return_value={
                "exit": 7, "run_log_available": True, "run_log_tail": "[FAIL] original case failure"
            }), patch.object(agent, "verify_device", side_effect=[
                None, RuntimeError("Emulator gone")
            ]):
                r = agent.execute({"op": "a01"})
        self.assertFalse(r["ok"])
        self.assertEqual(r["a01_exit"], 7)
        self.assertEqual(r["exit"], 1)
        self.assertIn("original case failure", r["run_log_tail"])
        self.assertIn("Emulator gone", r["postcheck_error"])
        self.assertTrue(agent.integrity_failed)

    def test_a01_process_and_archive_agree_on_success(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "test/reports/android"
            report = base / "a01-fresh"
            base.mkdir(parents=True)
            def fake_invoke(*args, **kwargs):
                report.mkdir()
                (base / "run.log").write_bytes(b"[TEST_RESULT] platform=android status=PASS exitCode=0\\n")
                (report / "events.jsonl").write_bytes(b'{"event":"ready"}\\n')
                (report / "capture.wav").write_bytes(b"RIFF" + bytes(40))
                return {"exit": 0, "stdout": "", "stderr": ""}
            with (patch.object(agent, "ROOT", root),
                  patch.object(agent, "invoke", side_effect=fake_invoke) as invoke,
                  patch.object(agent, "private"),
                  patch.object(agent, "gh", return_value={}),
                  patch.object(agent, "verify_archive_readback") as readback):
                result = agent.a01()
            readback.assert_called_once()
            self.assertEqual(invoke.call_args.args[0][:3], ["./run", "test", "android"])
            self.assertEqual(agent.last_test, 0)
            self.assertFalse(agent.dirty)
            self.assertTrue(result["archive_complete"])
            self.assertEqual(result["run_log_sha256"], hashlib.sha256(
                (base / "run.log").read_bytes()).hexdigest())

    def test_archive_readback_verifies_and_rejects_corruption(self):
        import json
        data = b"example"
        prefix = ".remote-session/evidence/a01-test"
        name = "run.log"
        entry = {"name": name, "bytes": len(data), "sha256": agent.digest(data)}
        manifest = {"schema": 1, "run": agent.RUN, "attempt": agent.ATTEMPT,
                    "complete": False, "files": [{**entry, "parts": [{
                        "path": prefix + "/run.log.part-0000",
                        "bytes": len(data), "sha256": agent.digest(data)}]}]}
        def encoded(raw):
            return {"encoding": "base64", "content": base64.b64encode(raw).decode()}
        for corrupt in (False, True):
            result = {"archive_manifest": prefix + "/manifest.json",
                      "archive_complete": False, "archive_files": [entry]}
            with patch.object(agent, "private"), patch.object(agent, "gh", side_effect=[
                encoded(json.dumps(manifest).encode()), encoded(b"corrupt" if corrupt else data)
            ]):
                if corrupt:
                    with self.assertRaisesRegex(ValueError, "fingerprint mismatch"):
                        agent.verify_archive_readback(result)
                else:
                    agent.verify_archive_readback(result)
                    self.assertTrue(result["archive_readback_verified"])

    def test_a01_mailbox_error_preserves_original_exit(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "test/reports/android"
            report = base / "a01-failed"
            base.mkdir(parents=True)
            def fake_invoke(*args, **kwargs):
                report.mkdir()
                (base / "run.log").write_bytes(b"[FAIL] evidence")
                (report / "events.jsonl").write_bytes(b'{"event":"error"}\\n')
                return {"exit": 7, "stdout": "", "stderr": ""}
            with (patch.object(agent, "ROOT", root),
                  patch.object(agent, "invoke", side_effect=fake_invoke),
                  patch.object(agent, "private"),
                  patch.object(agent, "gh", side_effect=RuntimeError("private mailbox upload unavailable"))):
                result = agent.a01()
            self.assertEqual(agent.last_test, 7)
            self.assertEqual(result["exit"], 7)
            self.assertTrue(result["run_log_available"])
            self.assertFalse(result["archive_complete"])
            self.assertIn("private mailbox upload unavailable", result["archive_error"])

    def test_private_a01_archive_roundtrip_and_manifest_last(self):
        import json
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            report = base / "a01-new"
            report.mkdir()
            raw_log = b"[A-01] evidence: reports/android/a01-new\\n" + b"p" * 1000
            raw_events = b'{"event":"ready"}\\n'
            raw_wav = b"RIFF" + bytes(4) + b"WAVE" + bytes(510000)
            (base / "run.log").write_bytes(raw_log)
            (report / "events.jsonl").write_bytes(raw_events)
            (report / "capture.wav").write_bytes(raw_wav)
            uploads = []
            def fake_gh(endpoint, method="GET", body=None, missing=False):
                self.assertEqual(method, "PUT")
                uploads.append((endpoint, base64.b64decode(body["content"])))
                return {"content": {"sha": "mock"}}
            with patch.object(agent, "gh", side_effect=fake_gh), patch.object(agent, "private"):
                result = agent.archive_a01_evidence(base, {"a01-older"})
            self.assertTrue(result["archive_complete"])
            self.assertEqual(len(result["archive_files"]), 3)
            self.assertEqual(len(uploads), 3 + (len(raw_wav) + agent.EVIDENCE_CHUNK_BYTES - 1) // agent.EVIDENCE_CHUNK_BYTES)
            manifest = json.loads(uploads[-1][1])
            self.assertTrue(uploads[-1][0].endswith("/manifest.json"))
            self.assertTrue(manifest["complete"])
            self.assertEqual(manifest["run"], agent.RUN)
            for entry in manifest["files"]:
                original = (base / "run.log" if entry["name"] == "run.log"
                            else report / entry["name"]).read_bytes()
                parts = [data for endpoint, data in uploads[:-1]
                         if endpoint.endswith(tuple("/" + part["path"].split("/")[-1] for part in entry["parts"]))]
                self.assertEqual(b"".join(parts), original)
                self.assertEqual(entry["sha256"], hashlib.sha256(original).hexdigest())
                self.assertEqual(sum(p["bytes"] for p in entry["parts"]), len(original))

    def test_private_a01_archive_partial_when_wav_missing(self):
        import json
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            report = base / "a01-new"
            report.mkdir()
            (base / "run.log").write_bytes(b"fail")
            (report / "events.jsonl").write_bytes(b"events")
            uploads = []
            def fake_gh(endpoint, method="GET", body=None, missing=False):
                uploads.append((endpoint, base64.b64decode(body["content"])))
                return {}
            with patch.object(agent, "gh", side_effect=fake_gh), patch.object(agent, "private"):
                result = agent.archive_a01_evidence(base, set())
            self.assertFalse(result["archive_complete"])
            self.assertFalse(json.loads(uploads[-1][1])["complete"])
            self.assertEqual(len(result["archive_files"]), 2)

    def test_private_a01_archive_rejects_ambiguous_and_unsafe_paths(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "a01-one").mkdir()
            (base / "a01-two").mkdir()
            with self.assertRaisesRegex(RuntimeError, "Expected one"):
                agent.archive_a01_evidence(base, set())
            (base / "a01-two").rmdir()
            with self.assertRaisesRegex(ValueError, "Unsafe A-01"):
                agent.evidence_files(base, base)
            (base / "a01-one" / "capture.wav").symlink_to(base / "a01-one" / "absent")
            (base / "run.log").write_bytes(b"valid")
            with self.assertRaisesRegex(ValueError, "Unsafe A-01"):
                agent.evidence_files(base, base / "a01-one")

    def test_private_a01_archive_refuses_oversized_report_before_upload(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            report = base / "a01-new"
            report.mkdir()
            with (report / "capture.wav").open("wb") as stream:
                stream.truncate(agent.EVIDENCE_MAX_FILE_BYTES + 1)
            with patch.object(agent, "private") as priv, patch.object(agent, "gh") as gh:
                with self.assertRaisesRegex(ValueError, "safety limit"):
                    agent.archive_a01_evidence(base, set())
                priv.assert_not_called()
                gh.assert_not_called()

    def test_a01_archive_failure_never_passes_remote_session(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "0"}):
            with patch.object(agent, "a01", return_value={
                "exit": 0, "run_log_available": True,
                "archive_complete": False, "archive_error": "Mailbox upload failed"
            }):
                result = agent.execute({"op": "a01"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["a01_exit"], 0)
        self.assertEqual(result["exit"], 1)
        self.assertIn("Mailbox upload failed", result["evidence_error"])
        self.assertTrue(agent.integrity_failed)

    def test_a01_full_private_archive_accepts_success(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "0"}):
            with patch.object(agent, "a01", return_value={
                "exit": 0, "run_log_available": True,
                "archive_complete": True, "archive_manifest": "private-manifest"
            }):
                result = agent.execute({"op": "a01"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["exit"], 0)
        self.assertEqual(self.verify.call_count, 2)
        self.assertFalse(agent.integrity_failed)

    def test_a01_success_without_run_log_must_not_pass(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "0"}):
            with patch.object(agent, "a01", return_value={
                "exit": 0, "run_log_available": False,
                "run_log_sha256": None, "run_log_tail": ""
            }):
                r = agent.execute({"op": "a01"})
        self.assertFalse(r["ok"])
        self.assertEqual(r["a01_exit"], 0)
        self.assertEqual(r["exit"], 1)
        self.assertIn("run log missing", r["evidence_error"])
        self.assertTrue(agent.integrity_failed)
        self.assertEqual(self.verify.call_count, 2)

    def test_a01_missing_log_and_postcheck_failure_keep_both_errors(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "0"}):
            with patch.object(agent, "a01", return_value={
                "exit": 0, "run_log_available": False
            }), patch.object(agent, "verify_device", side_effect=[
                None, RuntimeError("emulator disconnected")
            ]):
                r = agent.execute({"op": "a01"})
        self.assertFalse(r["ok"])
        self.assertEqual(r["a01_exit"], 0)
        self.assertIn("run log missing", r["evidence_error"])
        self.assertIn("emulator disconnected", r["postcheck_error"])
        self.assertTrue(agent.integrity_failed)

    def test_run_log_evidence_fingerprints_full_file_and_bounds_tail(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temp:
            path = Path(temp) / "run.log"
            raw = b"START-" + b"x" * 80000 + b"\n[FAST] retained android emulator-5554\n" + b"END"
            path.write_bytes(raw)
            r = agent.run_log_evidence(path)
            self.assertTrue(r["run_log_available"])
            self.assertEqual(r["run_log_bytes"], len(raw))
            self.assertEqual(r["run_log_sha256"], hashlib.sha256(raw).hexdigest())
            self.assertTrue(r["run_log_tail_truncated"])
            self.assertTrue(r["retained"])
            self.assertEqual(r["run_log_tail"], raw[-48000:].decode())
            self.assertNotIn("START-", r["run_log_tail"])

    def test_run_log_evidence_missing_and_small(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temp:
            path = Path(temp) / "run.log"
            absent = agent.run_log_evidence(path)
            self.assertFalse(absent["run_log_available"])
            self.assertIsNone(absent["run_log_sha256"])
            self.assertEqual(absent["run_log_bytes"], 0)
            path.write_bytes(b"small log\n")
            small = agent.run_log_evidence(path)
            self.assertTrue(small["run_log_available"])
            self.assertFalse(small["run_log_tail_truncated"])
            self.assertEqual(small["run_log_tail"], "small log\n")
            self.assertFalse(small["retained"])

    def test_run_log_evidence_marker_crosses_chunk_boundary(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temp:
            path = Path(temp) / "run.log"
            marker = b"[FAST] retained android "
            raw = b"x" * (65536 - 8) + marker + b"emulator-5554\n"
            path.write_bytes(raw)
            self.assertTrue(agent.run_log_evidence(path)["retained"])

    def test_session_verdict_independent_of_product_result(self):
        for last_exit, dirty, postcheck, expected in (
            (None, False, False, 0),  # Preparation or diagnostics only
            (0, False, False, 0),     # Successful product test
            (1, False, False, 0),     # Product failure in a healthy development session
            (0, True, False, 0),      # Further development after a successful test
            (0, False, True, 1),      # A-01 passed but device was not verified
            (0, True, True, 1),
        ):
            with self.subTest(last_exit=last_exit, dirty=dirty, postcheck=postcheck):
                summary, status = agent.session_verdict(last_exit, dirty, postcheck)
                self.assertEqual(status, expected)
                self.assertEqual(summary, {
                    "last_a01_exit": last_exit,
                    "changed_since_test": dirty,
                    "device_postcheck_failed": postcheck
                })

    def test_managed_mode_rejects_nested_a01(self):
        with patch.dict(os.environ, {"VIVIAN_REMOTE_MANAGED_AUDIO": "1"}):
            with self.assertRaisesRegex(ValueError, "standalone mode"):
                agent.execute({"op": "a01"})
        self.adb.assert_not_called()
        self.verify.assert_not_called()

    def test_unknown_operation(self):
        with self.assertRaisesRegex(ValueError, "unsupported"):
            agent.execute({"op": "shell", "args": ["anything"]})
        self.adb.assert_not_called()

class FailureDiagnostics(unittest.TestCase):
    def test_heartbeat_transient_failure_recovers(self):
        with patch.object(agent, "heartbeat_failures", 0), patch.object(
            agent, "progress", side_effect=[RuntimeError("private"), None]
        ):
            agent.heartbeat_during_child()
            self.assertEqual(agent.heartbeat_failures, 1)
            agent.heartbeat_during_child()
            self.assertEqual(agent.heartbeat_failures, 0)

    def test_heartbeat_budget_is_bounded(self):
        with patch.object(agent, "heartbeat_failures", 0), patch.object(
            agent, "progress", side_effect=RuntimeError("private")
        ):
            for _ in range(agent.MAX_HEARTBEAT_FAILURES - 1):
                agent.heartbeat_during_child()
            with self.assertRaisesRegex(RuntimeError, "budget exhausted"):
                agent.heartbeat_during_child()

    def test_failure_report_preserves_original_error_after_transient_put_failure(self):
        with patch.object(agent, "failure_reported", False), patch.object(
            agent, "branch_created", True
        ), patch.object(agent, "run_log_evidence", return_value={"run_log_available": True}), patch.object(
            agent, "publish", side_effect=[RuntimeError("secondary"), None]
        ) as publish, patch.object(agent, "private"), patch.object(
            agent, "command", return_value=None
        ), patch.object(agent.time, "sleep"):
            agent.report_failure(ValueError("original"))
            agent.report_failure(ValueError("duplicate"))
            self.assertEqual(publish.call_count, 2)
            self.assertEqual(publish.call_args.args[1]["error"], "original")

    def test_failure_report_never_raises_on_mailbox_outage(self):
        with patch.object(agent, "failure_reported", False), patch.object(
            agent, "branch_created", True
        ), patch.object(agent, "run_log_evidence", side_effect=OSError("log")), patch.object(
            agent, "publish", side_effect=RuntimeError("secondary")
        ) as publish, patch.object(agent, "private", side_effect=RuntimeError("private")), patch.object(
            agent.time, "sleep"
        ):
            agent.report_failure(ValueError("original"))
            self.assertEqual(publish.call_count, 3)
            self.assertEqual(publish.call_args.args[1]["error"], "original")
            self.assertFalse(publish.call_args.args[1]["run_log_available"])


class LaunchVerification(unittest.TestCase):
    def probe(self, poll, pid="123", ready=1):
        return {"pid": pid, "ready": ready, "poll": poll, "sha256": str(poll)}

    def run_launch(self, start, probes):
        with patch.object(agent, "adb", return_value=start), patch.object(
            agent, "launch_probe", side_effect=probes
        ), patch.object(agent, "verify_device") as verify, patch.object(
            agent, "DEADLINE", 1000
        ), patch.object(agent.time, "monotonic", side_effect=[0, 0, 4, 8, 12, 35, 60]), patch.object(
            agent.time, "sleep"
        ):
            result = agent.launch()
            self.assertEqual(verify.call_count, int(result["launch_verified"]))
            return result

    def test_android_timeout_with_live_harness(self):
        r = self.run_launch(result("Status: timeout\n"), [self.probe(1), self.probe(2)])
        self.assertTrue(r["launch_verified"])
        self.assertFalse(r["launch_unconfirmed"])
        self.assertEqual(r["launch_android_status"], "timeout")
        self.assertEqual(r["launch_command_exit"], 0)

    def test_android_ok_requires_live_harness(self):
        r = self.run_launch(result("Status: ok\n"), [self.probe(1)] * 5)
        self.assertFalse(r["launch_verified"])
        self.assertTrue(r["launch_unconfirmed"])

    def test_nonzero_or_unknown_status_never_passes(self):
        for start in (result("Status: ok\n", 1), result("Error: failed\n")):
            r = self.run_launch(start, [])
            self.assertFalse(r["launch_verified"])

    def test_pid_change_does_not_confirm_old_events(self):
        r = self.run_launch(result("Status: timeout\n"), [
            self.probe(1), self.probe(2, pid="456"),
            self.probe(2, pid="456"), self.probe(2, pid="456"), self.probe(2, pid="456")
        ])
        self.assertFalse(r["launch_verified"])

    def test_probe_failure_preserves_launch_status(self):
        r = self.run_launch(result("Status: timeout\n"), [ValueError("bad evidence")])
        self.assertFalse(r["launch_verified"])
        self.assertEqual(r["launch_probe_error"], "bad evidence")

    def test_probe_rejects_initialization_error(self):
        with patch.object(agent, "adb", side_effect=[
            result("123"), result("events.txt"), b'{"event":"entry_error"}\n'
        ]):
            with self.assertRaisesRegex(ValueError, "initialization"):
                agent.launch_probe()

    def test_probe_ignores_only_incomplete_tail(self):
        with patch.object(agent, "adb", side_effect=[
            result("123"), result("events.txt"),
            b'{"event":"ready"}\n{"event":"poll"}\n{"eve'
        ]):
            self.assertEqual(agent.launch_probe()["poll"], 1)


class DeliveryAndProgress(unittest.TestCase):
    def test_safe_progress_never_echoes_arbitrary_text(self):
        self.assertEqual(agent.safe_progress("secret\n[A-01] checkpoint=secret"), "working")
        self.assertEqual(agent.safe_progress("[A-01] checkpoint=app_pid_verified"), "checkpoint=app_pid_verified")
        self.assertEqual(agent.safe_progress("[A-01] fixture.events missing file exit=0 attempt=78"), "waiting=fixture_file attempt=78")
        self.assertEqual(agent.safe_op("secret"), "other")

    def test_read_retry_and_nontransient_denial(self):
        with patch.object(agent, "gh_once", side_effect=[
            agent.MailboxError("GET", 503), {"ok": True}
        ]) as call, patch.object(agent.time, "sleep"):
            self.assertEqual(agent.gh("test"), {"ok": True})
            self.assertEqual(call.call_count, 2)
        with patch.object(agent, "gh_once", side_effect=agent.MailboxError("GET", 403)) as call:
            with self.assertRaises(agent.MailboxError):
                agent.gh("test")
            self.assertEqual(call.call_count, 1)

    def test_write_lost_response_confirms_exact_content(self):
        body = {"content": base64.b64encode(b"data").decode()}
        with patch.object(agent, "private"), patch.object(agent, "gh", side_effect=[
            agent.MailboxError("PUT", 503), {"encoding":"base64", **body}
        ]) as call:
            agent.put_private("test", body)
            self.assertEqual(call.call_count, 2)

    def test_write_conflict_never_overwrites(self):
        body = {"content": base64.b64encode(b"data").decode()}
        with patch.object(agent, "private"), patch.object(agent, "gh", side_effect=[
            agent.MailboxError("PUT", 422), {"encoding":"base64", "content":"eA=="}
        ]) as call:
            with self.assertRaisesRegex(RuntimeError, "immutable content conflict"):
                agent.put_private("test", body)
            self.assertEqual(call.call_count, 2)

    def test_result_spool_survives_failure_and_replays(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temp, patch.object(agent, "spool_dir", Path(temp)), patch.object(
            agent, "pending_results", {}
        ), patch.object(agent, "publish", side_effect=[RuntimeError("outage"), None]) as publish:
            data = {"ok": True, "exit": 0}
            with self.assertRaisesRegex(RuntimeError, "outage"):
                agent.persist_result("result-1-1.json", data)
            self.assertTrue((Path(temp)/"result-1-1.json").is_file())
            agent.deliver_pending()
            self.assertEqual(agent.pending_results, {})
            self.assertEqual(publish.call_args.args, ("result-1-1.json", data))

    def test_progress_prints_before_mailbox_failure(self):
        with patch.object(agent, "publish", side_effect=RuntimeError("outage")), patch.object(
            agent, "live"
        ) as live:
            with self.assertRaises(RuntimeError):
                agent.progress()
            live.assert_called_once()


class LaunchMonitorTests(unittest.TestCase):
    def test_stop_sampling_is_bounded_and_skips_resolved(self):
        with agent.tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'run.log'
            monitor = agent.A01LaunchMonitor(log, 'emulator-5554', 'boot')
            log.write_text('checkpoint=stop_request_returned\n')
            with patch.object(monitor, 'sample_stop') as sample:
                monitor()
                sample.assert_called_once()
                monitor.stop_samples = 3
                monitor()
                sample.assert_called_once()
                monitor.stop_samples = 0
                log.write_text('checkpoint=stop_request_returned\ncheckpoint=stop_resolved_received\n')
                monitor()
                sample.assert_called_once()

    def test_stop_budget_is_independent_of_launch(self):
        with agent.tempfile.TemporaryDirectory() as tmp:
            monitor = agent.A01LaunchMonitor(Path(tmp) / 'run.log', 'emulator-5554', 'boot')
            monitor.data = b'x' * (agent.diagnostics.MAX_PRIVATE // 2)
            with patch.object(monitor, 'capture_stop', return_value=b'stop evidence') as capture:
                monitor.sample_stop(10)
                monitor.close()
                self.assertEqual(monitor.stop_data, b'stop evidence')
                capture.assert_called_once_with(1, 0, 65536)

    def test_stop_worker_failure_is_best_effort(self):
        with agent.tempfile.TemporaryDirectory() as tmp:
            monitor = agent.A01LaunchMonitor(Path(tmp) / 'run.log', 'emulator-5554', 'boot')
            with patch.object(monitor, 'capture_stop', side_effect=RuntimeError('private')):
                monitor.sample_stop(10)
                monitor.close()
                self.assertIn(b'stop sample unavailable', monitor.stop_data)

    def test_monitor_ignores_stale_log_then_captures_once(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            log = Path(tmp)/"run.log"
            log.write_bytes(b"checkpoint=app_pid_verified")
            monitor = agent.A01LaunchMonitor(log, "emulator-5554", "boot")
            with patch.object(monitor, "sample", return_value=b"private raw") as sample:
                monitor()
                sample.assert_not_called()
                log.write_bytes(b"[A-01] checkpoint=app_pid_verified\nnew")
                monitor()
                monitor()
                self.assertEqual(sample.call_count, 1)
                monitor.finish(1)
                self.assertEqual(sample.call_count, 2)
                self.assertIn(b"private raw", log.read_bytes())

    def test_monitor_does_not_sample_after_ready(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp:
            log = Path(tmp)/"run.log"
            monitor = agent.A01LaunchMonitor(log, "emulator-5554", "boot")
            log.write_bytes(b"checkpoint=app_pid_verified\ncheckpoint=ready_received\n")
            with patch.object(monitor, "sample") as sample:
                monitor()
                monitor.finish(0)
                sample.assert_not_called()

    def test_owned_snapshot_refuses_changed_boot(self):
        import subprocess
        with patch.object(agent.diagnostics.subprocess, "run", return_value=
                          subprocess.CompletedProcess([], 0, b"other\n", b"")):
            with patch.object(agent.diagnostics, "snapshot") as snapshot:
                data = agent.diagnostics.owned_snapshot("emulator-5554", "boot", [])
                self.assertIn(b"ownership mismatch", data)
                snapshot.assert_not_called()

    def test_owned_snapshot_passes_credential_free_env(self):
        import subprocess
        with patch.object(agent.diagnostics.subprocess, "run", return_value=
                          subprocess.CompletedProcess([], 0, b"boot\n", b"")):
            with patch.object(agent.diagnostics, "snapshot", return_value=b"private") as snapshot:
                self.assertEqual(agent.diagnostics.owned_snapshot(
                    "emulator-5554", "boot", [], env={"PATH":"test"}), b"private")
                self.assertEqual(snapshot.call_args.kwargs["env"], {"PATH":"test"})


if __name__ == "__main__":
    unittest.main()
