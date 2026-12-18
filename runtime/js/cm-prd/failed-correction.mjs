// Validate a failed, single correction check without re-entering the review gate.
import {createHash} from 'node:crypto';
import {readCmInitSource} from '../cm-init/draft-inspection.mjs';
import {need,shape,digest,json} from '../cm-ai/effect-contract.mjs';
import {correctionCheckStore} from './correction-check.mjs';
import {inspectPrdDispositionPlan} from './disposition-plan.mjs';
import {matchesPrdDraftMechanics,inspectPrdContextCheck} from './self-check.mjs';
import {prdTaskScopeOptions} from './task-scope-record.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

export function inspectPrdFailedCorrection({specs,receipt}){
  need(receipt.stage==='split','prd_failed_check_split_only');
  const proof=receipt.correction_check;
  need(proof&&typeof proof==='object','prd_failed_check_evidence_required');
  shape(proof,['input','resultDigest']);shape(proof.input,['draft','decisions','review']);
  const {draft,decisions,review}=proof.input,feature=review.feature;
  need(review.stage==='split'&&feature.replace(/^\d+\./,'')===receipt.feature
    &&review.gate.outcome==='resume_disposition','prd_failed_check_binding');
  const bytes=readCmInitSource(specs,`.reviews/${receipt.evidence}`);
  const line=bytes?.toString('utf8').match(/\n```json\n([^\n]+)\n```\n$/);
  need(line,'prd_failed_check_binding');
  const archive=JSON.parse(line[1]),pkg=archive.reviewPackage,result=archive.response?.result;
  need(archive.version===1&&pkg?.workflow==='cm-prd'&&pkg.stage==='split'&&pkg.feature===feature
    &&digest(pkg)===review.packageDigest&&review.gate.package_sha256===review.packageDigest
    &&pkg.draftDigest===review.draftDigest&&review.verdict!=='blocked'&&review.verdict===result?.verdict
    &&digest(pkg.artifacts)===digest(review.reviewedArtifacts)&&digest(result.findings)===digest(review.findings),
    'prd_failed_check_binding');
  const plan=inspectPrdDispositionPlan(review,decisions,receipt.artifacts);
  need(plan.changed.size>0&&receipt.finding_count===decisions.length&&receipt.unresolved_count===decisions.length,
    'prd_failed_check_binding');
  need(draft.draftDigest===digest(receipt.artifacts)&&draft.features.length===1
    &&draft.features[0].directory===feature&&draft.features[0].name===receipt.feature,'prd_failed_check_binding');
  const artifacts=draft.features[0].documents.map(doc=>({path:`${feature}/${doc.path}`,sha256:sha(Buffer.from(doc.content))}));
  need(digest(artifacts)===digest(receipt.artifacts),'prd_failed_check_binding');
  // The recorded report must be exactly what one known rule version produces.
  const mechanical=draft.mechanicalSelfCheck;
  // Under the scope policy bound into the check input, not the current record.
  const scopes=draft.taskScopes;
  need(scopes===undefined||(scopes!==null&&typeof scopes==='object'&&Object.keys(scopes).every(key=>key===feature)
    &&Array.isArray(scopes[feature]?.exempt)&&scopes[feature].exempt.every(id=>typeof id==='string')
    &&Object.keys(scopes[feature]).length===1),'prd_failed_check_binding');
  // Likewise the rule-4 additions a recorded rule 4 bound (task-scope-record.mjs).
  const sessionTasks=draft.sessionTasks;
  need(sessionTasks===undefined||Array.isArray(sessionTasks)&&sessionTasks.length===1&&sessionTasks[0]===feature,
    'prd_failed_check_binding');
  // And the options a save under rule 8 or later bound (review-disposition.mjs): exemption, evidence check,
  // held session tasks, contract check.
  const extra={};
  for(const key of ['inapplicableAcceptance','sessionEvidence']){
    const value=draft[key];
    need(value===undefined||Array.isArray(value)&&value.length===1&&value[0]===feature,'prd_failed_check_binding');
    if(value!==undefined)extra[key]=value;
  }
  const held=draft.sessionEvidenceExempt;
  need(held===undefined||held!==null&&typeof held==='object'&&!Array.isArray(held)
    &&Object.keys(held).length===1&&Object.hasOwn(held,feature),'prd_failed_check_binding');
  if(held!==undefined)extra.sessionEvidenceExempt=held;
  const contracts=draft.contracts;
  need(contracts===undefined||contracts!==null&&typeof contracts==='object'&&!Array.isArray(contracts)
    &&Object.keys(contracts).length===1&&Object.hasOwn(contracts,feature),'prd_failed_check_binding');
  if(contracts!==undefined)extra.contracts=contracts;
  // Only inputs of rule 8 or later bind them: 8 and 9 always bind the evidence check, 9 and 10 the contract check.
  const complete=extra.sessionEvidence!==undefined||extra.contracts!==undefined;
  need(!Object.keys(extra).length||complete,'prd_failed_check_binding');
  const bound={...(scopes===undefined?{}:{scopes}),...(sessionTasks===undefined?{}:{sessionTasks}),...extra};
  // Evidence recorded before the policy joined the check input has none of it:
  // it ran either without a scope record or under the record still on disk.
  // A rule 5-7 input binds scopes and session tasks but not the options those rules add
  // (inputs stay as the older version wrote them), so it also matches with exactly those
  // options: the NOT_APPLICABLE exemption (5, 6), plus the first evidence check (7). They are
  // derived from the input, not the record on disk, which a later save may have rewritten
  // (review r3 blocker 1, review r2 #2).
  const legacy=[{inapplicableAcceptance:[feature]},{inapplicableAcceptance:[feature],firstSessionEvidence:[feature]}];
  need(complete?matchesPrdDraftMechanics(draft,mechanical,bound)
    :Object.keys(bound).length?[{},...legacy].some(options=>matchesPrdDraftMechanics(draft,mechanical,{...bound,...options}))
      :matchesPrdDraftMechanics(draft,mechanical)||matchesPrdDraftMechanics(draft,mechanical,prdTaskScopeOptions(specs,feature)),
  'prd_failed_check_binding');
  const stored=correctionCheckStore({specs,feature,packageDigest:review.packageDigest,inputDigest:digest(proof.input)}).inspect();
  need(stored.status==='recorded','prd_failed_check_evidence_required');
  need(digest(stored.result)===proof.resultDigest,'prd_failed_check_result_changed');
  let failedChecks;
  if(stored.result.outcome==='mechanical_failed'){
    need(mechanical.status==='failed'&&digest(stored.result.result)===digest(mechanical),'prd_failed_check_not_failed');
    failedChecks=mechanical.findings;
  }else{
    need(mechanical.status==='mechanical_subset_passed','prd_failed_check_binding');
    const context=inspectPrdContextCheck(stored.result.result,draft);
    need(context.status==='failed','prd_failed_check_not_failed');
    failedChecks=context.features.flatMap(f=>f.checks.filter(c=>c.status==='failed').map(c=>({feature:f.directory,...c})));
  }
  return json({status:'failed',outcome:stored.result.outcome,failedChecks,decisions,
    independentReview:false,completionAuthorized:false});
}
