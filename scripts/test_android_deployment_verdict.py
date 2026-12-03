import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from android_deployment_verdict import apk_hash, marker, fresh_progress, signing_digest, verdict, REVISIONS, installed_base_path


class DeploymentTests(unittest.TestCase):
    def records(self):
        return [dict(revision=rev, real_build=True, install_success=True,
                     fresh_marker=True, ownership_verified=True,
                     apk_sha256=str(i+1)*64, signing_sha256="a"*64,
                     nonce=f"00000000-0000-0000-0000-00000000000{i}",
                     boot_id="11111111-1111-1111-1111-111111111111",
                     serial="emulator-5554", installed_sha256="unavailable")
                for i, rev in enumerate(REVISIONS)]

    def test_pass(self):
        self.assertTrue(verdict(self.records()))

    def test_missing_step(self):
        for key in ("real_build", "install_success", "fresh_marker", "ownership_verified",
                    "apk_sha256", "signing_sha256", "nonce", "boot_id", "serial", "installed_sha256"):
            r = self.records()
            del r[1][key]
            self.assertFalse(verdict(r), key)
        self.assertFalse(verdict(self.records()[:1]))

    def test_mismatch(self):
        for key in ("boot_id", "serial", "signing_sha256"):
            r = self.records()
            r[1][key] = "different"
            self.assertFalse(verdict(r), key)
        for key in ("apk_sha256", "nonce"):
            r = self.records()
            r[1][key] = r[0][key]
            self.assertFalse(verdict(r), key)
        r = self.records()
        r[1]["installed_sha256"] = "f"*64
        self.assertFalse(verdict(r))

    def test_marker(self):
        a = dict(revision=REVISIONS[0], nonce="00000000-0000-0000-0000-000000000000",
                 started=1, sequence=1)
        x = marker(json.dumps(a), REVISIONS[0])
        y = marker(json.dumps(dict(a, sequence=2)), REVISIONS[0])
        self.assertTrue(fresh_progress(x, y))
        self.assertFalse(fresh_progress(x, x))
        self.assertFalse(fresh_progress(x, y, a["nonce"]))
        with self.assertRaises(ValueError):
            marker(json.dumps(a), REVISIONS[1])

    def test_installed_path_modern(self):
        path = "/data/app/~~Ab_C-1==/io.labx.vivian-XyZ_2==/base.apk"
        self.assertEqual(installed_base_path("package:"+path+"\r\n"), path)

    def test_installed_path_legacy(self):
        path = "/data/app/io.labx.vivian-1/base.apk"
        self.assertEqual(installed_base_path("package:"+path), path)

    def test_installed_path_reject(self):
        for path in ("", "/data/app/other.app-1/base.apk",
                     "/data/app/../io.labx.vivian-1/base.apk",
                     "/tmp/io.labx.vivian-1/base.apk",
                     "/data/app/io.labx.vivian-1/split_config.apk",
                     "/data/app/io.labx.vivian-1/base.apk;echo"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                installed_base_path("package:"+path)
        with self.assertRaises(ValueError):
            installed_base_path("package:/data/app/io.labx.vivian-1/base.apk\npackage:/data/app/io.labx.vivian-1/split_config.apk")

    def test_signer(self):
        line = "Signer #1 certificate SHA-256 digest: " + "a"*64
        self.assertEqual(signing_digest(line), "a"*64)
        with self.assertRaises(ValueError):
            signing_digest(line + "\n" + line)

    def test_apk(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)/"app.apk"
            with zipfile.ZipFile(p, "w") as z:
                z.writestr("assets/public/assets/test.js", REVISIONS[0])
            self.assertEqual(len(apk_hash(p, REVISIONS[0])), 64)
            with self.assertRaises(ValueError):
                apk_hash(p, REVISIONS[1])
            with zipfile.ZipFile(p, "a") as z:
                z.writestr("assets/public/assets/a01.js", "VIVIAN_A01_HARNESS_DIAG")
            with self.assertRaises(ValueError):
                apk_hash(p, REVISIONS[0])


if __name__ == "__main__":
    unittest.main()
