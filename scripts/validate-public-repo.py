#!/usr/bin/env python3
"""Validate the public repository without external Python dependencies."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
CORE_SKILLS = (
    "cm-challenge",
    "cm-idea",
    "cm-init",
    "cm-prd",
    "cm-ai",
    "cm-test",
    "cm-security",
    "cm-fast",
    "cm-fix",
    "cm-refactor",
    "cm-check",
    "cm-runtime",
    "cm-notify",
)
CM_AI_RUNTIME = (
    "cm-ai-admission.mjs",
    "cm-ai-context-refresh.mjs",
    "cm-ai-conversation-entry.mjs",
    "cm-ai-learning-handoff-writer.mjs",
    "cm-ai-learning-writer.mjs",
    "cm-ai-qa-log.mjs",
    "cm-ai-run-finalizer.mjs",
    "codex-config.mjs",
    "codex-review-adapter.mjs",
    "contracts.mjs",
    "durable-runner-state.mjs",
    "diagnostic-reason.mjs",
    "effect-contract.mjs",
    "execution-store.mjs",
    "gate-bridge.mjs",
    "host.mjs",
    "host-session.mjs",
    "index.mjs",
    "provider-review-observation.mjs",
    "review-accounting.mjs",
    "review-accounting-schema.mjs",
    "review-package.mjs",
    "review-result-v2.schema.json",
    "codex-developer-output-v2.schema.json",
    "codex-developer-basic-output-v2.schema.json",
    "claude-developer-proposal-v2.schema.json",
    "review-result.schema.json",
    "review-runner.mjs",
    "spec-amendment.mjs",
    "task-commit-codec.mjs",
    "task-commit.mjs",
    "task-owner.mjs",
    "task-runner.mjs",
    "worker-codex.mjs",
)
REQUIRED = (
    ".codex-plugin/plugin.json",
    "package.json",
    "AGENTS.md",
    "README.md",
    "VERSION",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "runtime/project-context.md",
    "runtime/external-expert.md",
    "runtime/logging.md",
    "runtime/model-efficiency.md",
    "runtime/orchestration.md",
    "runtime/review.md",
    "runtime/task-gates.md",
    "runtime/task-handoff.schema.json",
    "runtime/test-contract.md",
    "runtime/workflow-config.md",
    "runtime/workflow-routing.md",
    "scripts/cm-ai-admission.mjs",
    "scripts/cm-ai-run.mjs",
    "scripts/cm-ai-run.test.mjs",
    "docs/js-workflow-control.md",
    "scripts/cm-ai-admission.test.mjs",
    "scripts/cm-spec-amend.mjs",
    "scripts/cm-spec-amend.test.mjs",
    "scripts/cm-check-runtime.sh",
    "scripts/cm-check-runtime.ps1",
    "scripts/cm-release-smoke.sh",
    "scripts/cm-log-event.mjs",
    "scripts/cm-log-event.test.mjs",
    "scripts/cm-log-event.py",
    "scripts/cm-prd-timing.py",
    "scripts/cm-usage-report.py",
    "scripts/cm-openai-compatible-call.py",
    "scripts/cm-task-gate.mjs",
    "scripts/cm-task-gate.test.mjs",
    "scripts/cm-task-gate.py",
    "scripts/test-cm-log-event.py",
    "scripts/test-cm-prd-timing.py",
    "scripts/test-cm-usage-report.py",
    "scripts/test-cm-openai-compatible-call.py",
    "scripts/test-task-gate.py",
    "scripts/cm-runtime.mjs",
    "scripts/cm-runtime-edit.mjs",
    "scripts/cm-runtime-install.mjs",
    "scripts/cm-runtime.test.mjs",
    "scripts/cm-notify.mjs",
    "scripts/cm-notify-command.test.mjs",
    "scripts/cm-autonomy.mjs",
    "scripts/cm-autonomy.test.mjs",
    "scripts/cm-stop.mjs",
    "scripts/cm-stop.test.mjs",
    "scripts/cm-pro.mjs",
    "scripts/cm-pro.test.mjs",
    "runtime/js/pro-client.mjs",
    "runtime/js/stop-flag.mjs",
    "runtime/js/autonomy.mjs",
    "runtime/js/acceptance-language.mjs",
    "runtime/js/notify-send.mjs",
    "scripts/cm-workflow-config.mjs",
    "scripts/cm-workflow-config.test.mjs",
    "scripts/cm_workflow_config.py",
    "scripts/test-workflow-config.py",
    "scripts/validate-test-cases.mjs",
    "scripts/validate-test-cases.test.mjs",
    "scripts/validate-test-cases.py",
    "templates/cm-workflow.yml",
)


def fail(message: str, failures: list[str]) -> None:
    failures.append(message)


# Release checklist places that repeat VERSION outside the manifests (docs/next-steps.md).
# 0.16.0-0.16.2 shipped with the README "最近更新" section still describing 0.15.5.
# every=True checks each occurrence (a second, stale pinned command must not slip by);
# every=False checks only the first match, where older entries legitimately follow.
VERSION_MENTIONS = (
    ("README.md", r"npx @aibyzero/cm-workflow@(\d[^\s`]*) install", "a pinned install command", True),
    ("README.md", r"^## 最近更新\n+\*\*([^*\n]+)\*\*", "the first version under「最近更新」", False),
    ("docs/installation.md", r"npx @aibyzero/cm-workflow@(\d[^\s`]*) install", "a pinned install command", True),
    ("CHANGELOG.md", r"^## (\d+\.\d+\.\d+\S*)", "the newest version heading", False),
)


def check_version_mentions(version: str, failures: list[str]) -> None:
    for relative, pattern, label, every in VERSION_MENTIONS:
        try:
            text = (ROOT / relative).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            fail(f"{relative} is not readable: {error}", failures)
            continue
        found = re.findall(pattern, text, re.MULTILINE)
        if not found:
            fail(f"{relative}: {label} was not found; keep it so VERSION {version} can be checked against it", failures)
        for other in sorted(set(found if every else found[:1]) - {version}):
            fail(f"{relative}: {label} says {other}, VERSION says {version}; update {relative} to {version}", failures)


def frontmatter(path: Path) -> dict[str, str]:
    lines = path.read_text(encoding="utf-8").splitlines()
    if not lines or lines[0] != "---":
        return {}
    result: dict[str, str] = {}
    for line in lines[1:]:
        if line == "---":
            return result
        if ":" in line:
            key, value = line.split(":", 1)
            result[key.strip()] = value.strip().strip("\"'")
    return {}


def main() -> int:
    failures: list[str] = []
    for relative in REQUIRED:
        if not (ROOT / relative).is_file():
            fail(f"missing required file: {relative}", failures)
    for name in CM_AI_RUNTIME:
        relative = f"runtime/js/cm-ai/{name}"
        if not (ROOT / relative).is_file():
            fail(f"missing required file: {relative}", failures)

    version = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
    if re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version) is None:
        fail(f"VERSION is not a supported semantic version: {version}", failures)

    manifest = json.loads((ROOT / ".codex-plugin/plugin.json").read_text(encoding="utf-8"))
    manifest_version = str(manifest.get("version", "")).split("+", 1)[0]
    if manifest_version != version:
        fail(f"manifest version {manifest_version} != VERSION {version}", failures)
    if manifest.get("name") != "cm-workflow":
        fail("plugin name must be cm-workflow", failures)
    if manifest.get("skills") != "./skills/":
        fail("plugin skills must point to ./skills/", failures)

    package_path = ROOT / "package.json"
    try:
        package = json.loads(package_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        fail(f"package.json is not valid readable JSON: {error}", failures)
        package = {}
    if package.get("name") != "@aibyzero/cm-workflow":
        fail("Pi package name must be @aibyzero/cm-workflow", failures)
    if package.get("version") != version:
        fail(f"Pi package version {package.get('version')} != VERSION {version}", failures)
    check_version_mentions(version, failures)
    keywords = package.get("keywords", [])
    if not isinstance(keywords, list) or "pi-package" not in keywords:
        fail("Pi package keywords must include pi-package", failures)
    pi_manifest = package.get("pi", {})
    if not isinstance(pi_manifest, dict):
        fail("Pi package manifest must be an object", failures)
        pi_manifest = {}
    expected_pi_skills = [f"./skills/{name}" for name in sorted(CORE_SKILLS)]
    if pi_manifest.get("skills") != expected_pi_skills:
        fail("Pi package skills must expose exactly the registered core Skills", failures)
    if pi_manifest.get("prompts") != ["./compat/claude-commands"]:
        fail("Pi package prompts must point to ./compat/claude-commands", failures)

    handoff_schema = json.loads(
        (ROOT / "runtime/task-handoff.schema.json").read_text(encoding="utf-8")
    )
    if handoff_schema.get("$schema") != "https://json-schema.org/draft/2020-12/schema":
        fail("task handoff schema must declare JSON Schema draft 2020-12", failures)
    if handoff_schema.get("additionalProperties") is not False:
        fail("task handoff schema must reject unknown fields", failures)
    expected_handoff_fields = {
        "schema_version",
        "task_id",
        "attempt",
        "status",
        "changed_files",
        "verification",
        "evidence",
        "blockers",
        "scope_deviation",
    }
    if set(handoff_schema.get("required", [])) != expected_handoff_fields:
        fail("task handoff schema required fields drifted", failures)
    handoff_properties = handoff_schema.get("properties", {})
    if set(handoff_properties) != expected_handoff_fields | {"implementation_sha256"}:
        fail("task handoff schema properties drifted", failures)
    if handoff_properties.get("implementation_sha256", {}).get("pattern") != "^[0-9a-f]{64}$":
        fail("task handoff implementation digest contract drifted", failures)
    if set(handoff_properties.get("status", {}).get("enum", [])) != {
        "ready_for_review",
        "blocked",
    }:
        fail("task handoff status enum drifted", failures)
    verification_properties = (
        handoff_properties.get("verification", {}).get("items", {}).get("properties", {})
    )
    if set(verification_properties) != {"command", "status", "evidence"}:
        fail("task handoff verification fields drifted", failures)

    for skill_path in sorted((ROOT / "skills").glob("*/SKILL.md")):
        metadata = frontmatter(skill_path)
        expected = skill_path.parent.name
        if metadata.get("name") != expected:
            fail(f"{skill_path.relative_to(ROOT)} declares name={metadata.get('name')!r}", failures)
        if not metadata.get("description"):
            fail(f"{skill_path.relative_to(ROOT)} has no description", failures)

    if not (ROOT / "skills" / "external-expert" / "SKILL.md").is_file():
        fail("missing independent skill: external-expert", failures)

    for reference in (
        "skills/cm-idea/references/idea-to-prd.md",
        "skills/cm-idea/references/example-prd.md",
        "skills/cm-idea/references/domains/trading.md",
    ):
        if not (ROOT / reference).is_file():
            fail(f"missing cm-idea reference: {reference}", failures)

    cm_idea_text = (ROOT / "skills/cm-idea/SKILL.md").read_text(encoding="utf-8")
    if "references/idea-to-prd.md" not in cm_idea_text:
        fail("cm-idea does not delegate to its internal interview reference", failures)

    for name in CORE_SKILLS:
        skill = ROOT / "skills" / name / "SKILL.md"
        wrapper = ROOT / "compat" / "claude-commands" / f"{name}.md"
        if not skill.is_file():
            fail(f"missing core skill: {name}", failures)
        if not wrapper.is_file():
            fail(f"missing Claude wrapper for {name}", failures)
            continue
        text = wrapper.read_text(encoding="utf-8")
        if f"skills/{name}/SKILL.md" not in text:
            fail(f"wrapper does not delegate to {name}", failures)
        if len(text.splitlines()) > 8:
            fail(f"wrapper is not thin: {wrapper.relative_to(ROOT)}", failures)

    for node in (
        "N1-init",
        "N2-enter-feature",
        "N3-execute-task",
        "N4-review",
        "N5-mark-done",
        "N6-qa-eval",
        "N7-context",
        "N8-finish",
    ):
        if not (ROOT / "skills/cm-ai/references" / f"{node}.md").is_file():
            fail(f"missing cm-ai node: {node}", failures)

    for mode in ("greenfield", "brownfield", "change-mode", "spec-self-check"):
        if not (ROOT / "skills/cm-prd/references" / f"{mode}.md").is_file():
            fail(f"missing cm-prd mode: {mode}", failures)

    if failures:
        for item in failures:
            print(f"FAIL: {item}", file=sys.stderr)
        print(f"public repository validation: FAILED ({len(failures)})", file=sys.stderr)
        return 1

    print(f"public repository validation: PASSED (v{version}, {len(CORE_SKILLS)} core skills)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
