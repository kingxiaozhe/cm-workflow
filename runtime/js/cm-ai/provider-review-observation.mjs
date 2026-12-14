// Offline data inspection only: never authenticates, dispatches or grants completion.
import {digest,need,shape,id,text,hex,json,validIdentity} from './effect-contract.mjs';
import {readReviewPackage} from './review-package.mjs';
import {reviewResult,reviewResultForPaths} from './review-runner.mjs';
import {reviewAccountingEnabled} from './review-accounting.mjs';
import {MAX_REVIEW_EXCLUSIONS} from './effect-contract.mjs';
import {readFixCausePackage,causeReviewPaths} from '../cm-fix/cause-package.mjs';

function decode(raw,limit) {
  need(typeof raw==='string');need(Buffer.byteLength(raw,'utf8')<=limit,'limit_exceeded');
  return json(JSON.parse(raw),limit);
}
function expectation(v,cause=false) {
  shape(v,['request','developerThreadId','excludedThreadIds']);
  id(v.developerThreadId);need(Array.isArray(v.excludedThreadIds)&&v.excludedThreadIds.length<=MAX_REVIEW_EXCLUSIONS);
  v.excludedThreadIds.forEach(id);
  const r=v.request;
  shape(r,['version','invocationId','identity','role','provider','requestedModel','contextId','payload','requestDigest']);
  need(r.version===1&&r.role==='reviewer'&&['codex','claude'].includes(r.provider));
  id(r.invocationId);id(r.contextId);validIdentity(r.identity);text(r.requestedModel);hex(r.requestDigest);
  const {requestDigest,...body}=r;need(digest(body)===requestDigest,'observation_binding');
  const carried=Object.hasOwn(r.payload,'supersededReview');
  const accounting=!cause&&reviewAccountingEnabled(r.payload);
  shape(r.payload,['reviewPackage','priorReview',...(carried?['supersededReview']:[]),...(accounting?['reviewAccounting']:[])]);
  const pkg=(cause?readFixCausePackage:readReviewPackage)(r.payload.reviewPackage);
  if(cause)need(r.payload.priorReview===null&&!carried,'observation_binding');
  need(digest(pkg.identity)===digest(r.identity),'observation_binding');
  return {request:r,pkg,excluded:new Set([v.developerThreadId,...v.excludedThreadIds])};
}
function eventStream(events,excluded) {
  need(Array.isArray(events)&&events.length<=64);
  let stage=0,thread=null,terminal=null,close=null,hasResult=false;
  for(const e of events) {
    need(close===null);
    if(e?.event==='process_closed') {
      shape(e,['event','exit_code','signal','timed_out']);
      need(e.exit_code===null||Number.isInteger(e.exit_code)&&e.exit_code>=-255&&e.exit_code<=255);
      need(e.signal===null||typeof e.signal==='string'&&e.signal.trim().length>0&&e.signal.length<=64);
      need(typeof e.timed_out==='boolean');close=e;continue;
    }
    need(terminal===null);
    if(e?.event==='thread.started') {
      shape(e,['event','provider_thread']);need(stage===0);id(e.provider_thread);
      need(!excluded.has(e.provider_thread),'observation_context');thread=e.provider_thread;stage=1;
    }else {
      shape(e,['event','item_type']);
      if(e.event==='turn.started'){need(stage===1&&e.item_type===null);stage=2;}
      else if(e.event==='item.completed'){need(stage===2&&e.item_type==='agent_message');stage=3;hasResult=true;}
      else if(e.event==='turn.completed'){need(stage===3&&e.item_type===null);terminal=e.event;}
      else {need(['error','turn.failed'].includes(e.event)&&e.item_type===null);terminal=e.event;}
    }
  }
  return {thread,terminal,close,hasResult};
}
// Reuse the validated normalized stream; a final message counts even if its
// value was truncated or the process never reached turn.completed.
export const hasProviderReviewResult=events=>eventStream(events,new Set()).hasResult;
export function inspectProviderReview(observationText,expectationText) {
  need(arguments.length===2);
  return inspect(observationText,expectationText,false);
}
export function inspectProviderReviewLive(observationText,expectationText) {
  need(arguments.length===2);
  return inspect(observationText,expectationText,false,{strictBlocked:true});
}
export function inspectProviderCauseReview(observationText,expectationText){
  need(arguments.length===2);
  return inspect(observationText,expectationText,true);
}
function readObservation(observationText,expectationText,cause) {
  const observation=decode(observationText,1024*1024),expected=expectation(decode(expectationText,10*1024*1024),cause);
  shape(observation,['version','kind','requestDigest','events','result']);
  need(observation.version===1&&observation.kind==='cm-provider-review-observation');
  hex(observation.requestDigest);need(observation.requestDigest===expected.request.requestDigest,'observation_binding');
  const stream=eventStream(observation.events,expected.excluded),r=observation.result;
  if(r?.status==='succeeded')shape(r,['status','value']);
  else {shape(r,['status','code']);need(['failed','cancelled'].includes(r.status));text(r.code);need(r.code.length<=256);}
  return {observation,expected,...stream,r};
}
function inspect(observationText,expectationText,cause,{strictBlocked=false}={}) {
  try {
    const {observation,expected,thread,terminal,close,r}=readObservation(observationText,expectationText,cause);
    let observationStatus='unknown',code='transport_incomplete',review=null;
    if(close?.timed_out===true||r.code==='timeout')code='transport_timeout';
    else if(r.status==='cancelled'||r.code==='cancelled'){observationStatus='cancelled';code='transport_cancelled';}
    else if(close?.exit_code===0&&close.signal===null&&terminal==='turn.completed'&&r.status==='succeeded'){
      review=cause?reviewResultForPaths(r.value,expected.pkg,causeReviewPaths(expected.pkg)):reviewResult(r.value,expected.pkg,{...expected.request.payload,strictBlocked});
      observationStatus='completed';code=null;
    }
    return json({version:1,kind:cause?'cm-provider-cause-review-inspection':'cm-provider-review-inspection',requestDigest:expected.request.requestDigest,
      observationDigest:digest(observation),identity:expected.request.identity,logicalContextId:expected.request.contextId,
      provider:expected.request.provider,requestedModel:expected.request.requestedModel,effectiveModel:null,providerThreadId:thread,
      observationStatus,code,review,completionEligible:false});
  }catch(error){
    const allowed=['limit_exceeded','observation_binding','observation_context','invalid_package',
      'review_package_mismatch','missing_material','contradictory_verdict',
      'invalid_finding_path','invalid_finding_id','invalid_finding_severity','invalid_finding_shape','invalid_review_resolutions'];
    const code=allowed.includes(error?.code)?error.code:'observation_invalid';
    throw Object.assign(new Error(code),{code});
  }
}

// A reviewer that ended without a usable verdict and broke no boundary may be
// dispatched once more; the class tells the user whether to log in or wait.
// Only these fixed worker codes qualify, and only with no final message and an
// observed process exit. Tool/context breaks, output limits, spawn or prompt
// failures and any other code stay unknown, as before.
export const REVIEWER_PROVIDER_FAILURES=Object.freeze({
  reviewer_auth_failed:'reviewer_auth_failed',reviewer_billing_error:'reviewer_billing_error',
  reviewer_rate_limited:'reviewer_rate_limited',reviewer_server_error:'reviewer_server_error',
  reviewer_model_not_found:'reviewer_model_not_found',reviewer_prompt_too_long:'reviewer_prompt_too_long',
  reviewer_api_error:'reviewer_api_error',
  provider_failed:'reviewer_provider_failed',incomplete_result:'reviewer_exited',
  // The CLI exited with an error code before any review content (worker-claude.mjs,
  // worker-codex.mjs). Older records of the same situation keep the code they
  // were written with (incomplete_result, unexpected_event, ...).
  process_failed_on_start:'reviewer_process_failed_on_start',
  missing_init:'reviewer_stream_unrecognized',unexpected_event:'reviewer_stream_unrecognized',
  invalid_event:'reviewer_stream_unrecognized'});
// Reviewer boundary exits (unexpected_tool_or_content). The Claude worker appends
// a fixed, body-free summary of the rejected message to the base code; readers
// that predate it see one opaque failed code and keep the result unknown.
export const REVIEWER_REJECTION_CHECKS=Object.freeze(['empty_content','block_type','tool_attempt_limit',
  'duplicate_tool_id','user_content','unknown_tool_result','tool_result_not_error']);
export function reviewerBoundaryExit(code){
  if(typeof code!=='string'||code.length>256)return null;
  if(code==='unexpected_tool_or_content')return {check:null,message:null,block:null,tool:null,isError:null};
  if(!code.startsWith('unexpected_tool_or_content:'))return null;
  let d;try{d=JSON.parse(code.slice('unexpected_tool_or_content:'.length));}catch{return null;}
  if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).sort().join(',')!=='b,e,k,m,t')return null;
  if(!REVIEWER_REJECTION_CHECKS.includes(d.k)||!['assistant','user'].includes(d.m))return null;
  if(d.b!==null&&!(typeof d.b==='string'&&/^[A-Za-z_]{1,32}$/.test(d.b)))return null;
  if(d.t!==null&&!(typeof d.t==='string'&&/^[A-Za-z0-9_.:-]{1,64}$/.test(d.t)))return null;
  if(d.e!==null&&typeof d.e!=='boolean')return null;
  return {check:d.k,message:d.m,block:d.b,tool:d.t,isError:d.e};
}
// Such an exit may be abandoned by the operator (never retried automatically)
// only when nothing was ever received from it: the process was observed closed,
// not by timeout, with no final message and no terminal, and the rejection is
// one that cannot have run a tool successfully (a user-role message that was
// not a tool result, empty content, or the attempt limit). A legacy code with
// no summary cannot tell these apart from a successful tool; it qualifies by
// compatibility decision only (nothing was ever accepted from it, and the
// operator abandons explicitly, once). A new record of a successful or
// unmatched tool result stays unknown, as before.
const ABANDONABLE_CHECKS=new Set(['user_content','empty_content','tool_attempt_limit']);
export function abandonableReviewerExit(observation){
  const exit=reviewerBoundaryExit(observation?.result?.code);
  if(exit===null||observation.result.status!=='failed')return false;
  if(exit.check!==null&&!ABANDONABLE_CHECKS.has(exit.check))return false;
  let stream;try{stream=eventStream(observation.events,new Set());}catch{return false;}
  return stream.close!==null&&stream.close.timed_out===false&&!stream.hasResult&&stream.terminal===null;
}
// V5 (A33): other worker failures after which the reviewer process is proven
// gone and nothing usable was lost. The worker only reports these codes after it
// awaited its process-group cleanup (process_cleanup_unknown otherwise), so:
// spawn_failed with no event at all (nothing ever started), or an observed close
// that was not a timeout with no final message. An unparseable final message
// (invalid_output_json) has no conclusion to reconcile either. Tool or item
// boundary exits stay with abandonableReviewerExit; process_cleanup_unknown and
// any other code stay unknown.
const GONE_FAILURES=new Set(['spawn_failed','prompt_write_failed','output_limit','invalid_output_json','thread_mismatch','cli_diagnostic']);
export function reviewerGoneWithoutResult(observation){
  const r=observation?.result;
  if(r?.status!=='failed'||!GONE_FAILURES.has(r.code))return false;
  let stream;try{stream=eventStream(observation.events,new Set());}catch{return false;}
  if(r.code==='spawn_failed')return observation.events.length===0;
  return stream.close!==null&&stream.close.timed_out===false&&(r.code==='invalid_output_json'||!stream.hasResult);
}
// External-model and execution-policy reviews. Their worker always runs under a
// reconciliation control (review-reconciliation.mjs): it reports process_closed
// only after it awaited its owned process group, and process_cleanup_unknown
// otherwise. So a journaled close that was not a timeout is the same local stop
// evidence a receipt carries, and with no final message there is no conclusion a
// receipt could still deliver. Nothing a person says enters this decision.
// Stays unknown, as before: timeouts, any final message, a boundary exit that may
// have run a tool (or a record too old to tell), cleanup uncertainty, an invalid
// observation, and every code outside the classes ordinary reviews already
// redispatch or abandon. spawn_failed counts only with no event at all.
const GONE_CLOSED=new Set(['prompt_write_failed','output_limit','invalid_output_json','thread_mismatch','cli_diagnostic']);
export function externalReviewerGoneWithoutResult(observation,provider){
  const r=observation?.result;
  if(r?.status!=='failed'||typeof r.code!=='string')return false;
  if(r.code==='spawn_failed')return Array.isArray(observation.events)&&observation.events.length===0;
  let stream;try{stream=eventStream(observation.events,new Set());}catch{return false;}
  if(stream.close===null||stream.close.timed_out!==false||stream.hasResult||stream.terminal==='turn.completed')return false;
  if(Object.hasOwn(REVIEWER_PROVIDER_FAILURES,r.code)||GONE_CLOSED.has(r.code))return true;
  const exit=reviewerBoundaryExit(r.code);
  return provider==='claude'&&exit!==null&&exit.check!==null&&ABANDONABLE_CHECKS.has(exit.check)&&stream.terminal===null;
}
// The shape of a reviewer that failed while starting: only startup events, then
// the process exited by itself with an error code. Presentation only (it words
// the reason for records written before process_failed_on_start existed).
const START_FAILURE_CODES=new Set(['process_failed_on_start','incomplete_result','unexpected_event','invalid_event','missing_init']);
export function reviewerStartFailure(observation){
  const r=observation?.result;
  if(r?.status!=='failed'||!START_FAILURE_CODES.has(r.code)||!Array.isArray(observation.events))return null;
  let stream;try{stream=eventStream(observation.events,new Set());}catch{return null;}
  const close=stream.close;
  if(close===null||close.timed_out!==false||stream.hasResult||stream.terminal!==null)return null;
  if(!Number.isInteger(close.exit_code)||close.exit_code===0||close.signal!==null)return null;
  if(!observation.events.every(e=>['thread.started','turn.started','process_closed'].includes(e?.event)))return null;
  return {exitCode:close.exit_code,started:stream.thread!==null};
}
// A complete answer that breaks the written verdict contract can never become a
// receipt. It is retried under the same budget and its exact code is kept.
export const REVIEWER_VERDICT_FAILURES=Object.freeze(['contradictory_verdict','invalid_finding_path',
  'invalid_finding_severity','invalid_finding_id','invalid_finding_shape','invalid_review_resolutions','missing_material','review_package_mismatch']);
// Pure and deterministic: live classification and journal replay call it with
// the same bytes. Returns null for everything that is not such a failure.
export function inspectProviderReviewFailure(observationText,expectationText){
  need(arguments.length===2);
  let read;
  try{read=readObservation(observationText,expectationText,false);}catch{return null;}
  const {observation,expected,thread,terminal,close,hasResult,r}=read;
  if(close===null||close.timed_out||r.status==='cancelled'||['timeout','cancelled'].includes(r.code))return null;
  let category,failure;
  if(!hasResult){
    if(r.status!=='failed'||!Object.hasOwn(REVIEWER_PROVIDER_FAILURES,r.code))return null;
    category='provider';failure=REVIEWER_PROVIDER_FAILURES[r.code];
  }else{
    if(!(close.exit_code===0&&close.signal===null&&terminal==='turn.completed'&&r.status==='succeeded'))return null;
    try{reviewResult(r.value,expected.pkg,{...expected.request.payload,strictBlocked:true});return null;}
    catch(error){if(!REVIEWER_VERDICT_FAILURES.includes(error?.code))return null;category='verdict';failure=error.code;}
  }
  return json({version:1,kind:'cm-provider-review-failure',requestDigest:expected.request.requestDigest,
    observationDigest:digest(observation),identity:expected.request.identity,logicalContextId:expected.request.contextId,
    provider:expected.request.provider,requestedModel:expected.request.requestedModel,providerThreadId:thread,
    category,failure,completionEligible:false});
}

export function inspectProviderReviewReconciliation(observationText,expectationText,cause=false){
  const {observation,expected,thread,terminal,close,r}=readObservation(observationText,expectationText,cause);
  need(thread!==null&&close!==null,'review_reconciliation_evidence_required');
  if(terminal==='turn.completed'&&r.status==='succeeded'){
    const review=cause?reviewResultForPaths(r.value,expected.pkg,causeReviewPaths(expected.pkg)):reviewResult(r.value,expected.pkg,expected.request.payload);
    return json({...inspect(observationText,expectationText,cause),observationStatus:'completed',code:null,review});
  }
  // A Codex rate limit (worker-codex.mjs) is the only other trusted failed terminal; it keeps its class.
  need(['error','turn.failed'].includes(terminal)&&r.status==='failed'&&['provider_failed','reviewer_rate_limited'].includes(r.code),
    'review_reconciliation_evidence_required');
  return json({version:1,kind:'cm-provider-review-failure',requestDigest:expected.request.requestDigest,
    observationDigest:digest(observation),identity:expected.request.identity,logicalContextId:expected.request.contextId,
    provider:expected.request.provider,requestedModel:expected.request.requestedModel,providerThreadId:thread,
    category:'provider',failure:REVIEWER_PROVIDER_FAILURES[r.code],completionEligible:false});
}
