// Control policy qa:"external" (control-policy.mjs): QA of this run is owned by a
// stage outside CM (joint debugging, a test hand-off). The N6 decision is still
// made with the same fixed checkpoints; a decision that would trigger is recorded
// as skipped with this reason prefix followed by the original triggers. It is a
// record of "required QA not executed here", never a QA PASS.
// (2026-12-07: unattended pipelines created runs with qa:"disabled" and stalled at
// qa_triggered at every feature end; disabled keeps that stop, external is the
// explicit choice not to stop.)
export const QA_EXTERNAL_REASON_PREFIX='external_qa:';
export const externalQaReason=triggers=>`${QA_EXTERNAL_REASON_PREFIX}${triggers}`;
// Accepts a decision ({status,reason}) or its log row.
export const isExternalQaSkip=decision=>decision?.status==='skipped'&&typeof decision.reason==='string'
  &&decision.reason.startsWith(QA_EXTERNAL_REASON_PREFIX)&&decision.reason.length>QA_EXTERNAL_REASON_PREFIX.length;
export const externalQaTriggers=decision=>isExternalQaSkip(decision)
  ?decision.reason.slice(QA_EXTERNAL_REASON_PREFIX.length).split(','):null;
// Only the skip decided when the feature's last task finished stands in for its
// feature-completion QA; an earlier skip (five tasks, a registered path) does not.
export const externalQaClosesFeature=decision=>externalQaTriggers(decision)?.includes('feature_complete')===true;
