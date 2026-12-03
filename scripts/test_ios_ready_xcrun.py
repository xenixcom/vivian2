import unittest
from unittest.mock import patch
from types import SimpleNamespace
from ios_ready_xcrun import is_target, probe

class ReadyTest(unittest.TestCase):
    def test_scope(self):
        self.assertTrue(is_target(["simctl","bootstatus","id","-b"],"id"))
        self.assertFalse(is_target(["simctl","bootstatus","other","-b"],"id"))
        self.assertFalse(is_target(["simctl","spawn","id","launchctl","setenv"],"id"))
    @patch("ios_ready_xcrun.subprocess.run")
    def test_probe(self, run):
        run.return_value=SimpleNamespace(returncode=0,stdout=b"PID\tStatus\tLabel\n1\t0\tservice\n")
        self.assertTrue(probe("id",20))
        run.return_value=SimpleNamespace(returncode=0,stdout=b"")
        self.assertFalse(probe("id",20))
        run.return_value=SimpleNamespace(returncode=1,stdout=b"PID Status Label\n1 0 service\n")
        self.assertFalse(probe("id",20))
