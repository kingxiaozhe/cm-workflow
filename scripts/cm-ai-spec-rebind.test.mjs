// #12 a spec change re-approved mid-task: status tells the truth, a change that
// leaves this task's material untouched is explicitly rebound, anything else
// fails closed naming what changed and keeps a working recovery chain.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {openControlRun,inspectRunHistory} from './cm-ai-run.mjs';
import {approveCmAiSpecs,inspectCmAiAdmission} from '../runtime/js/cm-ai/cm-ai-admission.mjs';
import {writeSpecsStatus,readSpecsStatus} from '../runtime/js/specs-status.mjs';
import {approvedTaskGrammar} from '../runtime/js/spec-task-line.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {createHostCheck} from '../runtime/js/cm-ai/host-check.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {readRunnerHistory} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {completionSummary} from '../runtime/js/cm-ai/completion-summary.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'cm-spec-rebind-home-'));
process.env.CM_WORKFLOW_HOME=path.join(home,'user');process.env.CM_WORKFLOW_LOG_HOME=path.join(home,'logs');
after(()=>fs.rmSync(home,{recursive:true,force:true}));
const cli=fileURLToPath(new URL('./cm-ai-host.mjs',import.meta.url));

function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-spec-rebind-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const codeProject=path.join(root,'code'),specsDir=path.join(root,'specs'),feature='1.work';
  fs.mkdirSync(codeProject);fs.mkdirSync(path.join(specsDir,feature),{recursive:true});
  fs.writeFileSync(path.join(codeProject,'a.mjs'),'export const a=1;\n');fs.writeFileSync(path.join(codeProject,'requirements.md'),'fixture\n');
  const file=name=>path.join(specsDir,feature,name);
  fs.writeFileSync(file('requirements.md'),'# Requirements\n- [ ] [AC-001] a exports new\n');
  fs.writeFileSync(file('design.md'),'# Design\nsimple\n');
  fs.writeFileSync(file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b\n\n- T-002 依赖 T-001\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir)}));
  const identity=(runId='rebind-run-0001')=>({repositoryId:'rebind-fixture',runId,taskId:'T-001',attempt:1});
  const definition=(runId)=>({version:1,specsDir,codeProject,feature,identity:identity(runId),scope:['a.mjs'],requirements:['requirements.md']});
  return {root,codeProject,specsDir,feature,file,identity,definition};
}
// The cm-prd --change publication (awaiting_review) followed by the real CLI approve gate.
function reapprove(f){
  const prior=readSpecsStatus(f.specsDir).value,specFiles=buildManifest(f.specsDir);
  writeSpecsStatus(f.specsDir,{status:'awaiting_review',summaryDigest:'a'.repeat(64),at:new Date().toISOString(),
    features:prior.features,specFiles,testCases:[],approval:null});
  const approved=approveCmAiSpecs({specsDir:f.specsDir,codeProject:f.codeProject,approvalResponse:'开始'});
  assert.equal(approved.approveRefused,undefined);
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).state,'ready');
}
function executionFor(f,{decision=null,onReview=()=>{},onDevelop=()=>{}}={}){
  const reviewer={id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',
    allowed:true,available:true,contexts:['review-one','review-two'],run:(request,{onEvent})=>{
      onReview();
      onEvent({event:'thread.started',provider_thread:`thread-${request.identity.runId}`});
      onEvent({event:'turn.started',item_type:null});onEvent({event:'item.completed',item_type:'agent_message'});
      onEvent({event:'turn.completed',item_type:null});onEvent({event:'process_closed',exit_code:0,signal:null,timed_out:false});
      return {status:'succeeded',value:{verdict:'approved',packageDigest:request.payload.reviewPackage.packageDigest,
        examinedPaths:reviewPaths(request.payload.reviewPackage),findings:[],summary:'Synthetic review'}};
    }};
  return {configuration:{kind:'synthetic-host-v1'},timeoutMs:2000,excludedContexts:['control'],
    verificationGate:async request=>({satisfied:true,...(request.acceptanceContract?{items:request.acceptanceContract.obligations.map(item=>
      ({...item,satisfied:true,evidence:'Synthetic fixture checks and independent review cover this approved obligation'}))}:{})}),
    developer:{provider:'codex',requestedModel:'fixture',contextId:'developer',run:createCodexDeveloperRun({
      requestedModel:'fixture',worker:async()=>{fs.writeFileSync(path.join(f.codeProject,'a.mjs'),'export const a=2;\n');onDevelop();
        return {status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
          retrospective:{status:'no_new_lesson',candidates:[],reason:null}}};}})},
    reviewers:[reviewer],reviewInvocation:{developerThreadId:'author-thread',excludedThreadIds:['control']},check:createHostCheck({cwd:f.codeProject,
      commands:[{id:'syntax',command:[process.execPath,'--check','a.mjs']}]})};
}
async function withRun(f,mode,options,run,runId){
  const opened=await openControlRun(f.definition(runId),mode,executionFor(f,options),options);
  try{return await run(opened.host,f.identity(runId));}finally{opened.close();}
}
const ask=(host,identity,operation,extra={})=>host.handle({version:1,operation,requestId:operation,identity,...extra});
async function awaitingReview(f){
  return withRun(f,'create',{},async(host,identity)=>{
    const result=await ask(host,identity,'start');
    assert.equal(result.state,'awaiting_review',JSON.stringify(result));assert.equal(result.code,null);
    return result.packageDigest;
  });
}
const stateFile=(f,runId='rebind-run-0001')=>path.join(f.specsDir,'.reviews','.execution',runId,'state.json');

test('another task changed and re-approved: status names spec_drift and the rebind; the rebind keeps the delivery',async t=>{
  const f=fixture(t),packageDigest=await awaitingReview(f);
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b（导出 3）\n\n- T-002 依赖 T-001\n');
  reapprove(f);
  await withRun(f,'resume',{decision:{status:'approved'}},async(host,identity)=>{
    const status=await ask(host,identity,'status');
    assert.equal(status.state,'awaiting_review');assert.equal(status.code,'spec_drift');
    assert.equal(status.pendingAction,'spec_rebind');
    assert.match(status.reason,/1\.work\/tasks\.md/);assert.match(status.reason,/--rebind-spec-material/);
    const beforeAction=fs.readFileSync(stateFile(f));
    const decision=await ask(host,identity,'advance');
    assert.deepEqual(fs.readFileSync(stateFile(f)),beforeAction,'spec drift dispatch refusal keeps exact journal bytes');
    assert.equal(decision.outcome,'reported');assert.equal(decision.code,'spec_drift');
    assert.equal(decision.pendingAction,'spec_rebind');
  });
  const before=JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records.length;
  await withRun(f,'resume',{decision:{status:'approved'},specRebindReason:'T-002 描述调整，不涉及 T-001'},async(host,identity)=>{
    const status=await ask(host,identity,'status');
    assert.equal(status.code,null);assert.equal(status.pendingAction,'decision');assert.equal(status.packageDigest,packageDigest);
    const done=await ask(host,identity,'advance');
    assert.equal(done.state,'fixture_completed',JSON.stringify(done));
  });
  const records=JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records;
  const rebound=records.filter(row=>row.payload.type==='specification-rebound');
  assert.equal(rebound.length,1);assert.equal(records.indexOf(rebound[0]),before);
  assert.deepEqual(rebound[0].payload.record.files,['1.work/tasks.md']);
  assert.equal(rebound[0].payload.record.reason,'T-002 描述调整，不涉及 T-001');
  assert.equal(readRunnerHistory(records,records[0].payload.config,3).state.state,'fixture_completed');
  assert.match(fs.readFileSync(f.file('tasks.md'),'utf8'),/\[x\] T-001/);
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).nextTask.id,'T-002');
  // Idempotent relaunch with the same flag writes nothing new.
  await withRun(f,'resume',{specRebindReason:'again'},async()=>{});
  assert.equal(JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records.length,records.length);
});

// Codex review (qa:"external" change, r6): the runner accepts its baseline as well as its last
// explicit rebind. A task completed after the spec went back to the original approval must not be
// shown as spec_drift by the completion receipt while the runner (and the closeout gate) accept it.
test('completed after a rebind and a return to the original approval: the receipt agrees with the runner',async t=>{
  const f=fixture(t);await awaitingReview(f);
  const original=fs.readFileSync(f.file('tasks.md'),'utf8');
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b（导出 3）\n\n- T-002 依赖 T-001\n');
  reapprove(f);
  await withRun(f,'resume',{specRebindReason:'T-002 描述调整，不涉及 T-001'},async(host,identity)=>{
    assert.equal((await ask(host,identity,'status')).code,null);
  });
  fs.writeFileSync(f.file('tasks.md'),original);reapprove(f);
  const done=await withRun(f,'resume',{decision:{status:'approved'}},async(host,identity)=>{
    const status=await ask(host,identity,'status');assert.equal(status.code,null,JSON.stringify(status));
    return ask(host,identity,'advance');
  });
  assert.equal(done.state,'fixture_completed',JSON.stringify(done));
  const records=JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records;
  assert.equal(records.filter(row=>row.payload.type==='specification-rebound').length,1);
  const summary=completionSummary({specsDir:f.specsDir,feature:f.feature,result:done});
  assert.notEqual(summary.task.reason,'spec_drift',JSON.stringify(summary.task));
  assert.equal(summary.task.status,'completed',JSON.stringify(summary.task));
});

test('a change to what the run saw fails closed, names it, and both recovery exits work end to end',async t=>{
  const f=fixture(t),packageDigest=await awaitingReview(f);
  fs.writeFileSync(f.file('design.md'),'# Design\nsimple, now with a cache\n');
  reapprove(f);
  await withRun(f,'resume',{},async(host,identity)=>{
    const status=await ask(host,identity,'status');
    assert.equal(status.code,'spec_drift');assert.equal(status.pendingAction,'none');
    assert.match(status.reason,/1\.work\/design\.md/);assert.match(status.reason,/设计摘录/);
    assert.match(status.reason,/不能换绑/);assert.match(status.reason,/--supersede-reviewed-evidence/);
  });
  await assert.rejects(withRun(f,'resume',{specRebindReason:'想继续'},async()=>{}),error=>{
    assert.equal(error.code,'spec_rebind_refused');assert.match(error.reason,/设计摘录/);return true;});
  assert.equal(JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records.some(row=>row.payload.type==='specification-rebound'),false);
  // Exit 1: revert the spec and re-approve; the same run continues.
  fs.writeFileSync(f.file('design.md'),'# Design\nsimple\n');reapprove(f);
  await withRun(f,'resume',{},async(host,identity)=>{
    const status=await ask(host,identity,'status');assert.equal(status.code,null);assert.equal(status.pendingAction,'decision');
    assert.equal(status.packageDigest,packageDigest);
  });
  // Exit 2: keep the new design; cancel, restore the run's code, supersede and redo.
  fs.writeFileSync(f.file('design.md'),'# Design\nsimple, now with a cache\n');reapprove(f);
  await withRun(f,'resume',{},async(host,identity)=>{assert.equal((await ask(host,identity,'cancel')).state,'cancelled');});
  fs.writeFileSync(path.join(f.codeProject,'a.mjs'),'export const a=1;\n');
  const redone=await withRun(f,'create',{decision:{status:'approved'},supersedeReason:'设计变更后重做'},
    (host,identity)=>ask(host,identity,'advance'),'rebind-run-0002');
  assert.equal(redone.state,'fixture_completed',JSON.stringify(redone));
});

// dogfood 2026-12-22（#385 审查）：交付前核对拦下后，若出口是改本任务的要求，本运行不能接着 advance。
// 被拦下的提示必须与这里的真实结果一致：重新批准后 status 是 spec_drift／none，换绑被拒。
test('a delivery gate block followed by a change to this task requirement cannot resume the same run',async t=>{
  const f=fixture(t);
  const blockedGate={verificationGate:async()=>({satisfied:false,reason:'verification_precheck_failed: 恢复按钮色值为设计稿写的值'})};
  const open=async(mode,options,run)=>{
    const opened=await openControlRun(f.definition(),mode,{...executionFor(f),...blockedGate},options);
    try{return await run(opened.host,f.identity());}finally{opened.close();}
  };
  await open('create',{},async(host,identity)=>{
    const blocked=await ask(host,identity,'start');
    assert.equal(blocked.state,'blocked',JSON.stringify(blocked));assert.equal(blocked.code,'verification_precheck_failed');
    assert.equal(blocked.pendingAction,'resume');
    assert.match(blocked.guidance.nextStep,/本任务的规格内容一变，本运行不能换绑、也不能直接 advance，届时按 status 给出的 spec_drift 出口处理/);
  });
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a，色值取颜色表 [AC-001]\n- [ ] T-002: 新增 b\n\n- T-002 依赖 T-001\n');
  reapprove(f);
  await open('resume',{},async(host,identity)=>{
    const status=await ask(host,identity,'status');
    assert.equal(status.code,'spec_drift',JSON.stringify(status));assert.equal(status.pendingAction,'none');
    assert.match(status.reason,/不能换绑/);
    const advanced=await ask(host,identity,'advance');
    assert.equal(advanced.code,'spec_drift',JSON.stringify(advanced));assert.notEqual(advanced.state,'awaiting_review');
  });
  await assert.rejects(open('resume',{specRebindReason:'想继续'},async()=>{}),error=>{
    assert.equal(error.code,'spec_rebind_refused');return true;});
});
test('a rebind cannot carry changed content: a later content change still drifts',async t=>{
  const f=fixture(t);await awaitingReview(f);
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b 改\n\n- T-002 依赖 T-001\n');reapprove(f);
  await withRun(f,'resume',{specRebindReason:'只改了 T-002'},async()=>{});
  fs.appendFileSync(f.file('requirements.md'),'- [ ] [AC-002] b exports 3\n');reapprove(f);
  await withRun(f,'resume',{},async(host,identity)=>{
    const status=await ask(host,identity,'status');
    assert.equal(status.code,'spec_drift');assert.equal(status.pendingAction,'none');assert.match(status.reason,/验收标准/);
  });
});

// Whether a verdict survives a spec change during the review itself belongs to
// the review-drift handling (PR #164). Whatever that stops at, status must not
// advertise an action the run would refuse.
test('a spec change during review never leaves status advertising a refused action',async t=>{
  const f=fixture(t);
  await withRun(f,'create',{},async(host,identity)=>assert.equal((await ask(host,identity,'start')).state,'awaiting_review'));
  const changeDuringReview=()=>{
    fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 审查期间改了\n\n- T-002 依赖 T-001\n');reapprove(f);};
  await withRun(f,'resume',{decision:{status:'approved'},onReview:changeDuringReview},async(host,identity)=>{
    await ask(host,identity,'advance');
    const status=await ask(host,identity,'status');
    assert.equal(status.code,'spec_drift');assert(['spec_rebind','none'].includes(status.pendingAction),status.pendingAction);
    assert.equal(typeof status.reason,'string');
    if(status.pendingAction==='none')assert.match(status.reason,/--supersede-reviewed-evidence/);
  });
});

test('host CLI accepts the rebind only on resume with a single-line reason',t=>{
  const f=fixture(t),config=path.join(f.root,'run.json'),review=path.join(f.root,'review.json');
  fs.writeFileSync(config,JSON.stringify(f.definition('rebind-cli-run')));
  fs.writeFileSync(review,JSON.stringify({model:'fixture',preflight:{passed:true,cli_model:'fixture',prompt_transport:'stdin',
    config_fingerprint:configFingerprint({cwd:f.codeProject,model:'fixture'})}}));
  const launch=(mode,extra)=>{
    const result=spawnSync(process.execPath,[cli,'serve','--config',config,'--mode',mode,'--host-context','cli-host',
      '--allow-development','--review-config',review,...extra],{encoding:'utf8',timeout:20000,input:'',
      env:{...process.env,CM_WORKFLOW_HOME:path.join(f.root,'home'),CM_WORKFLOW_LOG_HOME:path.join(f.root,'logs'),NODE_NO_WARNINGS:'1'}});
    return {...result,error:JSON.parse(result.stderr.split('\n').find(line=>line.startsWith('{"error"'))??'null')?.error??null};
  };
  for(const [mode,extra] of [['create',['--rebind-spec-material','--spec-rebind-reason','x']],
    ['resume',['--rebind-spec-material']],['resume',['--spec-rebind-reason','x']]]){
    const result=launch(mode,extra);
    assert.equal(result.status,1);assert.equal(result.error.code,'spec_rebind_unavailable');
    assert.match(result.error.reason,/--rebind-spec-material/);
  }
  assert.equal(launch('create',[]).status,0);
  const nothing=launch('resume',['--rebind-spec-material','--spec-rebind-reason','没有规格变化']);
  assert.equal(nothing.status,0,nothing.stderr);
  const records=JSON.parse(fs.readFileSync(stateFile(f,'rebind-cli-run'),'utf8')).records;
  assert.equal(records.some(row=>row.payload.type==='specification-rebound'),false,'no drift means no record');
});

test('a run rebound before its first delivery develops against the re-approved spec',async t=>{
  const f=fixture(t);
  await withRun(f,'create',{},async(host,identity)=>assert.equal((await ask(host,identity,'status')).state,'ready'));
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b 改\n\n- T-002 依赖 T-001\n');reapprove(f);
  await withRun(f,'resume',{},async(host,identity)=>{
    const status=await ask(host,identity,'status');
    assert.equal(status.state,'ready');assert.equal(status.code,'spec_drift');assert.equal(status.pendingAction,'spec_rebind');
    assert.equal((await ask(host,identity,'advance')).code,'spec_drift');
  });
  await withRun(f,'resume',{specRebindReason:'只改了 T-002'},async(host,identity)=>{
    const result=await ask(host,identity,'start');
    assert.equal(result.state,'awaiting_review',JSON.stringify(result));
  });
});

test('journal replay accepts a rebind only bound to this run material and before completion',async t=>{
  const f=fixture(t);await awaitingReview(f);
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b 改\n\n- T-002 依赖 T-001\n');reapprove(f);
  await withRun(f,'resume',{specRebindReason:'只改了 T-002'},async()=>{});
  const records=JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records,config=records[0].payload.config;
  const index=records.findIndex(row=>row.payload.type==='specification-rebound');
  const reseal=(list,at,payload)=>{
    const out=structuredClone(list.slice(0,at));const body={...list[at],payload,previousDigest:out.at(-1).digest};
    delete body.digest;out.push({...body,digest:digest(body)});return out;
  };
  assert.equal(readRunnerHistory(records,config,3).state.state,'awaiting_review');
  const forged={...records[index].payload,record:{...records[index].payload.record,boundDigest:'0'.repeat(64)}};
  assert.throws(()=>readRunnerHistory(reseal(records,index,forged),config,3),error=>error.code==='spec_rebind_invalid');
  // After completion no effect remains, so a rebind record is not valid history.
  await withRun(f,'resume',{decision:{status:'approved'}},async(host,identity)=>
    assert.equal((await ask(host,identity,'advance')).state,'fixture_completed'));
  const done=JSON.parse(fs.readFileSync(stateFile(f),'utf8')).records;
  const late={...records[index],seq:done.length+1,id:`runner.${String(done.length+1).padStart(6,'0')}`};
  assert.throws(()=>readRunnerHistory(reseal([...done,late],done.length,records[index].payload),config,3),
    error=>error.code==='spec_rebind_invalid');
});

test('a spec change while the developer works stops the run with its real exits',async t=>{
  const f=fixture(t);
  const changeDuringDevelop=()=>{fs.writeFileSync(f.file('design.md'),'# Design\nchanged mid-develop\n');reapprove(f);};
  await withRun(f,'create',{onDevelop:changeDuringDevelop},async(host,identity)=>{
    const result=await ask(host,identity,'advance');
    assert.equal(result.state,'blocked');assert.equal(result.code,'spec_drift');
    const status=await ask(host,identity,'status');
    assert.equal(status.pendingAction,'none');assert.match(status.reason,/--supersede-reviewed-evidence/);
  });
});

// Cross-review blocker: a requirement can span lines, and a task item can carry
// sub-bullets. Neither appears in the one-line material, so the rebind must not
// decide from the material alone.
async function multiLineRun(f){
  fs.writeFileSync(f.file('requirements.md'),'# Requirements\n- [ ] [AC-001] Store user data\n  必须静态加密\n- [ ] [AC-002] b exports 3\n');
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n  - 约束：保留旧接口\n- [ ] T-002: 新增 b\n  - 约束：导出 3\n\n## 验证要求\n- T-002: node --test b\n\n## 依赖关系\n- T-002 依赖 T-001\n');
  reapprove(f);
  return awaitingReview(f);
}
const statusOf=f=>withRun(f,'resume',{},(host,identity)=>ask(host,identity,'status'));
for(const [label,file,from,to,pattern] of [
  ['acceptance continuation line','requirements.md','  必须静态加密','  允许明文存储',/requirements\.md（整份核对/],
  ['requirements prose without an AC marker','requirements.md','# Requirements\n','# Requirements\n所有数据保留 7 天\n',/requirements\.md（整份核对/],
  ['this task sub-bullet','tasks.md','  - 约束：保留旧接口','  - 约束：删除旧接口',/本任务的条目/],
  ['shared tasks.md prose','tasks.md','# tasks\n','# tasks\n全部任务必须补日志\n',/本任务的条目/],
  ['a dependency of this task','tasks.md','- T-002 依赖 T-001\n','- T-002 依赖 T-001\n- T-001 依赖 T-000\n',/本任务的条目/],
  // Re-review blocker: a line naming this task belongs to its scope wherever it sits.
  ['another task sub-item naming this task','tasks.md','  - 约束：导出 3','  - 约束：导出 3\n  - T-001 must encrypt backups',/本任务的条目/],
  ['a new task depending on this one','tasks.md','  - 约束：导出 3','  - 约束：导出 3\n- [ ] T-003: [NEW] 新增 c\n- T-003 依赖 T-001',/本任务的条目/],
])test(`multi-line spec: a change to ${label} is refused, naming it`,async t=>{
  const f=fixture(t);await multiLineRun(f);
  fs.writeFileSync(f.file(file),fs.readFileSync(f.file(file),'utf8').replace(from,to));
  if(label==='a dependency of this task')fs.writeFileSync(f.file('tasks.md'),
    fs.readFileSync(f.file('tasks.md'),'utf8').replace('# tasks\n','# tasks\n- [x] T-000: 前置\n'));
  reapprove(f);
  const status=await statusOf(f);
  assert.equal(status.code,'spec_drift');assert.equal(status.pendingAction,'none',status.reason);
  assert.match(status.reason,pattern);assert.match(status.reason,/不能换绑/);
  await assert.rejects(withRun(f,'resume',{specRebindReason:'试图换绑'},async()=>{}),error=>error.code==='spec_rebind_refused');
});
test('multi-line spec: other tasks items, sub-bullets, verification and new tasks not naming this one stay rebindable',async t=>{
  const f=fixture(t),packageDigest=await multiLineRun(f);
  fs.writeFileSync(f.file('tasks.md'),fs.readFileSync(f.file('tasks.md'),'utf8')
    .replace('- [ ] T-002: 新增 b\n  - 约束：导出 3','- [ ] T-002: 新增 b（改）\n  - 约束：导出 4\n  - 新增子项\n- [ ] T-003: [NEW] 新增 c')
    .replace('- T-002: node --test b','- T-002: node --test b c')
    .replace('- T-002 依赖 T-001\n','- T-002 依赖 T-001\n- T-003 依赖 T-002\n'));
  reapprove(f);
  const status=await statusOf(f);
  assert.equal(status.pendingAction,'spec_rebind',status.reason);assert.match(status.reason,/1\.work\/tasks\.md/);
  await withRun(f,'resume',{decision:{status:'approved'},specRebindReason:'只改了 T-002 并新增 T-003'},async(host,identity)=>{
    const current=await ask(host,identity,'status');
    assert.equal(current.code,null);assert.equal(current.packageDigest,packageDigest);
    assert.equal((await ask(host,identity,'advance')).state,'fixture_completed');
  });
});

test('a run bound before taskScopeDigest keeps verifying but is never rebindable',async t=>{
  const f=fixture(t);
  await withRun(f,'create',{},async(host,identity)=>assert.equal((await ask(host,identity,'status')).state,'ready'));
  // Legacy-shaped journal: before either taskScopeDigest or acceptanceContract existed.
  const file=stateFile(f),state=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(state.records.length,1);
  const init=state.records[0],{baselineDigest,...baseline}=init.payload.baseline;
  assert.match(baseline.specification.taskScopeDigest,/^[a-f0-9]{64}$/);
  const {taskScopeDigest,acceptanceContract,...material}=baseline.specification;
  const legacyBaseline={...baseline,specification:material};
  const {digest:oldDigest,...body}=init;
  const record={...body,payload:{...init.payload,baseline:{...legacyBaseline,baselineDigest:digest(legacyBaseline)}}};
  const records=[{...record,digest:digest(record)}],{revision,...rest}=state,next={...rest,records};
  fs.writeFileSync(file,JSON.stringify({...next,revision:digest(next)})+'\n');
  await withRun(f,'resume',{},async(host,identity)=>{
    const status=await ask(host,identity,'status');assert.equal(status.state,'ready');assert.equal(status.code,null);
  });
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b 改\n\n- T-002 依赖 T-001\n');reapprove(f);
  const status=await statusOf(f);
  assert.equal(status.code,'spec_drift');assert.equal(status.pendingAction,'none');assert.match(status.reason,/旧版本创建/);
  await assert.rejects(withRun(f,'resume',{specRebindReason:'旧运行'},async()=>{}),error=>error.code==='spec_rebind_refused');
});

test('a 0.19 journal without acceptanceContract resumes through review and completion without rewriting its baseline',async t=>{
  const f=fixture(t);
  // The old material allowed a task description beyond the new evidence-item
  // bound. Resume must not construct a new contract just to discard it later.
  fs.writeFileSync(f.file('tasks.md'),fs.readFileSync(f.file('tasks.md'),'utf8')
    .replace('修改 a [AC-001]','必验: 修改 a [AC-001] '+ 'x'.repeat(2100)));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[f.feature],
    specFiles:buildManifest(f.specsDir)}));
  await withRun(f,'create',{},async(host,identity)=>assert.equal((await ask(host,identity,'status')).state,'ready'));
  // A 0.19 run already recorded taskScopeDigest, but had no acceptance contract.
  // Reseal only this synthetic init to model that original, supported shape.
  const file=stateFile(f),state=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(state.records.length,1);
  const init=state.records[0],{baselineDigest,...baseline}=init.payload.baseline;
  const {acceptanceContract,...material}=baseline.specification;
  assert.equal(acceptanceContract.version,1);assert.match(material.taskScopeDigest,/^[a-f0-9]{64}$/);
  assert.ok(material.task.description.length>2100,'legacy task text is beyond the new evidence item bound');
  const legacyBaseline={...baseline,specification:material},{digest:oldDigest,...body}=init;
  const record={...body,payload:{...init.payload,baseline:{...legacyBaseline,baselineDigest:digest(legacyBaseline)}}};
  const legacyInit={...record,digest:digest(record)},{revision,...rest}=state,next={...rest,records:[legacyInit]};
  fs.writeFileSync(file,JSON.stringify({...next,revision:digest(next)})+'\n');
  let developments=0,reviews=0;
  const execution=()=>({...executionFor(f,{onDevelop:()=>developments++,onReview:()=>reviews++}),verificationGate:null});
  let opened=await openControlRun(f.definition(),'resume',execution());
  try{assert.equal((await ask(opened.host,f.identity(),'start')).state,'awaiting_review');}finally{opened.close();}
  opened=await openControlRun(f.definition(),'resume',execution(),{decision:{status:'approved'}});
  try{assert.equal((await ask(opened.host,f.identity(),'advance')).state,'fixture_completed');}finally{opened.close();}
  assert.equal(developments,1);assert.equal(reviews,1);
  const records=JSON.parse(fs.readFileSync(file,'utf8')).records;
  assert.deepEqual(records[0],legacyInit,'the old baseline and its digest remain original');
  assert.equal(readRunnerHistory(records,records[0].payload.config,3).state.state,'fixture_completed');
  assert.match(fs.readFileSync(f.file('tasks.md'),'utf8'),/\[x\] T-001/);
});

test('test cases: another task case may change, this task case may not',async t=>{
  const f=fixture(t);
  const testCase=(id,taskId,title)=>({id,origin:'user',kind:'logic',blocking:true,acIds:['AC-001'],taskIds:[taskId],
    title,preconditions:[],steps:['Run it'],expected:['Works'],cleanup:[]});
  const write=cases=>fs.writeFileSync(f.file('test-cases.json'),JSON.stringify({schemaVersion:'1.0',feature:'work',cases}));
  write([testCase('TC-001','T-001','a exports new'),testCase('TC-002','T-002','b exports 3')]);reapprove(f);
  await awaitingReview(f);
  write([testCase('TC-001','T-001','a exports new'),testCase('TC-002','T-002','b exports 3 and 4')]);reapprove(f);
  assert.equal((await statusOf(f)).pendingAction,'spec_rebind');
  write([testCase('TC-001','T-001','a exports newer'),testCase('TC-002','T-002','b exports 3 and 4')]);reapprove(f);
  const status=await statusOf(f);
  assert.equal(status.pendingAction,'none');assert.match(status.reason,/本任务测试用例/);
});

test('task scope keeps shared fenced text after another task item',async()=>{
  const {taskScopeText}=await import('../runtime/js/cm-ai/specification-material.mjs');
  const before='- [ ] T-001: a\n  - 子项\n- [ ] T-002: b\n  - b 子项\n```\n所有任务都要加密\n```\n## 验证要求\n- T-002: test b\n- T-001: test a\n- T-002 依赖 T-001\n';
  const scope=taskScopeText(before,'T-001');
  assert.match(scope,/子项/);assert.match(scope,/所有任务都要加密/);assert.match(scope,/- T-001: test a/);
  assert.match(scope,/- T-002 依赖 T-001/,'a line naming this task is in scope wherever it sits');
  assert.doesNotMatch(scope,/b 子项|T-002: b|test b/);
  assert.notEqual(taskScopeText(before.replace('所有任务都要加密','所有任务可明文'),'T-001'),scope);
  assert.equal(taskScopeText(before.replace('  - b 子项','  - b 子项改'),'T-001'),scope);
});

test('a line naming this task under another task item changes: refused',async t=>{
  const f=fixture(t);
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-002: 新增 b\n  - T-001 must encrypt backups\n\n## 依赖关系\n- T-002 依赖 T-001\n');
  reapprove(f);await awaitingReview(f);
  fs.writeFileSync(f.file('tasks.md'),fs.readFileSync(f.file('tasks.md'),'utf8').replace('T-001 must encrypt backups','T-001 may store plaintext backups'));
  reapprove(f);
  const status=await statusOf(f);
  assert.equal(status.code,'spec_drift');assert.equal(status.pendingAction,'none');assert.match(status.reason,/本任务的条目/);
});

test('another task test case that names this task changes: refused',async t=>{
  const f=fixture(t);
  const testCase=(id,taskId,title,steps)=>({id,origin:'user',kind:'logic',blocking:true,acIds:['AC-001'],taskIds:[taskId],
    title,preconditions:[],steps,expected:['Works'],cleanup:[]});
  const write=steps=>fs.writeFileSync(f.file('test-cases.json'),JSON.stringify({schemaVersion:'1.0',feature:'work',
    cases:[testCase('TC-001','T-001','a exports new',['Run a']),testCase('TC-002','T-002','b exports 3',steps)]}));
  write(['Run b','Check T-001 backups are encrypted']);reapprove(f);await awaitingReview(f);
  write(['Run b','Check T-001 backups may be plaintext']);reapprove(f);
  const status=await statusOf(f);
  assert.equal(status.pendingAction,'none');assert.match(status.reason,/本任务的条目/);
});

// Re-review major: an approval recorded before the shared grammar keeps its
// original parse. Under the old parser `T-001：` is prose, not a duplicate task.
test('an approval recorded before the shared grammar keeps parsing with the old grammar end to end',async t=>{
  const f=fixture(t);
  const tasks='# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-001：示例写法（旧解析器视为说明）\n- [ ] T-002: 新增 b\n\n- T-002 依赖 T-001\n';
  fs.writeFileSync(f.file('tasks.md'),tasks);
  // Legacy-shaped approval: no taskGrammar field.
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[f.feature],specFiles:buildManifest(f.specsDir)}));
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).nextTask.id,'T-001');
  const done=await withRun(f,'create',{decision:{status:'approved'}},(host,identity)=>ask(host,identity,'advance'));
  assert.equal(done.state,'fixture_completed',JSON.stringify(done));
  const after=fs.readFileSync(f.file('tasks.md'),'utf8');
  assert.equal(after,tasks.replace('- [ ] T-001: 修改 a [AC-001]','- [x] T-001: 修改 a [AC-001]'),'the old mark-done flips only the real task');
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).nextTask.id,'T-002');
  // supersede reads the tick with the same old grammar: one task, already ticked.
  await assert.rejects(withRun(f,'create',{supersedeReason:'重跑'},async()=>{},'rebind-run-legacy-2'),
    error=>error.code==='supersede_unavailable'&&/已将任务标为完成/.test(error.reason));
  // A new approval would bind the shared grammar, under which the same bytes are a
  // duplicate: it is refused, naming the line, instead of stranding the approval.
  const refused=reapproveRaw(f);
  assert.equal(refused.approveRefused,'task_grammar_conflict');
  assert.match(refused.approveReason,/1\.work\/tasks\.md 第 3 行/);assert.match(refused.approveReason,/围栏/);
  assert.equal(readSpecsStatus(f.specsDir).value.taskGrammar,undefined);
  fs.writeFileSync(f.file('tasks.md'),fs.readFileSync(f.file('tasks.md'),'utf8')
    .replace('- [ ] T-001：示例写法（旧解析器视为说明）','```\n- [ ] T-001：示例写法（旧解析器视为说明）\n```'));
  assert.equal(reapproveRaw(f).approveRefused,undefined);
  assert.equal(readSpecsStatus(f.specsDir).value.taskGrammar,2);
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).nextTask.id,'T-002');
});
function reapproveRaw(f){
  const prior=readSpecsStatus(f.specsDir).value,specFiles=buildManifest(f.specsDir);
  writeSpecsStatus(f.specsDir,{status:'awaiting_review',summaryDigest:'a'.repeat(64),at:new Date().toISOString(),
    features:prior.features,specFiles,testCases:[],approval:null});
  return approveCmAiSpecs({specsDir:f.specsDir,codeProject:f.codeProject,approvalResponse:'开始'});
}

test('re-approving another feature is refused while an untouched feature would change meaning',async t=>{
  const f=fixture(t);
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001: 修改 a [AC-001]\n- [ ] T-001：旧示例\n');
  const other=path.join(f.specsDir,'2.other');fs.mkdirSync(other);
  for(const [name,body] of [['requirements.md','# R\n- [ ] [AC-001] other\n'],['design.md','# D\n'],['tasks.md','- [ ] T-001: other\n']])
    fs.writeFileSync(path.join(other,name),body);
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[f.feature,'2.other'],specFiles:buildManifest(f.specsDir)}));
  await awaitingReview(f);
  fs.writeFileSync(path.join(other,'design.md'),'# D\nchanged\n');
  const refused=reapproveRaw(f);
  assert.equal(refused.approveRefused,'task_grammar_conflict');assert.match(refused.approveReason,/1\.work\/tasks\.md 第 3 行/);
  assert.equal(readSpecsStatus(f.specsDir).value.status,'awaiting_review','nothing approved under the new grammar');
});

// Fourth review: a unique full-width example is not a duplicate, but it would
// silently become a pending task when the project moves to the shared grammar.
function legacyTwoFeatures(f,workTasks){
  fs.writeFileSync(f.file('tasks.md'),workTasks);
  const other=path.join(f.specsDir,'2.other');fs.mkdirSync(other);
  for(const [name,body] of [['requirements.md','# R\n- [ ] [AC-001] other\n'],['design.md','# D\n'],['tasks.md','- [ ] T-001: other\n']])
    fs.writeFileSync(path.join(other,name),body);
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[f.feature,'2.other'],specFiles:buildManifest(f.specsDir)}));
  return other;
}
test('moving to the shared grammar is refused when a unique example would become a task',async t=>{
  const f=fixture(t),other=legacyTwoFeatures(f,'# tasks\n- [x] T-001: 已完成\n- [ ] T-099：示例写法\n');
  assert.deepEqual(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).features.map(item=>item.total),[1,1]);
  fs.writeFileSync(path.join(other,'design.md'),'# D\nchanged\n');
  const refused=reapproveRaw(f);
  assert.equal(refused.approveRefused,'task_grammar_conflict');
  assert.match(refused.approveReason,/1\.work\/tasks\.md 在新任务行语法下任务集合会变化：第 3 行 - \[ \] T-099：示例写法/);
  assert.equal(readSpecsStatus(f.specsDir).value.status,'awaiting_review');
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [x] T-001: 已完成\n```\n- [ ] T-099：示例写法\n```\n');
  assert.equal(reapproveRaw(f).approveRefused,undefined);assert.equal(readSpecsStatus(f.specsDir).value.taskGrammar,2);
  // Once on the shared grammar, later approvals need no reconciliation: a real
  // full-width task written afterwards is a task.
  fs.appendFileSync(f.file('tasks.md'),'- [ ] T-002：新任务\n');
  const prior=readSpecsStatus(f.specsDir).value;
  writeSpecsStatus(f.specsDir,{status:'awaiting_review',summaryDigest:'a'.repeat(64),at:new Date().toISOString(),
    features:prior.features,specFiles:buildManifest(f.specsDir),testCases:[],approval:null,taskGrammar:2});
  assert.equal(approveCmAiSpecs({specsDir:f.specsDir,codeProject:f.codeProject,approvalResponse:'开始'}).approveRefused,undefined);
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).nextTask.id,'T-002');
});
test('a first approval with no earlier status binds the shared grammar directly',t=>{
  const f=fixture(t);
  fs.rmSync(path.join(f.specsDir,'.cm-specs-status'));
  fs.writeFileSync(f.file('tasks.md'),'# tasks\n- [ ] T-001：全角冒号任务\n');
  assert.equal(approveCmAiSpecs({specsDir:f.specsDir,codeProject:f.codeProject,approvalResponse:'开始'}).approveRefused,undefined);
  assert.equal(readSpecsStatus(f.specsDir).value.taskGrammar,2);
  assert.equal(inspectCmAiAdmission({specsDir:f.specsDir,codeProject:f.codeProject}).nextTask.id,'T-001');
});

test('an approval binds the grammar its publication carried: 2 stays 2, 3 stays 3',t=>{
  const f=fixture(t);
  for(const grammar of [2,3,2]){
    const prior=readSpecsStatus(f.specsDir).value;
    writeSpecsStatus(f.specsDir,{status:'awaiting_review',summaryDigest:'a'.repeat(64),at:new Date().toISOString(),
      features:prior.features,specFiles:buildManifest(f.specsDir),testCases:[],approval:null,taskGrammar:grammar});
    assert.equal(approveCmAiSpecs({specsDir:f.specsDir,codeProject:f.codeProject,approvalResponse:'开始'}).approveRefused,undefined);
    assert.equal(readSpecsStatus(f.specsDir).value.taskGrammar,grammar);
    assert.equal(approvedTaskGrammar(f.specsDir),grammar);
  }
});

// A batch member stopped on spec_drift names batch exits, never the single-task ones
// (dogfood 2026-12-22: the member repeated "cancel 本运行…--supersede-reviewed-evidence"
// and "--rebind-spec-material", neither of which a batch entry has). The text is chosen
// from the runner's specificationDrift, not parsed out of the single-task reason.
const SINGLE_TASK_ONLY=/--rebind-spec-material|cancel 本运行|本运行可继续|apply 换绑|--accept-superseded-code-drift/;
test('batch member spec drift: the text follows kind, protocol and whether a parallel member stopped',async()=>{
  const {batchMemberResult}=await import('./cm-ai-batch-run.mjs');
  const member=(kind,extra={})=>({state:'blocked',code:'spec_drift',pendingAction:kind==='rebindable'?'spec_rebind':'none',
    reason:'single-task text: cancel 本运行 --rebind-spec-material',
    specificationDrift:kind==='halted'?{kind}:{kind,cause:kind==='unapproved'?'规格未批准':`规格变了（${kind}）。`},...extra});
  for(const kind of ['unapproved','rebindable','changed','halted'])for(const protocol of ['legacy','v2'])for(const parallel of [false,true])
    for(const state of ['blocked','awaiting_review']){
      if(kind==='halted'&&state!=='blocked')continue;
      const output=batchMemberResult(member(kind,{state}),{parallel,protocol}),label=`${kind}/${protocol}/${parallel}/${state}`;
      assert.equal(output.pendingAction,'none',label);assert.doesNotMatch(output.reason,SINGLE_TASK_ONLY,label);
      const redo=/取消本批次.*--supersede-reviewed-evidence.*提交代码.*新的批次 ID/.test(output.reason),revert=/出口：.*还原.*继续本批次/.test(output.reason);
      // Reverting the spec is named whenever it works: always, except for a member that halted mid-effect.
      assert.equal(revert,kind!=='halted',label);
      // The redo outside the batch is a serial member's exit, in both protocols.
      assert.equal(redo,!parallel&&['rebindable','changed','halted'].includes(kind),label);
      if(redo)assert.equal(/卡死任务重开.*--supersede-target FILE.*inspect-history/.test(output.reason),protocol==='v2',label);
      if(redo&&kind==='halted')assert.match(output.reason,/出口：先让规格处于已批准状态（重新批准这次变更，或还原），再取消本批次/,label);
      // A stopped parallel member: the batch reschedules it before its merge and never after.
      const stopped=/尚未进入合并的并行成员，下一次 advance 由批次按原始存档改排为串行第二代重做.*已进入合并的成员不会改排/.test(output.reason);
      assert.equal(stopped,parallel&&state==='blocked',label);
      if(stopped&&kind!=='halted')assert.match(output.reason,/不还原就 advance 时：.*仍停在这里。$/,label);
      if(kind==='unapproved')assert.match(output.reason,/重新批准后的规格与该成员创建时不同的，它仍停在 spec_drift，届时按批次 advance 返回的 reason 处理/,label);
      // A parallel group's status carries no member reason: nothing may send the reader there.
      assert.doesNotMatch(output.reason,/按 status/,label);
      if(parallel&&kind==='halted')assert.match(output.reason,/已进入合并的成员不会改排，批次也没有能让它继续的操作：保留原批次、运行与记录，交维护者处理。$/,label);
      if(parallel&&state!=='blocked'&&kind!=='unapproved')assert.match(output.reason,/并行组成员没有单独重做的出口/,label);
    }
  // Unclassified results keep their reason, but never advertise the rebind.
  const bare=batchMemberResult({state:'blocked',code:'spec_drift',pendingAction:'spec_rebind',reason:'原文'});
  assert.equal(bare.pendingAction,'none');assert.equal(bare.reason,'原文');
  const other={state:'awaiting_review',pendingAction:'none'};assert.equal(batchMemberResult(other,{parallel:true}),other);
  // The control document states the same exits; a reworded exit must be changed in both.
  const document=fs.readFileSync(fileURLToPath(new URL('../docs/js-workflow-control.md',import.meta.url)),'utf8');
  for(const sentence of ['`cancel` 本运行、supersede 本运行都不是批次操作','还原成批准时的内容就能继续',
    '完成后自己提交代码（主目录不干净时新批次会以 `batch_main_dirty` 拒绝），剩余任务用新的批次 ID 重新生成批次',
    'v2 批次同样走得通，按「卡死任务重开：v2 create supersede」带 `--supersede-target`','串行成员在执行中途因规格变化停在 `blocked/spec_drift` 时，还原规格也不能继续，只剩批次外重做，而且要先让规格回到已批准状态',
    '已进入合并的并行成员中途停下时，批次不会改排，也没有能让它继续的操作，保留原批次、运行与记录交维护者处理','并行批次的 `status` 不带成员的 `reason`，要看 `advance` 的返回',
    '尚未进入合并的，下一次 `advance` 由批次按原始存档改排为串行第二代重做','已进入合并的不会改排，成员的 `reason` 就是批次结果，仍写还原规格这条出口',
    '`kind` 为 `unapproved`（未批准）、`rebindable`（只动了别的任务）、`changed`（本任务内容变了）或 `halted`（中途停下）'])
    assert.ok(document.includes(sentence),sentence);
});
// The real batch below: T-001 then T-002, serial, in the main checkout.
const V2_POLICY={version:2,development:'provider',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'};
async function serialBatch(t,{hold=true,onDevelop=()=>{},v2=false}={}){
  const f=fixture(t),{createCmAiBatch,batchTaskRunId}=await import('./cm-ai-batch-run.mjs');
  const git=(...args)=>{const result=spawnSync('git',['-C',f.codeProject,...args],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout;};
  git('init','-q','-b','main');git('config','user.name','F');git('config','user.email','f@example.invalid');git('add','-A');git('commit','-qm','base');
  const checks={hold};
  const batch=(batchId='rebind-batch-1',tasks=['T-001','T-002'])=>createCmAiBatch({configuration:{version:1,repositoryId:'rebind-fixture',batchId,
    specsDir:f.specsDir,codeProject:f.codeProject,...(v2?{controlPolicy:V2_POLICY}:{}),
    tasks:tasks.map(taskId=>({feature:f.feature,taskId,scope:[taskId==='T-001'?'a.mjs':'b.mjs'],requirements:['requirements.md']}))},
  executionFor:async()=>({...executionFor(f,{onDevelop}),check:createHostCheck({cwd:f.codeProject,
    commands:[{id:'hold',command:[process.execPath,'-e',`process.exit(${checks.hold?1:0})`]}]})}),logHome:path.join(f.root,'batch-logs')});
  let count=0;
  const send=(operation,open=batch)=>open().handle({...(v2?{version:2}:{}),operation,requestId:`${operation}-${++count}`});
  const memberRunId=batchTaskRunId('rebind-batch-1',`${f.feature}/T-001`);
  const raw=()=>{const records=JSON.parse(fs.readFileSync(stateFile(f,memberRunId),'utf8')).records;
    const {state}=readRunnerHistory(records,records[0].payload.config,records[0].payload.version);return `${state.state}/${state.code}`;};
  return {f,git,batch,send,raw,checks,v2,memberRunId};
}
const drifted=(result,pattern)=>{assert.equal(result.code,'spec_drift',JSON.stringify(result));assert.equal(result.pendingAction,'none');
  assert.match(result.reason,pattern);assert.doesNotMatch(result.reason,SINGLE_TASK_ONLY);
  assert.match(result.guidance.nextStep,/按 reason 核对原批次可用出口/);};
const changeDesign=(f,text='# Design\nsimple, now with a cache\n')=>{fs.writeFileSync(f.file('design.md'),text);reapprove(f);};
const restoreDesign=f=>changeDesign(f,'# Design\nsimple\n');
// The redo exit, walked: cancel the batch, restore the code, redo the task with the
// single-task host (v2: with the old member run's supersedeTarget), commit, and plan
// the rest as a new batch.
async function redoTask(b,runId){
  const {f,v2,memberRunId}=b;
  if(!v2)return withRun(f,'create',{decision:{status:'approved'},supersedeReason:'规格变更后重做'},(host,identity)=>ask(host,identity,'advance'),runId);
  const target=inspectRunHistory(f.definition(memberRunId)).supersedeTarget;assert.ok(target);
  const execution={...executionFor(f),configuration:{kind:'synthetic-host-v1',controlPolicy:V2_POLICY}};
  const opened=await openControlRun(f.definition(runId),'create',execution,{supersedeReason:'规格变更后重做',supersedeTarget:target});
  try{return await opened.controlHost.handle({version:2,operation:'advance',requestId:'advance',identity:f.identity(runId)});}finally{opened.close();}
}
async function redoOutsideBatch(b,{beforeRedo=async()=>{}}={}){
  const {f,git,batch,send,checks}=b;
  await send('cancel');
  for(const operation of ['status','advance'])assert.equal((await send(operation)).code,'cancelled');
  git('checkout','--','a.mjs');checks.hold=false;
  await beforeRedo();
  const redone=await redoTask(b,'rebind-run-redo');
  assert.equal(redone.state,'fixture_completed',JSON.stringify(redone));
  assert.match(fs.readFileSync(f.file('tasks.md'),'utf8'),/- \[x\] T-001/);
  const rest=()=>batch('rebind-batch-2',['T-002']);
  // The redone task's code is not committed by anyone else: a new batch refuses a dirty main checkout.
  assert.equal((await send('advance',rest)).code,'batch_main_dirty');
  git('add','-A');git('commit','-qm','T-001 redone');
  const next=await send('advance',rest);
  assert.equal(next.identity.taskId,'T-002',JSON.stringify(next));assert.notEqual(next.code,'spec_drift');
}
test('batch member, only other tasks changed: no rebind is offered; reverting the spec continues the batch',async t=>{
  const b=await serialBatch(t),{f,send,raw}=b;
  assert.equal((await send('advance')).code,'develop_checks_not_passed');
  const tasks=fs.readFileSync(f.file('tasks.md'),'utf8');
  fs.writeFileSync(f.file('tasks.md'),tasks.replace('新增 b','新增 b 改'));reapprove(f);
  for(const operation of ['status','advance'])drifted(await send(operation),/1\.work\/tasks\.md.*批次成员不能换绑。出口：还原.*继续本批次；或取消本批次/);
  assert.equal(raw(),'blocked/develop_checks_not_passed');
  fs.writeFileSync(f.file('tasks.md'),tasks);reapprove(f);
  assert.equal((await send('advance')).code,'develop_checks_not_passed');
});
test('batch member, this task changed: reverting the spec continues; otherwise the task is redone outside the batch',async t=>{
  const b=await serialBatch(t),{f,send}=b;
  assert.equal((await send('advance')).code,'develop_checks_not_passed');
  changeDesign(f);
  drifted(await send('status'),/1\.work\/design\.md.*设计摘录，不能换绑。出口：还原.*继续本批次；或取消本批次.*cm-ai-host\.mjs.*新的批次 ID/);
  restoreDesign(f);assert.equal((await send('advance')).code,'develop_checks_not_passed');
  changeDesign(f);drifted(await send('advance'),/不能换绑/);
  await redoOutsideBatch(b);
});
test('batch member, spec not approved: restoring the approved content continues; a re-approved change still stops it',async t=>{
  const {f,send}=await serialBatch(t);
  assert.equal((await send('advance')).code,'develop_checks_not_passed');
  fs.writeFileSync(f.file('design.md'),'# Design\nedited without approval\n');
  for(const operation of ['status','advance'])drifted(await send(operation),/未处于已批准.*出口：把规格还原成批准时的内容后继续本批次；或按 cm-spec-amend\.mjs inspect 的分级/);
  fs.writeFileSync(f.file('design.md'),'# Design\nsimple\n');
  assert.equal((await send('advance')).code,'develop_checks_not_passed');
  changeDesign(f);drifted(await send('status'),/不能换绑。出口：还原/);
});
const HALTED=/执行中途变化.*还原规格也不能让它继续，批次成员不能换绑。出口：先让规格处于已批准状态（重新批准这次变更，或还原），再取消本批次.*cm-ai-host\.mjs.*新的批次 ID/;
const haltingBatch=async(t,change,options={})=>{
  let changed=false,target=null;
  const b=await serialBatch(t,{hold:false,...options,onDevelop:()=>{if(!changed){changed=true;change(target);}}});
  target=b.f;return b;
};
test('batch member halted by a spec change mid-develop: the first result names the redo; reverting does not continue',async t=>{
  const b=await haltingBatch(t,f=>changeDesign(f,'# Design\nchanged mid-develop\n')),{f,send,raw}=b;
  drifted(await send('advance'),HALTED);assert.equal(raw(),'blocked/spec_drift');
  restoreDesign(f);
  for(const operation of ['status','advance'])drifted(await send(operation),HALTED);
  await redoOutsideBatch(b);
});
test('batch member halted by an unapproved spec edit: the redo is refused until the spec is approved again',async t=>{
  const b=await haltingBatch(t,f=>fs.writeFileSync(f.file('design.md'),'# Design\nedited mid-develop, not approved\n')),{f,send}=b;
  drifted(await send('advance'),HALTED);
  await redoOutsideBatch(b,{beforeRedo:async()=>{
    let refused;
    try{refused=await redoTask(b,'rebind-run-early');}catch(error){refused={state:'refused',code:error.code};}
    assert.notEqual(refused.state,'fixture_completed',JSON.stringify(refused));
    assert.doesNotMatch(fs.readFileSync(f.file('tasks.md'),'utf8'),/- \[x\] T-001/);
    reapprove(f);
  }});
});
test('v2 batch member: reverting the spec continues; the redo goes through the v2 supersede with the old run target',async t=>{
  const b=await serialBatch(t,{v2:true}),{f,send}=b;
  assert.equal((await send('advance')).code,'develop_checks_not_passed');
  changeDesign(f);
  drifted(await send('status'),/不能换绑。出口：还原.*继续本批次；或取消本批次.*卡死任务重开：v2 create supersede.*--supersede-target FILE/);
  restoreDesign(f);assert.equal((await send('advance')).code,'develop_checks_not_passed');
  changeDesign(f);drifted(await send('advance'),/不能换绑/);
  await redoOutsideBatch(b);
});
test('v2 batch member halted mid-develop: reverting does not continue; the v2 supersede redoes it',async t=>{
  const b=await haltingBatch(t,f=>changeDesign(f,'# Design\nchanged mid-develop\n'),{v2:true});
  const stop=/执行中途变化.*出口：先让规格处于已批准状态.*卡死任务重开：v2 create supersede.*--supersede-target FILE/;
  drifted(await b.send('advance'),stop);
  restoreDesign(b.f);drifted(await b.send('advance'),stop);
  await redoOutsideBatch(b);
});
