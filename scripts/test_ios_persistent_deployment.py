import tempfile
import unittest
from pathlib import Path
import plistlib
from ios_persistent_deployment import web_hash, verdict, APP, REVISIONS, parse_pid

class DeploymentTest(unittest.TestCase):
    def test_web_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)
            (p/"Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier":APP}))
            (p/"public").mkdir()
            f=p/"public"/"entry.js"
            f.write_text(REVISIONS[0])
            a=web_hash(p,REVISIONS[0])
            f.write_text(REVISIONS[1])
            b=web_hash(p,REVISIONS[1])
            self.assertNotEqual(a,b)
            with self.assertRaises(ValueError):
                web_hash(p,REVISIONS[0])
            f.write_text(REVISIONS[1]+" VIVIAN_A01_HARNESS_DIAG")
            with self.assertRaises(ValueError):
                web_hash(p,REVISIONS[1])
    def test_verdict(self):
        a=dict(revision=REVISIONS[0],udid="device",boot_owner="boot",web_sha256="a",installed_web_sha256="a",nonce="a",fresh_marker=True,ownership_verified=True,data_retained=False)
        b=dict(a,revision=REVISIONS[1],web_sha256="b",installed_web_sha256="b",nonce="b",data_retained=True)
        self.assertTrue(verdict(a,b))
        for key,value in [("boot_owner","other"),("installed_web_sha256","wrong"),("nonce","a"),("data_retained",False),("fresh_marker",False)]:
            self.assertFalse(verdict(a,dict(b,**{key:value})))

    def test_observed_launchctl_label(self):
        self.assertEqual(parse_pid("23624\t0\tUIKitApplication:io.labx.vivian[2812][rb-legacy]"),23624)
        self.assertEqual(parse_pid("123\t0\tUIKitApplication:io.labx.vivian[2812]"),123)
        self.assertIsNone(parse_pid("123\t0\tUIKitApplication:io.labx.vivian.other[2812][rb-legacy]"))
        self.assertIsNone(parse_pid("-\t0\tUIKitApplication:io.labx.vivian[2812][rb-legacy]"))
        self.assertIsNone(parse_pid("123\t0\tUIKitApplication:io.labx.vivian[1]\n124\t0\tUIKitApplication:io.labx.vivian[2]"))
