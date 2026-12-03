import base64
import unittest
from unittest.mock import patch
import android_deployment_prepare as p


class ArchiveTests(unittest.TestCase):
    def test_lost_write_response_reconciles(self):
        raw=b"private test data"
        with patch.object(p,"private"), patch.object(p,"api",side_effect=[
            p.APIError(502), {"encoding":"base64","content":base64.b64encode(raw).decode()}
        ]) as api:
            p.put("test","file",raw)
            self.assertEqual(api.call_count,2)

    def test_conflicting_write_refused(self):
        with patch.object(p,"private"), patch.object(p,"api",side_effect=[
            p.APIError(422), {"encoding":"base64","content":base64.b64encode(b"other").decode()}
        ]):
            with self.assertRaisesRegex(RuntimeError,"readback mismatch"):
                p.put("test","file",b"expected")

    def test_branch_lost_response(self):
        with patch.object(p,"private"), patch.object(p,"api",side_effect=[
            {"object":{"sha":"base"}}, p.APIError(None), {"object":{"sha":"base"}}
        ]):
            p.create_branch("test")

    def test_branch_conflict(self):
        with patch.object(p,"private"), patch.object(p,"api",side_effect=[
            {"object":{"sha":"base"}}, p.APIError(422), {"object":{"sha":"other"}}
        ]):
            with self.assertRaisesRegex(RuntimeError,"branch conflict"):
                p.create_branch("test")

    def test_no_public_mailbox(self):
        with patch.object(p,"api",return_value={"private":False}):
            with self.assertRaisesRegex(RuntimeError,"private mailbox required"):
                p.private()
