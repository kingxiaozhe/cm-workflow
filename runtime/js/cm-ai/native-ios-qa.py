"""Run one declared Xcode test under the shared simulator lock."""

import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def interrupted(*_):
    raise InterruptedError


def summarize(bundle, device, summary_path):
    if bundle.is_symlink() or not bundle.is_dir():
        return False
    output = subprocess.run(
        ["/usr/bin/xcrun", "xcresulttool", "get", "test-results", "summary", "--path", str(bundle), "--compact"],
        check=True, capture_output=True, timeout=60,
    ).stdout
    summary = json.loads(output)
    with summary_path.open("xb") as file:
        file.write(output)
    devices = [item["device"] for item in summary["devicesAndConfigurations"]]
    count = summary["totalTestCount"]
    return (devices and all(item["platform"] == "iOS Simulator" and item["deviceId"].lower() == device.lower()
                            for item in devices)
            and summary["result"] == "Passed" and type(count) is int and count > 0
            and summary["passedTests"] == count and summary["failedTests"] == 0 and summary["skippedTests"] == 0)


def main():
    device, bundle_arg, receipt_arg, *command = sys.argv[1:]
    bundle, receipt = Path(bundle_arg), Path(receipt_arg)
    summary_path = bundle.with_name(bundle.name + ".summary.json")
    log_path = bundle.with_name(bundle.name + ".xcodebuild.log")
    if (not re.fullmatch(r"[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}", device)
            or not bundle.is_absolute() or not bundle.name.endswith(".xcresult")
            or receipt != bundle.with_name(bundle.name + ".cm-native.json")
            or not command or command[0] != "/usr/bin/xcodebuild" or command[-1] != "test"
            or os.path.lexists(bundle)):
        return 75
    lock_root = Path.home() / ".config/app-development/device-locks"
    lock_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    record = {"device": device, "command": command, "xcresult": str(bundle), "summary": str(summary_path),
              "log": str(log_path), "acquiredAt": None, "releasedAt": None, "exitCode": None,
              "outcome": "unavailable", "reason": "native_executor_unavailable"}
    # A host timeout stops this group with SIGTERM: leave a receipt that says so, not an empty file.
    signal.signal(signal.SIGTERM, interrupted)
    with receipt.open("x", encoding="utf-8") as proof:
        try:
            lock_path = lock_root / (device + ".lock")
            fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "a") as lock:
                if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
                    return 75
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    record["reason"] = "native_device_busy"
                    return 75
                record["acquiredAt"] = utc_now()
                with log_path.open("xb") as log:
                    result = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT)
                record["exitCode"] = result.returncode
                if result.returncode < 0:
                    record["reason"] = "native_command_interrupted"
                    return 75
                if result.returncode != 0:
                    record.update(outcome="failed", reason="native_xcodebuild_failed")
                    return result.returncode
                if not summarize(bundle, device, summary_path):
                    record["reason"] = "native_test_results_incomplete"
                    return 75
                record.update(outcome="passed", reason=None)
                return 0
        except InterruptedError:
            record["reason"] = "native_command_interrupted"
            return 75
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            return 75
        finally:
            if record["acquiredAt"] is not None:
                record["releasedAt"] = utc_now()
            json.dump(record, proof)
            proof.write("\n")


if __name__ == "__main__":
    sys.exit(main())
