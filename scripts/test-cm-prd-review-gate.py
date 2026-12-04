#!/usr/bin/env python3
"""Recovery fixtures for single-attempt CM PRD reviews."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "cm-prd-review-gate.py"
if os.environ.get("CM_PRD_REVIEW_GATE_IMPL") == "js":
    SCRIPT = SCRIPT.with_suffix(".mjs")
elif os.environ.get("CM_PRD_REVIEW_GATE_IMPL") == "oracle":
    SCRIPT = ROOT / "scripts" / "fixtures" / "prd-review-gate-python-oracle.py"


def invoke(*args: str, expected_exit: int = 0) -> dict[str, object]:
    result = subprocess.run(
        [os.environ.get("CM_NODE_BIN", "node") if SCRIPT.suffix == ".mjs" else sys.executable, str(SCRIPT), *args],
        cwd=ROOT,
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=False,
    )
    if result.returncode != expected_exit:
        raise AssertionError(
            f"expected exit {expected_exit}, got {result.returncode}\n"
            f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
        )
    if result.returncode == 0 and args[0] == "record":
        # Cross-read the actual persisted receipt with the other implementation.
        # Do not record twice into one tree and call the second result a diff.
        other = (ROOT / "scripts" / "fixtures" / "prd-review-gate-python-oracle.py"
                 if SCRIPT.name != "prd-review-gate-python-oracle.py"
                 else ROOT / "scripts" / "cm-prd-review-gate.mjs")
        command = [sys.executable if other.suffix == ".py" else os.environ.get("CM_NODE_BIN", "node"), str(other), "inspect"]
        for flag in ("--stage", "--feature", "--evidence", "--receipt"):
            command.extend([flag, args[args.index(flag) + 1]])
        checked = subprocess.run(command, cwd=ROOT, text=True, encoding="utf-8", capture_output=True, check=False)
        if checked.returncode != 0 or json.loads(checked.stdout).get("outcome") != "completed":
            raise AssertionError(f"cross-runtime receipt rejected: {checked.stderr}")
    return json.loads(result.stdout) if result.stdout.strip() else {"stderr": result.stderr}


def runtime_mark_fixtures(root: Path) -> None:
    evidence = root / ".reviews" / "prd-marks-split-r1.md"
    receipt = evidence.with_name("prd-marks-split-disposition.json")
    evidence.write_text(
        "---\nat: 2026-09-08T00:00:00Z\nreviewer: codex-subagent\n"
        "independent: true\nscope:\n  - tasks.md\n---\nSynthetic review\n", encoding="utf-8"
    )
    originals = {"tasks.md": "- [ ] T-001: Guide\n", "requirements.md": "- [ ] [AC-001] Guide\n",
                 "test-cases.json": '{"cases":[]}\n'}
    for name, content in originals.items():
        (root / name).write_text(content, encoding="utf-8")
    flags = ["--stage", "split", "--feature", "marks", "--evidence", str(evidence), "--receipt", str(receipt)]
    artifacts = [value for name in originals for value in ("--artifact", str(root / name))]
    invoke("record", *flags, *artifacts, "--disposition", "no_findings", "--finding-count", "0", "--unresolved-count", "0")
    receipt_bytes = receipt.read_bytes()
    assert "runtimeMarksNormalized" not in invoke("inspect", *flags)
    for mark in ("x", "X"):
        for name in ("tasks.md", "requirements.md"):
            (root / name).write_text(originals[name].replace("[ ]", f"[{mark}]"), encoding="utf-8")
        result = invoke("inspect", *flags)
        assert result["outcome"] == "completed" and result["runtimeMarksNormalized"] is True
    for name in originals:
        saved = (root / name).read_bytes()
        (root / name).write_bytes(saved + b" ")
        assert "changed after disposition" in invoke("inspect", *flags, expected_exit=1)["stderr"]
        (root / name).write_bytes(saved)
    assert receipt.read_bytes() == receipt_bytes
    # Review (todo r1): the user-decision binding is design-only; a split receipt carrying it is rejected by both.
    narrow_decision_binding_fixtures(receipt, ["inspect", *flags], accept_valid=False)


def narrow_decision_binding_fixtures(receipt: Path, inspect_args: list[str], *, accept_valid: bool = True) -> None:
    """Both implementations read the optional design-only user-decision binding alike."""
    saved = receipt.read_bytes()
    base = json.loads(saved)
    impls = [ROOT / "scripts" / "cm-prd-review-gate.mjs",
             ROOT / "scripts" / "fixtures" / "prd-review-gate-python-oracle.py"]
    cases = [("a" * 64, True), ("A" * 64, False), ("a" * 63, False), (7, False), (["a" * 64], False), (None, False)]
    try:
        for value, accepted in cases:
            accepted = accepted and accept_valid
            receipt.write_text(json.dumps({**base, "narrow_user_decision_sha256": value}) + "\n", encoding="utf-8")
            for impl in impls:
                runner = sys.executable if impl.suffix == ".py" else os.environ.get("CM_NODE_BIN", "node")
                done = subprocess.run([runner, str(impl), *inspect_args], cwd=ROOT, text=True,
                                      encoding="utf-8", capture_output=True, check=False)
                ok = done.returncode == 0 and json.loads(done.stdout).get("outcome") == "completed"
                if ok != accepted:
                    raise AssertionError(f"{impl.name} narrow binding {value!r}: expected accepted={accepted}\n{done.stderr}")
    finally:
        receipt.write_bytes(saved)


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="cm-prd-review-gate-") as raw:
        root = Path(raw)
        reviews = root / ".reviews"
        reviews.mkdir()
        runtime_mark_fixtures(root)
        artifact = root / "design.md"
        artifact.write_text("# design v1\n", encoding="utf-8")
        evidence = reviews / "prd-1.login-design-r1.md"
        receipt = reviews / "prd-1.login-design-disposition.json"

        fresh = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt),
        )
        assert fresh["outcome"] == "dispatch_once"

        fake_header_evidence = reviews / "prd-2.fake-design-r1.md"
        fake_header_evidence.write_text(
            "---\n"
            "at: 2026-08-04T12:00:00-07:00\n"
            "notreviewer: codex-subagent\n"
            "notindependent: true\n"
            "notscope:\n"
            "  - design.md\n"
            "---\n\n"
            "伪字段不能通过。\n",
            encoding="utf-8",
        )
        fake_header = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "2.fake",
            "--evidence",
            str(fake_header_evidence),
            "--receipt",
            str(reviews / "prd-2.fake-design-disposition.json"),
            expected_exit=1,
        )
        assert "stderr" in fake_header

        degraded_evidence = reviews / "prd-3.degraded-design-r1.md"
        degraded_evidence.write_text(
            "---\n"
            "at: 2026-08-04T12:00:00-07:00\n"
            "reviewer: self-degraded\n"
            "independent: false\n"
            "degraded_reason: independent channels unavailable\n"
            "scope:\n"
            "  - design.md\n"
            "---\n\n"
            "主执行者完成降级对抗检查，零发现。\n",
            encoding="utf-8",
        )
        degraded = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "3.degraded",
            "--evidence",
            str(degraded_evidence),
            "--receipt",
            str(reviews / "prd-3.degraded-design-disposition.json"),
        )
        assert degraded["outcome"] == "resume_disposition"

        # External report 2026-12 item 3: claude-only presets declare claude-cli; the gate,
        # its CLI and the Python oracle all read it like the other independent channels.
        oracle = ROOT / "scripts" / "fixtures" / "prd-review-gate-python-oracle.py"
        for reviewer, expected_exit in (("claude-cli", 0), ("claude-api", 1)):
            channel_evidence = reviews / f"prd-4.{reviewer}-design-r1.md"
            channel_evidence.write_text(
                "---\n"
                "at: 2026-08-04T12:00:00-07:00\n"
                f"reviewer: {reviewer}\n"
                "independent: true\n"
                "scope:\n"
                "  - design.md\n"
                "---\n\n"
                "独立审查零发现。\n",
                encoding="utf-8",
            )
            channel_args = ["inspect", "--stage", "design", "--feature", f"4.{reviewer}",
                            "--evidence", str(channel_evidence),
                            "--receipt", str(reviews / f"prd-4.{reviewer}-design-disposition.json")]
            channel = invoke(*channel_args, expected_exit=expected_exit)
            if expected_exit == 0:
                assert channel["outcome"] == "resume_disposition", channel
            checked = subprocess.run([sys.executable, str(oracle), *channel_args], cwd=ROOT, text=True,
                                     encoding="utf-8", capture_output=True, check=False)
            assert checked.returncode == expected_exit, checked.stderr
            if expected_exit == 0:
                assert json.loads(checked.stdout)["outcome"] == "resume_disposition"
            else:
                assert "not a supported channel" in checked.stderr, checked.stderr

        evidence_body = (
            "---\n"
            "at: 2026-08-04T12:00:00-07:00\n"
            "reviewer: codex-subagent\n"
            "independent: true\n"
            "scope:\n"
            "  - design.md\n"
            "---\n\n"
            "发现一项边界问题。\n"
        )
        evidence.write_text(evidence_body, encoding="utf-8")
        inspect_args = ["inspect", "--stage", "design", "--feature", "1.login",
                        "--evidence", str(evidence), "--receipt", str(receipt)]
        for invalid in ("\ufeff" + evidence_body,
                        evidence_body.replace("2026-08-04T12:00:00-07:00", "2026-09-07Z10:00:00Z")):
            evidence.write_text(invalid, encoding="utf-8")
            invoke(*inspect_args, expected_exit=1)
        evidence.write_text(evidence_body, encoding="utf-8")
        aliases = root / "aliases"
        aliases.mkdir()
        receipt_link = aliases / receipt.name
        receipt_link.symlink_to(receipt)  # absolute target does not exist yet
        assert invoke(*inspect_args[:-1], str(receipt_link))["outcome"] == "resume_disposition"
        recovering = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt),
        )
        assert recovering["outcome"] == "resume_disposition"

        recorded = invoke(
            "record",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt_link),
            "--artifact",
            str(artifact),
            "--disposition",
            "applied",
            "--finding-count",
            "1",
            "--unresolved-count",
            "0",
        )
        assert recorded["outcome"] == "recorded"
        completed = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt),
        )
        assert completed["outcome"] == "completed"
        narrow_decision_binding_fixtures(receipt, inspect_args)

        artifact.write_text("# changed after disposition\n", encoding="utf-8")
        artifact_mismatch = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt),
            expected_exit=1,
        )
        assert "stderr" in artifact_mismatch
        artifact.write_text("# design v1\n", encoding="utf-8")

        receipt_value = json.loads(receipt.read_text(encoding="utf-8"))
        invalid_receipt = dict(receipt_value)
        invalid_receipt["disposition"] = "no_findings"
        invalid_receipt["finding_count"] = 1
        receipt.write_text(
            json.dumps(invalid_receipt, ensure_ascii=False, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )
        receipt_mismatch = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt),
            expected_exit=1,
        )
        assert "stderr" in receipt_mismatch
        receipt.write_text(
            json.dumps(receipt_value, ensure_ascii=False, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )

        evidence.write_text(evidence.read_text(encoding="utf-8") + "tampered\n", encoding="utf-8")
        mismatch = invoke(
            "inspect",
            "--stage",
            "design",
            "--feature",
            "1.login",
            "--evidence",
            str(evidence),
            "--receipt",
            str(receipt),
            expected_exit=1,
        )
        assert "stderr" in mismatch

        r2 = reviews / "prd-2.profile-split-r2.md"
        r2.write_text("forbidden second review\n", encoding="utf-8")
        blocked = invoke(
            "inspect",
            "--stage",
            "split",
            "--feature",
            "2.profile",
            "--evidence",
            str(reviews / "prd-2.profile-split-r1.md"),
            "--receipt",
            str(reviews / "prd-2.profile-split-disposition.json"),
            expected_exit=1,
        )
        assert "stderr" in blocked

    print("cm-prd review recovery fixtures: PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
