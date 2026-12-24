// The reviewer's verdict rules: one source for the review prompt and the
// developer's self-review (a leaf module, so no import cycle can leave it unset).
// One line of VERDICT_RULES, named so a review prompt that cannot take the
// current instructions can fall back to the wording that preceded it.
export const BOUNDARY_RULE=`- Specification boundaries: when the approved specification explicitly excludes a condition (a non-goal, an "out of scope", "明确不做" or "not guaranteed" statement), first take that condition away. If the same wrong outcome can still happen on a supported path, grade it by that path. Otherwise the finding is at most P3, quotes the boundary, and asks for no code that defends against the excluded condition. Vague wording excludes nothing. A boundary that is itself unsafe or contradicts another requirement is a specification problem for a human: grade it by its real consequence, quote the text, and where the reply allows blocked, return blocked.`;
// A copy of code the package itself shows is a defect of the change, not a style
// preference (2026-12-15, user: reuse existing code instead of piling up copies). The
// reviewer has no tools and sees only the changed files, so the rule is bound to what
// the package shows; a named line so pre-implementation review and the fallback
// wording can leave it out.
export const REUSE_RULE=`- Duplicated code: a change that re-implements logic the package itself shows already exists in the after-change files is a P2 finding, and the one exception to the rule above: it needs no failing input. Cite instead both places by path and name: the existing function, component, constant or block, and the new code that repeats it; name the call or extraction that replaces the copy. If you cannot name both places, it is a P3 note. It applies when both do the same job with the same behaviour for about 10 lines or more, or for one whole function or component of about 5 lines or more. Code that looks alike but must behave differently, test data and generated files are not duplicates. If only a file outside the supplied scope can remove it, it is a P3 note starting with "Scope question:". When priorReview exists, block only on a duplication it already reported that is still present; one first found in this round is a P3 note. Other structure opinions (a better abstraction, a different layering) stay P3. You cannot see files outside the package: never claim that something exists elsewhere in the repository.`;
export const VERDICT_RULES=`Verdict rules; a reply that breaks them cannot authorize completion:
- Severity: P0 = security hole, data loss, or crash or wrong result on a main path; P1 = incorrect behaviour or an unmet acceptance criterion a user will hit; P2 = a real defect in an edge case, error handling, contract or test with a concrete reachable input/state and wrong outcome that must be fixed before merge; P3 = optional improvement, naming/wording/doc polish, style preference, or theoretical concern without a concrete reachable failure path (must not block).
- Every P0, P1 and P2 finding must cite a concrete reachable input/state and the wrong outcome it causes; never use P2 for out-of-scope redesign, wording nits, or speculative edge cases.
${BOUNDARY_RULE}
${REUSE_RULE}
- approved requires zero P0, P1 and P2 findings; P3 notes are allowed with approved.
- changes_requested requires at least one P0, P1 or P2 finding; never use it for P3-only notes.`;
// What may still block once a round has already been reviewed (2026-12-23, user: the
// second round's fresh reviewer kept finding new edge cases in code the first round had
// seen, which used up both rounds). Only the task-review prompt carries it: it is not a
// line of VERDICT_RULES, because a developer still fixes such defects and a root-cause
// review has no prior round. P0 and P1 are exempt so a serious miss is never waved through.
export const CARRIED_OVER_RULE=`Carried-over rule: when priorReview exists, this rule decides whether a failure priorReview did not report may block. First grade the failure by the severity definitions above; never raise its severity to make it block. Then apply the one case that matches:
- P0 or P1: it may block, whether or not this round's revision touched the code.
- P2 that this round's revision introduced or exposed: it may block. The revision is every path and change the handoff evidence reports as made in response to priorReview, plus the code that resolving a priorReview finding had to change; check these claims against the package. Name in evidence the revised code that introduces or exposes the failure.
- Any other P2, including one you cannot tie to the revision: report it as P3 with a message that starts with "Carried over:" and do not block on it.
A failure priorReview already reported, or another violation of a rule stated there, is not new: an unresolved P0, P1 or P2 finding still blocks. When another rule in these instructions makes a failure a P3 note, it stays P3 and takes the message prefix that rule names, if any.`;
