// The owning runner supplies the frozen version and the prior registered result.
import {arrayItems,digest,id,json,need,shape,validIdentity} from './effect-contract.mjs';

export const REVIEW_ACCOUNTING_VERSION=1;
export const reviewAccountingEnabled=payload=>payload?.reviewAccounting===REVIEW_ACCOUNTING_VERSION;
export const reviewAccountingPayload=(config,continuation=null)=>reviewAccountingEnabled(config)&&continuation===null
  ?{reviewAccounting:REVIEW_ACCOUNTING_VERSION}:{};
// Native provider calls may have written before returning. This local rejection
// permits a new conversation answer, but adds no provider redispatch route.
export function reviewResponseRetryable(calls){
  const last=calls?.at(-1);
  return last?.terminal==='failed'&&last.requestedModel==='current-session'
    &&last.failureResult?.code==='review_response_invalid';
}
export const REVIEW_RESPONSE_PREFIX='cm-review-response-v1: ';
const RESPONSE_LIMIT=64*1024;
const blocking=finding=>['P0','P1','P2'].includes(finding.severity);
const blockingIds=prior=>new Set((prior?.findings??[]).filter(blocking).map(finding=>finding.id));
export const hasBlockingFindings=prior=>blockingIds(prior).size>0;
// A developer may answer every prior blocker disputed and leave the code as it
// was: the last review then decides whether each dispute holds (for example a
// finding that needs a condition the approved specification excludes).
export function allBlockingDisputed(prior,responses){
  const expected=blockingIds(prior);
  const disputed=new Set((responses??[]).filter(item=>item?.status==='disputed').map(item=>item.id));
  return expected.size>0&&[...expected].every(id=>disputed.has(id));
}
export const relativeReviewResponsePath=file=>typeof file==='string'&&!/[\\:\x00-\x1f]/.test(file)
  &&file.split('/').every(part=>part&&part!=='.'&&part!=='..');
const boundedText=(value,limit)=>typeof value==='string'&&value.trim().length>0
  &&Buffer.byteLength(value,'utf8')<=limit;

export function validFindingRule(finding){
  return finding.rule===null?finding.severity==='P3'
    :boundedText(finding.rule,300)&&!/[\p{Cc}\u2028\u2029]/u.test(finding.rule);
}

export function validateReviewResolutions(result,prior){
  const {resolutions,findings,verdict}=result;
  const code='invalid_review_resolutions';
  // Only readers of already registered receipts can omit prior. The live and
  // replay validation paths always pass the actual prior (null on round one).
  const expected=prior===undefined?null:blockingIds(prior);
  need(resolutions===null||Array.isArray(resolutions)&&resolutions.length<=100,code);
  const byId=new Map();
  for(const item of resolutions??[]){
    try{shape(item,['id','status','evidence']);id(item.id);}catch{need(false,code);}
    need(!byId.has(item.id)&&(expected===null||expected.has(item.id)),code);
    need(['closed','open'].includes(item.status)&&boundedText(item.evidence,1000),code);
    byId.set(item.id,item);
  }
  need(expected===null||byId.size===expected.size,code);
  need(verdict!=='approved'||[...byId.values()].every(item=>item.status==='closed'),'contradictory_verdict');
  const current=new Map(findings.map(finding=>[finding.id,finding]));
  for(const {id,status} of byId.values()){
    const finding=current.get(id);
    need(status==='open'?finding!==undefined&&blocking(finding):finding===undefined,code);
  }
}

export function validateReviewResponses(value,payload){
  if(!reviewAccountingEnabled(payload))return null;
  const reject=(ok,reason)=>{
    if(ok)return;
    throw Object.assign(new Error('review_response_invalid'),{code:'review_response_invalid',reason});
  };
  const raw=value?.reviewResponses??null;
  reject(raw===null||Array.isArray(raw)&&raw.length<=100,'review_response_shape');
  let responses;
  try{responses=json(raw,RESPONSE_LIMIT);}catch(error){
    reject(false,error.code==='limit_exceeded'?'review_response_size':'review_response_shape');
  }
  const expected=blockingIds(payload.priorReview);
  const scope=payload.reviewResponseScope??payload.scope;
  const seen=new Set();
  for(const item of responses??[]){
    try{shape(item,['id','status','paths','change','verification','siblings']);id(item.id);}
    catch{reject(false,'review_response_shape');}
    reject(expected.has(item.id)&&!seen.has(item.id),'review_response_id');
    seen.add(item.id);
    reject(['fixed','disputed'].includes(item.status),'review_response_shape');
    reject(Array.isArray(item.paths)&&item.paths.length>=1&&item.paths.length<=16
      &&item.paths.every(file=>relativeReviewResponsePath(file)&&scope.includes(file)),'review_response_paths');
    reject(boundedText(item.change,1000)&&boundedText(item.verification,500)
      &&boundedText(item.siblings,1000),'review_response_text');
  }
  if(value?.outcome==='implemented')reject(seen.size===expected.size,'review_response_coverage');
  return responses;
}

export function encodeReviewResponses(identity,responses){
  validIdentity(identity);
  return REVIEW_RESPONSE_PREFIX+JSON.stringify({version:1,identity,items:responses});
}

// Verify the exact evidence bound into the package during replay as well as live.
export function checkReviewResponseEvidence(pkg,identity,responses){
  if(!pkg.handoff){need(!responses?.length,'runner_review_response');return;}
  const {evidence}=JSON.parse(Buffer.from(pkg.handoff.contentBase64,'base64').toString('utf8'));
  const entries=arrayItems(evidence).filter(entry=>typeof entry==='string'&&entry.startsWith(REVIEW_RESPONSE_PREFIX));
  need(digest(entries)===digest(responses?.length?[encodeReviewResponses(identity,responses)]:[]),'runner_review_response');
}
