# Architecture

CM Workflow has one workflow implementation and two runtime entry surfaces.

New task baselines with explicit mandatory-acceptance declarations freeze `acceptance-contract.mjs` projections of approved obligations; legacy descriptive specs retain their original execution gates; host verification and the existing completion gate compare the same set and bound evidence. `completion-summary.mjs` derives read-only task/feature/project/run claims from original owners and strict QA evidence. Neither introduces a new approval or task database. `delivery-evidence.mjs` stores separately bound local human declarations under specs `.reviews/.delivery/`; these do not grant task or deployment authority. `run-analysis.mjs` reads a stable specs log and reuses the native usage reporter, without adding a state store. See [acceptance and completion boundaries](cm-acceptance-completion.md).
PRD acceptance previews reuse the task contract builder before approval and bind source snapshots. Operator guidance adds read-only blockage details; bounded verification diagnostics persist in the existing checkpoint reason without creating recovery authority.

```mermaid
flowchart LR
    Codex["Codex $cm-*"] --> Skills["skills/cm-*/SKILL.md"]
    Claude["Claude Code /cm-*"] --> Skills
    Legacy["macOS/Linux /cm:* alias"] --> Wrappers["compat/claude-commands/"]
    Wrappers --> Skills
    Skills --> Context["runtime/project-context.md"]
    Skills --> Orchestration["runtime/orchestration.md"]
    Skills --> Review["runtime/review.md"]
    Skills --> TaskGates["runtime/task-gates.md"]
    Skills --> Logging["runtime/logging.md"]
    Skills --> External["runtime/external-expert.md"]
    Skills --> Driver["scripts/cm-ai-drive / cm-ai-batch-drive"]
    Driver --> Host["cm-ai-host / cm-ai-batch-host"]
    Host --> RuntimeJS["runtime/js/cm-ai: owner / runner / gates"]
    RuntimeJS --> Durable["specs .reviews/.execution: journal + checkpoints"]
    RuntimeJS --> ToolRequest["current-session tool requests / configured workers"]
    ToolRequest --> RuntimeJS
    Skills --> References["flow references: N1-N8 / PRD modes"]
    Skills --> Templates["templates/"]
    Skills --> Specs["requirements / design / tasks / optional test-cases"]
    Specs --> Target["target code repository"]
    External --> Provider["optional external browser / manual handoff"]
    Provider --> ExternalEvidence["specs .external/"]
    Logging --> Writer["scripts/cm-log-event.mjs JS authority"]
    Writer --> LockAdapter["cm-log-event.py platform lock adapter"]
    Writer --> ProjectLog["specs 运行日志.jsonl + .cm-run.json/.lock"]
    Writer --> GlobalLog["~/.cm-workflow/logs private mirror"]
    Config["optional .cm-workflow.yml/.json"] --> ConfigCheck["scripts/cm-workflow-config.mjs"]
    ConfigCheck --> Routing["runtime/workflow-routing.md"]
    Routing --> Skills
    TaskGates --> GateCheck["scripts/cm-task-gate.mjs JS authority"]
    GateCheck --> GateLock["cm-task-gate.py completion lock adapter"]
    GateCheck --> Reviews["specs .reviews handoff + verdict evidence"]
    Check["scripts/cm-check-runtime.sh"] -. validates .-> Skills
    Check -. validates .-> Wrappers
    Check -. validates .-> RuntimeJS
```

`cm-challenge` is an optional conversation-only entry. It reads the existing
`runtime/steelman-review.md` method and produces proposals, without starting a
host, creating run records, changing approval state or replacing formal review.
Its three analysis passes are not three independent review attempts.

`cm-fast` is a trial, opt-in entry for small fixes and small features. It runs
from its own `SKILL.md` alone: it does not start the JS host, and it creates no
run records, specs, approval state or N4 receipts. Its fresh-context review is
still mandatory, but the result cannot stand in for formal workflow evidence.
High-risk or larger changes stop there and go to the full workflows.

## Sources of truth

- Each numbered feature's `tasks.md` is the authoritative business-task state.
- An optional project `.cm-workflow.yml`/`.yaml`/`.json` selects finite workflow
  profiles, role adapters, model aliases, and test/delivery policies. It is
  configuration, not permission or task state; missing configuration means the
  built-in defaults remain active. The contract lives in
  `runtime/workflow-config.md`; node projection and route-state semantics live in
  `runtime/workflow-routing.md`.
- `.cm-specs-status` binds approval to a full requirements/design/tasks/test semantic manifest;
  only N5/N6 task and AC completion markers are normalized so an interrupted run can resume;
  `.cm-status.json`, `.cm-run.json`, `运行日志.jsonl`, `.reviews/`,
  `METRICS.md`, and `LESSONS.md` are the durable audit and recovery artifacts.
- The user-global `~/.cm-workflow/logs/` tree is a reconstructable local mirror,
  not an authoritative state store or telemetry endpoint.
- Codex plans, OMX state, subagent threads, and Claude task panels are
  reconstructable mirrors.
- Per-feature `test-cases.json` is the optional AI-readable test intent.
  Execution results stay in `.reviews/`; no competing result database is added.
- Each run store (`.reviews/.execution/<runId>/state.json`, cm-ai and cm-fix) and
  each batch's first `batch_start` row record `createdBy`, the CM release that
  created them (`runtime/js/executor-version.mjs`, from `VERSION` or
  `templates/cm-VERSION`). It is fixed at creation and is not part of any
  fingerprint. An older executor refuses to resume a run a newer release created;
  runs created before 0.22.0 have no `createdBy` and resume as before. The same
  record is kept by cm-prd sessions (state format 3), cm-idea/cm-init draft
  sessions (format 2) and the cm-test/cm-refactor journal (a first `format` row
  whose `previous` seed makes older executors refuse it before any write).
- N3 implementation handoffs and N4 verdicts also stay in `.reviews/` as
  content-bound evidence. `runtime/task-gates.md` validates their transition; they
  never replace the checkbox state in `tasks.md`.

## Runtime compatibility

Full `cm-check` first runs `scripts/cm-check-update.mjs`: query the fixed public
npm package, compare stable versions, download the exact version with lifecycle
scripts disabled into a temporary directory, and reuse the existing installer.
It recognizes the Codex personal managed installation/cache and the Claude managed
root, checks the installed version, then selects that root for mechanical and
semantic checks. Source checkouts and other package managers are not overwritten;
offline results retain an explicit freshness gap. Supported automatic writes are
macOS Codex and POSIX Claude; other platforms report the installation limitation.
The update lock serializes this preflight only; callers must finish other active
CM tasks before upgrading. The host and low-level checkers stay read-only, so
installer/CI checks cannot trigger a recursive update or drift their snapshot.

Codex discovers the plugin through `.codex-plugin/plugin.json` and calls Skills
directly. Claude Code invokes the same Skills as `/cm-*` on every platform.
The macOS/Linux installer also maps the three-line compatibility wrappers to
the historic `/cm:*` aliases. Windows uses `/cm-*` because `:` is not legal in
native filenames. Workflow assets resolve relative to the active Skill; no flow
may hardcode a Codex cache path or treat `~/.claude` as the universal source
root.

`runtime/js/cm-ai/` is the sole source root for JS orchestration modules.
`experiments/js-orchestration/` keeps thin re-exports plus historical fixtures
so prior evidence paths remain readable. New cm-ai tasks use the shared JS host
by default. The Skill selects the supported entry and fulfills its tool requests;
the driver transports requests and responses, and the host/runner owns phase
transitions, durable evidence and completion gates. `scripts/cm-ai-host.mjs`
assembles the single-task host through `scripts/cm-ai-run.mjs`; the batch host
coordinates the same task owners. Codex and Claude use this shared chain with
their configured execution adapters.

Existing JS runs resume with their original identity and stored configuration.
The explicitly selected legacy conversation flow still uses the shared task
gates; it does not take ownership of an existing JS run or migrate its journal.
Source wiring, isolated CLI fixtures, installation and real-provider dogfood are
separate evidence: one does not establish the others or universal platform support.

The npm package includes root release notes through the `package.json` files
allowlist. The Codex installer copies `CHANGELOG.md` alongside `README.md` and
`VERSION`; `scripts/cm-release-smoke.sh` checks that the installed changelog
matches the source bytes in a disposable installation.

## Review model

Business-map maintenance shares `skills/codebase-context/references/writeback.md`.
Feature development synchronizes maps in the final task before N4; bug fixes do so
before their independent review. Both reuse the current diff and investigation,
update only affected sections, and verify the reviewed bytes at closeout. A missing
map gets explicitly partial coverage, unless project policy selects an existing
architecture document or prohibits persistence. No full scan is triggered. The
map paths stay inside approved write scope (including fixed JS repair scope);
semantic completeness is checked by the Skill/reviewer, not inferred by JS gates.
At task entry, the shared context contract checks the relevant map against current
code and working-tree changes. Age alone does not trigger a rescan; missing or
stale coverage is rebuilt only for the affected chain before business-code edits.
Existing maps retained at the same path travel as read-only review requirements;
new or deleted map paths travel in the actual diff. Final documentation sync aggregates all tasks
in the active specs batch, including earlier uncommitted changes, without granting
write access to those earlier tasks. Map gaps trigger targeted investigation first;
broader loading follows demonstrated impact or unresolved boundaries, not file count.

Implementation cannot be marked complete without task-scoped review evidence.
The preferred channel is a fresh Codex subagent or independent thread, followed
by an isolated read-only Codex CLI review. If both are unavailable, new
implementation pauses and existing work remains pending review. `self-degraded`
is diagnostic/historical evidence only; it cannot authorize new completion.
N3 must first produce a schema-valid `ready_for_review` handoff. N4 owns the
`approved | changes_requested | blocked` verdict, and N5 runs the shared gate
instead of treating any matching filename as approval. At most two attempts are
allowed. N5 requires both `approved` and `independent: true`, preserves task-file
line endings, and changes only the target checkbox. Post-review changes to code,
tests, or execution instructions need new evidence, including suggestions made
during N5 lesson recording; N5 itself records suggestions rather than implementing
them. Historical completed tasks are not automatically reopened.
Parallel writers also pass the same gate tool with distinct registered
worktrees and branches; failure downgrades execution to serial.

This gate checks source declarations and content-bound review evidence; it does
not authenticate a reviewer or resist a session with full filesystem write access.
The default JS owner records review results and controls completion; the current
session fulfills host requests without replacing that durable state. The legacy
conversation flow invokes the same completion gates explicitly. Fresh review
contexts and package bindings limit accidental self-review and stale evidence;
neither provider names nor `independent: true` prove identity. Platform support
and real-provider execution must be reported against their own verified evidence.

## Current-session driver evidence

The four single-step drivers share `runtime/js/cm-ai/live-evidence.mjs` for opt-in
file transport of fresh host requests. A private exchange stays outside all code,
specs and future batch-worktree roots. Responses bind the original session, call
and request digest; the original host still owns semantic validation. Static
answers cannot supply execution evidence. This is current-session material/QA
execution, not an autonomous browser or PDF runtime; timeout or invalid responses
keep the original conservative recovery boundary. See `docs/live-evidence-drivers.md`.

Standalone cm-fix can explicitly append one rediagnosis after a valid rejected
cause review on the original run. The marker binds history and old review evidence,
retains original reproduction/attempt/r1, and requires a fresh cause-r2 review.
A second rejection reaches a limit; unknown results are not automatically retried.
Final implementation review excludes both cause-review threads. The owner and
replay enforce the same transitions; no installation or product recovery follows
from a successful protocol fixture.

## External reasoning model

`external-expert` is an independent utility Skill for product deliberation,
problem or academic research, diagnosis, test design, and critique. CM defaults
to EXPLICIT activation. A user can opt only the current invocation into AUTO,
which routes to LOCAL, CONSULT, or VERIFY; HANDOFF is explicit-only. A global
router cannot silently enable CM AUTO. The local main agent chooses outbound
context, applies accepted changes, and runs verification.

Requests and raw responses live under `.external/`; they cannot satisfy N4.
If an external conversation contributed to a plan, diagnosis, tests, or patch,
it is an authoring channel and is ineligible to review the same work.

Before browser dispatch, the runtime routes visible modes through
`Pro → Extra High → High → SKIPPED`. Fallback inside this chain is automatic;
Medium and Instant are excluded. `SKIPPED` sends nothing and returns control to
the local workflow. An explicit strict-Pro request blocks when Pro is missing.
Task routing is a separate earlier gate; AUTO never authorizes local-file
transmission and mixed-task implementation remains local.

## Logging model

`runtime/logging.md` defines one event envelope for Codex and Claude Code.
`scripts/cm-log-event.mjs` writes the specs-local `运行日志.jsonl` first, mirrors
the same event into a per-run global JSONL file, and maintains an append-only
`index.jsonl`. `.cm-run.json` lets a new session reuse an active `run_id`; a
completed run causes the next invocation to rotate to a new id. Project and
global standard-library file locks held by the thin Python platform adapter
serialize concurrent writers, while a
deterministic event id deduplicates an otherwise identical retry.

The project log is authoritative. If the global mirror fails, a specs-backed
workflow records a `degrade` event locally and continues. A global-only utility
has no safe fallback and fails explicitly. Global directories and files use
private owner-only permissions where the operating system supports POSIX modes.
The envelope contains operational metadata only; prompts, responses, source
content, external conversation links, and credentials stay out of it.

Long-running desktop and browser work emits event-based progress checkpoints,
not a timer-driven heartbeat. Temporary profiles, processes, aliases, worktrees,
and fixtures use paired resource events; an unmatched acquisition blocks the
next task or run completion. Each acquisition has a unique run-local resource
id, so a delayed cleanup cannot close a later resource.

The cm-ai conversation host projects actual development, checks, verification and
review stages into `.cm-status.json`. Only an observed provider thread changes
`review_starting` to `reviewing`; this display never authorizes review or completion.
`runtime/js/cm-ai/status-projection.mjs` uses the log adapter's project lock to
check feature/task/run/attempt ownership and phase token and replace the file in
one critical section. New phase starts claim the card; delayed completions,
including QA and N8, cannot claim it from another task. A changes-requested result
may move the same run's card to its next attempt. Status-only writes do not append
events, acquire the global log lock or move `.cm-run.json`. This is one last-started
phase card, not an aggregate view of parallel runs; read-only status requests do
not refresh it.
Replaying QA configuration revisions, including repair of a missing audit mirror,
does not claim or refresh the card; only a newly authorized revision projects its
pending phase.

The single and batch drivers report each check's start and result on stderr,
alongside their existing streamed command output. Shared QA commands also report
start and result boundaries. Protected checks report the
same boundaries without forwarding raw project output or changing their sandbox.
Custom bridges must forward their own command output. Progress logging and display
failures are diagnostics, never a different check verdict. Event pairs describe
observed calls; an unmatched start after interruption is not a completion.

## Testing model

`cm-prd` can generate one `test-cases.json` per behavior-bearing feature.
`cm-ai` consumes logic cases during task review and browser cases during QA.
`cm-test` is a separate, default-read-only entry for already implemented
features. Bare `cm-test` compares committed HEAD with the detected main branch
through `runtime/js/cm-test/branch-impact.mjs`, then the shared test host requests
read-only business impact and regression analysis. It pins both commits, inventories
all tree differences (including main-only changes), reads committed maps/source,
and discloses missing coverage and unfetched tracking refs. Empty differences skip
semantic work; ANALYZED/PARTIAL/NO_CHANGES never mean execution PASS. Explicit
targets retain the existing test modes. Its `--generate-cases` mode reads existing code and writes a validated
inferred draft, then stops before execution. Test failures can be handed to
`cm-fix` only by an explicit user decision.

## Incremental unit coverage

After the immutable branch-impact run, cm-test invokes `scripts/cm-unit-coverage.mjs`
with a trusted project command. `runtime/js/cm-test/unit-coverage.mjs` intersects
fresh LCOV/Istanbul evidence with committed changed lines, or an approved task
working-tree scope before review. Missing material never becomes 100% coverage.
Explicit test supplementation uses prepare/verify source snapshots and exact
test paths; verification returns REVIEW_REQUIRED, with independent review still
required. N3 and cm-fix reuse this check before their final handoff. No coverage
tool installation, product repair, commit or release is implied.

## Security scan entry

`skills/cm-security` delegates bounded snapshot scanning to `scripts/cm-security.mjs`
and `runtime/js/cm-security/scan.mjs`. It reuses cm-test main-ref selection without
fetching, includes tracked working/index changes, and keeps optional Gitleaks,
Semgrep local rules and OSV offline scanning behind an adapter. Source and project
scanner configuration are never executed. Symlinks/protected paths/limits are explicit
gaps. The current host reviews business boundaries and checks the source digest again;
scanner output is candidate evidence, never a task-completion or release gate.

人工补正合同：`docs/human-correction.md`。兼容任务第二轮 blocked 后，仅经明确人审范围的一次性 task-gate 入口可封存独立补正审查；原证据与普通 attempt 上限保留，宿主 journal 不自动重开。cm-ai 运行不用这个入口，见 `docs/cm-control-policy-v2.md`「第三次受控审查」。

Explicit completed-run integration uses reviewed-integration.mjs and the read-only cm-ai-integration-preview.mjs. The existing owner accepts a fixed independently reviewed plan under its original writer lock; ordinary discovery, history and budgets stay authoritative. See [the integration contract](reviewed-integration.md).

integration-snapshots.mjs binds explicitly reviewed additions of evidence copies to their exact paths, original modes and full bytes. The normal inventory still protects every AGENTS.md. Copies cannot cover an existing baseline file or an applicable instruction for a reviewed scope; source provenance and deduplicated data files belong to the independent review package.

For explicitly selected new maintenance reviews, review-presentation-delta.mjs encodes exact before/after shared ranges with complete inline inserts and verifies the full reconstruction before dispatch. The V2 prompt policy does not change V1/null defaults, canonical review evidence or journal storage encoding.
