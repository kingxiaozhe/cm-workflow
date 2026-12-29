// What one run's journal records about itself, for the read-only delivery manifest
// (delivery-manifest.mjs): the code root it ran in, the scope it may write, whether its
// completion was committed, and what its reviews concluded. These are direct readings of
// the records, not conclusions of a replay: the journal passed its integrity check
// (execution-snapshot.mjs) but was not re-run against the workflow's rules. That is why a
// run whose worktree is gone can still be read. The replay's answer stays in the row's own
// `state` and `code`.
// Whatever is not exactly the shape known here is `unreadable` with null values, never an
// empty list or a default: a scope reported too small would let someone else's work pass
// as unclaimed. Every fact is judged on its own.
// The reviews are read from the receipts the runner registered and from the review results
// recorded before them, so a rejection the runner never registered still counts. The one
// file read here is the last review's report, only to see that it is that review's.
// A cm-fix run is read from its record ids, which are the ones its replay accepts
// (../cm-fix/execution.mjs). A final review ends in fix-final-result,
// fix-final-recovery-result, fix-final-recovery-N-result, fix-revision-final-result,
// fix-revision-final-retry-result or fix-revision-final-retry-2-result; the replay knows no
// other id for one except those of a verification recovery (fix-verification-recovery-...).
// That recovery, a reconciled review (fix-review-receipt-..., fix-review-reconciled-...) and
// any other fix-final...-result or fix-revision-final...-result decide anew which result
// counts; this version does not interpret them and calls the reviews unreadable.
import fs from 'node:fs';
import path from 'node:path';
import {fixEvidenceNames} from '../cm-fix/layout.mjs';

const unreadable={codeRoot:()=>({state:'unreadable',path:null}),scope:()=>({state:'unreadable',paths:null,revisions:null}),
  committed:()=>({state:'unreadable'}),review:()=>({state:'unreadable',last:null,everRejected:null})};

const isText=value=>typeof value==='string'&&value!==''&&![...value].some(character=>character.codePointAt(0)<0x20);
const isPathList=value=>Array.isArray(value)&&value.length>0&&value.every(isText);
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const hasKey=(value,key)=>value!==null&&typeof value==='object'&&Object.hasOwn(value,key);

const VERDICTS=new Set(['approved','changes_requested','blocked']);
const NAME=/^[A-Za-z0-9][A-Za-z0-9._-]*$/,HEX=/^[a-f0-9]{64}$/,REPORT_LIMIT=1024*1024;
const isReceipt=({result,identity,receiptDigest,packageDigest})=>VERDICTS.has(result.verdict)
  &&Number.isSafeInteger(identity.attempt)&&identity.attempt>0&&typeof receiptDigest==='string'&&typeof packageDigest==='string';

// Where the runner wrote the report of one round, relative to the specs root; null when the
// journal does not say. The recorded paths are only compared with each other, never with the
// specs root read now: a store may be read from another place than it was written in.
function reportPath({completion,identity},round){
  const {owner,reviewsDir}=completion??{},{feature,specsRoot,tasksPath}=owner??{},taskId=identity?.taskId;
  if(![feature,taskId].every(name=>typeof name==='string'&&NAME.test(name)))return null;
  if(![reviewsDir,specsRoot,tasksPath].every(isText))return null;
  const file=`${feature}-${taskId}-r${round}.md`,featureDir=path.dirname(tasksPath),name=path.basename(featureDir);
  if(reviewsDir===path.join(specsRoot,'.reviews'))return `.reviews/${file}`;
  return reviewsDir===path.join(featureDir,'.reviews')&&path.dirname(featureDir)===specsRoot&&NAME.test(name)?`${name}/.reviews/${file}`:null;
}

// The report is this review's only when its text carries the digest of the package that was
// reviewed: a reopened run leaves its file name to the next run's report.
function findReport(specsRoot,relative,packageDigest){
  const unread={path:null,state:'unreadable'};
  if(relative===null||!HEX.test(packageDigest))return unread;
  try{
    const file=path.join(specsRoot,relative),directory=path.dirname(file);
    if(fs.realpathSync(directory)!==directory)return unread;
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>REPORT_LIMIT||!fs.readFileSync(file,'utf8').includes(packageDigest))return unread;
    return {path:relative,state:'present'};
  }catch(error){return error.code==='ENOENT'?{path:relative,state:'missing'}:unread;}
}

// Readers of a cm-ai task run; each returns null when its fact cannot be read.
const TASK_RUN={
  codeRoot:([init])=>isText(init.config.root)?{state:'recorded',path:init.config.root}:null,
  // The task's scope, the review baseline's (a run that writes its lessons back also covers
  // AGENTS.md there) and every later revision, each of which records the whole widened scope.
  // Any other record carrying a scope is a change this version does not know.
  scope:([init,...later])=>{
    const revisions=later.filter(payload=>payload?.type==='scope-revised');
    if(later.some(payload=>payload?.type!=='scope-revised'&&hasKey(payload,'scope')))return null;
    const lists=[init.config.scope,init.baseline.scope,...revisions.map(payload=>payload.scope)];
    return lists.every(isPathList)?{state:'recorded',paths:[...new Set(lists.flat())].sort(),revisions:revisions.length}:null;
  },
  committed:payloads=>({state:payloads.some(payload=>payload?.type==='task-commit-result'
    &&payload.commit?.outcome==='fixture_committed')?'recorded':'absent'}),
  review:(payloads,{specsRoot})=>{
    const checkpoints=payloads.flatMap((payload,index)=>hasKey(payload,'checkpoint')?[{index,receipts:payload.checkpoint?.receipts}]:[]);
    if(!checkpoints.every(({receipts})=>Array.isArray(receipts)&&receipts.every(isReceipt)))return null;
    const observed=payloads.filter(payload=>payload?.type==='review-invocation-result'&&payload.outcome==='observed')
      .map(payload=>payload.inspection.review.verdict);
    if(!observed.every(verdict=>VERDICTS.has(verdict)))return null;
    // The last conclusion must have become a receipt; until then the runner has not accepted it.
    // A late answer (review-invocation-receipt) is not interpreted, only waited for.
    const concluded=payloads.findLastIndex(payload=>payload?.type==='review-invocation-receipt'
      ||payload?.type==='review-invocation-result'&&payload.outcome==='observed');
    const known=checkpoints.findLast(({index})=>index<concluded)?.receipts.length??0;
    if(concluded!==-1&&!checkpoints.some(({index,receipts})=>index>concluded&&receipts.length>known))return null;
    const everRejected=[...checkpoints.flatMap(({receipts})=>receipts.map(receipt=>receipt.result.verdict)),...observed]
      .some(verdict=>verdict!=='approved');
    const last=checkpoints.findLast(({receipts})=>receipts.length>0)?.receipts.at(-1);
    if(!last)return {state:'none',last:null,everRejected};
    // A third controlled review writes its report under a name this version does not derive.
    const continued=payloads.some(payload=>payload?.type==='review-continuation-authorized'),round=last.identity.attempt;
    return {state:'recorded',last:{verdict:last.result.verdict,round,
      findings:findReport(specsRoot,continued?null:reportPath(payloads[0].config,round),last.packageDigest)},everRejected};
  },
};

const FIRST_FINAL=/^fix-final(-recovery(-[1-9][0-9]*)?)?-result$/,REVISION_FINAL=/^fix-revision-final(-retry(-2)?)?-result$/;
const FIX_FINAL=/^fix-(revision-)?final.*-result$/,FIX_CAUSE=/^fix-cause.*-result$/;
const FIX_UNINTERPRETED=/^fix-(verification-recovery|review-(receipt|reconciled)-)/;
const FIX_LESSON_WRITTEN=/^fix-(revision-)?learning-writeback/,FIX_TEST_PLAN=/^fix-revision-(tests-)?prepared$/;

// The report of one round, named by the function the fix run itself takes its names from.
// The root-cause reports it also lists (...-cause-rN.md) are never this one.
function fixReportPath({identity,configuration},round){
  const {taskId}=identity,file=`fix-${String(taskId).slice('T-FIX-'.length)}-${taskId}-r${round}.md`;
  return fixEvidenceNames({taskId,attempt:round},configuration).includes(file)?`.reviews/${file}`:null;
}

// Readers of a cm-fix run; each returns null when its fact cannot be read.
const FIX_RUN={
  codeRoot:([init])=>{
    const {cwd}=init.configuration.reproduction;
    return isText(cwd)?{state:'recorded',path:cwd}:null;
  },
  // The repair scope, the red test and every later plan of added tests: what this run may
  // write. The existing tests it only runs (baseline.testFiles) are not part of it.
  scope:([{configuration}],{records})=>{
    const red=hasKey(configuration,'redTest')?configuration.redTest.testFiles:[];
    // A plan prepared with the revision is optional there; a record of its own always has one.
    const prepared=records.filter(({id})=>FIX_TEST_PLAN.test(id));
    if(!prepared.every(({payload})=>isObject(payload)))return null;
    const plans=prepared.filter(({id,payload})=>id!=='fix-revision-prepared'||hasKey(payload,'tests')).map(({payload})=>payload.tests.testFiles);
    if(![configuration.repair.scope,...plans].every(isPathList)||!Array.isArray(red)||!red.every(isText))return null;
    const lessons=records.some(({id})=>FIX_LESSON_WRITTEN.test(id))?['AGENTS.md']:[];
    return {state:'recorded',paths:[...new Set([configuration.repair.scope,red,plans,lessons].flat(2))].sort(),revisions:plans.length};
  },
  // A fix run completes through its closeout rows in the run log; its journal never says so.
  committed:()=>({state:'not_applicable'}),
  // `last` is a review of the code; a root cause turned down only counts in everRejected.
  review:([init],{records,specsRoot})=>{
    const known=id=>FIRST_FINAL.test(id)||REVISION_FINAL.test(id);
    if(records.some(({id,payload})=>FIX_UNINTERPRETED.test(id)||FIX_FINAL.test(id)&&(!known(id)||hasKey(payload,'reconciliationReceipt'))))return null;
    // A result without a conclusion (failed, timed out, dispatched again) is no review.
    const concluded=records.flatMap(({id,payload},index)=>(known(id)||FIX_CAUSE.test(id))&&payload.observation.result.status==='succeeded'
      ?[{...payload.observation.result.value,id,index}]:[]);
    if(!concluded.every(({verdict})=>VERDICTS.has(verdict)))return null;
    const everRejected=concluded.some(({verdict})=>verdict!=='approved'),last=concluded.findLast(({id})=>known(id));
    if(!last)return {state:'none',last:null,everRejected};
    const revised=REVISION_FINAL.test(last.id),round=revised?2:init.identity.attempt,gate=revised?'fix-revision-n5-result':'fix-n5-result';
    if(!Number.isSafeInteger(round)||round<1)return null;
    // An approval counts once the run's own review gate accepted it.
    if(last.verdict==='approved'&&!records.some(({id,payload},index)=>index>last.index&&id===gate&&payload.gate.outcome==='approved'))return null;
    return {state:'recorded',last:{verdict:last.verdict,round,findings:findReport(specsRoot,fixReportPath(init,round),last.packageDigest)},everRejected};
  },
};

const readersOf=init=>init?.protocol==='cm-task-runner'&&init.type==='init'?TASK_RUN:init?.workflow==='cm-fix-stages-v1'?FIX_RUN:{};

// snapshot: what readExecutionSnapshot returned, or null when the store could not be read.
// specsRoot: real path of the specs root, for looking up the last review's report.
// Always returns all four facts and never throws.
export function readRunFacts({snapshot,specsRoot}){
  let records=[],payloads=[],readers={};
  try{({records}=snapshot);payloads=records.map(record=>record.payload);readers=readersOf(payloads[0]);}catch{}
  return Object.fromEntries(Object.entries(unreadable).map(([name,unread])=>{
    let fact=null;
    try{fact=readers[name]?.(payloads,{records,specsRoot})??null;}catch{}
    return [name,fact??unread()];
  }));
}
