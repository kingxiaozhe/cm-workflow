"""Exercise the real lock and receipt paths using synthetic Apple subprocesses."""

import fcntl
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
source = Path(__file__).resolve().parents[1] / "runtime/js/cm-ai/native-ios-qa.py"
spec = spec_from_file_location("native_ios_qa", source)
runner = module_from_spec(spec)
spec.loader.exec_module(runner)

DEVICE = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"


class NativeIosQaTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.bundle = self.root / "current.xcresult"
        self.receipt = self.root / "current.xcresult.cm-native.json"
        self.lock = self.root / ".config/app-development/device-locks" / (DEVICE + ".lock")
        self.command = ["/usr/bin/xcodebuild", "-project", "Fixture.xcodeproj", "-destination",
                        "platform=iOS Simulator,id=" + DEVICE, "-resultBundlePath", str(self.bundle), "test"]

    def run_fixture(self, process):
        args = [str(source), DEVICE, str(self.bundle), str(self.receipt), *self.command]
        with patch.object(sys, "argv", args), patch.object(Path, "home", return_value=self.root), \
                patch.object(runner.subprocess, "run", side_effect=process) as observe:
            return runner.main(), observe.call_count

    def apple_fixture(self, summary):
        def run(args, **_):
            with self.lock.open("a") as probe:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if args[0] == "/usr/bin/xcodebuild":
                self.assertEqual(args, self.command)
                self.bundle.mkdir()
                return subprocess.CompletedProcess(args, 0)
            self.assertEqual(args[:5], ["/usr/bin/xcrun", "xcresulttool", "get", "test-results", "summary"])
            return subprocess.CompletedProcess(args, 0, stdout=json.dumps(summary).encode())

        return run

    def summary(self, **changes):
        output = {"devicesAndConfigurations": [{"device": {"platform": "iOS Simulator", "deviceId": DEVICE}}],
                  "totalTestCount": 2, "passedTests": 2, "failedTests": 0, "skippedTests": 0, "result": "Passed"}
        return {**output, **changes}

    def test_apple_argv_result_and_lock_receipt_belong_to_this_invocation(self):
        self.assertEqual(self.run_fixture(self.apple_fixture(self.summary())), (0, 2))
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual(receipt["command"], self.command)
        self.assertEqual(receipt["device"], DEVICE)
        self.assertEqual(receipt["exitCode"], 0)
        self.assertEqual(receipt["outcome"], "passed")
        self.assertLessEqual(receipt["acquiredAt"], receipt["releasedAt"])
        self.assertEqual(json.loads(Path(receipt["summary"]).read_bytes()), self.summary())
        with self.lock.open("a") as probe:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_busy_lock_preserves_unavailable_and_never_runs_xcode(self):
        self.lock.parent.mkdir(parents=True)
        with self.lock.open("a") as owner:
            fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.run_fixture(self.fail), (75, 0))
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual(receipt["reason"], "native_device_busy")
        self.assertIsNone(receipt["exitCode"])

    def test_zero_exit_with_no_executed_test_or_wrong_simulator_is_unavailable(self):
        for summary in [self.summary(totalTestCount=0, passedTests=0), self.summary(passedTests=1, skippedTests=1),
                        self.summary(devicesAndConfigurations=[{"device": {"platform": "iOS Simulator",
                                                                           "deviceId": "other-device"}}])]:
            with self.subTest(summary=summary):
                self.assertEqual(self.run_fixture(self.apple_fixture(summary)), (75, 2))
                receipt = json.loads(self.receipt.read_bytes())
                self.assertEqual(receipt["reason"], "native_test_results_incomplete")
                self.bundle.rmdir()
                for path in ("summary", "log"):
                    Path(receipt[path]).unlink()
                self.receipt.unlink()

    def test_host_stop_leaves_an_interrupted_receipt_and_frees_the_lock(self):
        self.addCleanup(signal.signal, signal.SIGTERM, signal.getsignal(signal.SIGTERM))
        self.assertEqual(self.run_fixture(lambda *_, **__: os.kill(os.getpid(), signal.SIGTERM)), (75, 1))
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual((receipt["reason"], receipt["exitCode"]), ("native_command_interrupted", None))
        self.assertLessEqual(receipt["acquiredAt"], receipt["releasedAt"])
        with self.lock.open("a") as probe:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_existing_result_is_kept_and_nonzero_exit_stays_failed(self):
        self.bundle.mkdir()
        self.assertEqual(self.run_fixture(self.fail), (75, 0))
        self.assertTrue(self.bundle.is_dir())
        self.assertFalse(self.receipt.exists())
        self.bundle.rmdir()
        self.assertEqual(self.run_fixture(lambda args, **_: subprocess.CompletedProcess(args, 65)), (65, 1))
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual((receipt["outcome"], receipt["exitCode"]), ("failed", 65))


if __name__ == "__main__":
    unittest.main()
