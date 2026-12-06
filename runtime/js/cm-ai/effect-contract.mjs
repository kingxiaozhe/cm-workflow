// Shared strict data boundary for S2b. No dispatch or approval authority.
import { digest } from './contracts.mjs';
export { digest };
export const need=(ok,code='invalid_input')=>{
  if(!ok){const e=new Error(code);e.code=code;const at=raisedAt(e);if(at!==null)e.origin=at;throw e;}
};
// One journal record payload (execution-store). Anything a record must carry,
// such as a review package inside a checkpoint, has to fit this, not only its own limits.
// 4 MiB：审查材料允许 2 MiB，审查包又按 base64 存改动前后两份；1 MiB 时一个改 30 来个文件的任务
// （Wue specs8 T-001，审查包约 1.17 MB）连外置归档也装不下（2026-11-15）。
// CM_JOURNAL_PAYLOAD_LIMIT_TEST 只许调小（64 KiB 起、低于默认值）：边界测试用它压回 1 MiB 复现原场景；
// 调大或非法值一律忽略，这个开关不能放宽任何检查。
const JOURNAL_PAYLOAD_DEFAULT=4*1024*1024;
const loweredJournalLimit=Number(globalThis.process?.env?.CM_JOURNAL_PAYLOAD_LIMIT_TEST);
export const JOURNAL_PAYLOAD_LIMIT=Number.isSafeInteger(loweredJournalLimit)&&loweredJournalLimit>=64*1024
  &&loweredJournalLimit<JOURNAL_PAYLOAD_DEFAULT?loweredJournalLimit:JOURNAL_PAYLOAD_DEFAULT;
// A develop checkpoint must leave room for the later checkpoints of the same
// attempt, which carry the same package again. Their growth is bounded:
// - the reviewer result (verdict, digest, findings, summary; examinedPaths are
//   fixed by the package) is truncated to REVIEW_TEXT_LIMIT bytes before any
//   record is written, and the completion checkpoint journals it
//   REVIEW_RESULT_COPIES times (frame receipt, receipts, priorReview, observation
//   and inspection; the review and completion cache entries each repeat
//   receipt, receipts, observation and inspection);
// - the review and completion cache entries each repeat the receipts, calls and
//   Learning writeback that already exist when the package is made;
// - everything else (receipt and registration metadata, up to 64 observation
//   events per copy, inspection metadata, the new calls, task commit fields) is
//   bounded by REVIEW_FIXED_RESERVE.
export const REVIEW_TEXT_LIMIT=12*1024;
export const REVIEW_RESULT_COPIES=13;
export const REVIEW_FIXED_RESERVE=96*1024;
export const developCheckpointReserve=({examinedPathsBytes,receiptsBytes=2,callsBytes=2,writebackBytes=4})=>
  REVIEW_RESULT_COPIES*(examinedPathsBytes+REVIEW_TEXT_LIMIT)+2*(receiptsBytes+callsBytes+writebackBytes)+REVIEW_FIXED_RESERVE;
// The runner reviews scope plus the project AGENTS.md a Learning writeback may change.
export const taskReviewScope=scope=>scope.includes('AGENTS.md')?scope:[...scope,'AGENTS.md'];
// Journaled reasons (checkpoint reason, host diagnostics) are one line of at most
// this many characters; replay refuses anything longer.
export const JOURNAL_REASON_LIMIT=8192;
// The one builder for reasons that name paths or other open-ended lists: every
// item is shown up to 300 characters (longer ones keep their start and end, so a
// file name stays visible), as many as fit, then "等 N 个" gives the total.
// Control characters become spaces. The result always fits the limit.
export function boundedReason(head,items,tail=''){
  const line=value=>String(value).replace(/[\x00-\x1f\x7f]/g,' ');
  const clip=value=>value.length>300?`${value.slice(0,150)}…${value.slice(-149)}`:value;
  const list=items.map(item=>clip(line(item))),start=line(head),end=line(tail),more=` 等 ${list.length} 个`;
  let shown=list.length;
  const text=count=>`${start}${list.slice(0,count).join(', ')}${count<list.length?more:''}${end}`;
  while(shown>0&&text(shown).length>JOURNAL_REASON_LIMIT)shown--;
  return text(shown).slice(0,JOURNAL_REASON_LIMIT);
}
// Explicit host call budget, shared by live initialization and journal replay.
// This is not the short-lived authorization grant expiry.
export const validCallTimeout=value=>need(Number.isInteger(value)&&value>=1&&value<=3600000);
const failureCodes=new Set(['checkpoint_package_material_invalid','invalid_input','limit_exceeded','call_timeout','cancelled','terminal_mismatch','invalid_result',
  'review_package_mismatch','missing_material','contradictory_verdict','execution_mismatch','receipt_version',
  'unregistered_receipt','invalid_receipt','receipt_identity','receipt_package_mismatch','review_not_approved',
  'checks_not_passed','async_commit','commit_unknown','unsupported_path','unsupported_file','read_failed',
  'snapshot_changed','spec_drift','invalid_baseline','out_of_scope','empty_changes','invalid_package','package_mismatch',
  'handoff_exists','verification_precheck_failed','completion_checks_changed','bootstrap_review_mismatch',
  // A lost or malformed session answer keeps its own code instead of collapsing
  // into execution_error, so the answer-gap projections can tell it apart.
  'host_disconnected','host_request_timeout','verification_precheck_invalid',
  // Raised only by the host's own role routing, before any session request.
  'role_log_failed','invalid_workflow_config']);
// An unlisted code becomes execution_error, which on its own is not actionable.
// The EEXIST that blocked every retry of a task in #81 stayed invisible in the
// log, the state and stderr until a temporary print was added by hand. Emit one
// structured line at the point of collapse, with named fields only: never
// error.message, which can carry arbitrary provider output or source text.
const diagnosticText=value=>typeof value==='string'&&value.length>0&&value.length<=1024
  &&!/[\x00-\x08\x0b-\x1f]/.test(value);
// The code alone is often not actionable: fix_closeout_unavailable is raised in
// four different places and the peer only ever sees host_request_failed, so the
// only way to tell them apart was to copy the host and add prints by hand. Name
// the call site as well. Two boundaries hold: the location is rendered relative
// to the runtime root, so no absolute path (and no username) is emitted, and only
// frames inside this runtime are reported — never a caller's file, and never
// error.message, which can carry arbitrary provider output.
const runtimeRoot=new URL('../',import.meta.url).href;
const frameLocation=/(?:\(|\bat )(file:\/\/\S*?):(\d+):\d+\)?$/;
// Only ever called from need(), on an Error this module just constructed, so
// reading .stack cannot run a foreign getter. executionDiagnostic below still
// reads origin the same way as every other field: as an own data property,
// never by dereferencing an accessor on an object someone else made.
function raisedAt(error) {
  try {
    const stack=error.stack;
    if(typeof stack!=='string')return null;
    for(const line of stack.split('\n')) {
      const match=frameLocation.exec(line.trim());
      if(!match || !match[1].startsWith(runtimeRoot))continue;
      const relative=decodeURIComponent(match[1].slice(runtimeRoot.length));
      // need() lives here, so its own frame is never the scene; the first frame
      // outside this file is the contract that actually refused.
      if(relative==='cm-ai/effect-contract.mjs')continue;
      const origin=`${relative}:${match[2]}`;
      return diagnosticText(origin)?origin:null;
    }
  } catch {/* diagnostics never change the failure path */}
  return null;
}
export function executionDiagnostic(error) {
  const detail={};
  for(const name of ['code','syscall','path','dest','origin']) {
    const d=Object.getOwnPropertyDescriptor(error,name);
    if(d && Object.hasOwn(d,'value') && diagnosticText(d.value))detail[name]=d.value;
  }
  return Object.keys(detail).length>0?detail:null;
}
export function reportExecutionCollapse(error,write=value=>process.stderr.write(value)) {
  // Diagnostics never change the failure path: a broken stream stays silent.
  try{
    const detail=executionDiagnostic(error);
    write(JSON.stringify({diagnostic:'execution_error',...(detail??{detail:'unavailable'})})+'\n');
  }catch{/* ignore */}
}
export function failureCode(error) {
  try {
    const d=Object.getOwnPropertyDescriptor(error,'code');
    if(d && Object.hasOwn(d,'value') && failureCodes.has(d.value))return d.value;
  } catch {/* an error that cannot be inspected collapses like any other */}
  reportExecutionCollapse(error);
  return 'execution_error';
}
export function shape(value,names) {
  need(value!==null && typeof value==='object' && !Array.isArray(value)
    && [Object.prototype,null].includes(Object.getPrototypeOf(value)));
  need(Object.getOwnPropertySymbols(value).length===0);
  const ds=Object.getOwnPropertyDescriptors(value);
  need(Object.keys(ds).length===names.length && names.every(k=>Object.hasOwn(ds,k)
    && Object.hasOwn(ds[k],'value') && ds[k].enumerable));
}
export const id=v=>need(typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v));
export const text=v=>need(typeof v==='string' && v.trim().length>0);
export const validBlockedReason=v=>need(typeof v==='string'&&v.trim().length>0
  &&Buffer.byteLength(v,'utf8')<=1000&&!/[\x00-\x08\x0b-\x1f]/.test(v));
export const validFailureCode=v=>need(typeof v==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(v));
export const hex=v=>need(typeof v==='string' && /^[a-f0-9]{64}$/.test(v));
export const freeze=v=>{if(v && typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
export function arrayItems(value) {
  need(Array.isArray(value) && Object.getPrototypeOf(value)===Array.prototype && Object.getOwnPropertySymbols(value).length===0);
  const ds=Object.getOwnPropertyDescriptors(value),names=Object.keys(ds).filter(k=>k!=='length');
  need(names.length===value.length && names.every((k,i)=>k===String(i) && Object.hasOwn(ds[k],'value') && ds[k].enumerable));
  return names.map(k=>ds[k].value);
}
export function json(value,limit=1024*1024) {
  const ancestors=new Set();
  function copy(v,depth=0) {
    need(depth<=40);
    if(v===null || ['string','boolean'].includes(typeof v))return v;
    if(typeof v==='number'){need(Number.isFinite(v));return v;}
    need(typeof v==='object' && !ancestors.has(v));
    const array=Array.isArray(v);
    need((array?[Array.prototype]:[Object.prototype,null]).includes(Object.getPrototypeOf(v))
      && Object.getOwnPropertySymbols(v).length===0);
    const ds=Object.getOwnPropertyDescriptors(v),names=Object.keys(ds).filter(k=>!array||k!=='length');
    if(array)need(names.length===v.length && names.every((k,i)=>k===String(i)));
    ancestors.add(v);
    const pairs=names.map(k=>{need(Object.hasOwn(ds[k],'value') && ds[k].enumerable);return [k,copy(ds[k].value,depth+1)];});
    ancestors.delete(v);return array?pairs.map(([,x])=>x):Object.fromEntries(pairs);
  }
  const result=copy(value);need(Buffer.byteLength(JSON.stringify(result))<=limit,'limit_exceeded');
  return freeze(result);
}
export function validIdentity(v) {
  shape(v,['repositoryId','runId','taskId','attempt']);
  [v.repositoryId,v.runId,v.taskId].forEach(id);need([1,2].includes(v.attempt));
}
export function validTaskLearningInput(value,identity,feature) {
  shape(value,['version','workflow','phase','feature','identity','learningDigest','learningFiles']);
  need(value.version===1&&value.workflow==='cm-ai'&&value.phase==='task_learning_input');text(value.feature);
  need(value.feature===feature,'identity_mismatch');
  validIdentity(value.identity);need(digest(value.identity)===digest(identity),'identity_mismatch');hex(value.learningDigest);
  const files=arrayItems(value.learningFiles),seen=new Set();
  for(const file of files){
    shape(file,['scope','path','sha256']);need(['project','specs'].includes(file.scope));text(file.path);hex(file.sha256);
    need(!file.path.startsWith('/')&&!file.path.includes('\\')&&!file.path.includes('\0')
      &&file.path.split('/').every(part=>part!==''&&part!=='.'&&part!=='..'),'invalid_input');
    need(file.scope==='specs'?file.path==='LESSONS.md':file.path.split('/').at(-1)==='AGENTS.md','invalid_input');
    const key=`${file.scope}:${file.path}`;need(!seen.has(key),'invalid_input');seen.add(key);
  }
  need(value.learningDigest===digest({version:1,feature:value.feature,identity:value.identity,files}),'invalid_input');
  return value;
}
export function requestFor({invocationId,identity,role,provider,requestedModel,contextId,payload}) {
  const data=json({version:1,invocationId,identity,role,provider,requestedModel,contextId,payload},10*1024*1024);
  return freeze({...data,requestDigest:digest(data)});
}
export function terminalFor(raw,request) {
  const v=json(raw);
  shape(v,['version','invocationId','contextId','provider','effectiveModel','status','accepted','result',
    ...(Object.hasOwn(v,'providerThreadId')?['providerThreadId']:[]),
    ...(Object.hasOwn(v,'blockedReason')?['blockedReason']:[]),
    ...(Object.hasOwn(v,'failureCode')?['failureCode']:[])]);
  // The worker's own code for a developer call that ended without a result
  // (timeout, missing_init, provider_failed...). Diagnostic only: it never
  // changes the terminal, its retry rules or any later decision.
  if(Object.hasOwn(v,'failureCode')){
    need(request.role==='developer'&&['failed','unknown'].includes(v.status)&&v.result===null
      &&!Object.hasOwn(v,'blockedReason'));validFailureCode(v.failureCode);
  }
  if(Object.hasOwn(v,'blockedReason')){
    need(request.role==='developer'&&v.status==='failed'&&v.result===null);
    validBlockedReason(v.blockedReason);
  }
  if(Object.hasOwn(v,'providerThreadId')){need(request.role==='developer');id(v.providerThreadId);}
  need(v.version===1 && v.invocationId===request.invocationId && v.contextId===request.contextId
    && v.provider===request.provider,'terminal_mismatch');text(v.effectiveModel);
  if(v.status==='succeeded')need(v.accepted===true && v.result!==null);
  else if(v.status==='failed'&&v.result!==null){
    // Only developer-local validation has a determinate, structured failure.
    // Reviewer and unknown terminal contracts remain unchanged.
    need(request.role==='developer'&&v.accepted===true);
    shape(v.result,['code','reason',...(Object.hasOwn(v.result,'retryable')?['retryable']:[])]);
    // bootstrap_verification_failed is produced only by the host bootstrap
    // capability (never a provider adapter); its reason is the code itself.
    need(['invalid_result','protected_edit_stale','bootstrap_verification_failed','review_response_invalid'].includes(v.result.code));id(v.result.reason);
    if(v.result.code==='review_response_invalid')need(request.payload?.reviewAccounting===1);
    if(v.result.code==='bootstrap_verification_failed')need(v.result.reason===v.result.code);
    if(Object.hasOwn(v.result,'retryable'))need(v.result.retryable===true
      &&v.result.code==='invalid_result'&&request.requestedModel==='current-session');
  }
  else if(['failed','unknown'].includes(v.status))need(v.accepted===true && v.result===null);
  else need(['unavailable','auth_required','permission_denied'].includes(v.status) && v.accepted===false && v.result===null);
  return v;
}

export function reviewExclusions(invocation,calls,developerContextId){
  return [...new Set([...invocation.excludedThreadIds,...calls
    .filter(call=>call.contextId===developerContextId&&Object.hasOwn(call,'providerThreadId'))
    .map(call=>call.providerThreadId)])];
}

// Host configuration allows 32 exclusions. FIX second-round review additionally
// excludes the cause reviewer, first implementation reviewer and logical context.
// Preserve that full union; ordinary two-author-attempt callers still fit.
// A run resumed in new sessions adds each session that joined it, plus the one
// running now, to the union: up to 16 joined sessions and the live one on top of
// the single-session bound.
export const MAX_REVIEW_EXCLUSIONS=36+17;
