// The reviewer's verdict rules: one source for the review prompt and the
// developer's self-review (a leaf module, so no import cycle can leave it unset).
export const VERDICT_RULES=`Verdict rules; a reply that breaks them cannot authorize completion:
- Severity: P0 = security hole, data loss, or crash or wrong result on a main path; P1 = incorrect behaviour or an unmet acceptance criterion a user will hit; P2 = a real defect in an edge case, error handling, contract or test with a concrete reachable input/state and wrong outcome that must be fixed before merge; P3 = optional improvement, naming/wording/doc polish, style preference, or theoretical concern without a concrete reachable failure path (must not block).
- Every P0, P1 and P2 finding must cite a concrete reachable input/state and the wrong outcome it causes; never use P2 for out-of-scope redesign, wording nits, or speculative edge cases.
- Specification boundaries: when the approved specification explicitly excludes a condition (a non-goal, an "out of scope", "明确不做" or "not guaranteed" statement), a finding whose failure needs that condition is at most P3 and must quote the boundary. If you consider the boundary itself unsafe, say so with the quoted text as a specification problem; do not request code changes to defend against the excluded condition.
- approved requires zero P0, P1 and P2 findings; P3 notes are allowed with approved.
- changes_requested requires at least one P0, P1 or P2 finding; never use it for P3-only notes.`;
