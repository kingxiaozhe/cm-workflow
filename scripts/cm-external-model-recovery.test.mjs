import test from 'node:test';
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createTaskRunner} from '../runtime/js/cm-ai/task-runner.mjs';
import {openTaskExecutionStore} from '../runtime/js/cm-ai/task-owner.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {readRunnerHistory} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {writeHandoff,writeReview} from './fixtures/native-gate-fixture.mjs';
import {acquireExternalRunGuard} from '../runtime/js/cm-ai/external-run-guard.mjs';
import {memberSupersedeAdmitted} from './cm-ai-batch-run.mjs';
import {CLAUDE_REVIEW_SIGNATURE,AUTO_ABANDON_REASON,REVIEW_EXIT_WAIT} from '../runtime/js/cm-ai/review-process-scan.mjs';
import {guidanceText} from '../runtime/js/cm-ai/operator-guidance.mjs';
import {createCmAiConversationEntry} from '../runtime/js/cm-ai/cm-ai-conversation-entry.mjs';
// 真实上限 5 分钟；等待行为由 cm-ai-review-auto-abandon.test.mjs 测。
REVIEW_EXIT_WAIT.limitMs=0;
async function fixture(fn,review,{strict=true,timeoutMs=2000,externalDeveloper=false,policyOnly=false,adapter='codex-review-adapter',scan,controlPolicy=null}={}){
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-external-recovery-'))),root=path.join(tmp,'code'),specsRoot=path.join(tmp,'specs');
  fs.mkdirSync(root);fs.mkdirSync(specsRoot);fs.mkdirSync(path.join(specsRoot,'feature'));fs.mkdirSync(path.join(specsRoot,'.reviews'));
  const tasksPath=path.join(specsRoot,'feature/tasks.md');fs.writeFileSync(tasksPath,'- [ ] T-001: fixture\n');fs.writeFileSync(path.join(root,'code.js'),'old\n');fs.writeFileSync(path.join(root,'requirements.md'),'fixture\n');
  const identity={repositoryId:'fixture',runId:'strict-run',taskId:'T-001',attempt:1},owner={tasksPath,feature:'feature',specsRoot,identity:{repositoryId:'fixture',runId:'strict-run'},fingerprints:{workflow:digest('strict'),config:digest(strict),inputs:digest('inputs')},create:true};
  let store=openTaskExecutionStore(owner),calls=0,developerCalls=0;
  const options={root,identity,scope:['code.js'],requirements:['requirements.md'],excludedContexts:['host'],timeoutMs,
    ...(policyOnly?{executionPolicy:EXECUTION_POLICY_V1}:{}),
    ...(strict&&!policyOnly?{externalModels:{schemaVersion:1,providers:{codex:{model:'fixture',effort:'low'},
      ...(adapter==='claude-review-adapter'?{claude:{model:'fixture',effort:'low'}}:{})}}}:{}),
    ...(scan?{reviewProcessScan:scan}:{}),...(controlPolicy?{controlPolicy}:{}),
    developer:{provider:'codex',requestedModel:externalDeveloper?'fixture':'current-session',contextId:'developer',run:request=>{
      developerCalls++;if(externalDeveloper)return new Promise(()=>{});
      fs.writeFileSync(path.join(root,'code.js'),'new '+request.identity.attempt+'\n');writeHandoff(path.join(specsRoot,'.reviews/feature-T-001-a'+request.identity.attempt+'-handoff.json'),root,['code.js'],request.identity.attempt);return {version:1,invocationId:request.invocationId,contextId:request.contextId,provider:'codex',effectiveModel:'unknown',status:'succeeded',accepted:true,result:{outcome:'implemented'}};
    }},reviewers:[{id:'reviewer',adapterId:adapter,provider:adapter==='claude-review-adapter'?'claude':'codex',requestedModel:'fixture',allowed:true,available:true,contexts:['review-1','review-2'],run:(request,control)=>{calls++;const result=review(request,control);if(result?.status==='succeeded')writeReview(path.join(specsRoot,'.reviews/feature-T-001-r'+request.identity.attempt+'.md'),path.join(specsRoot,'.reviews/feature-T-001-a'+request.identity.attempt+'-handoff.json'),request.identity.attempt,result.value.verdict);return result;}}],
    check:()=>[{id:'check',command:['controlled'],outcome:'passed',exitCode:0,evidence:'fixture'}],
    taskCompletion:{reviewsDir:path.join(specsRoot,'.reviews'),handoffs:[path.join(specsRoot,'.reviews/feature-T-001-a1-handoff.json'),path.join(specsRoot,'.reviews/feature-T-001-a2-handoff.json')]},
    reviewInvocation:{developerThreadId:'developer-thread',excludedThreadIds:['host'],hostContextId:'host'}};
  const make=mode=>createTaskRunner({...options,reviewAccounting:false,persistence:{store,mode,version:3}});
  const reopen=()=>{store.close();store=openTaskExecutionStore({...owner,create:false});return make('resume');};
  const records=()=>store.snapshot().records;
  // last:true 截到该类型最后一条（同一轮里第二、三次在途审查用）。
  const prefix=(type,{last=false}={})=>{
    const snapshot=store.snapshot(),index=snapshot.records[last?'findLastIndex':'findIndex'](row=>row.payload.type===type);assert(index>=0);store.close();
    const {revision,...body}=snapshot;body.records=body.records.slice(0,index+1);
    fs.writeFileSync(path.join(specsRoot,'.reviews/.execution/strict-run/state.json'),JSON.stringify({...body,revision:digest(body)})+'\n');
    store=openTaskExecutionStore({...owner,create:false});return make('resume');
  };
  const effect=(kind,attempt=1,id=kind+'-'+attempt)=>({version:1,id,identity:{...identity,attempt},kind});
  const guard=(override={})=>acquireExternalRunGuard({specsDir:specsRoot,codeProject:root,feature:'feature',identity:{...identity,runId:'another-run'},...override});
  try{await fn({make:()=>make('create'),reopen,prefix,effect,records,guard,specsRoot,root,identity,closeStore:()=>store.close(),calls:()=>calls,developerCalls:()=>developerCalls});}finally{store.close();fs.rmSync(tmp,{recursive:true,force:true});}
}
const start=(request,onEvent)=>{onEvent({event:'thread.started',provider_thread:'actual-review-'+request.identity.attempt});onEvent({event:'turn.started',item_type:null});};
const noTerminal=(request,{onEvent})=>{start(request,onEvent);onEvent({event:'process_closed',exit_code:143,signal:null,timed_out:true});return {status:'failed',code:'timeout'};};
const noClose=(request,{onEvent})=>{start(request,onEvent);return new Promise(()=>{});};
test('cancelled external developer without terminal evidence cannot be replaced by another run',()=>fixture(async f=>{
  const runner=f.make(),pending=runner.executeEffect(f.effect('develop'));
  await new Promise(resolve=>setImmediate(resolve));runner.cancel();const result=await pending;
  assert.equal(result.state,'cancelled');assert.equal(f.developerCalls(),1);assert.equal(result.calls[0].terminal,'cancelled');
  const restored=f.reopen();assert.equal(restored.status().state,'cancelled');
  const before=JSON.stringify(f.records());assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});assert.equal(JSON.stringify(f.records()),before);
},noTerminal,{externalDeveloper:true}));
for(const [name,review] of [['close without provider terminal',noTerminal],['outer timeout without close',noClose]])test(name+' stays unknown live and resumed; manual exits cannot redispatch',()=>fixture(async f=>{
  let runner=f.make();assert.equal((await runner.executeEffect(f.effect('develop'))).state,'awaiting_review');
  const reviewed=await runner.executeEffect(f.effect('review'));assert.equal(reviewed.state,'unknown',JSON.stringify(reviewed));
  assert.equal(reviewed.reviewInvocation.result.reconciliationRequired,true);assert.equal(f.calls(),1);
  const rows=f.records(),before=JSON.stringify(rows);runner=f.reopen();assert.equal(runner.status().state,'unknown');
  for(const call of ['abandonReview','abandonEffect'])assert.equal(runner[call]({allowed:true,reason:'claimed stopped'}).code,'external_review_reconciliation_required');
  assert.equal((await runner.executeEffect(f.effect('review',1,'review-retry'))).outcome,'rejected');assert.equal(f.calls(),1);assert.equal(JSON.stringify(f.records()),before);
  assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});assert.equal(JSON.stringify(f.records()),before);
  assert.throws(()=>f.guard({identity:{repositoryId:'fixture',runId:'other-task-run',taskId:'T-002',attempt:1}}),{code:'external_prior_attempt_unresolved'});
  assert.throws(()=>f.guard({feature:'other-feature',identity:{repositoryId:'fixture',runId:'other-feature-run',taskId:'T-002',attempt:1}}),{code:'external_prior_attempt_unresolved'});assert.equal(f.calls(),1);
  const init=rows[0].payload;assert.equal(readRunnerHistory(rows,init.config,3).state.state,'unknown');
  // Batch 4 review round 2: the batch's unresolved hint decides supersede from the same
  // entry conditions as the guard above, so this strict raw-unknown run (which the
  // supersede state check alone would take) is not sent to supersede.
  assert.equal(memberSupersedeAdmitted(f.specsRoot,'strict-run',readRunnerHistory(rows,init.config,3)),false);
},review,{timeoutMs:40}));
// The same probe on a non-strict run left unknown: admitted. The supersede it names is
// an ordinary single-task launch; the guard such a launch takes when a strict binding
// exists on the root (strictOnly) does not refuse it. A strict
// new run would refuse any unresolved same-task prior run, so the hint names an
// ordinary launch.
test('a non-strict unknown run is admitted to supersede by the batch hint check and the guard alike',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));
  const reviewed=await runner.executeEffect(f.effect('review'));assert.equal(reviewed.state,'unknown',JSON.stringify(reviewed));f.closeStore();
  const rows=JSON.parse(fs.readFileSync(path.join(f.specsRoot,'.reviews/.execution/strict-run/state.json'),'utf8')).records;
  const history=readRunnerHistory(rows,rows[0].payload.config,3);assert.equal(history.pending,null);
  assert.equal(memberSupersedeAdmitted(f.specsRoot,'strict-run',history),true);
  const identity={repositoryId:'fixture',runId:'another-run',taskId:'T-001',attempt:1};
  acquireExternalRunGuard({specsDir:f.specsRoot,codeProject:f.root,feature:'feature',identity},{strictOnly:true}).close();
  assert.throws(()=>acquireExternalRunGuard({specsDir:f.specsRoot,codeProject:f.root,feature:'feature',identity}),{code:'external_prior_attempt_unresolved'});
  // (This runner fixture carries no task-learning feature, so the supersede check itself
  // is probed on a real batch member journal in cm-ai-batch-run.test.mjs.)
},(request,{onEvent})=>{onEvent({event:'thread.started',provider_thread:'review-lost'});throw Error('Synthetic lost reviewer');},{strict:false}));
for(const type of ['review-invocation-registered','review-invocation-started','review-invocation-result'])test(type+' crash prefix preserves original attempt and rejects old abandonment paths',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix(type);
  assert.equal(runner.status().state,'unknown');assert.equal(runner.status().pendingReviewInvocation,undefined);assert.equal(runner.status().pendingEffectKind,undefined);
  const before=JSON.stringify(f.records());assert.equal(runner.abandonReview({allowed:true,reason:'process exited'}).code,'external_review_reconciliation_required');
  assert.equal(runner.abandonEffect({allowed:true,reason:'process exited'}).code,'external_review_reconciliation_required');
  await runner.executeEffect(f.effect('review',1,'new-call'));assert.equal(f.calls(),1);assert.equal(JSON.stringify(f.records()),before);
  assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});
},noTerminal));
test('legacy missing marker keeps the local no-result redispatch contract (two per round)',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));assert.equal((await runner.executeEffect(f.effect('review'))).state,'pending_review');
  const second=await runner.executeEffect(f.effect('review',1,'retry'));
  assert.equal(second.state,'blocked');assert.equal(second.reviewRedispatchStopRequired,true);assert.equal(f.calls(),2);
  assert.equal(runner.abandonReview({allowed:true,reason:'reviewer stopped'}).state,'pending_review');
  const spent=await runner.executeEffect(f.effect('review',1,'retry-2'));
  assert.equal(spent.state,'blocked');assert.equal(spent.code,'review_redispatch_limit');assert.equal(f.calls(),3);
},noTerminal,{strict:false}));
test('valid changes_requested permits a fresh separately authorized second attempt and completion',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));assert.equal((await runner.executeEffect(f.effect('review'))).state,'changes_requested');
  await runner.executeEffect(f.effect('develop',2));assert.equal((await runner.executeEffect(f.effect('review',2))).state,'approved');
  const done=await runner.executeEffect(f.effect('complete',2));assert.equal(done.state,'fixture_completed',JSON.stringify(done));assert.equal(f.calls(),2);
  const registered=f.records().filter(row=>row.payload.type==='review-invocation-registered');assert.equal(registered.length,2);assert.notEqual(registered[0].payload.binding.invocationId,registered[1].payload.binding.invocationId);
  assert.throws(()=>f.guard({identity:{repositoryId:'fixture',runId:'next-task-run',taskId:'T-002',attempt:1}}),{code:'external_prior_writer_active'});
  f.closeStore();
  const next=f.guard({identity:{repositoryId:'fixture',runId:'next-task-run',taskId:'T-002',attempt:1}});next.close();assert.equal(f.calls(),2);
},(request,{onEvent})=>{
  start(request,onEvent);onEvent({event:'item.completed',item_type:'agent_message'});onEvent({event:'turn.completed',item_type:null});onEvent({event:'process_closed',exit_code:0,signal:null,timed_out:false});
  return {status:'succeeded',value:{verdict:request.identity.attempt===1?'changes_requested':'approved',packageDigest:request.payload.reviewPackage.packageDigest,
    examinedPaths:reviewPaths(request.payload.reviewPackage),findings:request.identity.attempt===1?[{id:'F1',severity:'P2',path:'code.js',message:'Repair',evidence:'Fixture'}]:[],summary:'Controlled review'}};
}));

test('optimization-only new run binds unknown original attempt live/replay without legacy redispatch',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));
  const result=await runner.executeEffect(f.effect('review'));assert.equal(result.state,'unknown');assert.equal(f.calls(),1);
  const original=JSON.stringify(f.records());runner=f.reopen();assert.equal(runner.status().state,'unknown');
  assert.equal(runner.abandonReview({allowed:true,reason:'local exit'}).code,'external_review_reconciliation_required');
  assert.equal((await runner.executeEffect(f.effect('review',1,'another'))).outcome,'rejected');
  assert.equal(f.calls(),1);assert.equal(JSON.stringify(f.records()),original);
  assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});
  assert.throws(()=>f.guard({feature:'another',identity:{repositoryId:'fixture',runId:'off-flag-run',taskId:'T-002',attempt:1}}),{code:'external_prior_attempt_unresolved'});
  const init=f.records()[0].payload;assert.deepEqual(init.config.executionPolicy,EXECUTION_POLICY_V1);
  assert(!Object.hasOwn(init.config,'externalModels'));assert.equal(readRunnerHistory(f.records(),init.config,3).state.state,'unknown');
},noTerminal,{policyOnly:true}));
// A specs root may keep runs (and the serial lease) recorded under an older
// repositoryId, for example before a package rename. Reading them only under the
// current one threw identity_mismatch and blocked every strict run on the code root.
const renamed=(runId='renamed-run')=>({identity:{repositoryId:'renamed',runId,taskId:'T-002',attempt:1}});
test('a settled prior run recorded under an older repositoryId no longer blocks a strict run',()=>fixture(async f=>{
  const runner=f.make();assert.equal((await runner.executeEffect(f.effect('develop'))).state,'awaiting_review');f.closeStore();
  const file=path.join(f.specsRoot,'.reviews/.execution/strict-run/state.json'),before=fs.readFileSync(file);
  f.guard(renamed()).close();
  assert.deepEqual(fs.readFileSync(file),before);
}));
test('the serial lease first opened under an older repositoryId is reopened after a rename',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));f.closeStore();
  f.guard({identity:{repositoryId:'fixture',runId:'old-name-run',taskId:'T-002',attempt:1}}).close();
  f.guard(renamed()).close();
}));
test('an unresolved prior run under an older repositoryId is still inspected and refused',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));
  assert.equal((await runner.executeEffect(f.effect('review'))).state,'unknown');f.closeStore();
  assert.throws(()=>f.guard(renamed()),{code:'external_prior_attempt_unresolved'});
},noTerminal,{timeoutMs:40}));
test('a copied or altered journal cannot vouch for a run under its recorded repositoryId',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));f.closeStore();
  const execution=path.join(f.specsRoot,'.reviews/.execution'),original=fs.readFileSync(path.join(execution,'strict-run/state.json'));
  // A copy of another run's journal names that run, not the directory it sits in.
  fs.mkdirSync(path.join(execution,'copied-run'),{mode:0o700});
  fs.writeFileSync(path.join(execution,'copied-run/state.json'),original,{mode:0o600});
  assert.throws(()=>f.guard(renamed()),{code:'external_prior_run_unverifiable'});
  fs.rmSync(path.join(execution,'copied-run'),{recursive:true});
  // An edited repositoryId without a matching digest chain is corrupt, not trusted.
  const state=JSON.parse(original);state.identity.repositoryId='edited';
  fs.writeFileSync(path.join(execution,'strict-run/state.json'),JSON.stringify(state)+'\n',{mode:0o600});
  assert.throws(()=>f.guard(renamed()),{code:'store_corrupt'});
}));

// 2026-12 user report (0.27.2): an external-model review process exited right
// after starting, with no output. The run stayed unknown/reconciliation_required
// with no receipt to reconcile and every abandon refused, and the external run
// guard then locked the whole code root.
const closed=(exit=1,extra={})=>({event:'process_closed',exit_code:exit,signal:null,timed_out:false,...extra});
const exitedOnStart=code=>(request,{onEvent,onStderrTail})=>{
  start(request,onEvent);onEvent(closed());onStderrTail?.('Error: model fixture is not available');return {status:'failed',code};};
const approve=(request,{onEvent})=>{
  start(request,onEvent);onEvent({event:'item.completed',item_type:'agent_message'});onEvent({event:'turn.completed',item_type:null});onEvent(closed(0));
  return {status:'succeeded',value:{verdict:'approved',packageDigest:request.payload.reviewPackage.packageDigest,
    examinedPaths:reviewPaths(request.payload.reviewPackage),findings:[],summary:'Controlled review'}};
};
// One review behaviour per dispatch, in order.
const sequence=(...steps)=>{let index=0;return (request,control)=>steps[Math.min(index++,steps.length-1)](request,control);};
const nextTask={identity:{repositoryId:'fixture',runId:'next-task-run',taskId:'T-002',attempt:1}};
for(const [label,code,policyOnly] of [['the 0.27.2 record (unexpected_event)','unexpected_event',false],
  ['a start failure (process_failed_on_start)','process_failed_on_start',false],['an execution-policy run','process_failed_on_start',true]])
test(`external review process that exited without a final message or receipt, ${label}: abandoned on record, redispatched, code root released`,()=>fixture(async f=>{
  let runner=f.make();assert.equal((await runner.executeEffect(f.effect('develop'))).state,'awaiting_review');
  const reviewed=await runner.executeEffect(f.effect('review'));
  assert.equal(reviewed.state,'unknown',JSON.stringify(reviewed));assert.equal(reviewed.code,'reconciliation_required');
  assert.equal(reviewed.reviewInvocation.result.reconciliationRequired,true);
  // The exit status names is the one that works; nothing says "cannot be unlocked".
  assert.equal(reviewed.abandonableReviewResult,true);assert.equal(reviewed.reviewReconciliation.available,false);
  assert.match(reviewed.reason,/^review_process_exited: /);assert.match(reviewed.reason,/abandon_review/);assert.match(reviewed.reason,/已用 0 次/);
  assert.match(reviewed.reason,/启动失败/);assert.doesNotMatch(reviewed.reason,/不能解锁|交维护者/);
  assert.equal(reviewed.reviewInvocation.result.stderrTail,'Error: model fixture is not available');
  // A run already stuck in this state before the fix: same journal, reopened.
  runner=f.reopen();const status=runner.status();
  assert.equal(status.state,'unknown');assert.equal(status.abandonableReviewResult,true);assert.match(status.reason,/^review_process_exited: /);
  assert.equal(runner.abandonEffect({allowed:true,reason:'process exited'}).code,'external_review_reconciliation_required');
  assert.equal(runner.abandonReview({allowed:false,reason:'no'}).code,'review_abandon_authorization_required');
  const resultRecord=f.records().findLast(row=>row.payload.type==='review-invocation-result'),before=f.records().length;
  const abandoned=runner.abandonReview({allowed:true,reason:'reviewer exited at start; CLI now answers'});
  assert.equal(abandoned.state,'pending_review',JSON.stringify(abandoned));assert.equal(abandoned.code,'review_abandoned');
  // The audit record: bound to the original result, with the operator's reason; the call is kept.
  const record=f.records().at(-1).payload;assert.equal(f.records().length,before+1);
  assert.equal(record.type,'review-invocation-abandoned');assert.equal(record.resultDigest,resultRecord.digest);
  assert.equal(record.reason,'reviewer exited at start; CLI now answers');assert.equal(record.invocationId,resultRecord.payload.invocationId);
  const first=abandoned.calls.find(call=>call.invocationId===record.invocationId);
  assert.equal(first.terminal,'abandoned');assert.equal(first.providerThreadId,'actual-review-1');
  assert.equal(runner.abandonReview({allowed:true,reason:'again'}).outcome,'rejected');
  // Redispatch inside the round: a new invocation, never a second use of the old one.
  const second=await runner.executeEffect(f.effect('review',1,'review-retry'));
  assert.equal(second.state,'approved',JSON.stringify(second));assert.equal(f.calls(),2);
  const registered=f.records().filter(row=>row.payload.type==='review-invocation-registered');
  assert.equal(registered.length,2);assert.notEqual(registered[0].payload.binding.invocationId,registered[1].payload.binding.invocationId);
  assert.equal((await runner.executeEffect(f.effect('complete'))).state,'fixture_completed');
  // The whole journal replays, and later tasks on the same code root can start again.
  const init=f.records()[0].payload,history=readRunnerHistory(f.records(),init.config,3);
  assert.equal(history.state.state,'fixture_completed');assert.equal(history.state.calls.filter(call=>call.terminal==='abandoned').length,1);
  f.closeStore();f.guard(nextTask).close();
},sequence(exitedOnStart(code),approve),{policyOnly}));
test('external review that keeps failing on start: two abandonments per round, then no operation is offered and the reason says to hand over',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));
  for(const [index,id] of ['review','review-retry','review-retry-2'].entries()){
    const result=await runner.executeEffect(f.effect('review',1,id));assert.equal(result.state,'unknown',JSON.stringify(result));
    assert.equal(f.calls(),index+1);
    if(index<2){
      assert.equal(result.abandonableReviewResult,true);assert.match(result.reason,new RegExp(`已用 ${index} 次`));
      assert.equal(runner.abandonReview({allowed:true,reason:'exited again'}).state,'pending_review');continue;
    }
    assert.equal(result.abandonableReviewResult,undefined);
    assert.match(result.reason,/^review_abandon_budget_exhausted: /);assert.match(result.reason,/交维护者/);
    assert.match(result.reason,/runId strict-run/);assert.match(result.reason,/invocationId /);assert.doesNotMatch(result.reason,/supersede/);
  }
  runner=f.reopen();const before=JSON.stringify(f.records());
  const refused=runner.abandonReview({allowed:true,reason:'third time'});
  assert.equal(refused.code,'review_abandon_budget_exhausted');assert.match(refused.reason,/交维护者/);assert.doesNotMatch(refused.reason,/supersede|abandon_effect/);
  assert.equal((await runner.executeEffect(f.effect('review',1,'review-retry-3'))).outcome,'rejected');
  assert.equal(f.calls(),3);assert.equal(JSON.stringify(f.records()),before);
  // While it is unresolved the guard still refuses, and says which run blocks and how to settle it.
  assert.throws(()=>f.guard(nextTask),error=>error.code==='external_prior_attempt_unresolved'
    &&/运行 strict-run（任务 T-001）停在 unknown\/reconciliation_required/.test(error.reason)&&/abandon_review/.test(error.reason)
    &&/交维护者/.test(error.reason)&&error.blockingRunId==='strict-run'&&!error.reason.includes(f.specsRoot));
},exitedOnStart('process_failed_on_start')));
const finalMessage=(request,{onEvent})=>{start(request,onEvent);onEvent({event:'item.completed',item_type:'agent_message'});onEvent(closed());return {status:'failed',code:'incomplete_result'};};
// A correctly chained review-invocation-abandoned for the last journaled review result,
// as someone editing the archive by hand would write it.
function forgedAbandonment(rows){
  const result=rows.findLast(row=>row.payload.type==='review-invocation-result');
  const registration=rows.findLast(row=>row.payload.type==='review-invocation-registered');
  const startedRow=rows.findLast(row=>row.payload.type==='review-invocation-started');
  const {version,protocol}=result.payload;
  const body={version:1,seq:rows.at(-1).seq+1,id:`runner.${String(rows.length+1).padStart(6,'0')}`,kind:'result',payload:{version,protocol,type:'review-invocation-abandoned',
    effectId:result.payload.effectId,invocationId:result.payload.invocationId,registeredDigest:registration.digest,
    startedDigest:startedRow?.digest??null,resultDigest:result.digest,reason:'claimed stopped',at:new Date().toISOString()},
    previousDigest:rows.at(-1).digest};
  return {...body,digest:digest(body)};
}
for(const [label,review] of [
  ['a timeout close',(request,{onEvent})=>{start(request,onEvent);onEvent(closed(143,{timed_out:true}));return {status:'failed',code:'unexpected_event'};}],
  ['no observed close',(request,{onEvent})=>{start(request,onEvent);return {status:'failed',code:'unexpected_event'};}],
  ['unproven process-group cleanup',(request,{onEvent})=>{start(request,onEvent);onEvent(closed());return {status:'failed',code:'process_cleanup_unknown'};}],
  ['a received final message',finalMessage],
  ['a tool that ran before the boundary stop',(request,{onEvent})=>{start(request,onEvent);onEvent(closed(null,{signal:'SIGKILL'}));
    return {status:'failed',code:'unexpected_tool_or_content:{"k":"tool_result_not_error","m":"user","b":"tool_result","t":"Bash","e":false}'};}],
])test(`external review ended by ${label} stays unknown: no abandon, no redispatch, and the reason names no operation that would be refused`,()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));
  const reviewed=await runner.executeEffect(f.effect('review'));assert.equal(reviewed.state,'unknown',JSON.stringify(reviewed));
  assert.equal(reviewed.abandonableReviewResult,undefined);assert.match(reviewed.reason,/交维护者/);assert.match(reviewed.reason,/invocationId /);
  assert.doesNotMatch(reviewed.reason,/abandon_review|reconcile_review|核对 CLI 版本后恢复/);
  runner=f.reopen();const before=JSON.stringify(f.records());
  for(const call of ['abandonReview','abandonEffect'])assert.equal(runner[call]({allowed:true,reason:'claimed stopped'}).code,'external_review_reconciliation_required');
  assert.equal((await runner.executeEffect(f.effect('review',1,'review-retry'))).outcome,'rejected');
  assert.equal(f.calls(),1);assert.equal(JSON.stringify(f.records()),before);
  assert.equal(readRunnerHistory(f.records(),f.records()[0].payload.config,3).reviewResultAbandon,null);
  assert.throws(()=>f.guard(nextTask),{code:'external_prior_attempt_unresolved'});
  // A hand-written abandonment of such an end is refused by replay itself.
  const rows=f.records();
  assert.throws(()=>readRunnerHistory([...rows,forgedAbandonment(rows)],rows[0].payload.config,3),{code:'external_review_reconciliation_required'});
},review,{timeoutMs:2000}));
test('external review with a saved receipt is reconciled, never abandoned, even when its process is proven gone',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));
  const reviewed=await runner.executeEffect(f.effect('review'));assert.equal(reviewed.state,'unknown',JSON.stringify(reviewed));
  assert.equal(reviewed.reviewReconciliation.available,true);assert.equal(reviewed.abandonableReviewResult,undefined);
  assert.match(reviewed.reason,/reconcile_review/);
  runner=f.reopen();const before=JSON.stringify(f.records());
  assert.equal(runner.abandonReview({allowed:true,reason:'process exited'}).code,'external_review_reconciliation_required');
  assert.equal(JSON.stringify(f.records()),before);
  // Replay itself refuses an abandonment written after a journaled receipt, although the
  // same end without a receipt would be abandonable (review 2026-12-14: was unguarded).
  const rows=f.records();assert.equal(rows.at(-1).payload.type,'review-invocation-receipt');
  assert.equal(readRunnerHistory(rows,rows[0].payload.config,3).reviewResultAbandon,null);
  assert.throws(()=>readRunnerHistory([...rows,forgedAbandonment(rows)],rows[0].payload.config,3),{code:'external_review_reconciliation_required'});
  const withoutReceipt=rows.slice(0,-1);
  assert.equal(readRunnerHistory([...withoutReceipt,forgedAbandonment(withoutReceipt)],rows[0].payload.config,3).state.code,'review_abandoned');
  const reconciled=runner.reconcileReview({invocationId:reviewed.reviewReconciliation.invocationId});
  assert.equal(reconciled.state,'pending_review',JSON.stringify(reconciled));assert.equal(reconciled.code,'review_provider_failed');
},(request,{onEvent,onReconciliation})=>{
  const events=[{event:'thread.started',provider_thread:'actual-review-1'},{event:'turn.started',item_type:null},{event:'turn.failed',item_type:null},closed()];
  events.forEach(onEvent);onReconciliation({events,result:{status:'failed',code:'provider_failed'},cleanup:'owned_process_group_closed'});
  return {status:'failed',code:'provider_failed'};
}));
test('a journaled stderr tail is bound to its result: replay refuses an unredacted, oversized or swapped one',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));
  const rows=f.records(),config=rows[0].payload.config,index=rows.findLastIndex(row=>row.payload.type==='review-invocation-result');
  assert.equal(rows[index].payload.stderrTail,'Error: model fixture is not available');
  // Re-seal the chain so only the tail's own check can refuse the record.
  const withTail=value=>{
    const out=[];
    for(const [at,row] of rows.entries()){
      const {digest:old,...body}=row;
      const next={...body,previousDigest:at===0?body.previousDigest:out[at-1].digest,
        payload:at===index?{...row.payload,stderrTail:value}:row.payload};
      out.push({...next,digest:digest(next)});
    }
    return out;
  };
  // A different tail no longer matches the checkpoint that bound the original result.
  assert.throws(()=>readRunnerHistory(withTail('Error: another readable line'),config,3),{code:'runner_call'});
  assert.equal(readRunnerHistory(rows,config,3).state.state,'unknown');
  for(const bad of ['key '+'sk-ant-'+'api03-'+Array.from({length:16},(_,i)=>'Zx'[i%2]+i%10).join(''),'x'.repeat(601),'two\nlines',''])
    assert.throws(()=>readRunnerHistory(withTail(bad),config,3),{code:'runner_invocation'});
},exitedOnStart('process_failed_on_start')));
test('a review process that fails on start without external models keeps the automatic redispatch (reviewer_process_failed_on_start)',()=>fixture(async f=>{
  const runner=f.make();await runner.executeEffect(f.effect('develop'));
  const failed=await runner.executeEffect(f.effect('review'));
  assert.equal(failed.state,'pending_review',JSON.stringify(failed));assert.equal(failed.code,'review_provider_failed');
  assert.match(failed.reason,/^reviewer_process_failed_on_start: /);assert.match(failed.reason,/模型名|登录|网关|参数/);
  assert.equal(failed.reviewInvocation.result.inspection.failure,'reviewer_process_failed_on_start');
  assert.equal(failed.reviewInvocation.result.stderrTail,'Error: model fixture is not available');
  assert.equal((await runner.executeEffect(f.effect('review',1,'retry'))).state,'approved');assert.equal(f.calls(),2);
},sequence(exitedOnStart('process_failed_on_start'),approve),{strict:false}));

// 在途外部审查：宿主中途退出，存档只到 registered／started、没有结果。2026-12-14 Wue 规格 18 T-006 实例：
// 操作员停掉驾驶员时 Claude 审查刚派出，运行永远停在 unknown。只对 Claude 审查适配器、且进程表里
// 一个 CM 审查进程都没有时放行；放弃后照常 advance 重派一轮新审查，与其他无结论重派共用每轮 2 次。
const approveOnly=(request,{onEvent})=>approve(request,{onEvent});
const scanNone=()=>({status:'none',matches:0});
for(const type of ['review-invocation-registered','review-invocation-started'])
test(`在途 Claude 审查中断（${type}）：进程表证明已退出才放弃，记录带证明，随后重派一轮新审查`,()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix(type);
  assert.equal(runner.status().state,'unknown');assert.equal(runner.abandonEffect({allowed:true,reason:'x'}).code,'external_review_reconciliation_required');
  const before=f.records().length;
  const abandoned=runner.abandonReview({allowed:true,reason:'host stopped mid-review; no reviewer process left'});
  assert.equal(abandoned.state,'pending_review',JSON.stringify(abandoned));assert.equal(abandoned.code,'review_abandoned');
  const record=f.records().at(-1).payload;assert.equal(f.records().length,before+1);
  assert.equal(record.type,'review-invocation-abandoned');assert.equal(Object.hasOwn(record,'resultDigest'),false);
  assert.equal(record.processProof.method,'process_table');assert.equal(record.processProof.matches,0);
  // 审查一轮不省：放弃后不能直接完成，必须重新派一次，新调用编号，结论来自新调用。
  assert.equal((await runner.executeEffect(f.effect('complete',1,'complete-early'))).outcome,'rejected');
  const second=await runner.executeEffect(f.effect('review',1,'review-retry'));
  assert.equal(second.state,'approved',JSON.stringify(second));assert.equal(f.calls(),2);
  const registered=f.records().filter(row=>row.payload.type==='review-invocation-registered');
  assert.equal(registered.length,2);assert.notEqual(registered[0].payload.binding.invocationId,registered[1].payload.binding.invocationId);
  assert.equal((await runner.executeEffect(f.effect('complete'))).state,'fixture_completed');
  const init=f.records()[0].payload;assert.equal(readRunnerHistory(f.records(),init.config,3).state.state,'fixture_completed');
},sequence(noClose,approveOnly),{adapter:'claude-review-adapter',scan:scanNone,timeoutMs:300}));

for(const [label,scan,code] of [['进程表里还有 CM 审查进程',()=>({status:'present',matches:1}),'review_process_alive'],
  ['读不了进程表',()=>({status:'unknown',matches:0}),'review_process_unverified']])
test(`在途 Claude 审查中断但${label}：不放弃、不改存档`,()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix('review-invocation-started');
  const before=JSON.stringify(f.records());
  assert.equal(runner.abandonReview({allowed:true,reason:'claimed stopped'}).code,code);
  assert.equal(JSON.stringify(f.records()),before);assert.throws(f.guard,{code:'external_prior_attempt_unresolved'});
},noClose,{adapter:'claude-review-adapter',scan,timeoutMs:300}));

test('在途审查放弃只限 Claude 审查适配器：Codex 审查即使进程表干净也照旧拒绝',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix('review-invocation-started');
  const before=JSON.stringify(f.records());
  assert.equal(runner.abandonReview({allowed:true,reason:'claimed stopped'}).code,'external_review_reconciliation_required');
  assert.equal(JSON.stringify(f.records()),before);
},noClose,{scan:scanNone,timeoutMs:300}));

test('已有结果记录的 Claude 审查不走在途出口：进程表干净也照旧拒绝',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix('review-invocation-result');
  const before=JSON.stringify(f.records());
  assert.equal(runner.abandonReview({allowed:true,reason:'claimed stopped'}).code,'external_review_reconciliation_required');
  assert.equal(JSON.stringify(f.records()),before);
},noTerminal,{adapter:'claude-review-adapter',scan:scanNone}));

test('回放：严格运行里没有进程证明、或证明不成立的在途放弃记录一律拒绝',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix('review-invocation-started');
  runner.abandonReview({allowed:true,reason:'stopped'});
  const rows=f.records(),init=rows[0].payload;
  assert.equal(readRunnerHistory(rows,init.config,3).state.state,'pending_review');
  const tamper=change=>{const copy=JSON.parse(JSON.stringify(rows)),last=copy.at(-1);change(last.payload);
    const {digest:_,...body}=last;copy[copy.length-1]={...body,digest:digest(body)};return copy;};
  for(const change of [p=>{delete p.processProof;},p=>{p.processProof.matches=1;},p=>{p.processProof.method='claim';},
    p=>{p.processProof.signature=['--print'];}])
    assert.throws(()=>readRunnerHistory(tamper(change),init.config,3),/external_review_reconciliation_required/);
},noClose,{adapter:'claude-review-adapter',scan:scanNone,timeoutMs:300}));

// 独立审查 2026-12-14 补测：下面几条各自守住在途放弃的一处检查，去掉那处检查时对应用例失败。
const countingScan=()=>{const scan=()=>{scan.calls++;return {status:'none',matches:0};};scan.calls=0;return scan;};
// 存档里已有的一条在途放弃记录作模板，按当前存档末尾重新封链，模拟手工改存档。
function forgedInFlightAbandonment(rows,template){
  const registration=rows.findLast(row=>row.payload.type==='review-invocation-registered');
  const startedRow=rows.findLast(row=>row.payload.type==='review-invocation-started');
  const body={version:1,seq:rows.at(-1).seq+1,id:`runner.${String(rows.length+1).padStart(6,'0')}`,kind:'result',
    payload:{...template,effectId:registration.payload.effectId,invocationId:registration.payload.binding.invocationId,
      registeredDigest:registration.digest,startedDigest:startedRow?.digest??null,reason:'claimed stopped'},previousDigest:rows.at(-1).digest};
  return {...body,digest:digest(body)};
}

test('在途放弃占用每轮 2 次无结论重派：两次在途放弃加重派后，第三次在途放弃被拒绝，回放也拒绝手写的第三条',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));
  let template=null;
  for(const [index,id] of ['review','review-retry','review-retry-2'].entries()){
    const dispatched=await runner.executeEffect(f.effect('review',1,id));
    assert.equal(dispatched.state,'unknown',JSON.stringify(dispatched));assert.equal(f.calls(),index+1);
    runner=f.prefix('review-invocation-started',{last:true});
    if(index<2){
      const abandoned=runner.abandonReview({allowed:true,reason:`host stopped mid-review ${index+1}`});
      assert.equal(abandoned.state,'pending_review',JSON.stringify(abandoned));assert.equal(abandoned.code,'review_abandoned');
      template??=f.records().at(-1).payload;continue;
    }
    // 第三次：本轮已用 2 次，运行时拒绝，存档不动。
    const before=JSON.stringify(f.records());
    const refused=runner.abandonReview({allowed:true,reason:'third time'});
    assert.equal(refused.outcome,'rejected');assert.equal(refused.code,'review_abandon_budget_exhausted',JSON.stringify(refused));
    assert.equal(JSON.stringify(f.records()),before);
  }
  const rows=f.records(),config=rows[0].payload.config;
  assert.equal(readRunnerHistory(rows,config,3).state.calls.filter(call=>call.terminal==='abandoned').length,2);
  // 回放自己也按预算拒绝：手写一条第三次在途放弃（证明齐全、紧跟 started）。
  assert.throws(()=>readRunnerHistory([...rows,forgedInFlightAbandonment(rows,template)],config,3),{code:'runner_abandon_budget'});
},sequence(noClose,noClose,noClose),{adapter:'claude-review-adapter',scan:scanNone,timeoutMs:300}));

const positionScan=countingScan();
test('在途放弃要求存档最后一条是本次调用的 registered/started：其后已追加工作流出错记录时拒绝、不查进程表，回放也拒绝',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));
  // 真实可达：审查在途时驾驶员的工作流抛错，宿主在 started 之后追加 control(workflow-error)，随后宿主退出。
  await runner.run(async ctx=>{ctx.executeEffect(f.effect('review'));
    for(let i=0;i<100&&!f.records().some(row=>row.payload.type==='review-invocation-started');i++)await new Promise(r=>setTimeout(r,10));
    throw new Error('driver crashed');});
  const control=f.records().findIndex(row=>row.payload.type==='control');
  assert.equal(f.records()[control].payload.event,'workflow-error');
  assert.equal(f.records()[control-1].payload.type,'review-invocation-started');
  runner=f.prefix('control');
  const history=readRunnerHistory(f.records(),f.records()[0].payload.config,3);
  assert.equal(history.state.code,'reconciliation_required');assert.equal(history.state.reviewInvocation.result,null);
  assert.equal(history.reviewReconciliation,null);
  const before=JSON.stringify(f.records());
  const refused=runner.abandonReview({allowed:true,reason:'claimed stopped'});
  assert.equal(refused.code,'external_review_reconciliation_required',JSON.stringify(refused));
  assert.equal(positionScan.calls,0);assert.equal(JSON.stringify(f.records()),before);
  // 回放侧：把一条证明齐全的在途放弃接在 control 后面，按位置规则拒绝。
  const rows=f.records(),template={version:rows[1].payload.version,protocol:rows[1].payload.protocol,type:'review-invocation-abandoned',
    effectId:null,invocationId:null,registeredDigest:null,startedDigest:null,reason:'x',at:new Date().toISOString(),
    processProof:{version:1,method:'process_table',signature:[...CLAUDE_REVIEW_SIGNATURE],matches:0,checkedAt:new Date().toISOString()}};
  assert.throws(()=>readRunnerHistory([...rows,forgedInFlightAbandonment(rows,template)],rows[0].payload.config,3),
    {code:'external_review_reconciliation_required'});
  // 对照：同一条记录紧跟 started 时回放接受，说明拒绝来自位置规则。
  const atStarted=rows.slice(0,control);
  assert.equal(readRunnerHistory([...atStarted,forgedInFlightAbandonment(atStarted,template)],rows[0].payload.config,3).state.code,'review_abandoned');
},noClose,{adapter:'claude-review-adapter',scan:positionScan,timeoutMs:2000}));

// v2 控制策略的严格运行：advance 自己发出同一个放弃（task-runner.mjs autoAbandonReview），证明要求不变。
const v2Policy={version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'};
const advance=(f,runner)=>createCmAiConversationEntry({specsDir:f.specsRoot,codeProject:f.root,feature:'feature',identity:f.identity,runner})
  .handle({version:1,operation:'advance',requestId:'advance',identity:f.identity});
for(const policyOnly of [false,true])
test(`v2 严格运行（${policyOnly?'执行策略':'外部模型'}）的在途 Claude 审查：advance 自动放弃，记录带合法进程证明，重派后通过，回放一致`,()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix('review-invocation-started');
  assert.match(runner.status().reason,/发送 advance：宿主会核对进程表/);
  const result=await advance(f,runner);
  assert.deepEqual(result.reviewAbandonAuto,{abandoned:true,code:null,reason:null},JSON.stringify(result));
  assert.equal(result.state,'fixture_completed',JSON.stringify(result));assert.equal(f.calls(),2);
  const record=f.records().find(row=>row.payload.type==='review-invocation-abandoned').payload;
  assert.equal(record.reason,AUTO_ABANDON_REASON);assert.equal(record.processProof.method,'process_table');assert.equal(record.processProof.matches,0);
  assert.deepEqual(record.processProof.signature,[...CLAUDE_REVIEW_SIGNATURE]);
  assert.equal(readRunnerHistory(f.records(),f.records()[0].payload.config,3).state.state,'fixture_completed');
  assert.equal(f.reopen().status().state,'fixture_completed');
},sequence(noClose,approveOnly),{adapter:'claude-review-adapter',scan:scanNone,timeoutMs:300,controlPolicy:v2Policy,policyOnly}));

for(const [label,options,code] of [['进程仍在',{scan:()=>({status:'present',matches:1}),controlPolicy:v2Policy},'review_process_alive'],
  ['旧协议',{scan:scanNone},null],['Codex 审查',{scan:scanNone,controlPolicy:v2Policy,adapter:'codex-review-adapter'},null]])
test(`严格运行 ${label}：advance 不自动放弃、不改存档`,()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));runner=f.prefix('review-invocation-started');
  const before=JSON.stringify(f.records()),reason=runner.status().reason,result=await advance(f,runner);
  assert.equal(result.state,'unknown',JSON.stringify(result));assert.equal(result.reviewAbandonAuto?.code??null,code);
  if(code===null)assert.match(reason,/当前没有可执行的恢复操作/);
  assert.equal(f.calls(),1);assert.equal(JSON.stringify(f.records()),before);
},noClose,{adapter:'claude-review-adapter',timeoutMs:300,...options}));

test('v2 严格运行本轮 2 次用满：advance 不自动放弃，原因写明上限',()=>fixture(async f=>{
  let runner=f.make();await runner.executeEffect(f.effect('develop'));await runner.executeEffect(f.effect('review'));
  for(let round=1;round<=2;round++){runner=f.prefix('review-invocation-started',{last:true});
    assert.equal((await advance(f,runner)).reviewAbandonAuto.abandoned,true);assert.equal(f.calls(),round+1);}
  runner=f.prefix('review-invocation-started',{last:true});const before=JSON.stringify(f.records()),result=await advance(f,runner);
  assert.equal(result.state,'unknown');assert.equal(result.reviewAbandonAuto.code,'review_abandon_budget_exhausted');
  assert.match(result.reviewAbandonAuto.reason,/2 次/);
  // 额度用满后没有可执行的操作：status 与结果都交维护者，不指回 advance。
  for(const value of [runner.status(),result]){assert.doesNotMatch(value.reason,/发送 advance/);assert.match(value.reason,/当前没有可执行的恢复操作.*交维护者处理/);}
  assert.doesNotMatch(guidanceText(result),/发送 advance/);assert.equal(f.calls(),3);assert.equal(JSON.stringify(f.records()),before);
},noClose,{adapter:'claude-review-adapter',scan:scanNone,timeoutMs:300,controlPolicy:v2Policy}));
