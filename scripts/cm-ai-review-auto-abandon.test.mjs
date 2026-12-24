// v2 advance 自动作废在途 Claude 审查（task-runner.mjs autoAbandonReview）：宿主在审查途中被杀，
// 存档停在 registered／started，进程表里没有 CM 审查进程时自动作废并重派；其余情形与人工出口照旧。
// 「杀宿主」：审查方被调用的那一刻拷下存档，本次运行结束后放回去，等于宿主死在这一刻。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {PassThrough} from 'node:stream';
import {serveCmAiHost} from '../runtime/js/cm-ai/host-session.mjs';
import {openControlRun} from './cm-ai-run.mjs';
import {createCmAiBatch,batchTaskRunId,batchMemberResult} from './cm-ai-batch-run.mjs';
import {gapFixture,gapExecution,definition,identity,records} from './cm-ai-answer-gap-fixture.mjs';
import {readRunnerHistory} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {CLAUDE_REVIEW_SIGNATURE,AUTO_ABANDON_REASON,REVIEW_EXIT_WAIT} from '../runtime/js/cm-ai/review-process-scan.mjs';
import {operatorGuidance,guidanceText,reviewAbandonAutoLine} from '../runtime/js/cm-ai/operator-guidance.mjs';
import {cmAiNextStep} from '../runtime/js/cm-ai/drive-next-step.mjs';
import {createHostQaDecisionProvider} from '../runtime/js/cm-ai/host-qa-policy.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';
import {learning} from './cm-ai-answer-gap-fixture.mjs';
import {isSupportedExecutionPlatform} from '../runtime/js/cm-ai/execution-platform.mjs';

const skip=!isSupportedExecutionPlatform()||process.platform==='win32';
// 本文件默认不等旧审查退出（真实上限 5 分钟）；要测等待的用例自己调。
const realWait={...REVIEW_EXIT_WAIT};REVIEW_EXIT_WAIT.limitMs=0;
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
// 驾驶员对这个结果给会话的「下一步」；unknown 状态的驾驶员退出码是 1。
const next=(result,operation,surface='single')=>cmAiNextStep({result},{surface,operation,exitCode:result.state==='unknown'?1:0,v2Conversation:true,mode:'resume'});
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
  assert.match(guidanceText(status),/发送 advance，不用问用户/);assert.doesNotMatch(guidanceText(status),/需要用户/);
  assert.equal(status.guidance.recoveryOperation,'advance');
  assert.match(next(status,'status'),/继续｜.*直接运行 advance/);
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
  assert.doesNotMatch(text,/不用问用户/);assert.doesNotMatch(result.reviewAbandonAuto.reason,/重试 abandon_review/);
  if(arrange==='present')assert.match(result.reviewAbandonAuto.reason,/重试 advance/);
  assert.match(next(result,'advance'),/需要你｜/);
  ps.none();const [again]=await session(f,'resume',{},[['advance']]);
  assert.equal(again.state,'fixture_completed',JSON.stringify(again));assert.equal(again.reviewAbandonAuto.abandoned,true);
});

// 等待旧审查退出：每次轮询都重做整套核对。
const waiting=(t,limitMs)=>{Object.assign(REVIEW_EXIT_WAIT,{limitMs,pollMs:20});t.after(()=>Object.assign(REVIEW_EXIT_WAIT,{...realWait,limitMs:0}));};
const heard=async run=>{const write=process.stderr.write,lines=[];process.stderr.write=(text,...rest)=>{lines.push(String(text));return write.call(process.stderr,text,...rest);};
  try{return {value:await run(),text:lines.join('')};}finally{process.stderr.write=write;}};
const polled=async(ps,count)=>{for(let n=0;n<2000&&ps.calls()<count;n++)await new Promise(resolve=>setTimeout(resolve,5));assert(ps.calls()>=count,'没有等到轮询');};
test('等待期间驾驶员断开：立刻停止等待，旧审查退出后也不作废、不派新审查',{skip},async t=>{
  const {f,ps}=await killed(t);ps.present();waiting(t,60000);
  const before=records(f),reviews=f.calls.review,run=await openControlRun(definition(f),'resume',execution(f)),input=new PassThrough(),output=new PassThrough();output.resume();
  try{
    const served=serveCmAiHost({host:run.controlHost,input,output,errorOutput:new PassThrough().resume(),heartbeat:false});
    input.write(JSON.stringify({version:2,requestId:'gone-1',operation:'advance',identity:identity(1)})+'\n');
    await polled(ps,2);input.end();await new Promise(resolve=>setTimeout(resolve,10));ps.none();await served;
  }finally{run.close();}
  assert.equal(f.calls.review,reviews);assert.equal(abandonedRows(f).length,0);assert.deepEqual(records(f),before);
});
test('旧审查进程还活着：advance 自己等它退出，再作废并重派，不用人重试',{skip},async t=>{
  assert.deepEqual(realWait,{limitMs:300000,pollMs:3000});
  const {f,ps}=await killed(t);ps.present();waiting(t,60000);
  const gone=setInterval(()=>{if(ps.calls()>=4)ps.none();},5);t.after(()=>clearInterval(gone));
  const {value:[result],text}=await heard(()=>session(f,'resume',{},[['advance']]));
  assert.equal(result.state,'fixture_completed',JSON.stringify(result));assert.equal(result.reviewAbandonAuto.abandoned,true);
  assert(ps.calls()>=4);assert.equal(abandonedRows(f).length,1);assert.equal(text.match(/上次的审查进程还没退出/g).length,1);
});
test('急停：等待途中打开就停在急停上，本来就开着则不作废；解除后照常自动作废并重派',{skip},async t=>{
  const {f,ps}=await killed(t),home=path.join(f.root,'cm-home'),flag=path.join(home,'STOP.flag'),old=process.env.CM_WORKFLOW_HOME;
  fs.mkdirSync(home);process.env.CM_WORKFLOW_HOME=home;
  t.after(()=>{if(old===undefined)delete process.env.CM_WORKFLOW_HOME;else process.env.CM_WORKFLOW_HOME=old;});
  ps.present();waiting(t,60000);const before=records(f),reviews=f.calls.review;
  const seen=setInterval(()=>{if(ps.calls()>=3)fs.writeFileSync(flag,'');},5);t.after(()=>clearInterval(seen));
  const [during]=await session(f,'resume',{},[['advance']]);clearInterval(seen);
  assert.equal(during.code,'stop_flag',JSON.stringify(during));assert.match(next(during,'advance'),/急停开关开着/);
  ps.none();const [already]=await session(f,'resume',{},[['advance']]);
  assert.equal(already.code,'stop_flag');assert.deepEqual(records(f),before);assert.equal(f.calls.review,reviews);
  fs.rmSync(flag);const [result]=await session(f,'resume',{},[['advance']]);
  assert.equal(result.state,'fixture_completed',JSON.stringify(result));assert.equal(abandonedRows(f).length,1);
});
test('旧审查进程一直不退出：等满上限后停下，不作废、不改存档，写明等过多久',{skip},async t=>{
  const {f,ps}=await killed(t);ps.present();waiting(t,150);
  const before=records(f),[result]=await session(f,'resume',{},[['advance']]);
  assert.equal(result.state,'unknown',JSON.stringify(result));assert.equal(result.reviewAbandonAuto.code,'review_process_alive');
  assert.match(result.reviewAbandonAuto.reason,/^已自动等了 \d+ 分钟。进程表里还有 1 个.*重试 advance。$/);
  assert.match(guidanceText(result),/已自动等了/);assert(ps.calls()>2);assert.deepEqual(records(f),before);
});
test('等待期间取消或代码变了：都不作废、不派新审查',{skip},async t=>{
  for(const change of ['cancel','code']){
    const {f,ps}=await killed(t);ps.present();waiting(t,60000);
    const before=records(f),reviews=f.calls.review,run=await openControlRun(definition(f),'resume',execution(f));
    try{
      const send=operation=>run.controlHost.handle({version:2,requestId:`wait-${++serial}`,operation,identity:identity(1)});
      const pending=send('advance');await polled(ps,2);
      if(change==='cancel')await send('cancel');
      else{fs.writeFileSync(path.join(f.codeProject,'a.mjs'),'edited while waiting\n');}
      ps.none();const result=await pending;
      if(change==='cancel'){assert.equal(result.code,'cancelled',JSON.stringify(result));assert.match(next(result,'advance'),/需要你｜/);}
      else assert.equal(result.reviewAbandonAuto?.code,'package_mismatch',JSON.stringify(result));
    }finally{run.close();}
    assert.equal(abandonedRows(f).length,0,change);assert.equal(f.calls.review,reviews);assert.deepEqual(records(f),before);
  }
});
test('本轮重派已用满：旧进程还在也不白等',{skip},async t=>{
  const {f,ps}=await killed(t);
  for(let round=0;round<2;round++){await session(f,'resume',{died:'started'},[['advance']]);bury(f);}
  assert.equal(abandonedRows(f).length,2);ps.present();waiting(t,60000);const calls=ps.calls();
  const {value:[result],text}=await heard(()=>session(f,'resume',{},[['advance']]));
  assert.equal(result.reviewAbandonAuto?.abandoned,false,JSON.stringify(result));assert(ps.calls()-calls<=2);assert.doesNotMatch(text,/最多等/);
});

test('Codex 审查方：advance 与现状一致，不查进程表、不带新字段、不改存档',{skip},async t=>{
  const {f,ps}=await killed(t,{provider:'codex'}),before=records(f),calls=ps.calls();
  const [status,result]=await session(f,'resume',{provider:'codex'},[['status'],['advance']]);
  assert.match(next(status,'status'),/需要你｜/);assert.doesNotMatch(guidanceText(status),/不用问用户/);assert.match(next(result,'advance'),/需要你｜/);
  assert.equal(result.state,'unknown');assert.equal(result.code,'reconciliation_required');assert.equal(result.pendingAction,'abandon_review');
  assert.equal(result.reviewAbandonAuto,undefined);assert.equal(ps.calls(),calls);assert.deepEqual(records(f),before);
});

test('旧协议运行：advance 与现状一致，仍要 --allow-abandon-review',{skip},async t=>{
  const legacy={controlPolicy:null},{f,ps}=await killed(t,legacy),before=records(f),calls=ps.calls();
  const [status,result,refused]=await session(f,'resume',legacy,[['status'],['advance'],['abandon_review',{reason:'stopped'}]]);
  assert.equal(result.state,'unknown');assert.equal(result.pendingAction,'abandon_review');assert.equal(result.reviewAbandonAuto,undefined);
  assert.match(guidanceText(result),/--allow-abandon-review/);assert.doesNotMatch(guidanceText(result),/不用问用户/);
  assert.match(next(status,'status'),/需要你｜/);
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
  assert.match(next(status,'status'),/需要你｜/);assert.doesNotMatch(guidanceText(status),/不用问用户/);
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
  assert.equal(held.state,'unknown',JSON.stringify(held));assert.match(next(held,'advance','batch'),/需要你｜/);assert.match(guidanceText(held),/没有自动作废/);
assert.equal(held.reviewAbandonAuto.code,'review_process_alive');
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
    assert.doesNotMatch(text,/不用问用户/);
    const ready={...input,reviewAutoAbandonable:true},shown={...ready,guidance:operatorGuidance(ready,{protocol:'v2'})};
    const hint=guidanceText(surface==='batch'?batchMemberResult(shown,{protocol:'v2',taskKey:'1.work/T-002'}):shown);
    assert.equal(/不用问用户/.test(hint),extra!==refused,hint);
  }
  assert.doesNotMatch(guidanceText({...base,pendingAction:'abandon_review',guidance:operatorGuidance({...base,pendingAction:'abandon_review'})}),/自动作废/);
});

// 中断后代码或规格变了：重派前本来就会做的同一套核对先做，不过就不作废、不占额度。
for(const [name,change,restore,code,why] of [
  ['代码',f=>fs.writeFileSync(path.join(f.codeProject,'a.mjs'),'edited after the crash\n'),f=>fs.writeFileSync(path.join(f.codeProject,'a.mjs'),'new\n'),'package_mismatch',/代码.*a\.mjs/],
  ['规格',f=>fs.writeFileSync(path.join(f.specsDir,f.feature,'design.md'),'# Changed\n'),f=>fs.writeFileSync(path.join(f.specsDir,f.feature,'design.md'),'# Fixture\n'),'spec_drift',/规格/]])
test(`中断后${name}变了：advance 不作废、不占重派额度，写明原因；还原后再 advance 就能继续`,{skip},async t=>{
  const {f}=await killed(t);change(f);
  const before=records(f),reviews=f.calls.review,[result]=await session(f,'resume',{},[['advance']]);
  assert.equal(result.state,'unknown',JSON.stringify(result));
  assert.deepEqual([result.reviewAbandonAuto?.abandoned,result.reviewAbandonAuto?.code],[false,code]);assert.match(result.reviewAbandonAuto.reason,why);
  assert.deepEqual(records(f),before);assert.equal(f.calls.review,reviews);
  assert.match(guidanceText(result),why);assert.match(guidanceText(result),/expectedControl/);assert.match(next(result,'advance'),/需要你｜/);
  restore(f);const [again]=await session(f,'resume',{},[['advance']]);
  assert.equal(again.state,'fixture_completed',JSON.stringify(again));assert.equal(abandonedRows(f).length,1);
});

// 任务 1 途中宿主退出，advance 作废并完成它，接着推进到下一个任务：结果仍要让人看到这次自动作废。
for(const [name,solo] of [['两个串行任务',false],['单独一组的并行成员',true]])
test(`v2 批次${name}：任务 1 自动作废后继续到下一个任务，最终结果仍带出并打印`,{skip},async t=>{
  const f=gapFixture(t,'auto-abandon-handoff'),ps=fakePs(t,f.root);ps.none();
  const ids=['T-002','T-003'],keys=ids.map(id=>`${f.feature}/${id}`),batchId='auto-abandon-handoff',logHome=path.join(f.root,'logs');
  fs.writeFileSync(path.join(f.specsDir,f.feature,'tasks.md'),'- [ ] T-002: first\n  - 范围: `a.mjs`\n- [ ] T-003: second\n  - 范围: `b.mjs`\n\n- T-003 依赖 T-002\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[f.feature],specFiles:buildManifest(f.specsDir)}));
  for(const args of [['init','-q','-b','main'],['config','user.name','F'],['config','user.email','f@example.invalid'],['add','-A'],['commit','-qm','base']])
    assert.equal(spawnSync('git',['-C',f.codeProject,...args]).status,0);
  const store=path.join(f.specsDir,'.reviews','.execution',batchTaskRunId(batchId,keys[0]),'state.json');
  const send=(operation,died=null)=>createCmAiBatch({configuration:{version:1,repositoryId:'answer-gap',batchId,specsDir:f.specsDir,codeProject:f.codeProject,
    controlPolicy:policy,...(solo?{parallel:[[keys[0]]]}:{}),tasks:ids.map((taskId,index)=>({feature:f.feature,taskId,scope:[index?'b.mjs':'a.mjs'],requirements:['requirements.md']}))},
  executionFor:async definition=>({...execution(f,{died,store}),applicableAgentFiles:[],qaLogHome:logHome,
    // 任务 2 的开发失败，批次停在它身上：返回的结果属于任务 2。
    developer:{provider:'codex',requestedModel:'current-session',contextId:'developer',run:createCodexDeveloperRun({requestedModel:'current-session',worker:async()=>{
      if(definition.identity.taskId==='T-003')return {status:'succeeded',value:{outcome:'blocked'}};
      fs.writeFileSync(path.join(definition.codeProject,'a.mjs'),'new\n');return {status:'succeeded',value:learning};}})},
    check:async()=>[{id:'fixture',command:['fixture'],outcome:'passed',exitCode:0,evidence:'fixture'}],
    qaDecisionProvider:createHostQaDecisionProvider({timeoutMs:1000,assess:async()=>({confirmed:true})})}),logHome})
    .handle({version:2,operation,requestId:`handoff-${++serial}`});
  await send('advance','started');fs.writeFileSync(store,f.dead);
  if(!solo)assert.match(next(await send('status'),'status','batch'),/继续｜.*advance/);
  ps.present();const held=await send('advance');
  assert.equal(held.reviewAbandonAuto?.code,'review_process_alive',JSON.stringify(held));assert.equal(held.reviewAbandonAutoTasks,undefined);
  assert.match(held.guidance.nextStep,/没有自动作废这次审查，原因：进程表里还有.*abandon_review/);assert.match(next(held,'advance','batch'),/需要你｜/);
  ps.none();const result=await send('advance');
  assert.equal(result.identity?.taskId,'T-003',JSON.stringify(result));
  assert.deepEqual(result.reviewAbandonAutoTasks,[keys[0]]);
  assert.match(reviewAbandonAutoLine(result),/1\.work\/T-002.*已自动作废/);
  const later=await send('status');assert.equal(later.reviewAbandonAutoTasks,undefined);
});
