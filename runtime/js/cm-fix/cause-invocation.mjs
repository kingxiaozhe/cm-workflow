import {inspectVerificationDiagnostic} from './review-verification-diagnostic.mjs';
import {validStderrTail} from '../cm-ai/review-stderr-tail.mjs';
import {readReviewVerification,inspectReviewVerificationEvidence} from './review-verification-contract.mjs';
import {inspectFixReconciledResult} from './review-reconciliation.mjs';
// Shared V3 grant and normalized observation contracts; no completion receipt issuer.
import {validateReviewDispatchGrant} from '../cm-ai/durable-runner-state.mjs';
import {inspectProviderCauseReview} from '../cm-ai/provider-review-observation.mjs';
import {digest,id,json,need,shape,text,hex} from '../cm-ai/effect-contract.mjs';

// A run outlives the session that created it. Its durable configuration keeps the
// original hostContextId, so stored records and fingerprints stay byte-identical.
// Every later session that signs a grant is first written into the run's own
// history (fix-host-joined-N), and the session running now is added on top. All
// of them are host identities: a grant may carry any, and the reviewer stays
// independent of every one. The history is what lets a third session accept a
// grant the second one signed.
export const MAX_FIX_JOINED_HOSTS=16;
export function fixHostContexts(configuration){
  const hosts=configuration.hostContextIds??[configuration.hostContextId];
  need(Array.isArray(hosts)&&hosts.length>=1&&hosts.length<=MAX_FIX_JOINED_HOSTS+2&&new Set(hosts).size===hosts.length
    &&hosts[0]===configuration.hostContextId,'invalid_host_context');
  hosts.forEach(id);return hosts;
}
export function validateCauseReviewer(raw,hostContextId,maxExclusions=32){
  const hosts=Array.isArray(hostContextId)?hostContextId:[hostContextId];
  need(hosts.length>=1&&hosts.length<=MAX_FIX_JOINED_HOSTS+2,'invalid_cause_reviewer');hosts.forEach(id);
  need([32,33,34,35].includes(maxExclusions),'invalid_cause_reviewer');
  const value=json(raw);shape(value,['reviewerId','adapterId','provider','requestedModel','contextId','excludedThreadIds',
    ...(Object.hasOwn(value,'workerConfigurationDigest')?['workerConfigurationDigest']:[])]);
  if(Object.hasOwn(value,'workerConfigurationDigest'))hex(value.workerConfigurationDigest);
  for(const key of ['reviewerId','adapterId','contextId'])id(value[key]);text(value.requestedModel);
  need(['codex','claude'].includes(value.provider),'invalid_cause_reviewer');
  need(Array.isArray(value.excludedThreadIds)&&value.excludedThreadIds.length<=maxExclusions,'invalid_cause_reviewer');
  value.excludedThreadIds.forEach(id);need(!hosts.includes(value.contextId)&&!value.excludedThreadIds.includes(value.contextId),'invalid_cause_reviewer');
  return value;
}
export function causeExpectation(request,configuration){
  const hosts=fixHostContexts(configuration);
  return {request,developerThreadId:hosts[0],
    excludedThreadIds:[...configuration.causeReview.excludedThreadIds,...hosts.slice(1),request.contextId,
      ...(request.payload.reviewPackage.correction?.finalReview?[request.payload.reviewPackage.correction.finalReview.providerThreadId]:[])]};
}
export function inspectCauseRegistration(raw,configuration){
  const value=json(raw,5*1024*1024);shape(value,['request','authorizationAt','registeredAt','grant']);
  const r=configuration.causeReview,request=value.request;
  need(request.provider===r.provider&&request.requestedModel===r.requestedModel&&request.contextId===r.contextId,'cause_registration_mismatch');
  validateReviewDispatchGrant(value.grant,{request,reviewerId:r.reviewerId,adapterId:r.adapterId,
    packageDigest:request.payload.reviewPackage.packageDigest,hostContextIds:fixHostContexts(configuration),
    authorizationAt:value.authorizationAt,registeredAt:value.registeredAt});
  inspectProviderCauseReview(JSON.stringify({version:1,kind:'cm-provider-review-observation',
    requestDigest:request.requestDigest,events:[],result:{status:'failed',code:'in_progress'}}),
    JSON.stringify(causeExpectation(request,configuration)));
  return value;
}
export function inspectCauseResult(raw,registration,configuration,started){
  const value=json(raw,1024*1024);shape(value,['dispatchAt','observation',...(Object.hasOwn(value,'reconciliationReceipt')?['reconciliationReceipt']:[]),...(Object.hasOwn(value,'verification')?['verification']:[]),...(Object.hasOwn(value,'verificationDiagnostic')?['verificationDiagnostic']:[]),...(Object.hasOwn(value,'stderrTail')?['stderrTail']:[])]);
  // Optional diagnostic (cm-ai review-stderr-tail.mjs): the reviewer CLI's bounded, already
  // redacted stderr tail of a result with no verdict. Shape-checked only, never evidence;
  // records without it read exactly as before.
  if(Object.hasOwn(value,'stderrTail'))need(validStderrTail(value.stderrTail),'review_stderr_tail_invalid');
  need(Number.isSafeInteger(value.dispatchAt)&&value.dispatchAt>=registration.registeredAt
    &&value.dispatchAt<registration.grant.expiresAt,'cause_registration_mismatch');
  need(!value.reconciliationReceipt||(configuration.externalModels||configuration.executionPolicy),'review_reconciliation_unavailable');
  const expected=causeExpectation(registration.request,configuration);
  let result=value.reconciliationReceipt?inspectFixReconciledResult(value,expected,true):inspectProviderCauseReview(JSON.stringify(value.observation),JSON.stringify(expected));
  need(result.providerThreadId===started,'cause_registration_mismatch');
  if(Object.hasOwn(value,'stderrTail')){
    need(value.reconciliationReceipt||result.observationStatus!=='completed','review_stderr_tail_invalid');
    if(result.observationStatus!=='completed')result={...result,stderrTail:value.stderrTail};
  }
  if(configuration.reviewVerification){
    readReviewVerification(configuration.reviewVerification);
    need(!value.reconciliationReceipt,'review_verification_invalid');
    if(result.observationStatus==='completed'||Object.hasOwn(value,'verification'))
      inspectReviewVerificationEvidence(value.verification,{request:registration.request,configuration:configuration.reviewVerification,providerThreadId:started});
  }else need(!Object.hasOwn(value,'verification'),'review_verification_invalid');
  if(Object.hasOwn(value,'verificationDiagnostic')){
    need(configuration.reviewVerification&&result.observationStatus!=='completed','review_verification_invalid');
    const diagnostic=inspectVerificationDiagnostic(value.verificationDiagnostic,{request:registration.request,configuration:configuration.reviewVerification,providerThreadId:started});
    return {...result,verificationDiagnostic:diagnostic};
  }
  return result;
}
