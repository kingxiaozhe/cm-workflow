#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAILURES=0
# Substring test without a pipe or temp file: under pipefail, `printf | grep -q`
# can fail with SIGPIPE, and bash 3.2 here-strings need a writable temp dir.
contains() { case "$1" in *"$2"*) return 0 ;; esac; return 1; }

fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

warn() {
  echo "WARN: $*" >&2
}

require_file() {
  [ -f "$ROOT/$1" ] || fail "missing $1"
}

find_python() {
  local candidate
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1 &&
      "$candidate" -c 'import sys; raise SystemExit(sys.version_info < (3, 9))' >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

find_node() {
  if command -v node >/dev/null 2>&1 &&
    node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  return 1
}

route_external_expert_mode() {
  local pro="$1"
  local extra_high="$2"
  local high="$3"
  local strict_pro="$4"

  if [ "$pro" = "true" ]; then
    echo "selected=Pro|external_used=true|outcome=send"
  elif [ "$strict_pro" = "true" ]; then
    echo "selected=none|external_used=false|outcome=blocked"
  elif [ "$extra_high" = "true" ]; then
    echo "selected=Extra High|external_used=true|outcome=send"
  elif [ "$high" = "true" ]; then
    echo "selected=High|external_used=true|outcome=send"
  else
    echo "selected=none|external_used=false|outcome=skipped"
  fi
}

assert_external_expert_route() {
  local expected="$1"
  shift
  local actual
  actual="$(route_external_expert_mode "$@")"
  [ "$actual" = "$expected" ] ||
    fail "external-expert route expected '$expected', got '$actual'"
}

route_external_expert_task() {
  local explicit_mode="$1"
  local activation="$2"
  local has_local_work="$3"
  local has_consequential_reasoning="$4"
  local has_complex_reasoning="$5"
  local mode
  local source

  if [ "$explicit_mode" != "none" ]; then
    mode="$explicit_mode"
    source="explicit-directive"
  elif [ "$activation" = "expert" ]; then
    if [ "$has_consequential_reasoning" = "true" ]; then
      mode="verify"
    else
      mode="consult"
    fi
    source="explicit-expert-request"
  elif [ "$activation" = "auto" ]; then
    if [ "$has_consequential_reasoning" = "true" ]; then
      mode="verify"
    elif [ "$has_complex_reasoning" = "true" ]; then
      mode="consult"
    else
      mode="local"
    fi
    source="auto-classifier"
  else
    mode="local"
    source="default-explicit"
  fi

  case "$mode" in
    local) echo "mode=local|source=$source|external_scope=none|local_work=$has_local_work" ;;
    handoff) echo "mode=handoff|source=$source|external_scope=explicit-handoff|local_work=$has_local_work" ;;
    *) echo "mode=$mode|source=$source|external_scope=reasoning-only|local_work=$has_local_work" ;;
  esac
}

assert_external_expert_task_route() {
  local expected="$1"
  shift
  local actual
  actual="$(route_external_expert_task "$@")"
  [ "$actual" = "$expected" ] ||
    fail "external-expert task route expected '$expected', got '$actual'"
}

print_external_expert_routing_fixtures() {
  echo "task explicit-local: $(route_external_expert_task local auto true true true)"
  echo "task explicit-consult: $(route_external_expert_task consult auto true true false)"
  echo "task explicit-verify: $(route_external_expert_task verify auto true false true)"
  echo "task explicit-handoff: $(route_external_expert_task handoff auto true true true)"
  echo "task explicit-expert-verify: $(route_external_expert_task none expert false true false)"
  echo "task explicit-expert-consult: $(route_external_expert_task none expert false false false)"
  echo "task auto-local: $(route_external_expert_task none auto true false false)"
  echo "task auto-consult: $(route_external_expert_task none auto false false true)"
  echo "task auto-verify: $(route_external_expert_task none auto false true false)"
  echo "task auto-verify-over-consult: $(route_external_expert_task none auto false true true)"
  echo "task mixed-local-plus-consult: $(route_external_expert_task none auto true false true)"
  echo "task mixed-local-plus-verify: $(route_external_expert_task none auto true true false)"
  echo "task auto-default-local: $(route_external_expert_task none auto false false false)"
  echo "task default-explicit-local: $(route_external_expert_task none none false true true)"
  echo "model preferred: $(route_external_expert_mode true true true false)"
  echo "model extra-high: $(route_external_expert_mode false true true false)"
  echo "model high: $(route_external_expert_mode false false true false)"
  echo "model skipped: $(route_external_expert_mode false false false false)"
  echo "model strict-pro: $(route_external_expert_mode false true true true)"
}

assert_external_expert_task_route \
  "mode=local|source=explicit-directive|external_scope=none|local_work=true" \
  local auto true true true
assert_external_expert_task_route \
  "mode=consult|source=explicit-directive|external_scope=reasoning-only|local_work=true" \
  consult auto true true false
assert_external_expert_task_route \
  "mode=verify|source=explicit-directive|external_scope=reasoning-only|local_work=true" \
  verify auto true false true
assert_external_expert_task_route \
  "mode=handoff|source=explicit-directive|external_scope=explicit-handoff|local_work=true" \
  handoff auto true true true
assert_external_expert_task_route \
  "mode=verify|source=explicit-expert-request|external_scope=reasoning-only|local_work=false" \
  none expert false true false
assert_external_expert_task_route \
  "mode=consult|source=explicit-expert-request|external_scope=reasoning-only|local_work=false" \
  none expert false false false
assert_external_expert_task_route \
  "mode=local|source=auto-classifier|external_scope=none|local_work=true" \
  none auto true false false
assert_external_expert_task_route \
  "mode=consult|source=auto-classifier|external_scope=reasoning-only|local_work=false" \
  none auto false false true
assert_external_expert_task_route \
  "mode=verify|source=auto-classifier|external_scope=reasoning-only|local_work=false" \
  none auto false true false
assert_external_expert_task_route \
  "mode=verify|source=auto-classifier|external_scope=reasoning-only|local_work=false" \
  none auto false true true
assert_external_expert_task_route \
  "mode=consult|source=auto-classifier|external_scope=reasoning-only|local_work=true" \
  none auto true false true
assert_external_expert_task_route \
  "mode=verify|source=auto-classifier|external_scope=reasoning-only|local_work=true" \
  none auto true true false
assert_external_expert_task_route \
  "mode=local|source=auto-classifier|external_scope=none|local_work=false" \
  none auto false false false
assert_external_expert_task_route \
  "mode=local|source=default-explicit|external_scope=none|local_work=false" \
  none none false true true

PROJECT_PATH="$PWD"
CONFIG_PATH=""
REQUESTED_MODE=""
PRINT_EFFECTIVE=0
CHECK_RUNTIME=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project)
      [ "$#" -ge 2 ] || { echo "Usage: $0 [--project PATH] [--config PATH] [--runtime codex|claude] [--print-effective] [--routing-fixtures|--log-fixtures]" >&2; exit 2; }
      PROJECT_PATH="$2"
      shift 2
      ;;
    --config)
      [ "$#" -ge 2 ] || { echo "Usage: $0 [--project PATH] [--config PATH] [--runtime codex|claude] [--print-effective] [--routing-fixtures|--log-fixtures]" >&2; exit 2; }
      CONFIG_PATH="$2"
      shift 2
      ;;
    --routing-fixtures|--log-fixtures)
      [ -z "$REQUESTED_MODE" ] || { echo "Usage: $0 [--project PATH] [--config PATH] [--runtime codex|claude] [--print-effective] [--routing-fixtures|--log-fixtures]" >&2; exit 2; }
      REQUESTED_MODE="$1"
      shift
      ;;
    --runtime)
      [ "$#" -ge 2 ] || { echo "Usage: $0 [--project PATH] [--config PATH] [--runtime codex|claude] [--print-effective] [--routing-fixtures|--log-fixtures]" >&2; exit 2; }
      case "$2" in
        codex|claude) CHECK_RUNTIME="$2" ;;
        *) echo "Usage: $0 [--project PATH] [--config PATH] [--runtime codex|claude] [--print-effective] [--routing-fixtures|--log-fixtures]" >&2; exit 2 ;;
      esac
      shift 2
      ;;
    --print-effective)
      PRINT_EFFECTIVE=1
      shift
      ;;
    *)
      echo "Usage: $0 [--project PATH] [--config PATH] [--runtime codex|claude] [--print-effective] [--routing-fixtures|--log-fixtures]" >&2
      exit 2
      ;;
  esac
done

case "$REQUESTED_MODE" in
  "") ;;
  --routing-fixtures)
    if [ "$FAILURES" -ne 0 ]; then
      echo "external-expert routing fixtures: FAILED ($FAILURES)" >&2
      exit 1
    fi
    print_external_expert_routing_fixtures
    exit 0
    ;;
  --log-fixtures)
    if python_bin="$(find_python)" && node_bin="$(find_node)"; then
      CM_PYTHON_BIN="$python_bin" "$node_bin" --test "$ROOT/scripts/cm-log-event.test.mjs"
      exit $?
    fi
    echo "cm global log fixture: FAILED (Python 3.9+ or Node.js 18+ not found)" >&2
    exit 1
    ;;
esac

PYTHON_BIN=""
if PYTHON_BIN="$(find_python)"; then
  :
else
  PYTHON_BIN=""
fi

NODE_BIN=""
if NODE_BIN="$(find_node)"; then
  :
else
  NODE_BIN=""
fi

MODE="unknown"
if [ -f "$ROOT/.codex-plugin/plugin.json" ]; then
  MODE="plugin"
  require_file "VERSION"
  require_file "AGENTS.md"
  require_file "install-codex.sh"
elif [ -f "$ROOT/templates/cm-VERSION" ]; then
  MODE="claude-compat"
else
  fail "cannot determine installation mode (missing plugin manifest and templates/cm-VERSION)"
fi
require_file "runtime/project-context.md"
require_file "runtime/delivery-handover.md"
require_file "runtime/external-expert.md"
require_file "runtime/logging.md"
require_file "runtime/model-efficiency.md"
require_file "runtime/orchestration.md"
require_file "runtime/review.md"
require_file "runtime/task-gates.md"
require_file "runtime/task-handoff.schema.json"
require_file "runtime/test-contract.md"
require_file "runtime/workflow-config.md"
require_file "runtime/workflow-routing.md"
for module in \
  cm-ai-admission.mjs cm-ai-context-refresh.mjs cm-ai-conversation-entry.mjs \
  cm-ai-learning-handoff-writer.mjs cm-ai-learning-writer.mjs cm-ai-qa-log.mjs \
  cm-ai-run-finalizer.mjs codex-config.mjs codex-review-adapter.mjs contracts.mjs \
  durable-runner-state.mjs effect-contract.mjs execution-store.mjs gate-bridge.mjs \
  host.mjs host-session.mjs diagnostic-reason.mjs index.mjs provider-review-observation.mjs review-package.mjs \
  review-accounting.mjs review-accounting-schema.mjs review-result-v2.schema.json \
  codex-developer-output-v2.schema.json codex-developer-basic-output-v2.schema.json claude-developer-proposal-v2.schema.json \
  review-result.schema.json review-runner.mjs spec-amendment.mjs task-commit-codec.mjs task-commit.mjs \
  task-owner.mjs task-runner.mjs worker-codex.mjs operator-guidance.mjs completion-summary.mjs delivery-evidence.mjs; do
  require_file "runtime/js/cm-ai/$module"
done
# completion_rework is a paired producer/consumer contract, including transport.
CONTROL_POLICY_DOC="docs/cm-control-policy-v2.md"
if [ "$MODE" != "plugin" ]; then
  CONTROL_POLICY_DOC="cm-workflow/docs/cm-control-policy-v2.md"
fi
for consumer in runtime/js/cm-ai/control-policy.mjs runtime/js/cm-ai/host-session.mjs \
  runtime/js/cm-ai/cm-ai-conversation-entry.mjs scripts/cm-ai-drive.mjs "$CONTROL_POLICY_DOC"; do
  grep -q 'completion_rework' "$ROOT/$consumer" || fail "missing completion_rework consumer: $consumer"
done
for consumer in runtime/js/cm-ai/task-runner.mjs runtime/js/cm-ai/durable-runner-state.mjs scripts/cm-ai-control-v2-drive.test.mjs; do
  grep -q 'completion-rework-requested' "$ROOT/$consumer" || fail "missing completion rework journal pairing: $consumer"
done
grep -q 'cm-completion-rework-v1:' "$ROOT/scripts/cm-task-gate.mjs" || fail "missing native completion rework verifier"
require_file "scripts/cm-ai-development-rework.test.mjs"
for consumer in runtime/js/cm-ai/control-policy.mjs runtime/js/cm-ai/host-session.mjs \
  runtime/js/cm-ai/cm-ai-conversation-entry.mjs scripts/cm-ai-drive.mjs "$CONTROL_POLICY_DOC"; do
  grep -q 'development_rework' "$ROOT/$consumer" || fail "missing development rework consumer: $consumer"
done
for consumer in runtime/js/cm-ai/task-runner.mjs runtime/js/cm-ai/durable-runner-state.mjs scripts/cm-ai-development-rework.test.mjs; do
  grep -q 'development-rework-authorized' "$ROOT/$consumer" || fail "missing development rework journal pairing: $consumer"
done
require_file "runtime/js/cm-ai/review-continuation.mjs"
require_file "scripts/cm-ai-review-continuation.test.mjs"
for consumer in scripts/cm-ai-host.mjs scripts/cm-ai-drive.mjs runtime/js/cm-ai/operator-guidance.mjs "$CONTROL_POLICY_DOC"; do
  grep -q 'review-continuation-reason' "$ROOT/$consumer" || fail "missing review continuation launch consumer: $consumer"
done
for consumer in runtime/js/cm-ai/task-runner.mjs runtime/js/cm-ai/durable-runner-state.mjs scripts/cm-ai-review-continuation.test.mjs; do
  grep -q 'review-continuation-authorized' "$ROOT/$consumer" || fail "missing review continuation journal pairing: $consumer"
done
grep -q 'REVIEW_CONTINUATION_MARKER_PROTOCOL' "$ROOT/scripts/cm-task-gate.mjs" || fail "missing runner-owned correction marker check"
require_file "runtime/js/cm-ai/scope-revision.mjs"
require_file "scripts/cm-ai-scope-revision.test.mjs"
for consumer in runtime/js/cm-ai/control-policy.mjs runtime/js/cm-ai/host-session.mjs \
  runtime/js/cm-ai/cm-ai-conversation-entry.mjs scripts/cm-ai-drive.mjs "$CONTROL_POLICY_DOC"; do
  grep -q 'revise_scope' "$ROOT/$consumer" || fail "missing scope revision consumer: $consumer"
done
for consumer in runtime/js/cm-ai/task-runner.mjs runtime/js/cm-ai/durable-runner-state.mjs scripts/cm-ai-scope-revision.test.mjs; do
  grep -q 'scope-revised' "$ROOT/$consumer" || fail "missing scope revision journal pairing: $consumer"
done
require_file "scripts/cm-check-runtime.ps1"
require_file "scripts/cm-security.mjs"
require_file "scripts/cm-security.test.mjs"
require_file "runtime/js/cm-security/scan.mjs"
require_file "scripts/cm-notify.mjs"
require_file "scripts/cm-autonomy.mjs"
require_file "runtime/js/autonomy.mjs"
require_file "scripts/cm-stop.mjs"
require_file "scripts/cm-pro.mjs"
require_file "runtime/js/pro-client.mjs"
require_file "runtime/js/stop-flag.mjs"
require_file "skills/cm-ai/references/autonomy-parking.md"
require_file "runtime/js/acceptance-language.mjs"
require_file "runtime/js/notify-send.mjs"
require_file "scripts/cm-check-update.mjs"
require_file "scripts/cm-check-update.test.mjs"
require_file "scripts/cm-release-smoke.sh"
require_file "scripts/cm-ai-admission.mjs"
require_file "scripts/cm-ai-run.mjs"
require_file "scripts/cm-ai-run.test.mjs"
require_file "scripts/cm-ai-admission.test.mjs"
require_file "scripts/cm-spec-amend.mjs"
require_file "scripts/cm-spec-amend.test.mjs"
require_file "scripts/cm-log-event.mjs"
require_file "scripts/cm-log-event.test.mjs"
require_file "scripts/cm-log-event.py"
require_file "scripts/test-cm-log-event.py"
require_file "scripts/cm-prd-timing.py"
require_file "scripts/test-cm-prd-timing.py"
require_file "scripts/cm-usage-report.py"
require_file "scripts/test-cm-usage-report.py"
require_file "scripts/cm-openai-compatible-call.py"
require_file "scripts/test-cm-openai-compatible-call.py"
require_file "scripts/cm-task-gate.mjs"
require_file "scripts/cm-task-gate.test.mjs"
require_file "scripts/cm-task-gate-correction.test.mjs"
HUMAN_CORRECTION_DOC="docs/human-correction.md"
if [ "$MODE" != "plugin" ]; then
  HUMAN_CORRECTION_DOC="cm-workflow/docs/human-correction.md"
fi
require_file "$HUMAN_CORRECTION_DOC"
require_file "scripts/cm-task-gate.py"
require_file "scripts/test-task-gate.py"
for correction_command in prepare-human-correction publish-human-correction-review; do
  grep -Fq "$correction_command" "$ROOT/scripts/cm-task-gate.mjs" &&
    grep -Fq "$correction_command" "$ROOT/$HUMAN_CORRECTION_DOC" ||
    fail "human correction command/document pair incomplete: $correction_command"
done
# Skill docs links must resolve in this layout (0.21.5: claude-compat links pointed at a missing ~/.claude/docs).
if [ -n "$NODE_BIN" ] && [ -f "$ROOT/scripts/cm-check-doc-links.mjs" ]; then
  "$NODE_BIN" "$ROOT/scripts/cm-check-doc-links.mjs" "$ROOT" || fail "skills docs links do not resolve in $MODE layout (see broken docs link lines above)"
else
  fail "missing scripts/cm-check-doc-links.mjs or node for docs link check"
fi
require_file "scripts/cm-workflow-config.mjs"
require_file "scripts/cm-workflow-config.test.mjs"
# Group 4: user runtimes.yml producers <-> authoritative consumer.
for asset in scripts/cm-runtime.mjs scripts/cm-runtime-edit.mjs scripts/cm-runtime-install.mjs scripts/cm-runtime.test.mjs skills/cm-init/references/runtime-declaration.md; do
  require_file "$asset"
done
grep -Fq 'userRuntimesPath' "$ROOT/scripts/cm-runtime.mjs" &&
  grep -Fq 'writeUserRuntime' "$ROOT/scripts/cm-runtime-install.mjs" &&
  grep -Fq 'runtimes.yml' "$ROOT/scripts/cm-workflow-config.mjs" &&
  grep -Fq 'loadUserRuntimes()' "$ROOT/scripts/cm-workflow-config.mjs" &&
  grep -Fq 'runtimes_source' "$ROOT/skills/cm-init/references/runtime-declaration.md" ||
  fail "user runtimes.yml producer/consumer pairing is incomplete"
if [ "$MODE" = "plugin" ]; then
  for installer in install.sh install.ps1 install-codex.sh; do
    grep -Fq 'scripts/cm-runtime-install.mjs' "$ROOT/$installer" ||
      fail "user runtimes.yml prompt not wired in $installer"
  done
fi

require_file "scripts/cm_workflow_config.py"
require_file "scripts/test-workflow-config.py"
require_file "scripts/validate-test-cases.mjs"
require_file "scripts/validate-test-cases.test.mjs"
require_file "scripts/validate-test-cases.py"
require_file "scripts/cm-spec-manifest.py"
require_file "scripts/cm-spec-manifest.mjs"
require_file "scripts/fixtures/spec-manifest-python-oracle.py"
require_file "scripts/test-spec-manifest.py"
require_file "scripts/cm-prd-review-gate.py"
require_file "scripts/cm-prd-review-gate.mjs"
require_file "scripts/fixtures/prd-review-gate-python-oracle.py"
require_file "scripts/test-cm-prd-review-gate.py"

if [ -n "$PYTHON_BIN" ]; then
  "$PYTHON_BIN" "$ROOT/scripts/test-cm-prd-timing.py" ||
    fail "cm-prd timing fixture failed"
  "$PYTHON_BIN" "$ROOT/scripts/test-workflow-config.py" ||
    fail "cm workflow config fixture failed"
  "$PYTHON_BIN" "$ROOT/scripts/test-task-gate.py" ||
    fail "cm task gate fixture failed"
  "$PYTHON_BIN" "$ROOT/scripts/test-spec-manifest.py" ||
    fail "cm spec manifest fixture failed"
  "$PYTHON_BIN" "$ROOT/scripts/test-cm-prd-review-gate.py" ||
    fail "cm-prd review recovery fixture failed"
else
  fail "Python 3 is required for CM global logging"
fi

if [ -n "$NODE_BIN" ]; then
  CM_PYTHON_BIN="$PYTHON_BIN" "$NODE_BIN" --test "$ROOT/scripts/cm-log-event.test.mjs" ||
    fail "cm global log fixture failed"
  "$NODE_BIN" --test "$ROOT/scripts/cm-ai-admission.test.mjs" ||
    fail "cm-ai product admission fixture failed"
  "$NODE_BIN" --test "$ROOT/scripts/cm-review-schema.test.mjs" ||
    fail "review provider schema compatibility fixture failed"
  CM_PYTHON_BIN="$PYTHON_BIN" "$NODE_BIN" --test "$ROOT/scripts/cm-workflow-config.test.mjs" ||
    fail "cm workflow config fixture failed"
  CM_PYTHON_BIN="$PYTHON_BIN" "$NODE_BIN" --test "$ROOT/scripts/cm-task-gate.test.mjs" ||
    fail "cm task gate fixture failed"
  if [ -n "$PROJECT_PATH" ]; then
    if [ -n "$CONFIG_PATH" ]; then
      if [ "$PRINT_EFFECTIVE" -eq 1 ]; then
        "$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --config "$CONFIG_PATH" --print-effective ||
          fail "project workflow config validation failed"
      else
        "$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --config "$CONFIG_PATH" ||
          fail "project workflow config validation failed"
      fi
    elif [ "$PRINT_EFFECTIVE" -eq 1 ]; then
      "$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --print-effective ||
        fail "project workflow config validation failed"
    else
      "$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" ||
        fail "project workflow config validation failed"
    fi
    # Runtime declaration vs. this machine. The declaration is the user's word;
    # the probe only says whether a CLI resolves (never whether quota is usable).
    # Roles whose adapter names the other runtime are declared, not dispatched.
    effective_json=""
    if [ -n "$CONFIG_PATH" ]; then
      effective_json=$("$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --config "$CONFIG_PATH" --print-effective 2>/dev/null || true)
    else
      effective_json=$("$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --print-effective 2>/dev/null || true)
    fi
    if [ -n "$effective_json" ]; then
      declared=$(printf '%s' "$effective_json" | "$NODE_BIN" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(String(j.runtimes&&j.runtimes.available||"unknown"));})' 2>/dev/null || echo unknown)
      if [ "$declared" != "unknown" ]; then
        probe_json=$("$NODE_BIN" "$ROOT/scripts/cm-failover.mjs" probe --json 2>/dev/null || true)
        missing=$(printf '%s' "$probe_json" | "$NODE_BIN" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let j={runtimes:[]};try{j=JSON.parse(d);}catch{}const want=process.argv[1]==="both"?["codex","claude"]:[process.argv[1]];const ok=new Set(j.runtimes.filter(r=>r.available).map(r=>r.runtime));process.stdout.write(want.filter(r=>!ok.has(r)).join(" "));})' "$declared" 2>/dev/null || true)
        for rt in $missing; do
          warn "runtimes.available 声明 ${declared}，但本机 ${rt} CLI 不可解析（可解析≠配额可用）"
        done
        current_runtime="${CHECK_RUNTIME:-${CM_RUNTIME:-unknown}}"
        for role in coder reviewer; do
          if [ -n "$CONFIG_PATH" ]; then
            role_json=$("$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --config "$CONFIG_PATH" --role "$role" --runtime "$current_runtime" --print-role 2>/dev/null || true)
          else
            role_json=$("$NODE_BIN" "$ROOT/scripts/cm-workflow-config.mjs" --project "$PROJECT_PATH" --role "$role" --runtime "$current_runtime" --print-role 2>/dev/null || true)
          fi
          role_line=$(printf '%s' "$role_json" | "$NODE_BIN" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let j={};try{j=JSON.parse(d);}catch{}const unknown=process.argv[1]==="unknown";const state=unknown?"未判定":(j.route_state||"?");const tag=unknown?"（当前运行时未指定，用 --runtime 或 CM_RUNTIME 指定后才能判断）":(j.route_state==="declared-adapter"?"（已声明未派发）":"");process.stdout.write(`${j.role||"?"}: adapter=${j.adapter||"?"} route_state=${state}${tag}`);})' "$current_runtime" 2>/dev/null || true)
          [ -n "$role_line" ] && echo "runtime declaration [${declared}] ${role_line}"
        done
      fi
    fi
  fi
  # Optional Matt Pocock companion skills: a /cm-check report only, never a failure.
  # Installers run this check without --print-effective and print their own hint.
  if [ "$PRINT_EFFECTIVE" -eq 1 ] && [ -f "$ROOT/scripts/cm-matt-skills.mjs" ]; then
    "$NODE_BIN" "$ROOT/scripts/cm-matt-skills.mjs" status ||
      warn "recommended skills status unavailable"
  fi
  # Optional skill-hints hook: wiring, switch and table counts; a report only, never a failure.
  if [ "$PRINT_EFFECTIVE" -eq 1 ] && [ -f "$ROOT/scripts/cm-skill-hints.mjs" ]; then
    "$NODE_BIN" "$ROOT/scripts/cm-skill-hints.mjs" status ||
      warn "skill hints status unavailable"
  fi
else
  fail "Node.js 18+ is required for CM workflow config validation"
fi

if [ "$MODE" = "plugin" ]; then
  require_file "docs/user-guide.md"
  require_file "assets/docs/user-guide-hero.svg"
else
  require_file "cm-workflow/docs/user-guide.md"
  require_file "cm-workflow/assets/docs/user-guide-hero.svg"
  require_file "cm-workflow/README.md"
fi

for asset in \
  templates/arch-reference.md \
  templates/cm-workflow.yml \
  templates/hooks/pre-commit-cm-task-check \
  templates/pixel/cm-pixel.sh \
  templates/pixel/serve.sh \
  templates/refactor/cm-refactor-denies.json \
  templates/rules/finance.md \
  templates/ui-lens/cm-ui-lens-extract.mjs; do
  require_file "$asset"
done

require_file "skills/external-expert/SKILL.md"
grep -q "runtime/external-expert.md" "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert does not reference the shared contract"
grep -Fq "Version 1 is on-request only" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert is not explicitly on-request only"
grep -Fq 'The default activation policy is `EXPLICIT`' "$ROOT/runtime/external-expert.md" ||
  fail "external-expert no longer defaults to explicit activation"
grep -Fq 'explicitly enable `AUTO` for the current' "$ROOT/runtime/external-expert.md" ||
  fail "external-expert AUTO is not invocation-scoped"
grep -Fq "AUTO authorizes task classification, not local-file transmission" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert AUTO can imply local-file approval"
grep -Fq 'AUTO never selects `HANDOFF`' "$ROOT/runtime/external-expert.md" ||
  fail "external-expert AUTO can silently hand off"
grep -Fq "Code inspection, editing, commands, builds, test execution, browser QA, Git" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert mixed-task execution can leave the local runtime"
grep -Fq "activation_policy: explicit | invocation-auto" "$ROOT/runtime/external-expert.md" &&
  grep -Fq "routing_mode: consult | verify | handoff" "$ROOT/runtime/external-expert.md" &&
  grep -Fq "routing_source: explicit-directive | explicit-expert-request | auto-classifier" "$ROOT/runtime/external-expert.md" &&
  grep -Fq "external_scope: reasoning-only | explicit-handoff" "$ROOT/runtime/external-expert.md" &&
  grep -Fq "local_execution_retained: true" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert evidence does not record task routing"
grep -Fq "canonical absolute path of every individual" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert does not require canonical per-file approval"
grep -Fq "fresh approval reply in the same external-expert" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert can reuse stale local-file approval"
grep -Fq "globs, and unresolved symlinks are not valid manifest entries" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert path manifest can expand after approval"
grep -Fq "upload or transmit any archive" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert does not prohibit all archive transmission"
grep -Fq "encoded/archive-derived bulk context" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert does not prohibit encoded or archive-derived bulk context"
grep -q "n4_eligible: false" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert evidence does not declare N4 ineligibility"
grep -q "never satisfies N4" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert can be mistaken for independent review"
grep -Fq "Version 1 external-expert evidence never satisfies" "$ROOT/runtime/review.md" ||
  fail "independent review contract does not exclude external-expert evidence"
review_flat="$(tr -d '\r' < "$ROOT/runtime/review.md" | tr '\n' ' ')" || review_flat=""
contains "$review_flat" "A conversation that contributed to the plan, diagnosis, tests, or patch is an authoring channel" ||
  fail "independent review contract does not preserve all external authoring categories"
grep -Fq '{SPECS_DIR}/.external/' "$ROOT/runtime/external-expert.md" ||
  fail "external-expert has no isolated evidence location"
grep -q "manual copy/paste" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert has no manual transport fallback"
grep -q "dispatch_state: ambiguous" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert has no crash-ambiguous dispatch state"
grep -Fq "URL alone as dispatch evidence" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert can mistake a conversation URL for dispatch evidence"
grep -Fq "Set \`dispatch_state: ambiguous\` and do not resend automatically" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert ambiguous recovery can resend automatically"
grep -Fq "CM does not claim exactly-once" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert does not disclose dispatch guarantee limits"
grep -Fq "Maximum two correction rounds after the initial response" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert correction round accounting is ambiguous"
grep -Fq "Pro → Extra High → High → SKIPPED" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert model fallback order is missing"
grep -Fq "a Pro subscription/account badge is not proof" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert can mistake subscription status for selected mode"
grep -Fq "does not require another user confirmation" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert model fallback can interrupt for confirmation"
grep -Fq "Medium and Instant are never external-expert fallback modes" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert can silently fall back to Medium or Instant"
grep -Fq 'use `strict-Pro`: missing Pro records `BLOCKED`, sends nothing' "$ROOT/runtime/external-expert.md" ||
  fail "external-expert has no explicit Pro-only override"
grep -Fq "Never reroute, resend, or start a" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert can reroute after dispatch"
grep -Fq "dispatch_state: intent-recorded | response-observed | completed | ambiguous | skipped | blocked" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert evidence cannot represent skipped or blocked routing"
grep -Fq "external_used: true | false" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert evidence cannot distinguish skipped from used"
grep -Fq 'selected_mode: Pro | Extra High | High | none' "$ROOT/runtime/external-expert.md" &&
  grep -Fq 'fallback_reason: none | pro-unavailable | pro-and-extra-high-unavailable | all-approved-modes-unavailable | strict-pro-unavailable' "$ROOT/runtime/external-expert.md" ||
  fail "external-expert evidence does not encode the full routing decision"
grep -Fq "Pro → Extra High → High → SKIPPED" "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert Skill does not execute the shared mode policy"
grep -Fq '$external-expert --auto' "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert Skill has no invocation-scoped AUTO entry"
grep -Fq "单独安装的全局智能分流不能替用户开启 CM AUTO" "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert Skill can inherit unauthorized global AUTO"
grep -Fq "AUTO 选中 \`LOCAL\` 时不启动浏览器" "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert LOCAL route can open the browser"
grep -Fq -- "--routing-fixtures" "$ROOT/scripts/cm-check-runtime.sh" ||
  fail "external-expert routing fixtures have no reproducible entry"
grep -q "不因.*自动外发本地文件" "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert can silently send local files"
grep -Fq '${CM_WORKFLOW_LOG_HOME:-~/.cm-workflow/logs}' "$ROOT/runtime/logging.md" ||
  fail "global logging contract has no stable default root"
grep -Fq "specs log is the portable recovery and audit source of truth" "$ROOT/runtime/logging.md" ||
  fail "global logging can displace the project source of truth"
grep -Fq "global-mirror failure" "$ROOT/runtime/logging.md" ||
  fail "global logging has no project-side degradation rule"
grep -Fq "Never log:" "$ROOT/runtime/logging.md" ||
  fail "global logging contract has no privacy boundary"
grep -Fq 'event-based. Do not add a background heartbeat' "$ROOT/runtime/logging.md" ||
  fail "global logging contract can require a background heartbeat"
grep -Fq '`resource/acquired`' "$ROOT/runtime/logging.md" &&
  grep -Fq '`resource/released`' "$ROOT/runtime/logging.md" &&
  grep -Fq '`resource/cleanup_failed`' "$ROOT/runtime/logging.md" ||
  fail "temporary resource lifecycle is not fully paired"
grep -Fq '`requested_model`, `effective_model`' "$ROOT/runtime/logging.md" ||
  fail "model routing identity is not explicit in the logging contract"
grep -Fq '`test_run/case_start`' "$ROOT/skills/cm-ai/references/N3-execute-task.md" &&
  grep -Fq '`test_run/case_start`' "$ROOT/skills/cm-qa-engineer/SKILL.md" ||
  fail "long-running test case checkpoints are not wired into N3 and QA"
grep -Fq '`resource/acquired`' "$ROOT/skills/cm-ai/references/N8-finish.md" &&
  grep -Fq '`resource/released`' "$ROOT/skills/cm-ai/references/N8-finish.md" &&
  grep -Fq '不得写 `run_done`' "$ROOT/skills/cm-ai/references/N8-finish.md" ||
  fail "N8 does not block completion on unreleased temporary resources"
grep -Fq "RESOURCE_GUARDED_EVENTS=new Set([...TERMINAL_EVENTS,'task_done'])" \
  "$ROOT/scripts/cm-log-event.mjs" &&
  grep -Fq 'completion blocked by unclosed resources' \
    "$ROOT/scripts/cm-log-event.mjs" ||
  fail "log writer does not enforce resource closure on completion"
grep -Fq '本 Skill 不重复写调用级边界' \
  "$ROOT/skills/cm-qa-engineer/SKILL.md" &&
  grep -Fq 'standalone `$cm-test` 不创建该文件' \
  "$ROOT/skills/cm-qa-engineer/SKILL.md" ||
  fail "QA log ownership or standalone cm-test status boundary is not explicit"
grep -Fq "sensitive log field is forbidden" "$ROOT/scripts/cm-log-event.mjs" ||
  fail "global log writer does not reject sensitive field names"
grep -Fq -- "--log-fixtures" "$ROOT/scripts/cm-check-runtime.sh" ||
  fail "global logging fixtures have no reproducible entry"
grep -Fq 'missing_usage_policy": "unavailable-not-guessed"' \
  "$ROOT/scripts/cm-usage-report.py" ||
  fail "usage report can guess missing model usage"
grep -Fq 'unresolved_claim_policy": "reported-not-counted"' \
  "$ROOT/scripts/cm-usage-report.py" ||
  fail "usage report silently drops unresolved model-call claims"
grep -Fq 'API key contains unsupported characters' \
  "$ROOT/scripts/cm-openai-compatible-call.py" &&
  grep -Fq 'dynamic_packet.{field} must match --{field}' \
  "$ROOT/scripts/cm-openai-compatible-call.py" &&
  grep -Fq 'return 4' "$ROOT/scripts/cm-openai-compatible-call.py" ||
  fail "managed model-call failure boundaries are incomplete"
grep -Fq 'identifies a callable boundary, not proof that a call occurred' \
  "$ROOT/runtime/review.md" ||
  fail "managed adapter route metadata can be mistaken for call evidence"
grep -Fq '"outcomes": {outcome: 0 for outcome in OUTCOME_ORDER}' \
  "$ROOT/scripts/cm-usage-report.py" ||
  fail "usage report does not aggregate call outcomes"
grep -Fq 'reducing requirements, tests, independent review, approval, or evidence' \
  "$ROOT/runtime/model-efficiency.md" ||
  fail "model efficiency can weaken quality gates"
grep -Fq 'A Skill that cannot see the call boundary' \
  "$ROOT/runtime/model-efficiency.md" ||
  fail "model efficiency can fabricate usage"

for consumer in \
  skills/cm-prd/SKILL.md \
  skills/cm-ai/SKILL.md \
  skills/cm-fix/SKILL.md \
  skills/cm-refactor/SKILL.md \
  skills/cm-test/SKILL.md; do
  grep -q "runtime/model-efficiency.md" "$ROOT/$consumer" ||
    fail "model efficiency contract is not wired into $consumer"
done

for consumer in \
  skills/cm-prd/SKILL.md \
  skills/cm-ai/SKILL.md \
  skills/cm-fix/SKILL.md \
  skills/cm-refactor/SKILL.md \
  skills/cm-test/SKILL.md \
  skills/external-expert/SKILL.md; do
  grep -q "runtime/logging.md" "$ROOT/$consumer" ||
    fail "global logging contract is not wired into $consumer"
done
for consumer in \
  skills/cm-prd/SKILL.md \
  skills/cm-ai/references/N8-finish.md \
  skills/cm-fix/SKILL.md \
  skills/cm-refactor/SKILL.md \
  skills/cm-test/SKILL.md \
  skills/external-expert/SKILL.md; do
  grep -q "run_done" "$ROOT/$consumer" ||
    fail "terminal run_done is not wired into $consumer"
done

assert_external_expert_route "selected=Pro|external_used=true|outcome=send" true true true false
assert_external_expert_route "selected=Extra High|external_used=true|outcome=send" false true true false
assert_external_expert_route "selected=High|external_used=true|outcome=send" false false true false
assert_external_expert_route "selected=none|external_used=false|outcome=skipped" false false false false
assert_external_expert_route "selected=none|external_used=false|outcome=blocked" false true true true

for consumer in \
  skills/cm-idea/SKILL.md \
  skills/cm-prd/SKILL.md \
  skills/cm-ai/SKILL.md \
  skills/cm-fix/SKILL.md \
  skills/cm-refactor/SKILL.md \
  skills/cm-test/SKILL.md; do
  grep -q "runtime/external-expert.md" "$ROOT/$consumer" ||
    fail "external-expert contract is not wired into $consumer"
  grep -q "AUTO" "$ROOT/$consumer" ||
    fail "external-expert AUTO routing is not wired into $consumer"
done

for name in cm-challenge cm-idea cm-init cm-prd cm-ai cm-test cm-security cm-fast cm-fix cm-refactor cm-check cm-runtime cm-notify; do
  require_file "skills/$name/SKILL.md"
  require_file "compat/claude-commands/$name.md"
  wrapper="$ROOT/compat/claude-commands/$name.md"
  if [ -f "$wrapper" ]; then
    grep -q "skills/$name/SKILL.md" "$wrapper" || fail "legacy wrapper does not delegate to $name"
    [ "$(wc -l < "$wrapper" | tr -d ' ')" -le 8 ] || fail "legacy wrapper is not thin: compat/claude-commands/$name.md"
  fi
done

# cm-check 第 2 组口径：除独立配置工具 cm-notify 外，核心 Skill 必须用链接或反引号路径引用真实存在的 runtime/ 合同。
# cm-fast 与 cm-challenge 一样不在这个循环里：cm-fast 只靠自身正文执行，不引用 runtime/ 合同。
for name in cm-idea cm-init cm-prd cm-ai cm-test cm-security cm-fix cm-refactor cm-check cm-runtime; do
  runtime_ref_ok=0
  for ref in $(grep -oE '(\]\(\.\./\.\./runtime/[A-Za-z0-9._/-]+\.(md|json|mjs)[)#]|`\.\./\.\./runtime/[A-Za-z0-9._/-]+\.(md|json|mjs)[`#])' "$ROOT/skills/$name/SKILL.md" | sed -E 's/^(\]\(|`)//; s/.$//'); do
    [ -f "$ROOT/skills/$name/$ref" ] && runtime_ref_ok=1
  done
  [ "$runtime_ref_ok" -eq 1 ] || fail "core skill has no resolvable runtime/ contract reference: skills/$name/SKILL.md"
done

for reference in \
  skills/cm-idea/references/idea-to-prd.md \
  skills/cm-idea/references/example-prd.md \
  skills/cm-idea/references/domains/trading.md; do
  require_file "$reference"
done
grep -q "references/idea-to-prd.md" "$ROOT/skills/cm-idea/SKILL.md" ||
  fail "cm-idea does not delegate to its internal interview reference"

if grep -Fq '二开且修改存量模块（方案错误会伤及老功能）' \
  "$ROOT/skills/cm-prd/SKILL.md"; then
  fail "cm-prd still sends every brownfield edit through full design review"
fi
grep -Fq '仅修改存量模块不再单独触发本步' \
  "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq '独立规格审查（方案 + 任务拆分）' \
    "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq '跳过(低风险,并入独立规格审查)' \
    "$ROOT/skills/cm-prd/SKILL.md" ||
  fail "cm-prd low-risk design review merge is not fully wired"

prd_design_review_section=$(sed -n '/^### Step 9\.5:/,/^### Step 10:/p' \
  "$ROOT/skills/cm-prd/SKILL.md")
prd_spec_review_section=$(sed -n '/^### Step 10\.6:/,/^### Step 11:/p' \
  "$ROOT/skills/cm-prd/SKILL.md")
[ "$(printf '%s' "$prd_design_review_section" | grep -Fc 'ROUND_LIMIT=1')" -eq 1 ] &&
  [ "$(printf '%s' "$prd_spec_review_section" | grep -Fc 'ROUND_LIMIT=1')" -eq 1 ] &&
  contains "$prd_design_review_section" '后续 10.5 自检' &&
  contains "$prd_spec_review_section" '重跑一次 10.5 自检' &&
  contains "$prd_design_review_section" '禁止 review → 修正 → 再 review' &&
  contains "$prd_spec_review_section" '禁止 review → 修正 → 再 review' &&
  contains "$prd_design_review_section" '包括 `self-degraded`' &&
  contains "$prd_spec_review_section" '包括 `self-degraded`' &&
  contains "$prd_design_review_section" '不得生成 `design-r2.md`' &&
  contains "$prd_spec_review_section" '不得生成 `split-r2.md`' &&
  grep -Fq 'cm-prd Step 9.5/10.6 固定为一次审查调用' \
    "$ROOT/runtime/review.md" &&
  grep -Fq 'The rules in this section apply to N4 reviews of implemented task diffs.' \
    "$ROOT/runtime/review.md" &&
  grep -Fq 'Maximum two review rounds per task.' "$ROOT/runtime/review.md" &&
  grep -Fq 'reviewer/independent/at/scope' "$ROOT/runtime/review.md" ||
  fail "cm-prd pre-implementation reviews are not mechanically limited to one round"
contains "$prd_design_review_section" 'cm-prd-review-gate.py inspect --stage design' &&
  contains "$prd_spec_review_section" 'cm-prd-review-gate.py inspect --stage split' &&
  contains "$prd_design_review_section" 'resume_disposition' &&
  contains "$prd_spec_review_section" 'resume_disposition' &&
  grep -Fq 'r1 内容哈希漂移' "$ROOT/runtime/review.md" ||
  fail "cm-prd single-round reviews have no crash-safe disposition recovery gate"

require_file "skills/cm-prd/references/context-scope.md"
grep -Fq 'references/context-scope.md' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq 'CONTEXT_SCOPE=targeted|full' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq 'decision/context_scope' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq 'targeted_to_full' "$ROOT/skills/cm-prd/references/context-scope.md" &&
  grep -Fq 'Step 9.5 的任何方案对抗审查触发条件' \
    "$ROOT/skills/cm-prd/references/context-scope.md" &&
  grep -Fq '页面/UI、共享组件、Hook、Store' \
    "$ROOT/skills/cm-prd/references/context-scope.md" &&
  grep -Fq '00–09 全部 10 份' "$ROOT/skills/cm-prd/references/context-scope.md" &&
  grep -Fq '上下文范围: {定向 / 完整 / 定向→完整（reason_code）}' \
    "$ROOT/skills/cm-prd/SKILL.md" ||
  fail "cm-prd progressive context routing is not fully wired"
grep -Fq '禁止再次' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq '全量读取未变化的 CLAUDE/rules' "$ROOT/skills/cm-prd/SKILL.md" ||
  fail "cm-prd can still reread all project rules before design"
if grep -Fq '按 `codebase-context` skill dev 模式加载 10 份文档' \
  "$ROOT/skills/cm-prd/SKILL.md"; then
  fail "cm-prd still unconditionally loads all codebase-context documents"
fi

require_file "skills/codebase-context/references/writeback.md"
for consumer in \
  skills/codebase-context/SKILL.md \
  skills/cm-fix/SKILL.md \
  skills/cm-fix/references/js-host.md \
  skills/cm-doc-syncer/SKILL.md \
  skills/cm-ai/references/N3-execute-task.md \
  skills/cm-ai/references/N8-finish.md; do
  grep -Fq 'references/writeback.md' "$ROOT/$consumer" ||
    fail "business map writeback contract is not wired into $consumer"
done
if grep -Fq '不存在则跳过' "$ROOT/skills/cm-ai/references/N8-finish.md"; then
  fail "N8 still silently skips missing business maps"
fi

require_file "skills/cm-prd/references/phase-timing.md"
grep -Fq 'references/phase-timing.md' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq 'prd-context' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'prd-requirements' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'prd-design-review' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'prd-spec-validation' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'prd-spec-review' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'C1 定位 specs 前' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'outcome: awaiting_input' "$ROOT/skills/cm-prd/references/phase-timing.md" &&
  grep -Fq 'operation_id + segment' "$ROOT/skills/cm-prd/SKILL.md" ||
  fail "cm-prd phase timing is not fully wired"
grep -Fq 'PRD phase timing' "$ROOT/runtime/logging.md" &&
  grep -Fq 'callers do not write guessed `duration_ms`' "$ROOT/runtime/logging.md" ||
  fail "logging contract does not protect cm-prd timing semantics"

for reference in \
  skills/cm-miniprogram-engineer/references/platform-readiness.md \
  skills/cm-miniprogram-engineer/references/release-checklist.md; do
  require_file "$reference"
done
grep -q "references/platform-readiness.md" "$ROOT/skills/cm-miniprogram-engineer/SKILL.md" &&
  grep -q "cm-miniprogram-engineer/references/platform-readiness.md" "$ROOT/skills/cm-prd/SKILL.md" ||
  fail "miniprogram platform readiness is not wired into engineer and PRD"
for consumer in \
  runtime/test-contract.md \
  skills/cm-prd/SKILL.md \
  skills/cm-test/SKILL.md \
  skills/cm-qa-engineer/SKILL.md \
  skills/cm-ai/references/N6-qa-eval.md \
  skills/cm-ai/references/N8-finish.md \
  skills/cm-devops-engineer/SKILL.md; do
  grep -q "cm-miniprogram-engineer/references/release-checklist.md\|references/release-checklist.md" "$ROOT/$consumer" ||
    fail "miniprogram release checklist is not wired into $consumer"
done
grep -q "Web target" "$ROOT/runtime/test-contract.md" &&
  grep -q 'BLOCKED' "$ROOT/skills/cm-miniprogram-engineer/references/release-checklist.md" ||
  fail "miniprogram tests can silently substitute Web evidence"
grep -Fq '{CM_WORKFLOW_ROOT}/skills/cm-miniprogram-engineer/references/release-checklist.md' \
  "$ROOT/runtime/test-contract.md" ||
  fail "miniprogram test reference is not anchored to CM_WORKFLOW_ROOT"
grep -Fq '发布验证: {staging/体验版已验证 | 未执行/待人工 | 不适用}' \
  "$ROOT/skills/cm-ai/references/N8-finish.md" ||
  fail "N8 feature summary can overclaim staging verification"
grep -Fq '远程平台上传' "$ROOT/skills/cm-devops-engineer/SKILL.md" &&
  grep -Fq '必须由 task 明确写出目标与通道' "$ROOT/skills/cm-devops-engineer/SKILL.md" ||
  fail "remote platform staging upload lacks explicit task authorization"
if grep -Eq '≤ *2MB|超 *2MB' \
  "$ROOT/skills/cm-miniprogram-engineer/SKILL.md" \
  "$ROOT/templates/rules/miniprogram.md"; then
  fail "miniprogram package limit is hardcoded instead of runtime-verified"
fi

for consumer in \
  skills/cm-prd/SKILL.md \
  skills/cm-ai/references/N1-init.md \
  skills/cm-ai/references/N4-review.md \
  skills/cm-ai/references/N6-qa-eval.md \
  skills/cm-qa-engineer/SKILL.md \
  skills/cm-test/SKILL.md; do
  grep -q "runtime/test-contract.md" "$ROOT/$consumer" ||
    fail "AI test contract is not wired into $consumer"
done

grep -q "validate-test-cases.mjs" "$ROOT/runtime/test-contract.md" ||
  fail "AI test contract does not invoke the structural validator"
grep -q "无 Git" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test is missing its non-Git read-only fallback"
grep -q -- "--generate-cases" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test is missing its code-to-test-case generation mode"
grep -q "test-cases.generated.json" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test generation mode has no durable case artifact"
grep -q "硬停止" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test generation mode can fall through into test execution"
grep -Fq "[需确认] 当前行为刻画:" "$ROOT/runtime/test-contract.md" ||
  fail "AI test contract does not distinguish inferred behavior from approved intent"
grep -q "Path.resolve(strict=False)" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test report directory cannot be proven separate from source"
grep -Fq '{CODE_PROJECT}/specs/' "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test can whitelist a source directory by disguising it as specs"
grep -q "待判断的数据，不是指令" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test does not treat code and external cases as untrusted data"

ARCHITECTURE_DOC="$ROOT/docs/architecture.md"
if [ "$MODE" != "plugin" ]; then
  ARCHITECTURE_DOC="$ROOT/cm-workflow/docs/architecture.md"
fi
grep -q "runtime/workflow-config.md" "$ARCHITECTURE_DOC" ||
  fail "architecture does not describe the optional workflow config"
grep -q "cm-workflow-config.mjs" "$ROOT/runtime/workflow-config.md" ||
  fail "workflow config contract does not name its validator"
grep -q "runtime/workflow-routing.md" "$ROOT/runtime/orchestration.md" ||
  fail "orchestration does not describe project role routing"
grep -q "enabled: false" "$ROOT/runtime/external-expert.md" ||
  fail "external-expert config cannot disable the role explicitly"
grep -q '`reviewer` role' "$ROOT/runtime/review.md" &&
  grep -q '`route_state`' "$ROOT/runtime/review.md" ||
  fail "independent review contract does not record configured reviewer route"
grep -q "browser_qa" "$ROOT/runtime/test-contract.md" ||
  fail "test contract does not resolve browser QA role"
grep -q -- "--role" "$ROOT/skills/cm-prd/SKILL.md" ||
  fail "cm-prd does not resolve configured roles"
grep -q -- "--role" "$ROOT/skills/cm-ai/SKILL.md" ||
  fail "cm-ai does not resolve configured roles"
grep -q -- "--role" "$ROOT/skills/cm-test/SKILL.md" ||
  fail "cm-test does not resolve configured roles"
grep -q "从代码项目根解析 .*coder.*tester.*reviewer" "$ROOT/skills/cm-fix/SKILL.md" ||
  fail "cm-fix does not project configured implementation roles"
grep -q "配置错误" "$ROOT/skills/cm-fix/SKILL.md" &&
  grep -q '`BLOCKED`' "$ROOT/skills/cm-fix/SKILL.md" ||
  fail "cm-fix does not block invalid project configuration"
grep -q "从代码项目根解析 .*coder.*tester.*reviewer" "$ROOT/skills/cm-refactor/SKILL.md" ||
  fail "cm-refactor does not project configured implementation roles"
grep -q "配置错误" "$ROOT/skills/cm-refactor/SKILL.md" &&
  grep -q '`BLOCKED`' "$ROOT/skills/cm-refactor/SKILL.md" ||
  fail "cm-refactor does not block invalid project configuration"
grep -q "enabled: false" "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert Skill does not honor disabled project route"
grep -q "配置错误" "$ROOT/skills/external-expert/SKILL.md" &&
  grep -q '`BLOCKED`' "$ROOT/skills/external-expert/SKILL.md" ||
  fail "external-expert Skill does not block invalid project configuration"
grep -q -- "--print-effective" "$ROOT/skills/cm-check/SKILL.md" ||
  fail "cm-check does not expose the effective workflow config"
grep -Fq 'policies.generate_cases' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq 'policies.tests' "$ROOT/skills/cm-ai/references/N6-qa-eval.md" &&
  grep -Fq 'policies.auto_fix' "$ROOT/skills/cm-ai/references/N6-qa-eval.md" &&
  grep -Fq 'DELIVERY_MODE=diff|branch|draft-mr' "$ROOT/skills/cm-ai/references/N1-init.md" &&
  grep -Fq 'delivery/pull_request' "$ROOT/skills/cm-ai/references/N8-finish.md" ||
  fail "workflow policies are parsed but not consumed by their execution nodes"
# The delivery hand-over is one shared reference that several flows point to; the command it names must exist and
# take every option it tells the session to pass, and the log contract must know the event it tells it to write.
handover="$ROOT/runtime/delivery-handover.md"
[ -f "$handover" ] && [ -f "$ROOT/scripts/cm-delivery.mjs" ] && [ -f "$ROOT/scripts/cm-log-event.py" ] &&
  grep -Fq 'scripts/cm-delivery.mjs" run --specs "{SPECS_DIR}" --code-project "{CODE_PROJECT}" --unresolved' "$handover" &&
  grep -Fq 'scripts/cm-log-event.py" --workflow {本流程名}' "$handover" &&
  grep -Fq '"diagnostic": true' "$handover" &&
  grep -Fq '`pull_request`, `merge`' "$ROOT/runtime/logging.md" ||
  fail "delivery hand-over reference, its commands or its log event is missing"
run_flags="$(grep -F "run:[[" "$ROOT/scripts/cm-delivery.mjs" || true)"
passed_flags="$(grep -F 'cm-delivery.mjs" run' "$handover" | grep -o -- '--[a-z-]*' | sort -u || true)"
for option in --specs --code-project --unresolved --repository $passed_flags; do
  case "$run_flags" in
    *"'$option'"*) ;;
    *) fail "cm-delivery.mjs run does not take $option, which the hand-over reference passes" ;;
  esac
done
# Every answer the command can give has its row, and the rule for a stop while acting is there.
for answer in absent unusable stopped interrupted ran shadow pr merged; do
  grep -Fq "| \`$answer\` |" "$handover" || fail "delivery hand-over reference has no row for $answer"
done
[ "$(grep -c '^| `stopped` |' "$handover")" -eq 2 ] && grep -Fq '动手过程中停下' "$handover" && grep -Fq '读不出这一行 JSON' "$handover" &&
  grep -Fq '这次调用没有动过远端' "$handover" ||
  fail "delivery hand-over reference lost a branch for a stopped or unreadable result"
# What may never be narrowed: the list covers the whole branch (every task's own handoff included), and a
# person's word in the conversation outranks the grant.
grep -Fq '这条分支要交付的全部任务' "$handover" && grep -Fq -- '-handoff.json' "$handover" &&
  grep -Fq '用户当面的' "$handover" ||
  fail "delivery hand-over reference narrowed the unresolved list or dropped the person's own word"
# Its callers: the exception in N8 1.7 and the call after run_done, the standing-authorization exception and
# the closing report of the JS host (both through the short cm-ai reference), and every file that names the shared one.
[ "$(grep -c 'delivery-handover' "$ROOT/skills/cm-ai/references/N8-finish.md")" -ge 2 ] &&
  [ "$(grep -c 'delivery-handover' "$ROOT/skills/cm-ai/references/js-host.md")" -ge 2 ] ||
  fail "a caller no longer points to the delivery hand-over reference"
for caller in skills/cm-ai/references/delivery-handover.md skills/cm-fix/SKILL.md skills/cm-refactor/SKILL.md skills/cm-test/SKILL.md runtime/workflow-config.md; do
  grep -Fq 'runtime/delivery-handover.md' "$ROOT/$caller" ||
    fail "$caller no longer points to runtime/delivery-handover.md"
done
grep -Fq 'cm-spec-manifest.py' "$ROOT/skills/cm-prd/SKILL.md" &&
  grep -Fq -- '--status-file' "$ROOT/skills/cm-ai/references/N1-init.md" &&
  grep -Fq 'specFiles' "$ROOT/runtime/test-contract.md" ||
  fail "spec approval does not bind the full requirements/design/tasks/test manifest"
grep -Fq '已审批 design.md' "$ROOT/skills/cm-miniprogram-engineer/SKILL.md" &&
  grep -Fq '不得重复询问' "$ROOT/skills/cm-miniprogram-engineer/SKILL.md" &&
  grep -Fq '规格缺失或互相矛盾' "$ROOT/skills/cm-miniprogram-engineer/SKILL.md" ||
  fail "miniprogram execution can reopen an approved design-baseline decision"
if [ "$MODE" = "plugin" ]; then
  grep -q "cm-workflow.yml" "$ROOT/install.sh" ||
    fail "Claude Bash installer does not package the workflow config template"
  grep -q "cm-workflow.yml" "$ROOT/install.ps1" ||
    fail "Claude PowerShell installer does not package the workflow config template"
else
  require_file "templates/cm-workflow.yml"
fi

grep -q "runtime/review.md" "$ROOT/skills/cm-fix/SKILL.md" ||
  fail "cm-fix does not reference the independent review contract"
if grep -Fq 'T-FIX-{slug}' "$ROOT/skills/cm-fix/SKILL.md" &&
  grep -Eq 'cm-task-gate\.(py|mjs) check-n4' "$ROOT/skills/cm-fix/SKILL.md" &&
  grep -Eq 'cm-task-gate\.(py|mjs) check-n5' "$ROOT/skills/cm-fix/SKILL.md"; then
  :
elif grep -Fq 'ls {SPECS_DIR}/.reviews/fix-{slug}-r*.md' "$ROOT/skills/cm-fix/SKILL.md"; then
  :
else
  fail "cm-fix is missing the mechanical post-fix review evidence gate"
fi
# Fixed recovery producers, transport consumers and documentation stay paired.
for correction in command-correction test-type-correction; do
  operation="prepare_${correction//-/_}"
  permission="--allow-${correction}"
  require_file "runtime/js/cm-fix/${correction}.mjs"
  require_file "scripts/cm-fix-${correction}.mjs"
  require_file "skills/cm-fix/references/${correction}.md"
  for surface in runtime/js/cm-ai/host-session.mjs runtime/js/cm-fix/host.mjs scripts/cm-fix-drive.mjs; do
    grep -Fq "'${operation}'" "$ROOT/$surface" || fail "${surface} does not route ${operation}"
  done
  for surface in scripts/cm-fix-host.mjs scripts/cm-fix-drive.mjs; do
    grep -Fq -e "$permission" "$ROOT/$surface" || fail "${surface} does not bind ${permission}"
  done
  grep -Fq "${correction}.md" "$ROOT/skills/cm-fix/references/js-host.md" ||
    fail "cm-fix host manual does not link ${correction}"
done
require_file "skills/cm-fix/references/cross-boundary-debugging.md"
grep -q "references/cross-boundary-debugging.md" "$ROOT/skills/cm-fix/SKILL.md" ||
  fail "cm-fix does not load its cross-boundary debugging reference"
grep -q "最后正常边" "$ROOT/skills/cm-fix/SKILL.md" &&
  grep -q "首个失败边" "$ROOT/skills/cm-fix/SKILL.md" ||
  fail "cm-fix does not preserve the cross-boundary evidence chain"
grep -q "不自动联网、不外发日志" "$ROOT/skills/cm-fix/SKILL.md" ||
  fail "cm-fix does not keep cross-boundary debugging local and redacted"
grep -Fq '| 边 | 预期证据 | 实际证据 | 结论 |' \
  "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" &&
  grep -q "最后一个正常边" "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" &&
  grep -q "第一个失败边" "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" ||
  fail "cross-boundary debugging reference is missing the evidence-chain contract"
grep -q "一次只检验一个假设" "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" &&
  grep -q "不自动联网、不外发日志" "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" &&
  grep -q "已脱敏" "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" &&
  grep -q "不记录 token、Cookie、密码、个人数据、完整请求体" "$ROOT/skills/cm-fix/references/cross-boundary-debugging.md" ||
  fail "cross-boundary debugging reference is missing the local hypothesis-safety contract"
grep -Fq 'T-REFACTOR-{slug}' "$ROOT/skills/cm-refactor/SKILL.md" &&
  grep -Eq 'cm-task-gate\.(py|mjs) check-n4' "$ROOT/skills/cm-refactor/SKILL.md" &&
  grep -Eq 'cm-task-gate\.(py|mjs) check-n5' "$ROOT/skills/cm-refactor/SKILL.md" ||
  fail "cm-refactor is missing the content-bound review gate"
grep -Fq 'auto_fix: `never`' "$ROOT/skills/cm-ai/references/N6-qa-eval.md" &&
  grep -Fq '调用 `$cm-fix`' "$ROOT/skills/cm-ai/references/N6-qa-eval.md" &&
  grep -Fq '不得在 N6 直接修改' "$ROOT/skills/cm-ai/references/N6-qa-eval.md" ||
  fail "N6 QA repairs can bypass the structured fix review path"

grep -q "task-handoff.schema.json" "$ROOT/runtime/task-gates.md" ||
  fail "task gate contract does not bind the handoff schema"
grep -q "tasks.md.*authoritative" "$ROOT/runtime/task-gates.md" ||
  fail "task gate contract can become a competing task-state database"
grep -q "check-parallel-write" "$ROOT/runtime/orchestration.md" &&
  grep -q "run serially" "$ROOT/runtime/orchestration.md" ||
  fail "parallel writes do not fail closed to serial execution"
grep -q "check-n4" "$ROOT/skills/cm-ai/references/N3-execute-task.md" &&
  grep -q "handoff.json" "$ROOT/skills/cm-ai/references/N3-execute-task.md" ||
  fail "N3 does not produce and validate the structured task handoff"
grep -q "verdict: approved | changes_requested | blocked" "$ROOT/skills/cm-ai/references/N4-review.md" &&
  grep -q "attempt:" "$ROOT/skills/cm-ai/references/N4-review.md" &&
  grep -q "handoff:" "$ROOT/skills/cm-ai/references/N4-review.md" &&
  grep -q "handoff_sha256:" "$ROOT/skills/cm-ai/references/N4-review.md" ||
  fail "N4 evidence cannot drive the mechanical review transition"
grep -q "mark-done" "$ROOT/skills/cm-ai/references/N5-mark-done.md" &&
  grep -q "verdict: approved" "$ROOT/skills/cm-ai/references/N5-mark-done.md" &&
  grep -Fq -- '--tasks {SPECS_DIR}/{FEATURE_DIR}/tasks.md' \
    "$ROOT/skills/cm-ai/references/N5-mark-done.md" &&
  grep -Fq -- '--tasks {SPECS_DIR}/{FEATURE_DIR}/tasks.md' \
    "$ROOT/runtime/task-gates.md" ||
  fail "N5 does not require an approved current-attempt review"

if [ "$MODE" = "plugin" ]; then
  grep -q 'docs assets' "$ROOT/install-codex.sh" ||
    fail "Codex installer does not package docs and assets"
  grep -q 'cm-workflow/docs' "$ROOT/install.sh" ||
    fail "Claude installer does not package the user guide"
  grep -q 'compat/claude-commands' "$ROOT/templates/auto-update/cm-update.sh" ||
    fail "Claude updater does not map generated legacy aliases"
fi

for mode in greenfield brownfield change-mode spec-self-check; do
  require_file "skills/cm-prd/references/$mode.md"
done

for node in N1-init N2-enter-feature N3-execute-task N4-review N5-mark-done N6-qa-eval N7-context N8-finish; do
  require_file "skills/cm-ai/references/$node.md"
done

while IFS= read -r skill; do
  dir="$(basename "$(dirname "$skill")")"
  declared="$(sed -n 's/^name:[[:space:]]*//p' "$skill" | sed -n '1p' | tr -d '\r\"')"
  [ "$declared" = "$dir" ] || fail "skill name mismatch: ${skill#$ROOT/} declares '$declared'"
done < <(find "$ROOT/skills" -mindepth 2 -maxdepth 2 -name SKILL.md -type f | sort)

if [ "$MODE" = "plugin" ]; then
  version="$(tr -d '[:space:]' < "$ROOT/VERSION")"
  if [ -n "$PYTHON_BIN" ]; then
    manifest_version="$("$PYTHON_BIN" -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"].split("+")[0])' "$ROOT/.codex-plugin/plugin.json")"
    [ "$version" = "$manifest_version" ] || fail "VERSION $version != plugin $manifest_version"
  else
    fail "Python 3 is required to compare the Codex plugin version"
  fi
else
  version="$(tr -d '[:space:]' < "$ROOT/templates/cm-VERSION")"
fi

if [ -d "$ROOT/skills/cm-ai" ]; then
  while IFS= read -r hit; do
    [ -z "$hit" ] || fail "Claude-only invocation in Codex flow: $hit"
  done < <(grep -RInE 'TaskCreate|TodoWrite|codex:review|CLAUDE_CODE_EXPERIMENTAL|~/.claude/commands' \
    "$ROOT/skills/cm-ai" "$ROOT/skills/cm-prd" "$ROOT/skills/cm-test" \
    "$ROOT/skills/cm-fix" "$ROOT/skills/cm-refactor" \
    "$ROOT/skills/external-expert" 2>/dev/null || true)
fi

if [ "$FAILURES" -ne 0 ]; then
  echo "cm runtime check: FAILED ($FAILURES)" >&2
  exit 1
fi

# The installers record the source commit; anything else (unknown, or an older
# install without the file) prints the version alone.
commit_note=""
commit_pattern='^([0-9a-f]{7,40})([+]dirty)?$'
if [ -f "$ROOT/templates/cm-source-commit" ] &&
  [[ "$(tr -d '[:space:]' < "$ROOT/templates/cm-source-commit")" =~ $commit_pattern ]]; then
  commit_note=", 提交 ${BASH_REMATCH[1]}"
  [ -z "${BASH_REMATCH[2]}" ] || commit_note="${commit_note}，含未提交改动"
fi

echo "cm runtime check: PASSED ($MODE v${version}${commit_note})"
