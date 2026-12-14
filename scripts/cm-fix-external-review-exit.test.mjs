// cm-fix under external models or the execution policy: a review whose process
// exited right after starting used to leave the run unknown with no operation at
// all (every abandon and recovery refused, nothing to reconcile), and the external
// run guard then locked the code root. Same dead end cm-ai had (2026-12 report).
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openFixExecution,inspectFixExecutionHistory} from '../runtime/js/cm-fix/execution.mjs';
import {createFixHost} from '../runtime/js/cm-fix/host.mjs';
import {createFixReviewHost} from '../runtime/js/cm-fix/host-review.mjs';
import {fixProgress} from '../runtime/js/cm-fix/progress.mjs';
import {createHostReviewAuthority} from '../runtime/js/cm-ai/host-review-authority.mjs';
import {acquireExternalRunGuard} from '../runtime/js/cm-ai/external-run-guard.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

const closed=(exit=1,extra={})=>({event:'process_closed',exit_code:exit,signal:null,timed_out:false,...extra});
const start=(emit,thread)=>{emit({event:'thread.started',provider_thread:thread});emit({event:'turn.started',item_type:null});};
// One cause-review behaviour per dispatch, in order.
const exitedOnStart=code=>({emit,thread})=>{start(emit,thread);emit(closed());return {status:'failed',code};};
const approve=({emit,thread,request})=>{
  start(emit,thread);emit({event:'item.completed',item_type:'agent_message'});emit({event:'turn.completed',item_type:null});emit(closed(0));
  return {status:'succeeded',value:{verdict:'approved',packageDigest:request.payload.reviewPackage.packageDigest,examinedPaths:['value.mjs'],findings:[],summary:'Controlled review'}};
};
async function causeFixture(fn,steps,{policyOnly=false,plain=false}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-fix-exit-'))),cwd=path.join(root,'code'),specsRoot=path.join(root,'specs');
  fs.mkdirSync(cwd);fs.mkdirSync(specsRoot);fs.writeFileSync(path.join(cwd,'value.mjs'),'export const value=1;');
  const identity={repositoryId:'fixture',runId:'fix-original',taskId:'T-FIX-exit',attempt:1};
  const reviewer={reviewerId:'fix-cause-reviewer',adapterId:'codex-cause-review-adapter',provider:'codex',requestedModel:'fake',contextId:'fix-cause-review-context',excludedThreadIds:[],
    workerConfigurationDigest:digest({cwd,model:'fake',effort:'low',disabledSkills:[],promptTransport:'stdin'})};
  const configuration={hostContextId:'fixture-host',defect:'Synthetic constant',externalModels:{schemaVersion:1,providers:{codex:{model:'fake',effort:'low'}}},causeReview:reviewer,
    reproduction:{cwd,command:[process.execPath,'-e',"console.error('BUG');process.exit(3)"],expectedFailure:{exitCode:3,outputIncludes:'BUG'},timeoutMs:1000}};
  if(policyOnly){delete configuration.externalModels;configuration.executionPolicy=EXECUTION_POLICY_V1;}
  if(plain)delete configuration.externalModels;
  const options={specsRoot,identity,configuration,create:true};
  const authority=createHostReviewAuthority({hostContextId:'fixture-host',reviewerId:reviewer.reviewerId,adapterId:reviewer.adapterId,decide:async()=>({status:'approved'})});
  let owner,calls=0;
  const causeReview={timeoutMs:2000,authorize:authority.authorize,run(request,control){
    const step=steps[Math.min(calls,steps.length-1)];calls++;
    return step({emit:control.onEvent,thread:`review-thread-${calls}`,request,control});
  }};
  const file=path.join(specsRoot,'.reviews','.execution',identity.runId,'state.json');
  const state=()=>JSON.parse(fs.readFileSync(file));
  const reopen=()=>{owner.close();owner=openFixExecution({...options,create:false},{causeReview});return owner;};
  const review=async()=>{const pkg=owner.causeReviewPackage();
    await authority.hostDecisionProvider.decide({identity,packageDigest:pkg.packageDigest},new AbortController().signal);
    // (The value reviewCause returns is projected while the call is still active.)
    await owner.reviewCause();return owner.status();};
  const guard=()=>acquireExternalRunGuard({specsDir:specsRoot,codeProject:cwd,identity:{...identity,runId:'next-run',taskId:'T-FIX-next'},feature:'fix'});
  // A correctly chained record appended to the archive, as someone editing it by hand would write it.
  const forge=(id,payload)=>{
    const {revision,...body}=state();const row={version:1,seq:body.records.length+1,id,kind:'result',payload,previousDigest:body.records.at(-1).digest};
    body.records.push({...row,digest:digest(row)});fs.writeFileSync(file,JSON.stringify({...body,revision:digest(body)})+'\n');
  };
  try{
    owner=openFixExecution(options,{causeReview,bridge:{async call(){return {status:'diagnosed',rootCause:'Cross-layer synthetic',plan:'Repair after red',affectedPaths:['value.mjs'],affectedModules:['value'],crossLayer:true};}}});
    await owner.advance({authorized:true});
    const unknown=await review();assert.equal(unknown.stage,'unknown',JSON.stringify(unknown));assert.equal(calls,1);
    const history=()=>inspectFixExecutionHistory({specsRoot,identity:{repositoryId:identity.repositoryId,runId:identity.runId}});
    await fn({owner:()=>owner,reopen,review,state,file,unknown,calls:()=>calls,guard,forge,history,identity,specsRoot,configuration});
  }finally{owner?.close();fs.rmSync(root,{recursive:true,force:true});}
}
const abandonPayload=state=>{
  const registration=state.records.findLast(row=>/^fix-cause(-retry(-2)?)?-registered$/.test(row.id));
  const prefix=registration.id.slice(0,-'-registered'.length);
  return {invocationId:registration.payload.request.invocationId,registrationDigest:digest(registration.payload),
    providerThreadId:state.records.findLast(row=>row.id===`${prefix}-started`)?.payload.providerThreadId??null,
    resultDigest:digest(state.records.findLast(row=>row.id===`${prefix}-result`).payload),reason:'claimed stopped',abandonedAt:Date.now()};
};

for(const [label,code,policyOnly] of [['the pre-fix record (unexpected_event)','unexpected_event',false],
  ['a start failure (process_failed_on_start)','process_failed_on_start',false],['an execution-policy run','process_failed_on_start',true]])
test(`fix cause review whose process exited without a final message or receipt, ${label}: abandoned on record, reviewed again, code root released`,()=>causeFixture(async f=>{
  // Status names the operation that works; nothing is left to reconcile.
  assert.equal(f.unknown.reviewReconciliation.available,false);assert.equal(f.unknown.reviewAbandonable,'cause_review');
  const hint=fixProgress(f.unknown,f.configuration);
  assert.match(hint.nextAction,/abandon_review/);assert.match(hint.nextAction,/审查进程已经退出/);assert.doesNotMatch(hint.nextAction,/交维护者|recover_final_review/);
  // A run already stuck in this state before the fix: same archive, reopened.
  const owner=f.reopen();assert.equal(owner.status().reviewAbandonable,'cause_review');
  assert.throws(()=>owner.abandonReview({reason:'no authorization'}),{code:'fix_review_abandon_authorization_required'});
  assert.throws(()=>owner.recoverFinalReview({authorized:true}),{code:'external_review_reconciliation_required'});
  const before=f.state().records.length;
  const abandoned=owner.abandonReview({authorized:true,reason:'reviewer exited at start; CLI now answers'});
  assert.equal(abandoned.stage,'cause_review_required',JSON.stringify(abandoned));
  // The audit record binds the original registration, thread and result; nothing is rewritten.
  const records=f.state().records,record=records.at(-1);assert.equal(records.length,before+1);assert.equal(record.id,'fix-cause-abandoned');
  assert.equal(record.payload.reason,'reviewer exited at start; CLI now answers');assert.equal(record.payload.providerThreadId,'review-thread-1');
  assert.equal(record.payload.resultDigest,digest(records.find(row=>row.id==='fix-cause-result').payload));
  // A fresh invocation on a fresh thread, never the old one again.
  const again=await f.review();assert.equal(again.causeReview.observationStatus,'completed',JSON.stringify(again));assert.equal(f.calls(),2);
  const registered=f.state().records.filter(row=>/^fix-cause(-retry)?-registered$/.test(row.id));
  assert.equal(registered.length,2);assert.notEqual(registered[0].payload.request.invocationId,registered[1].payload.request.invocationId);
  // The archive replays, and a later run on the same code root can start.
  f.owner().close();
  assert.equal(f.history().causeReview.observationStatus,'completed');
  f.guard().close();
},[exitedOnStart(code),approve],{policyOnly}));

test('fix cause review whose worker never started (spawn_failed, no event, no thread): abandoned on record and the code root is released without a started record',()=>causeFixture(async f=>{
  assert.equal(f.unknown.reviewAbandonable,'cause_review');assert(!f.state().records.some(row=>row.id==='fix-cause-started'));
  const owner=f.reopen();
  assert.equal(owner.abandonReview({authorized:true,reason:'review CLI could not be started; fixed PATH'}).stage,'cause_review_required');
  assert.equal(f.state().records.at(-1).payload.providerThreadId,null);
  assert.equal((await f.review()).causeReview.observationStatus,'completed');assert.equal(f.calls(),2);
  f.owner().close();f.guard().close();
},[()=>({status:'failed',code:'spawn_failed'}),approve]));
test('a fix run without external models keeps its own rule: a person may abandon a timed-out review there, and that never settles the call for a later external-model run',()=>causeFixture(async f=>{
  // Unchanged ordinary behaviour: no reconciliation, abandonable on the operator's confirmation.
  assert.equal(f.unknown.reviewReconciliation,undefined);assert.equal(f.unknown.reviewAbandonable,'cause_review');
  assert.equal(f.owner().abandonReview({authorized:true,reason:'operator confirmed it stopped'}).stage,'cause_review_required');
  f.owner().close();
  // The guard of a new external-model run still refuses: nothing proved that call gone.
  assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});
},[({emit,thread})=>{start(emit,thread);emit(closed(143,{timed_out:true}));return {status:'failed',code:'timeout'};}],{plain:true}));
test('an interrupted local step of an external-model fix run keeps the general hint: the review hint is only for a review left unknown',()=>{
  // (Review 2026-12-14: every unknown of such a run carries reviewReconciliation.)
  const status={identity:{repositoryId:'fixture',runId:'fix-original',taskId:'T-FIX-exit',attempt:1},stage:'unknown',pending:'repair',abandoned:[],
    executionActive:false,reviewReconciliation:{available:false,invocationId:null},causeReview:{observationStatus:'completed',review:{verdict:'approved'}}};
  const hint=fixProgress(status,{});
  assert.equal(hint.nextAction,'核对原操作与实际结果；不要重跑已完成步骤或推定成功。');assert.doesNotMatch(hint.nextAction,/审查|交维护者/);
  // The same status with a cause review left unknown does get the review hint.
  assert.match(fixProgress({...status,pending:null,causeReview:{observationStatus:'unknown'}},{}).nextAction,/交维护者/);
});
test('fix cause review that keeps failing on start: two abandonments, then no operation is offered and the hint says to hand over',()=>causeFixture(async f=>{
  let status=f.unknown;
  for(const round of [1,2]){
    assert.equal(status.reviewAbandonable,'cause_review');
    assert.equal(f.owner().abandonReview({authorized:true,reason:`exited again ${round}`}).stage,'cause_review_required');
    status=await f.review();assert.equal(status.stage,'unknown',JSON.stringify(status));assert.equal(f.calls(),round+1);
  }
  assert.equal(status.reviewAbandonable,undefined);assert.equal(status.reviewAbandonBudgetExhausted,true);
  const hint=fixProgress(status,f.configuration);
  assert.match(hint.nextAction,/^fix_review_abandon_budget_exhausted: /);assert.match(hint.nextAction,/交维护者/);assert.doesNotMatch(hint.nextAction,/用新的 cm-fix 运行重做/);
  const owner=f.reopen(),before=JSON.stringify(f.state());
  assert.throws(()=>owner.abandonReview({authorized:true,reason:'third time'}),{code:'fix_review_abandon_budget_exhausted'});
  assert.equal(JSON.stringify(f.state()),before);
  owner.close();assert.throws(f.guard,error=>error.code==='external_prior_attempt_unresolved'&&/cm-fix 运行 fix-original/.test(error.reason)&&/reviewAbandonable/.test(error.reason)&&/交维护者/.test(error.reason));
},[exitedOnStart('process_failed_on_start')]));

for(const [label,step] of [
  ['a timeout close',({emit,thread})=>{start(emit,thread);emit(closed(143,{timed_out:true}));return {status:'failed',code:'unexpected_event'};}],
  ['no observed close',({emit,thread})=>{start(emit,thread);return {status:'failed',code:'unexpected_event'};}],
  ['unproven process-group cleanup',({emit,thread})=>{start(emit,thread);emit(closed());return {status:'failed',code:'process_cleanup_unknown'};}],
  ['a received final message',({emit,thread})=>{start(emit,thread);emit({event:'item.completed',item_type:'agent_message'});emit(closed());return {status:'failed',code:'incomplete_result'};}],
  ['a code outside the known classes',({emit,thread})=>{start(emit,thread);emit(closed());return {status:'failed',code:'unexpected_assistant'};}],
])test(`fix cause review ended by ${label} stays unknown: no abandon, no second review, and the hint names no operation that would be refused`,()=>causeFixture(async f=>{
  assert.equal(f.unknown.reviewAbandonable,undefined);assert.equal(f.unknown.reviewReconciliation.available,false);
  const hint=fixProgress(f.unknown,f.configuration);
  assert.match(hint.nextAction,/交维护者/);assert.doesNotMatch(hint.nextAction,/abandon_review|recover_final_review|reconcile_review/);
  const owner=f.reopen(),before=JSON.stringify(f.state());
  assert.throws(()=>owner.abandonReview({authorized:true,reason:'claimed stopped'}),{code:'external_review_reconciliation_required'});
  assert.throws(()=>owner.recoverFinalReview({authorized:true}),{code:'external_review_reconciliation_required'});
  assert.equal((await owner.reviewCause()).stage,'unknown');assert.equal(f.calls(),1);assert.equal(JSON.stringify(f.state()),before);
  owner.close();assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});
  // A hand-written abandonment of such an end is refused by replay itself.
  f.forge('fix-cause-abandoned',abandonPayload(f.state()));
  assert.throws(()=>f.history(),{code:'external_review_reconciliation_required'});
},[step]));

test('fix cause review with a saved receipt is reconciled, never abandoned, even when its process is proven gone',()=>causeFixture(async f=>{
  assert.equal(f.unknown.reviewReconciliation.available,true);assert.equal(f.unknown.reviewAbandonable,undefined);
  assert.match(fixProgress(f.unknown,f.configuration).nextAction,/reconcile_review/);
  const owner=f.reopen(),before=JSON.stringify(f.state());
  assert.throws(()=>owner.abandonReview({authorized:true,reason:'process exited'}),{code:'external_review_reconciliation_required'});
  assert.equal(JSON.stringify(f.state()),before);
  // Replay refuses an abandonment written after the receipt, although the same end
  // without a receipt would be abandonable.
  owner.close();const original=fs.readFileSync(f.file);
  f.forge('fix-cause-abandoned',abandonPayload(f.state()));
  assert.throws(()=>f.history(),{code:'external_review_reconciliation_required'});
  fs.writeFileSync(f.file,original);
  const reopened=f.reopen();
  assert.equal(reopened.reconcileReview({invocationId:f.unknown.reviewReconciliation.invocationId}).stage,'review_provider_failed');
},[({emit,thread,control})=>{
  const events=[{event:'thread.started',provider_thread:thread},{event:'turn.started',item_type:null},{event:'turn.failed',item_type:null},closed()];
  events.forEach(emit);control.onReconciliation({events,result:{status:'failed',code:'provider_failed'},cleanup:'owned_process_group_closed'});
  return {status:'failed',code:'provider_failed'};
}]));

// The first final review, through the real fix host and review host with a
// synthetic worker (no provider process).
// steps: what the synthetic review worker does on each dispatch, in order (then it approves).
async function finalFixture(t,firstEnd,laterSteps=[]){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-fix-exit-final-'))),cwd=path.join(root,'code');fs.mkdirSync(cwd);
  const logHome=process.env.CM_WORKFLOW_LOG_HOME;process.env.CM_WORKFLOW_LOG_HOME=path.join(root,'mirror');
  let owner;
  t.after(()=>{owner?.close();if(logHome===undefined)delete process.env.CM_WORKFLOW_LOG_HOME;else process.env.CM_WORKFLOW_LOG_HOME=logHome;fs.rmSync(root,{recursive:true,force:true});});
  fs.writeFileSync(path.join(cwd,'value.mjs'),'export const value=1;');
  fs.writeFileSync(path.join(cwd,'red.mjs'),"import {value} from './value.mjs';if(value!==2){console.error('BUG');process.exit(1)}");
  fs.writeFileSync(path.join(cwd,'existing.mjs'),"import {value} from './value.mjs';if(typeof value!=='number')process.exit(1)");
  fs.writeFileSync(path.join(cwd,'.cm-workflow.json'),JSON.stringify({version:1,policies:{delivery:'diff'}}));
  const externalModels={schemaVersion:1,providers:{codex:{model:'synthetic',effort:'low'}}};
  const config={identity:{repositoryId:'fixture',runId:'final-exit',taskId:'T-FIX-one',attempt:1},defect:'Wrong value',
    reproduction:{cwd,command:[process.execPath,'red.mjs'],expectedFailure:{exitCode:1,outputIncludes:'BUG'},timeoutMs:2000},
    redTest:{cwd,testFiles:['red.mjs'],command:[process.execPath,'red.mjs'],expectedFailure:{exitCode:1,outputIncludes:'BUG'},timeoutMs:2000},
    baseline:{cwd,testFiles:['existing.mjs'],commands:[{id:'existing',command:[process.execPath,'existing.mjs']}],timeoutMs:2000},
    repair:{scope:['value.mjs'],requirements:['value.mjs']}};
  const permissions=['--allow-reproduction','--allow-red-test','--allow-baseline','--allow-repair','--allow-regression','--allow-final-review','--allow-final-review-recovery','--allow-finish'];
  const model='synthetic',review={model,effort:'low',disabledSkills:[],preflight:{passed:true,cli_model:model,prompt_transport:'stdin',
    config_fingerprint:configFingerprint({cwd,model,effort:'low',disabledSkills:[]})}};
  let calls=0,repairs=0;
  const workerFactory=()=>async({prompt},{onEvent,onStderrTail})=>{
    calls++;const data=JSON.parse(prompt.split('<cm-review-data-json>\n')[1]);
    start(onEvent,`final-thread-${calls}`);
    const step=[firstEnd,...laterSteps][calls-1];
    if(step)return step(onEvent,data,onStderrTail);
    for(const event of [{event:'item.completed',item_type:'agent_message'},{event:'turn.completed',item_type:null},closed(0)])onEvent(event);
    return {status:'succeeded',value:{verdict:'approved',packageDigest:data.reviewPackage.packageDigest,examinedPaths:data.examinedPaths,findings:[],summary:'Synthetic'}};
  };
  const reviewHost=createFixReviewHost({codeProject:cwd,hostContextId:'fixture-host',review,permissions,workerFactory,externalModels});
  const configuration={hostContextId:'fixture-host',...config,externalModels,causeReview:reviewHost.reviewer};delete configuration.identity;
  const learning={contextDigest:digest([]),files:[],application:{contextDigest:digest([]),status:'no_relevant_lesson',summary:'No fixture instructions'}};
  const bridge={async call(kind){
    if(kind==='fix_diagnose')return {status:'diagnosed',rootCause:'Wrong value',plan:'Correct value',affectedPaths:['value.mjs'],affectedModules:['value'],crossLayer:false,investigation:{discardedAlternatives:[],boundaryAnalysis:null}};
    if(kind==='fix_repair'){repairs++;fs.writeFileSync(path.join(cwd,'value.mjs'),'export const value=2;'+(repairs>1?' // revised':''));return {outcome:'repaired'};}
    if(kind==='fix_retrospective')return {status:'no_new_lesson',candidates:[],reason:null};
    throw Error(kind);
  }};
  const options={identity:config.identity,configuration,create:true};
  owner=openFixExecution(options,{...reviewHost.execution,bridge,prepare:async()=>learning});
  const host=createFixHost({owner,config,permissions,authority:reviewHost.authority,finalAuthority:reviewHost.finalAuthority});
  let last;
  for(const operation of ['advance','red_test','baseline','repair','regression','retrospective','handoff','final_review'])last=await host.handle({requestId:operation,operation});
  const status=owner.status();assert.equal(calls,1,JSON.stringify(last));
  const statePath=path.join(cwd,'docs/fixes/.reviews/.execution/final-exit/state.json');
  const registered=JSON.parse(fs.readFileSync(statePath)).records.find(row=>row.id==='fix-final-registered').payload;
  const recovery={invocationId:registered.request.invocationId,packageDigest:registered.request.payload.reviewPackage.packageDigest,
    previousInvocationStopped:true,reason:'review CLI exited at start; it answers again'};
  return {owner:()=>owner,host,status,config,cwd,statePath,registered,recovery,calls:()=>calls};
}
test('fix first final review whose process exited on start under external models: recover_final_review is offered, recorded, and the review runs again',async t=>{
  const f=await finalFixture(t,onEvent=>{onEvent(closed());return {status:'failed',code:'process_failed_on_start'};});
  const {status,config,cwd,statePath,recovery,host}=f,owner=f.owner();
  assert.equal(status.stage,'unknown');
  assert.equal(status.reviewReconciliation.available,false);assert.equal(status.finalReviewRecoverable,true);
  const hint=fixProgress(status,config);
  assert.match(hint.nextAction,/recover_final_review/);assert.match(hint.nextAction,/审查进程已经退出/);assert.equal(hint.recovery.invocationId,status.finalReviewInvocation.invocationId);
  assert.throws(()=>owner.recoverFinalReview({...recovery}),{code:'fix_review_recovery_authorization_required'});
  assert.throws(()=>owner.abandonReview({authorized:true,reason:'wrong operation'}),{code:'external_review_reconciliation_required'});
  assert.equal(owner.recoverFinalReview({authorized:true,...recovery}).stage,'final_review_required');
  const record=JSON.parse(fs.readFileSync(statePath)).records.at(-1);
  assert.equal(record.id,'fix-final-recovery-authorized');assert.equal(record.payload.reason,recovery.reason);assert.equal(record.payload.providerThreadId,'final-thread-1');
  // The recovered review is a new invocation on a new thread; the old call stays on record.
  const again=await host.handle({requestId:'final-again',operation:'final_review'});
  assert.equal(owner.status().finalReview?.observationStatus,'completed',JSON.stringify(again));assert.equal(f.calls(),2);
  const records=JSON.parse(fs.readFileSync(statePath)).records;
  assert(records.some(row=>row.id==='fix-final-result')&&records.some(row=>row.id==='fix-final-recovery-result'));
  // A later run on the same code root is no longer refused for this one.
  owner.close();
  acquireExternalRunGuard({specsDir:path.join(cwd,'docs/fixes'),codeProject:cwd,identity:{...config.identity,runId:'next-run',taskId:'T-FIX-next'},feature:'fix'}).close();
});
for(const [label,firstEnd] of [
  ['a timeout close',onEvent=>{onEvent(closed(143,{timed_out:true}));return {status:'failed',code:'unexpected_event'};}],
  ['a received final message',onEvent=>{onEvent({event:'item.completed',item_type:'agent_message'});onEvent(closed());return {status:'failed',code:'incomplete_result'};}],
])test(`fix first final review ended by ${label} under external models stays unknown: recover_final_review is refused and the hint says to hand over`,async t=>{
  const f=await finalFixture(t,firstEnd),owner=f.owner();
  assert.equal(f.status.stage,'unknown');assert.equal(f.status.finalReviewRecoverable,undefined);assert.equal(f.status.reviewReconciliation.available,false);
  const hint=fixProgress(f.status,f.config);
  assert.match(hint.nextAction,/交维护者/);assert.doesNotMatch(hint.nextAction,/recover_final_review|abandon_review/);assert.equal(hint.recovery,undefined);
  const before=fs.readFileSync(f.statePath,'utf8');
  assert.throws(()=>owner.recoverFinalReview({authorized:true,...f.recovery}),{code:'external_review_reconciliation_required'});
  assert.equal(fs.readFileSync(f.statePath,'utf8'),before);
  // A hand-written recovery authorization of such an end is refused by replay itself.
  owner.close();
  const {revision,...body}=JSON.parse(before);
  const row={version:1,seq:body.records.length+1,id:'fix-final-recovery-authorized',kind:'result',previousDigest:body.records.at(-1).digest,
    payload:{invocationId:f.recovery.invocationId,packageDigest:f.recovery.packageDigest,registrationDigest:digest(f.registered),
      providerThreadId:'final-thread-1',previousInvocationStopped:true,reason:'claimed stopped'}};
  body.records.push({...row,digest:digest(row)});fs.writeFileSync(f.statePath,JSON.stringify({...body,revision:digest(body)})+'\n');
  assert.throws(()=>inspectFixExecutionHistory({specsRoot:path.join(f.cwd,'docs/fixes'),identity:{repositoryId:'fixture',runId:'final-exit'}}),{code:'external_review_reconciliation_required'});
});
// The second-round final review shares abandon_review with the cause review.
const finishTurn=(onEvent,data,verdict)=>{
  for(const event of [{event:'item.completed',item_type:'agent_message'},{event:'turn.completed',item_type:null},closed(0)])onEvent(event);
  return {status:'succeeded',value:{verdict,packageDigest:data.reviewPackage.packageDigest,examinedPaths:data.examinedPaths,
    findings:verdict==='changes_requested'?[{id:'F1',severity:'P2',path:'value.mjs',message:'Synthetic issue',evidence:'Fixture'}]:[],summary:'Synthetic'}};
};
for(const [label,second,eligible] of [
  ['exited on start',onEvent=>{onEvent(closed());return {status:'failed',code:'process_failed_on_start'};},true],
  ['ended by a timeout close',onEvent=>{onEvent(closed(143,{timed_out:true}));return {status:'failed',code:'unexpected_event'};},false],
])test(`fix second-round final review whose process ${label} under external models: abandon_review is ${eligible?'offered, recorded, and the review runs again':'refused and the hint says to hand over'}`,async t=>{
  const f=await finalFixture(t,(onEvent,data)=>finishTurn(onEvent,data,'changes_requested'),[second]),owner=f.owner();
  await f.host.handle({requestId:'publish',operation:'publish_review'});
  assert.equal(owner.status().stage,'final_review_changes_requested',JSON.stringify(f.status));
  await owner.prepareRevision({authorized:true});await owner.repair({authorized:true});
  await owner.runRegression({authorized:true});await owner.retrospect();owner.createHandoff();
  assert.equal(owner.status().stage,'revision_final_review_required');
  await f.host.handle({requestId:'revision-final',operation:'final_review'});
  const status=owner.status();assert.equal(status.stage,'unknown',JSON.stringify(status.revisionFinalReview));assert.equal(f.calls(),2);
  const hint=fixProgress(status,f.config);
  if(!eligible){
    assert.equal(status.reviewAbandonable,undefined);assert.match(hint.nextAction,/交维护者/);assert.doesNotMatch(hint.nextAction,/abandon_review|recover_final_review/);
    assert.throws(()=>owner.abandonReview({authorized:true,reason:'claimed stopped'}),{code:'external_review_reconciliation_required'});
    return;
  }
  assert.equal(status.reviewAbandonable,'revision_final_review');assert.equal(status.finalReviewRecoverable,undefined);
  assert.match(hint.nextAction,/abandon_review/);assert.doesNotMatch(hint.nextAction,/recover_final_review|交维护者/);
  assert.throws(()=>owner.recoverFinalReview({authorized:true,...f.recovery}),{code:'external_review_reconciliation_required'});
  assert.equal(owner.abandonReview({authorized:true,reason:'review CLI exited at start; it answers again'}).stage,'revision_final_review_required');
  const record=JSON.parse(fs.readFileSync(f.statePath)).records.at(-1);
  assert.equal(record.id,'fix-revision-final-abandoned');assert.equal(record.payload.providerThreadId,'final-thread-2');
  await f.host.handle({requestId:'revision-final-again',operation:'final_review'});
  assert.equal(owner.status().revisionFinalReview?.observationStatus,'completed');assert.equal(f.calls(),3);
  owner.close();
  acquireExternalRunGuard({specsDir:path.join(f.cwd,'docs/fixes'),codeProject:f.cwd,identity:{...f.config.identity,runId:'next-run',taskId:'T-FIX-next'},feature:'fix'}).close();
});

// The reviewer CLI's stderr tail (bounded and redacted by the shared worker code) is kept
// with a cm-fix review that ended without a verdict, like cm-ai keeps it.
const TAIL='Error: model fake is not available';
const rehash=(file,change)=>{
  const {revision,...body}=JSON.parse(fs.readFileSync(file,'utf8'));let previous=null;
  body.records=body.records.map(row=>{const {digest:old,...rest}=row;const next={...rest,previousDigest:previous,payload:change(row)};
    const sealed={...next,digest:digest(next)};previous=sealed.digest;return sealed;});
  fs.writeFileSync(file,JSON.stringify({...body,revision:digest(body)})+'\n');
};
for(const plain of [false,true])test(`fix cause review that failed on start keeps the reviewer's stderr tail in its result record and status (${plain?'ordinary':'external-model'} run); replay refuses an unredacted one`,()=>causeFixture(async f=>{
  const result=f.state().records.find(row=>row.id==='fix-cause-result').payload;
  assert.equal(result.stderrTail,TAIL);assert.equal(f.unknown.reviewStderrTail,TAIL);assert.equal(f.unknown.causeReview.stderrTail,TAIL);
  if(!plain)assert.match(fixProgress(f.unknown,f.configuration).nextAction,/reviewStderrTail/);
  f.owner().close();
  assert.equal(f.history().reviewStderrTail,TAIL);
  const original=fs.readFileSync(f.file);
  for(const bad of ['key '+'sk-ant-'+'api03-'+Array.from({length:16},(_,i)=>'Zx'[i%2]+i%10).join(''),'x'.repeat(601),'two\nlines','',7]){
    rehash(f.file,row=>row.id==='fix-cause-result'?{...row.payload,stderrTail:bad}:row.payload);
    assert.throws(f.history,{code:'review_stderr_tail_invalid'},String(bad).slice(0,12));
    fs.writeFileSync(f.file,original);
  }
  // After the review is redone and answered, no tail is shown or stored for the answer.
  const owner=f.reopen();owner.abandonReview({authorized:true,reason:'CLI fixed'});
  const done=await f.review();assert.equal(done.causeReview.observationStatus,'completed');assert.equal(done.reviewStderrTail,undefined);
  const records=f.state().records;assert(!Object.hasOwn(records.find(row=>row.id==='fix-cause-retry-result').payload,'stderrTail'));
},[({emit,thread,control})=>{start(emit,thread);emit(closed());control.onStderrTail?.(TAIL);control.onStderrTail?.('ignored second tail');return {status:'failed',code:'process_failed_on_start'};},
  ({emit,thread,request,control})=>{control.onStderrTail?.('noise on success');return approve({emit,thread,request});}],{plain}));
test('fix final review through the real review host: the worker\'s stderr tail reaches the result record and status, and an unredacted value is dropped',async t=>{
  const key='sk-ant-'+'api03-'+Array.from({length:16},(_,i)=>'Zx'[i%2]+i%10).join('');
  const f=await finalFixture(t,(onEvent,data,onStderrTail)=>{
    assert.equal(typeof onStderrTail,'function','the review host passes the diagnostic channel to the worker');
    onEvent(closed());onStderrTail(`key ${key}`);onStderrTail('401 unauthorized');return {status:'failed',code:'process_failed_on_start'};});
  assert.equal(f.status.stage,'unknown');assert.equal(f.status.reviewStderrTail,'401 unauthorized');
  const text=fs.readFileSync(f.statePath,'utf8');
  assert.equal(JSON.parse(text).records.find(row=>row.id==='fix-final-result').payload.stderrTail,'401 unauthorized');
  assert(!text.includes(key.slice(-12)));
  assert.match(fixProgress(f.status,f.config).nextAction,/reviewStderrTail/);
  // Replay refuses an unredacted tail written into the final review's result by hand.
  f.owner().close();
  rehash(f.statePath,row=>row.id==='fix-final-result'?{...row.payload,stderrTail:`key ${key}`}:row.payload);
  assert.throws(()=>inspectFixExecutionHistory({specsRoot:path.join(f.cwd,'docs/fixes'),identity:{repositoryId:'fixture',runId:'final-exit'}}),{code:'review_stderr_tail_invalid'});
});
test('fix final review that answers keeps no stderr tail even when the worker reported one: an accepted verdict is never dropped for it',async t=>{
  const f=await finalFixture(t,(onEvent,data,onStderrTail)=>{onStderrTail('debug noise on a successful run');return finishTurn(onEvent,data,'approved');});
  assert.equal(f.status.finalReview?.observationStatus,'completed',JSON.stringify(f.status.stage));assert.equal(f.status.reviewStderrTail,undefined);
  assert(!Object.hasOwn(JSON.parse(fs.readFileSync(f.statePath)).records.find(row=>row.id==='fix-final-result').payload,'stderrTail'));
});
