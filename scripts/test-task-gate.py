#!/usr/bin/env python3
"""Lean compatibility checks for the Python task-gate lock adapter."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
PYTHON_GATE = ROOT / "scripts" / "cm-task-gate.py"
JS_GATE = ROOT / "scripts" / "cm-task-gate.mjs"


def check_node_shim() -> None:
    """Regression: under a `node` shim on PATH that starts the real node as its
    own child (volta, asdf), both lock adapters must still be the direct parent
    of the node they start; mark-done-locked and log writes refuse otherwise
    (MGT user report 2026-12)."""
    if os.name == "nt":
        return
    real = subprocess.run(
        ["node", "-e", "process.stdout.write(process.execPath)"], text=True, capture_output=True, check=True
    ).stdout
    saved = {name: os.environ.get(name) for name in ("PATH", "CM_NODE_BIN")}
    with tempfile.TemporaryDirectory() as directory:
        shim = Path(directory) / "node"
        shim.write_text(f'#!/bin/sh\n"{real}" "$@"\nexit $?\n', encoding="utf-8")
        shim.chmod(0o755)
        try:
            os.environ["PATH"] = directory + os.pathsep + os.environ["PATH"]
            os.environ.pop("CM_NODE_BIN", None)
            parent = "process.stdout.write(String(process.ppid))"
            through_shim = subprocess.run(["node", "-e", parent], text=True, capture_output=True, check=True).stdout
            assert through_shim != str(os.getpid()), "fixture shim must put a process between python and node"
            for name in ("cm-task-gate.py", "cm-log-event.py"):
                spec = importlib.util.spec_from_file_location(name.replace("-", "_").replace(".py", "_shim"), ROOT / "scripts" / name)
                adapter = importlib.util.module_from_spec(spec)
                sys.modules[spec.name] = adapter
                spec.loader.exec_module(adapter)
                command = adapter.node_command()
                assert os.path.samefile(command, real), f"{name} still starts the PATH shim: {command}"
                direct = subprocess.run([command, "-e", parent], text=True, capture_output=True, check=True).stdout
                assert direct == str(os.getpid()), f"{name}: node is not a direct child of the adapter"
                # The adapter's own launcher must use that command, not a PATH lookup.
                launched = []
                original_run = subprocess.run

                def record(arguments, *args, **kwargs):
                    launched.append(arguments[0])
                    return subprocess.CompletedProcess(arguments, 0, "", "")

                subprocess.run = record
                try:
                    if name == "cm-task-gate.py":
                        adapter.run_js(["check-n4", "--help"], capture=True)
                    else:
                        adapter.run_node(ROOT / "scripts" / "cm-log-event.mjs", ["--help"], os.environ.copy())
                finally:
                    subprocess.run = original_run
                assert launched == [command], f"{name} launched {launched}, not the resolved node"
                adapter.NODE_COMMAND = None
                os.environ["CM_NODE_BIN"] = str(shim)
                assert adapter.node_command() == str(shim), f"{name}: CM_NODE_BIN must be used as given"
                os.environ.pop("CM_NODE_BIN", None)
                del sys.modules[spec.name]
        finally:
            for name, value in saved.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value


def main() -> int:
    source = PYTHON_GATE.read_text(encoding="utf-8")
    forbidden_business_authorities = (
        "def check_n4(",
        "def check_n5(",
        "def prepare_mark_done(",
        "def verify_mark_done_plan(",
        "def check_parallel_write(",
        "def load_handoff(",
        "def validate_review(",
    )
    for symbol in forbidden_business_authorities:
        assert symbol not in source, f"Python adapter regained JS business authority: {symbol}"

    arguments = ["check-n4", "--help"]
    direct = subprocess.run(
        ["node", str(JS_GATE), *arguments], text=True, encoding="utf-8", capture_output=True, check=False
    )
    compatibility = subprocess.run(
        [sys.executable, str(PYTHON_GATE), *arguments], text=True, encoding="utf-8", capture_output=True, check=False
    )
    assert compatibility.returncode == direct.returncode
    assert compatibility.stdout == direct.stdout
    assert compatibility.stderr == direct.stderr

    check_node_shim()

    print("cm task-gate Python adapter: PASSED (lock-only wrapper; JS owns decisions)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
