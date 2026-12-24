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
// Points at CARRIED_OVER_RULE (review-verdict-rules.mjs), which the same prompt states
// once; named so the fallback wording, which has no such rule, can leave it out.
export const CARRIED_OVER_POINTER=`, let the carried-over rule decide which new findings may block,`;
export const REVIEW_ACCOUNTING_INSTRUCTIONS=`Review accounting v1: write a rule for every P0–P2 finding. State the violated invariant in one nonempty line of at most 300 UTF-8 bytes, without control characters. The rule must apply to the entire class of inputs. A P3 rule may be null.
When priorReview contains P0–P2 findings, first check each of their rules across the entire affected input class. Use the cm-review-response-v1: handoff evidence to locate changes, checks and related cases. Treat these as developer claims and verify them against the supplied package.
Return exactly one resolutions entry per prior P0–P2 id with status "closed" or "open" and nonempty evidence of at most 1000 UTF-8 bytes.${CLOSE_DISPUTED_NOTE} Repeat every open id in current findings at P0–P2. Omit closed ids from current findings. An approved verdict requires all prior blocking ids closed and no current blocking findings. With no prior blocking findings, use null or an empty list.
Then review the entire package under the usual rules${CARRIED_OVER_POINTER} and report each new finding with a new id. Fit all findings, rules and resolutions in the 12288-byte result budget by keeping text concise. The host preserves the findings and resolutions when trimming review text.`;
