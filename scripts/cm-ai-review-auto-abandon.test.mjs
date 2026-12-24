// v2 advance 自动作废在途 Claude 审查（task-runner.mjs autoAbandonReview）：宿主在审查途中被杀，
// 存档停在 registered／started，进程表里没有 CM 审查进程时自动作废并重派；其余情形与人工出口照旧。
// 「杀宿主」：审查方被调用的那一刻拷下存档，本次运行结束后放回去，等于宿主死在这一刻。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {openControlRun} from './cm-ai-run.mjs';
import {createCmAiBatch,batchTaskRunId,batchMemberResult} from './cm-ai-batch-run.mjs';
import {gapFixture,gapExecution,definition,identity,records} from './cm-ai-answer-gap-fixture.mjs';
import {readRunnerHistory} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {CLAUDE_REVIEW_SIGNATURE,AUTO_ABANDON_REASON} from '../runtime/js/cm-ai/review-process-scan.mjs';
import {operatorGuidance,guidanceText,reviewAbandonAutoLine} from '../runtime/js/cm-ai/operator-guidance.mjs';
import {isSupportedExecutionPlatform} from '../runtime/js/cm-ai/execution-platform.mjs';

const skip=!isSupportedExecutionPlatform()||process.platform==='win32';
const policy={version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'};

// PATH 里放一个假的 ps：输出由 state 决定，每次调用记一行。
function fakePs(t,root){
  const bin=path.join(root,'fake-bin'),trace=path.join(root,'ps-calls'),table=path.join(root,'ps-table');
  fs.mkdirSync(bin);fs.writeFileSync(trace,'');
  fs.writeFileSync(path.join(bin,'ps'),`#!/bin/sh\necho called >> '${trace}'\n[ -f '${table}' ] || exit 1\ncat '${table}'\n`,{mode:0o755});
  const old=process.env.PATH;process.env.PATH=`${bin}${path.delimiter}${old}`;t.after(()=>{process.env.PATH=old;});
  return {
    none:()=>fs.writeFileSync(table,'    1 /sbin/launchd\n'),
    present:()=>fs.writeFileSync(table,`    1 /sbin/launchd\n  999 claude ${CLAUDE_REVIEW_SIGNATURE.join(' ')}\n`),
    unreadable:()=>fs.rmSync(table,{force:true}),
    calls:()=>fs.readFileSync(trace,'utf8').split('\n').filter(Boolean).length};
}
// died: 'registered'|'started' 时拷下此刻的存档，然后以传输超时结束；否则照常批准。
function execution(f,{provider='claude',controlPolicy=policy,died=null,store=f.store}={}){
  const value=gapExecution(f,{developer:['new\n'],verdicts:['approved']}),reviewer=value.reviewers[0],approve=reviewer.run;
  if(controlPolicy)value.configuration.controlPolicy=controlPolicy;
  value.reviewers=[{...reviewer,provider,adapterId:`${provider}-review-adapter`,run:(request,control)=>{
    f.calls.review=(f.calls.review??0)+1;
    if(died===null)return approve(request,control);
    const copy=()=>{f.dead=fs.readFileSync(store);};
    if(died==='registered')copy();
    control.onEvent({event:'thread.started',provider_thread:`dead-thread-${f.calls.review}`});
    if(died==='started')copy();
    control.onEvent({event:'turn.started',item_type:null});
    control.onEvent({event:'process_closed',exit_code:143,signal:null,timed_out:true});
    return {status:'failed',code:'timeout'};
  }}];
  return value;
}
let serial=0;
async function session(f,mode,options,operations,launch={}){
  const run=await openControlRun(definition(f),mode,execution(f,options),launch),out=[],v2=options.controlPolicy!==null;
  try{for(const [operation,extra={}] of operations)out.push(await (v2?run.controlHost:run.host)
    .handle({version:v2?2:1,requestId:`auto-${++serial}`,operation,identity:identity(1),...extra}));}finally{run.close();}
  return out;
}
const bury=f=>fs.writeFileSync(f.store,f.dead);
// 开发完成、审查途中宿主退出：盘上存档停在 died 那一条。
async function killed(t,options={},died='started'){
  const f=gapFixture(t,'auto-abandon'),ps=fakePs(t,f.root);ps.none();
  const [first]=await session(f,'create',{...options,died},[['start']]);assert.equal(first.state,'awaiting_review',JSON.stringify(first));
  await session(f,'resume',{...options,died},[['decision',{packageDigest:first.packageDigest}]]);
  bury(f);assert.equal(records(f).at(-1).payload.type,`review-invocation-${died}`);
  return {f,ps};
}
const abandonedRows=f=>records(f).filter(row=>row.payload.type==='review-invocation-abandoned');
const replay=f=>{const rows=records(f);return readRunnerHistory(rows,rows[0].payload.config,3);};
const logRows=f=>{const text=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  return text.filter(row=>row.event==='review_abandoned');};

for(const died of ['registered','started'])
test(`v2 Claude 审查途中宿主退出（${died}）：advance 自动作废、重派并走到通过，重开后回放一致`,{skip},async t=>{
  const {f}=await killed(t,{},died);
  const [status,result]=await session(f,'resume',{},[['status'],['advance']]);
  // status 只读：不作废，但指路 advance。
  assert.equal(status.state,'unknown');assert.equal(status.pendingAction,'abandon_review');assert.equal(status.reviewAbandonAuto,undefined);
  assert.match(guidanceText(status),/直接发送 advance/);
  assert.equal(result.state,'fixture_completed',JSON.stringify(result));
  assert.deepEqual(result.reviewAbandonAuto,{abandoned:true,code:null,reason:null});
  assert.match(reviewAbandonAutoLine(result),/已自动作废.*重派/);
  const rows=abandonedRows(f);assert.equal(rows.length,1);
  assert.equal(rows[0].payload.reason,AUTO_ABANDON_REASON);assert.match(AUTO_ABANDON_REASON,/^auto: /);
  assert(Buffer.byteLength(AUTO_ABANDON_REASON)<=500&&!/[\r\n]/.test(AUTO_ABANDON_REASON));
  assert.equal(Object.hasOwn(rows[0].payload,'processProof'),false,'非严格运行带证明会被回放拒读');
  // 被作废的调用没有结论：只有重派的那一次留下审查回执，仍是第 1 轮。
  const history=replay(f);assert.equal(history.state.receipts.length,1);assert.equal(history.state.receipts[0].identity.attempt,1);
  assert.deepEqual(history.state.calls.filter(call=>call.channel==='host-review').map(call=>call.terminal),['abandoned','succeeded']);
  assert.deepEqual(logRows(f).map(row=>[row.reason,row.detail]),[[AUTO_ABANDON_REASON,'宿主自动放弃无结果的独立审查调用']]);
  // 重开：回放读通，不再作废第二次，也不重派。
  const before=records(f),[again]=await session(f,'resume',{},[['status']]);
  assert.equal(again.state,'fixture_completed');assert.deepEqual(records(f),before);assert.equal(again.reviewAbandonAuto,undefined);
});

test('自动作废写出的记录与人工 abandon_review 的字段集合完全一致，只是原因不同',{skip},async t=>{
  const {f}=await killed(t),dead=f.dead;
  await session(f,'resume',{},[['advance']]);const auto=abandonedRows(f)[0];
  fs.writeFileSync(f.store,dead);
  const run=await openControlRun(definition(f),'resume',execution(f),{allowAbandonReview:true});
  try{const manual=await run.host.handle({version:1,requestId:'manual',operation:'abandon_review',identity:identity(1),reason:'operator'});
    assert.equal(manual.outcome,'abandoned',JSON.stringify(manual));}finally{run.close();}
  const manual=abandonedRows(f)[0];
  assert.deepEqual(Object.keys(auto).sort(),Object.keys(manual).sort());assert.deepEqual(Object.keys(auto.payload).sort(),Object.keys(manual.payload).sort());
  const same=({reason,at,...rest})=>rest;assert.deepEqual(same(auto.payload),same(manual.payload));
});

for(const [name,arrange,code,why] of [['进程表里还有审查进程','present','review_process_alive',/还有 1 个带 CM 审查参数的 Claude 进程/],
  ['读不了进程表','unreadable','review_process_unverified',/读不了进程表/]])
test(`${name}：advance 不作废、不改存档，结果和提示写明原因与人工出口；条件恢复后再 advance 就能继续`,{skip},async t=>{
  const {f,ps}=await killed(t);ps[arrange]();
  const before=records(f),reviews=f.calls.review,[result]=await session(f,'resume',{},[['advance']]);
  assert.equal(result.state,'unknown',JSON.stringify(result));assert.equal(result.pendingAction,'abandon_review');
  assert.equal(result.reviewAbandonAuto.abandoned,false);assert.equal(result.reviewAbandonAuto.code,code);assert.match(result.reviewAbandonAuto.reason,why);
  assert.deepEqual(records(f),before);assert.equal(f.calls.review,reviews);assert.equal(reviewAbandonAutoLine(result),null);
  const text=guidanceText(result);assert.match(text,/没有自动作废这次审查，原因：/);assert.match(text,why);assert.match(text,/expectedControl/);
  assert.doesNotMatch(text,/直接发送 advance/);
  ps.none();const [next]=await session(f,'resume',{},[['advance']]);
  assert.equal(next.state,'fixture_completed',JSON.stringify(next));assert.equal(next.reviewAbandonAuto.abandoned,true);
});

test('Codex 审查方：advance 与现状一致，不查进程表、不带新字段、不改存档',{skip},async t=>{
  const {f,ps}=await killed(t,{provider:'codex'}),before=records(f),calls=ps.calls();
  const [result]=await session(f,'resume',{provider:'codex'},[['advance']]);
  assert.equal(result.state,'unknown');assert.equal(result.code,'reconciliation_required');assert.equal(result.pendingAction,'abandon_review');
  assert.equal(result.reviewAbandonAuto,undefined);assert.equal(ps.calls(),calls);assert.deepEqual(records(f),before);
});

test('旧协议运行：advance 与现状一致，仍要 --allow-abandon-review',{skip},async t=>{
  const legacy={controlPolicy:null},{f,ps}=await killed(t,legacy),before=records(f),calls=ps.calls();
  const [result,refused]=await session(f,'resume',legacy,[['advance'],['abandon_review',{reason:'stopped'}]]);
  assert.equal(result.state,'unknown');assert.equal(result.pendingAction,'abandon_review');assert.equal(result.reviewAbandonAuto,undefined);
  assert.match(guidanceText(result),/--allow-abandon-review/);assert.doesNotMatch(guidanceText(result),/直接发送 advance/);
  assert.equal(refused.code,'review_abandon_authorization_required');
  assert.equal(ps.calls(),calls);assert.deepEqual(records(f),before);
  const [abandoned]=await session(f,'resume',legacy,[['abandon_review',{reason:'stopped'}]],{allowAbandonReview:true});
  assert.equal(abandoned.outcome,'abandoned',JSON.stringify(abandoned));
});

test('本轮无结论重派用满 2 次：不自动作废，仍是现有的上限停住；作废从不产生第三个结论',{skip},async t=>{
  const {f}=await killed(t);
  for(let round=1;round<=2;round++){
    const [result]=await session(f,'resume',{died:'started'},[['advance']]);
    assert.equal(result.reviewAbandonAuto.abandoned,true,JSON.stringify(result));assert.equal(f.calls.review,round+1);
    bury(f);assert.equal(abandonedRows(f).length,round);
  }
  const before=records(f),[status,result]=await session(f,'resume',{},[['status'],['advance']]);
  assert.equal(result.state,'unknown');assert.deepEqual([result.code,result.pendingAction],[status.code,status.pendingAction]);
  assert.equal(result.reviewAbandonAuto.abandoned,false);assert.equal(result.reviewAbandonAuto.code,'review_abandon_budget_exhausted');
  assert.match(result.reviewAbandonAuto.reason,/2 次/);assert.match(guidanceText(result),/已用满 2 次/);
  assert.deepEqual(records(f),before);assert.equal(f.calls.review,3);
});

test('结果已进存档、检查点没写：保持人工，advance 不作废',{skip},async t=>{
  const {f,ps}=await killed(t),calls=ps.calls();
  // 同一次审查的完整存档里取到 review-invocation-result 那一条为止。
  const store=f.store,options={died:'started'};
  await session(f,'resume',options,[['advance']]);
  const full=JSON.parse(fs.readFileSync(store,'utf8')),index=full.records.findLastIndex(row=>row.payload.type==='review-invocation-result');
  assert(index>0);const {revision,...body}=full;body.records=body.records.slice(0,index+1);
  const {digest}=await import('../runtime/js/cm-ai/effect-contract.mjs');
  fs.writeFileSync(store,JSON.stringify({...body,revision:digest(body)})+'\n');
  const before=records(f),scans=ps.calls(),[result]=await session(f,'resume',{},[['advance']]);
  assert(scans>calls);assert.equal(result.state,'unknown',JSON.stringify(result));assert.equal(result.reviewAbandonAuto,undefined);
  assert.equal(ps.calls(),scans);assert.deepEqual(records(f),before);
});

test('v2 批次串行成员经同一入口获得自动作废',{skip},async t=>{
  const f=gapFixture(t,'auto-abandon-batch'),ps=fakePs(t,f.root);ps.none();
  for(const args of [['init','-q','-b','main'],['config','user.name','F'],['config','user.email','f@example.invalid'],['add','-A'],['commit','-qm','base']])
    assert.equal(spawnSync('git',['-C',f.codeProject,...args]).status,0);
  const store=path.join(f.specsDir,'.reviews','.execution',batchTaskRunId('auto-abandon-batch',`${f.feature}/T-002`),'state.json');
  const advance=died=>createCmAiBatch({configuration:{version:1,repositoryId:'answer-gap',batchId:'auto-abandon-batch',specsDir:f.specsDir,codeProject:f.codeProject,
    controlPolicy:policy,tasks:[{feature:f.feature,taskId:'T-002',scope:['a.mjs'],requirements:['requirements.md']}]},
  executionFor:async()=>execution(f,{died,store}),logHome:path.join(f.root,'logs')}).handle({version:2,operation:'advance',requestId:`batch-${++serial}`});
  await advance('started');fs.writeFileSync(store,f.dead);
  ps.present();const held=await advance(null);
  assert.equal(held.state,'unknown',JSON.stringify(held));assert.equal(held.reviewAbandonAuto.code,'review_process_alive');
  ps.none();const result=await advance(null);
  assert.equal(result.reviewAbandonAuto?.abandoned,true,JSON.stringify(result));assert.equal(result.state,'fixture_completed');
  const rows=JSON.parse(fs.readFileSync(store,'utf8')).records.filter(row=>row.payload.type==='review-invocation-abandoned');
  assert.deepEqual(rows.map(row=>row.payload.reason),[AUTO_ABANDON_REASON]);
});

test('恢复提示：v2 指路 advance，失败时写原因；旧协议文字不变；每条都在可显示长度内',()=>{
  const base={workflow:'cm-ai',identity:identity(1),state:'unknown',code:'reconciliation_required',outcome:'reported'};
  const refused={reviewAbandonAuto:{abandoned:false,code:'review_process_alive',reason:'进程表里还有 1 个进程。'}};
  for(const surface of ['single','batch'])for(const action of ['abandon_review','reconcile'])for(const extra of [{},refused]){
    const input={...base,pendingAction:action,...extra},value={...input,guidance:operatorGuidance(input,{protocol:'v2'})};
    const text=guidanceText(surface==='batch'?batchMemberResult(value,{protocol:'v2',taskKey:'1.work/T-002'}):value);
    assert(text!==null,`${surface}/${action}`);
    assert.equal(/进程表里还有 1 个进程/.test(text),extra===refused,text);
    assert.equal(/发送 advance：宿主核对进程表/.test(text),action==='abandon_review'&&extra!==refused,text);
  }
  assert.doesNotMatch(guidanceText({...base,pendingAction:'abandon_review',guidance:operatorGuidance({...base,pendingAction:'abandon_review'})}),/自动作废/);
});
