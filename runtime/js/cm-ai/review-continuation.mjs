// Third controlled review pilot (review-continuation-authorized). The owning
// runner journals the authorization; these helpers only project it onto the
// task's fixed evidence files and the existing controlled-correction protocol.
// Nothing here grants a review, a completion or another continuation.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {digest,need,id} from './effect-contract.mjs';
import {readReviewPackage} from './review-package.mjs';
import {reviewResult} from './review-runner.mjs';
import {writeImmutableWorkflowFile} from './review-evidence-file.mjs';
import {loadHandoff,checkN4,prepareControlledCorrection,publishControlledCorrectionReview,healAtomicTempLinks,
  REVIEW_CONTINUATION_MARKER_PROTOCOL} from '../../../scripts/cm-task-gate.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const present=file=>{try{fs.lstatSync(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}};
export function continuationPaths(reviewsDir,feature,task){
  const prefix=path.join(reviewsDir,`${feature}-${task}`);
  return {marker:`${prefix}-review-continuation.json`,record:`${prefix}-controlled-correction.json`,
    handoff:`${prefix}-controlled-correction-handoff.json`,review:`${prefix}-controlled-correction.md`,
    receipt:`${prefix}-controlled-correction-receipt.json`};
}
// Deterministic from the journaled authorization, so a crash between the
// journal append and the marker write is repaired with the identical bytes.
export function continuationMarkerBytes({feature,task,repositoryId,runId,fromDigest,at}){
  return Buffer.from(JSON.stringify({version:1,protocol:REVIEW_CONTINUATION_MARKER_PROTOCOL,feature,task,repositoryId,runId,fromDigest,at},null,2)+'\n');
}
// At most one continuation per task, across runs: this run's marker, a peer
// run's marker, any human or controlled correction, live or archived, refuses.
export function continuationUsedElsewhere(reviewsDir,feature,task){
  const p=continuationPaths(reviewsDir,feature,task),prefix=`${feature}-${task}-`;
  const live=[p.marker,p.record,p.handoff,p.review,p.receipt,
    ...['','-handoff','-receipt'].map(suffix=>path.join(reviewsDir,`${prefix}human-correction${suffix}.json`)),
    path.join(reviewsDir,`${prefix}human-correction.md`)];
  if(live.some(present))return true;
  const archive=path.join(reviewsDir,'.superseded');
  let names=[];try{names=fs.readdirSync(archive);}catch(error){if(error.code!=='ENOENT')throw error;}
  return names.some(name=>name.startsWith(`${prefix}review-continuation.json.`)||name.startsWith(`${prefix}controlled-correction`)
    ||name.startsWith(`${prefix}human-correction`));
}
export function writeContinuationMarker(reviewsDir,feature,task,bytes,{inspectOnly=false,exclusive=false}={}){
  try{return writeImmutableWorkflowFile({reviewsDir,name:path.basename(continuationPaths(reviewsDir,feature,task).marker),bytes,inspectOnly,exclusive});}
  catch(error){if(exclusive&&error.code==='review_file_conflict')need(false,'review_continuation_used');throw error;}
}
// The gate's controlled correction keeps the reviewed file set and needs a real
// revision. Checked at delivery, before any record exists, so the developer can
// still redo; null when the correction handoff satisfies both.
export function continuationDeliveryProblem({reviewedHandoff,correctionHandoff,task}){
  const reviewed=loadHandoff(reviewedHandoff,{task}),next=loadHandoff(correctionHandoff,{task});
  const before=new Set(reviewed.changed_files),after=new Set(next.changed_files);
  const missing=[...before].filter(file=>!after.has(file)).sort(),extra=[...after].filter(file=>!before.has(file)).sort();
  if(missing.length||extra.length)return {code:'develop_continuation_scope_mismatch',
    paths:[...missing.map(file=>`-${file}`),...extra.map(file=>`+${file}`)]};
  if(next.implementation_sha256===reviewed.implementation_sha256)return {code:'develop_unchanged_after_review',paths:[]};
  return null;
}
// Idempotent: an existing record must still bind this handoff (checkN4 with the
// correction); otherwise the one controlled correction record is prepared.
export function prepareContinuationCorrection({reviewsDir,feature,task,projectRoot,reason,allowSymlinks=false}){
  const p=continuationPaths(reviewsDir,feature,task),selectors={reviewsDir,feature,task,projectRoot,runnerOwned:true,allowSymlinks};
  healAtomicTempLinks(reviewsDir,[p.handoff,p.record,p.receipt]);
  if(present(p.record))return checkN4({...selectors,handoff:p.handoff,correction:p.record});
  return prepareControlledCorrection({...selectors,handoff:p.handoff,decisionSource:'operator',reason});
}
const reviewerSource=provider=>`${provider}-cli`;
// Projection of the runner's registered continuation receipt into the strict
// controlled-correction review and its sealed receipt. Approved maps to zero
// active findings; any other verdict seals a blocked review that cannot complete.
export function publishContinuationReview({reviewsDir,feature,projectRoot,reviewPackage,receipt,registered,at,inspectOnly=false,allowSymlinks=false}){
  id(feature);
  const pkg=readReviewPackage(reviewPackage),r=receipt;
  need(r&&registered&&digest(r)===digest(registered),'unregistered_review');
  const {receiptDigest,...body}=r;
  need(receiptDigest===digest(body)&&r.packageDigest===pkg.packageDigest&&digest(r.identity)===digest(pkg.identity)
    &&pkg.identity.attempt===2,'review_package_mismatch');
  need(['host-review','host-authorized'].includes(r.execution.channel)&&r.execution.started===true
    &&r.execution.terminal==='succeeded'&&['codex','claude'].includes(r.execution.provider),'execution_mismatch');
  const result=reviewResult(r.result,pkg);need(r.execution.resultDigest===digest(result),'execution_mismatch');
  need(Number.isSafeInteger(at)&&at>=0,'clock_invalid');
  const p=continuationPaths(reviewsDir,feature,pkg.identity.taskId);
  need(pkg.handoff?.path===path.basename(p.handoff),'unsupported_path');
  const correctionDigest=sha(fs.readFileSync(p.record));
  const approved=result.verdict==='approved';
  const active=approved?[]:result.findings.filter(f=>f.severity!=='P3').map(f=>({id:f.id,priority:f.severity,
    evidence:`${f.path}: ${f.message} — ${f.evidence}`}));
  // A blocked verdict may cite missing material rather than a code finding.
  if(!approved&&!active.length)active.push({id:'review-not-approved',priority:'P1',evidence:result.summary});
  const reviewBytes=Buffer.from(['---',`at: ${new Date(at).toISOString()}`,`reviewer: ${reviewerSource(r.execution.provider)}`,
    'independent: true',`task: ${pkg.identity.taskId}`,'attempt: 2','round: 2',`verdict: ${approved?'approved':'blocked'}`,
    `blocking_findings: ${active.length}`,`handoff: ${pkg.handoff.path}`,`handoff_sha256: ${pkg.handoff.sha256}`,
    `correction_sha256: ${correctionDigest}`,'scope:',...pkg.changes.map(c=>`  - ${c.path}`),'---',
    JSON.stringify({conclusion:approved?'Zero findings.':'Blocking findings.',findings:active,resolved_findings:[]}),''].join('\n'));
  need(reviewBytes.length<=256*1024,'limit_exceeded');
  if(!inspectOnly)healAtomicTempLinks(reviewsDir,[p.handoff,p.record,p.receipt]);
  writeImmutableWorkflowFile({reviewsDir,name:path.basename(p.review),bytes:reviewBytes,inspectOnly});
  const receiptBytes=Buffer.from(JSON.stringify({version:2,protocol:'cm-controlled-correction-review',correction_sha256:correctionDigest,
    review_sha256:sha(reviewBytes),verdict:approved?'approved':'blocked'},null,2)+'\n');
  if(!inspectOnly&&!present(p.receipt))publishControlledCorrectionReview({reviewsDir,feature,task:pkg.identity.taskId,
    projectRoot,correction:p.record,handoff:p.handoff,runnerOwned:true,allowSymlinks});
  need(fs.readFileSync(p.receipt).equals(receiptBytes),'review_file_conflict');
  return {outcome:'published',path:p.review};
}
