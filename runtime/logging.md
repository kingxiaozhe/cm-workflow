# CM run logging contract

CM records workflow events at two levels:

```text
{SPECS_DIR}/运行日志.jsonl
${CM_WORKFLOW_LOG_HOME:-~/.cm-workflow/logs}/
├── index.jsonl
└── runs/YYYY-MM/{run_id}.jsonl
```

The specs log is the portable recovery and audit source of truth. The user-global
tree is a private analysis mirror across projects, sessions, Codex, and Claude
Code. It is not telemetry and nothing is transmitted off the machine.

## Writer

Resolve `scripts/cm-log-event.py` from the active CM Workflow root. It is the
cross-platform lock adapter and forwards the held-lock write to the authoritative
`scripts/cm-log-event.mjs` implementation; both use only bundled runtimes:

```bash
python3 "{CM_WORKFLOW_ROOT}/scripts/cm-log-event.py" \
  --workflow cm-ai \
  --event task_start \
  --runtime codex \
  --project-root "{CODE_PROJECT}" \
  --specs-dir "{SPECS_DIR}" \
  --detail "正在开发登录接口" \
  --data-json '{"node":"N3","feature":"1.login","task":"T-003","role":"coder"}'
```

Use `runtime: codex`, `claude`, or `unknown` according to the runtime actually
observed. Optional `role` and model values describe visible configuration only;
never infer an exact backend model. When a requested model is routed to a
different effective model, record `requested_model`, `effective_model`,
`provider`, `purpose`, and `model_equivalent`; never report an alias as the
effective model.

The JavaScript writer prints one compact JSON result containing `event_id`, `run_id`,
project/global log paths, `global_written`, `pointer_written`, `deduplicated`,
and `degraded`.
Preserve the returned `run_id` for a standalone flow. With a specs directory,
`.cm-run.json` stores the active run id so a resumed session automatically
continues the same run. If that pointer is unavailable, the writer reconstructs
the active/terminal state from the authoritative project log. After `run_done`,
the next `run_start` creates a new run. A `run_start` from a different workflow
than the one that opened the still-running run (for example `cm-fix` after an
unfinished `cm-ai` run) also creates a new run instead of joining it; the
earlier run stays as it was in the log. The pointer only stores the current
default run: after it moves to the new run, events for the earlier run must pass
its original `--run-id`, otherwise they are recorded under the current run.

## Event envelope

Each output line contains:

```json
{
  "schema_version": 1,
  "event_id": "<uuid>",
  "run_id": "<stable run id>",
  "at": "<ISO-8601 with timezone>",
  "workflow": "cm-ai",
  "event": "task_start",
  "phase": "start",
  "runtime": "codex",
  "project": "my-app",
  "project_path": "<canonical path when known>",
  "specs_path": "<canonical path when known>",
  "detail": "<one plain-language line>"
}
```

Existing project logs without these fields remain valid historical input. New
events use this envelope. Event-specific fields are supplied by `--data-json`
and may not replace envelope fields.

## Required lifecycle events

| Workflow/action | Event | Phases or required data |
| --- | --- | --- |
| each workflow run | `run_start` / `run_done` | start once; terminal result in detail/data |
| PRD and approval | `spec_lifecycle` | `generated`, `awaiting_review`, `approved`, `changed` |
| PRD phase timing | `progress` | paired `start`/`complete`; operation_id, phase_name, segment |
| spec approval written (JS admission) | `spec_approval` | `written`; diagnostic row on the cm-prd run whose awaiting_review matches the publication second; wait_ms, approval_kind |
| completion reused reviewed checks | `check_reuse` | `reused`; diagnostic row; feature, task, attempt, check_count |
| driver handed code work to the session | `session_handoff` | `handed_over`; diagnostic row; feature, task, attempt, work_kind (`develop`/`revision`/`continuation`/`repair`); a conversation-mode batch plan writes `scope:"batch"`, run id = batch id, feature, work_kind `develop`, member_runs |
| batch git step failed | `git_failure` | diagnostic decision row, run id = batch id; from_key, code, git_step, command, outcome, output (commit and worktree steps omit it: project hooks may print anything) |
| restart causes | `supersede_cause` | diagnostic row beside `supersede`; record_digest, causes (state/code or qa/RESULT → count, at most 16) |

A row with data `diagnostic: true` must name its run with `--run-id`; it never
opens, ends or re-points a run, and default run selection ignores it.
| N1–N8 | existing node/task/review/degrade/pause/resume/decision/error/qa/done events | preserve existing semantics |
| long external, desktop, or browser step | `progress` | `start`, `checkpoint`, `complete`; operation id and observable milestone |
| any QA invocation | `test_run` | `start`, `case_start`, `case_complete`, `case_blocked`, `complete`; case counts, result, report |
| temporary resource | `resource` | `acquired`, `released`, `cleanup_failed`; unique non-secret `resource_id` per acquisition and stable `resource_kind` |
| External Expert | `external_expert` | `route`, `dispatch`, `complete`; route/mode/state/evidence metadata |
| role routing | `decision` | `phase: route`; role, adapter, requested_model, source, purpose, route_state |
| managed model-call claim | `model_call` | `claimed`; unique call_id and complete safe route identity, atomically written before HTTP |
| observed model call | `model_usage` | `complete`; the same route identity, usage_state, outcome, and verified counts when available |
| Git delivery | `delivery` | `commit`, `push`, `pull_request`, `merge`; identifiers only after success. Rows for what a delivery extension did (`delivery-handover.md`) name the run with `--run-id` and carry `diagnostic: true`, so one written after `run_done` does not reopen the run |

Do not invent `push`, `pull_request` or `merge` events before the remote side effect
succeeds. External Expert `dispatch` records the observed dispatch state, not
mere intent. `LOCAL` selected without AUTO or an explicit External Expert
invocation does not need an event.

Model-call usage follows `runtime/model-efficiency.md`. `model_call/claimed` is
an idempotency claim, not proof of provider completion; the matching
`model_usage/complete` records the observed outcome. The writer allows token
*counts* only on the strict `model_usage` field allowlist; credential-like token
fields remain forbidden. When a claim exists, completion must match its
`workflow`, `runtime`, `stage`, `role`, `adapter`, `requested_model`, `source`,
and `purpose`; a completed call id cannot later be claimed. A route decision is
not a model call, and a requested model alias is not an observed effective model.
The bundled `openai-compatible` completion is rejected unless its matching claim
already exists; standalone usage events remain available only to other
call-owning adapters.

## Progress, recovery, and cleanup

Keep progress event-based. Do not add a background heartbeat, timer, or polling
service merely to make the log look active.

`cm-prd` phase timing follows `skills/cm-prd/references/phase-timing.md`. Duration comes from
paired envelope timestamps; callers do not write guessed `duration_ms`. A hard pause closes the
active segment with `outcome: awaiting_input`, and resume uses a higher segment so human wait is
not counted as active workflow time. Stages that did not run emit no timing pair.

Use the dependency-free read-only report for recent `cm-prd` runs:

```bash
python3 "{CM_WORKFLOW_ROOT}/scripts/cm-prd-timing.py" --last 5
```

It reads only the local global mirror, reports paired active segments, and labels incomplete pairs
instead of guessing their duration. It does not write logs or workflow state.

Use the dependency-free usage report for recent runs when call-owning adapters
have emitted verified usage events:

```bash
python3 "{CM_WORKFLOW_ROOT}/scripts/cm-usage-report.py" --last 10
```

It keeps unavailable calls explicit and does not estimate missing tokens or cost.
Claims without a matching valid usage completion are listed separately as
unresolved and are not counted as calls, outcomes, or Token usage.

1. Before a potentially long external command, desktop launch, browser case, or
   model turn, write `progress/start`; write `progress/checkpoint` only at an
   actually observed milestone, and `progress/complete` when it ends.
2. Every blocking browser case writes `test_run/case_start` followed by exactly
   one `case_complete` or `case_blocked`. When a specs directory exists, update
   `.cm-status.json` at the same checkpoints so live status and the audit log do
   not disagree; standalone `$cm-test` runs do not create that file. A phased
   `test_run/start` must end in `test_run/complete`; `task_done`/`run_done` are
   mechanically rejected while the invocation or any case remains open.
3. A temporary profile, process, model alias, worktree, or fixture writes
   `resource/acquired` before use with `cleanup_required: true`. Its cleanup
   writes `resource/released`; cleanup failure writes `resource/cleanup_failed`
   and keeps the task blocked. Terminal phases require the same `resource_id`
   and `resource_kind`, but do not repeat `cleanup_required`.
4. `resource_id` identifies one acquisition lifetime, not a path, credential,
   token, or secret. While the acquisition remains active, only an exact retry
   reuses that ID; any distinct acquisition uses a new ID. After `released`, the
   ID cannot be acquired again. A delayed exact retry remains deduplicated and
   does not reopen the resource. The writer never guesses which acquisition a
   delayed cleanup belongs to.
5. The writer checks resource events in the current run before `task_done`,
   legacy `done`, or `run_done`. Any latest `acquired` or `cleanup_failed`
   without a later `released` blocks completion. Malformed resource events or
   an unreadable authoritative log also block completion. Historical runs
   without resource events remain compatible.

For recoverable operational mistakes, prefer a `warning` event. New warning and
error events include `severity`, `impact`, `recovered`, `attempt`, and `outcome`.
Use `severity: error` only when the current task cannot continue; a successful
retry is `warning` with `recovered: true`. The writer's sensitive-field rejection
remains authoritative—choose safe metadata names instead of weakening it.

## Write and degradation rules

1. When `{SPECS_DIR}` exists, write the project event first, then mirror the
   identical event id into the global run file.
2. A global-mirror failure appends a project-side `degrade` event with
   `phase: global_log`, warns once, and returns success. The project log remains
   authoritative.
3. A project-log failure returns non-zero; do not claim the event was recorded.
4. A standalone flow without specs has only the global destination. Global
   failure returns non-zero and must be reported.
5. `index.jsonl` contains lightweight `running` and `done` run records. Full
   events stay in per-run files, avoiding one contended global stream.
6. Global directories/files are user-private (`0700`/`0600` where supported).
   The location can be changed only through the explicit
   `CM_WORKFLOW_LOG_HOME` environment variable.
7. A run keeps the global file selected at its start even when it crosses a
   month boundary. Pointer failure degrades to project-log recovery and does not
   invalidate events that were already durably appended.
8. `.cm-run.lock` and the private global `.cm-write.lock` serialize concurrent
   writers. Completely identical retries in one run reuse a deterministic
   `event_id`; callers must include an attempt/task identifier in `data` when
   two otherwise identical events are intentionally distinct.

## Privacy and size boundary

Logs contain metadata, counts, identifiers, relative evidence references, and
short decisions. Never log:

- complete prompts or model responses;
- source, diff, document, or local-file contents;
- API keys, tokens, passwords, cookies, authorization headers, private keys, or
  recovery codes;
- customer data, browser state, databases, or internal endpoints.

Keep `detail` to one line and at most 500 characters. Put test/review detail in
`.reviews/`, External Expert detail in `.external/`, and code truth in Git. The
writer rejects sensitive field names, but callers still own content
minimization and redaction.
