import {fileURLToPath} from 'node:url';

export const reviewResultSchemaPath=version=>fileURLToPath(new URL(
  version===1?'./review-result-v2.schema.json':'./review-result.schema.json',import.meta.url));
export const codexDeveloperSchemaPath=(version,learning)=>fileURLToPath(new URL(
  './codex-developer-'+(learning?'output':'basic-output')+(version===1?'-v2':'')+'.schema.json',import.meta.url));
export const claudeDeveloperSchemaPath=version=>fileURLToPath(new URL(
  version===1?'./claude-developer-proposal-v2.schema.json':'./claude-developer-proposal.schema.json',import.meta.url));

// Added to the developer instructions with the specification-boundary rule;
// named so a prompt that cannot take it falls back to the earlier wording.
export const DEVELOPER_DISPUTE_NOTE=`
Exception: a prior finding whose failure needs a condition the approved specification explicitly excludes may be answered disputed instead, quoting the boundary in change. For that finding this replaces every instruction to resolve or fix it: change no code and add no test or defence for the excluded condition. When every prior P0–P2 finding is disputed, deliver the code unchanged with outcome implemented; the next review decides each dispute.`;
export const DEVELOPER_REVIEW_ACCOUNTING=`
Review accounting v1: also return reviewResponses. When priorReview has P0–P2 findings and outcome is implemented, answer each of their ids exactly once.
Fix the rule stated in each finding across its input class. Add a regression test for the rule and search the task scope for other paths that could violate it.${DEVELOPER_DISPUTE_NOTE}
Each response has id, status ("fixed" or "disputed"), paths (1–16 relative paths inside task scope), change (what changed or the grounds for dispute, at most 1000 UTF-8 bytes), verification (the specific test, check or walkthrough, at most 500 bytes), and siblings (where you looked for other violations and how you handled them, at most 1000 bytes). Name the places searched even when you find no other violations. Keep the serialized list within 64 KiB.
With no prior blocking findings, use null or an empty list. A blocked outcome may use null.`;

export const CLOSE_DISPUTED_NOTE=` Close a disputed id when the specification-boundary verdict rule applies to it.`;
export const REVIEW_ACCOUNTING_INSTRUCTIONS=`Review accounting v1: write a rule for every P0–P2 finding. State the violated invariant in one nonempty line of at most 300 UTF-8 bytes, without control characters. The rule must apply to the entire class of inputs. A P3 rule may be null.
When priorReview contains P0–P2 findings, first check each of their rules across the entire affected input class. Use the cm-review-response-v1: handoff evidence to locate changes, checks and related cases. Treat these as developer claims and verify them against the supplied package.
Return exactly one resolutions entry per prior P0–P2 id with status "closed" or "open" and nonempty evidence of at most 1000 UTF-8 bytes.${CLOSE_DISPUTED_NOTE} Repeat every open id in current findings at P0–P2. Omit closed ids from current findings. An approved verdict requires all prior blocking ids closed and no current blocking findings. With no prior blocking findings, use null or an empty list.
Then review the entire package under the usual rules and report each new finding with a new id. Fit all findings, rules and resolutions in the 12288-byte result budget by keeping text concise. The host preserves the findings and resolutions when trimming review text.`;
// Which new findings may block the second round (2026-12-23, user: the fresh second
// reviewer kept finding new edge cases in code the first round had seen, which used up
// both rounds). Sent only when the prior round has blocking findings the developer
// answered (codex-review-adapter.mjs): those answers are what ties a finding to the
// revision. A completion rework, a run without accounting, the third controlled review
// and cm-fix have no such answers and keep the usual rules, as does the fallback wording.
export const CARRIED_OVER_RULE=`Carried-over rule: this rule applies only when priorReview contains at least one P0, P1 or P2 finding and the handoff evidence has a cm-review-response-v1: entry that answers those findings; otherwise ignore it. Where it applies, it decides, in place of the usual rules, whether a new finding may block. A new finding is a failure priorReview did not report, or reported only as P3: having been listed there as P3 and left unfixed is no reason to raise it. First grade the failure by the severity definitions above; never raise its severity to make it block. Then apply the one case that matches:
- P0 or P1: it may block, whether or not the revision touched the code.
- P2 that the revision introduced or exposed: it may block. The revision is only the edits, tests included, that the change, verification and siblings texts of that entry describe, checked against the package, and any file in reviewPackage.changes whose path is absent from priorReview.examinedPaths, which means it joined the review after that round. A path listed in priorReview.examinedPaths is no evidence that the file is unchanged since; it only means that this second test does not apply to it. Naming a file in paths does not make the rest of that file part of the revision. State in evidence which described edit or newly joined file introduces or exposes the failure.
- Any other P2, including one you cannot tie to such an edit or file: report it as P3 and do not block on it. Start its message with "Carried over:", or keep the prefix priorReview gave it.
An unresolved P0, P1 or P2 finding of priorReview, or another violation of its rule, is not a new finding and still blocks. When another rule in these instructions makes a failure a P3 note, it stays P3 and takes the prefix that rule names, if any.`;
