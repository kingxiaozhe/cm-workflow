// The reviewer's verdict rules: one source for the review prompt and the
// developer's self-review (a leaf module, so no import cycle can leave it unset).
export const VERDICT_RULES=`Verdict rules; a reply that breaks them cannot authorize completion:
- Severity: P0 = security hole, data loss, or crash or wrong result on a main path; P1 = incorrect behaviour or an unmet acceptance criterion a user will hit; P2 = a real defect in an edge case, error handling, contract or test that must be fixed before merge; P3 = optional improvement or nit that must not block.
- approved requires zero P0, P1 and P2 findings; P3 notes are allowed with approved.
- changes_requested requires at least one P0, P1 or P2 finding; never use it for P3-only notes.`;
