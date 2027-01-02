// rewrite_step through the driver, the host and the operator guidance.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openFixExecution} from '../runtime/js/cm-fix/execution.mjs';
import {openExecutionStore} from '../runtime/js/cm-ai/execution-store.mjs';
import {createFixHost} from '../runtime/js/cm-fix/host.mjs';
import {fixProgress} from '../runtime/js/cm-fix/progress.mjs';
import {createQaFixOwnerHost} from '../runtime/js/cm-ai/host-qa-fix-owner.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'cm-fix-rewrite-drive-home-'));
const saved={CM_WORKFLOW_HOME:process.env.CM_WORKFLOW_HOME,CM_WORKFLOW_LOG_HOME:process.env.CM_WORKFLOW_LOG_HOME};
process.env.CM_WORKFLOW_HOME=path.join(home,'user');process.env.CM_WORKFLOW_LOG_HOME=path.join(home,'logs');
after(()=>{
  for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  fs.rmSync(home,{recursive:true,force:true});
});
const DRIVER=fileURLToPath(new URL('./cm-fix-drive.mjs',import.meta.url)),HOST=fileURLToPath(new URL('./cm-fix-host.mjs',import.meta.url));
const RED="import {value} from './value.mjs';if(value!==2){console.error('BUG');process.exit(1)}\n";

// A real journal whose first repair did not hold; the driver then takes over from its files.
async function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fix-rewrite-drive-'))),cwd=path.join(root,'code'),specsRoot=path.join(root,'specs');
  fs.mkdirSync(cwd);fs.mkdirSync(specsRoot);
  const write=(file,text)=>fs.writeFileSync(path.join(cwd,file),text);
  write('value.mjs','export const value=1;\n');write('requirements.md','Value must be 2');write('reproduce.mjs',RED);write('existing.mjs','process.exit(0);\n');
  const failure={exitCode:1,outputIncludes:'BUG'},identity={repositoryId:'fixture',runId:'rewrite-drive',taskId:'T-FIX-rewrite',attempt:1};
  const config={defect:'Wrong value',reproduction:{cwd,command:[process.execPath,'reproduce.mjs'],expectedFailure:failure,timeoutMs:2000},
    testAuthor:{requirements:['requirements.md']},redTest:{cwd,testFiles:['red.mjs'],command:[process.execPath,'red.mjs'],expectedFailure:failure,timeoutMs:2000},
    baseline:{cwd,testFiles:['existing.mjs'],commands:[{id:'existing',command:[process.execPath,'existing.mjs']}],timeoutMs:2000},
    repair:{scope:['value.mjs'],requirements:['requirements.md']}};
  const options={specsRoot,identity,configuration:{hostContextId:'drive-host',...config}};
  const learning={files:[],contextDigest:digest([]),application:{contextDigest:digest([]),status:'no_relevant_lesson',summary:'Fixture'}};
  const dependencies={prepare:async()=>learning,assertReviewReady(){},bridge:{async call(kind){
    if(kind==='fix_diagnose')return {status:'diagnosed',rootCause:'Wrong value',affectedPaths:['value.mjs'],affectedModules:['value'],plan:'Correct value',crossLayer:false};
    if(kind==='fix_test_author'){write('red.mjs',RED);return {outcome:'authored'};}
    assert.equal(kind,'fix_repair');write('value.mjs','export const value=3;\n');return {outcome:'repaired'};
  }}};
  let owner=openFixExecution({...options,create:true},dependencies);
  const close=()=>{owner?.close();owner=null;},open=()=>{close();return owner=openFixExecution({...options,create:false},dependencies);};
  t.after(()=>{close();fs.rmSync(root,{recursive:true,force:true});});
  await owner.advance({authorized:true});await owner.authorTests({authorized:true});await owner.runRedTest({authorized:true});
  await owner.captureBaseline({authorized:true});await owner.repair({authorized:true});
  assert.equal((await owner.runRegression({authorized:true})).regression.status,'defect_remaining');
  const statePath=path.join(specsRoot,'.reviews/.execution',identity.runId,'state.json');
  const append=(id,kind,payload)=>{
    close();const {identity:run,fingerprints}=JSON.parse(fs.readFileSync(statePath)),store=openExecutionStore({specsRoot,identity:run,fingerprints,create:false});
    try{store.append({id,kind,payload,expectedRevision:store.snapshot().revision});}finally{store.close();}
    return open();
  };
  fs.writeFileSync(path.join(root,'fix-config.json'),JSON.stringify({...config,specsRoot,identity}));
  const drive=(operation,extra)=>{
    const plan=path.join(root,'plan.json');
    fs.writeFileSync(plan,JSON.stringify({config:'fix-config.json',cwd,mode:'resume',hostContext:'drive-host',permissions:[],...extra}));
    const run=spawnSync(process.execPath,[DRIVER,'--plan',plan,operation],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:60000});
    return {status:run.status,output:`${run.stdout}${run.stderr}`};
  };
  return {cwd,specsRoot,identity,config,close,open,append,drive,get owner(){return owner;},bytes:()=>fs.readFileSync(statePath),
    records:()=>JSON.parse(fs.readFileSync(statePath)).records};
}
const FLAG='--allow-rewrite-step',reason='Wrong constant';

test('TC-012/TC-013 the driver needs the reason and the flag before launch, then rewrites for real',async t=>{
  const f=await fixture(t);f.close();const before=f.bytes();
  for(const extra of [{permissions:[FLAG]},{reason},{permissions:[FLAG],reason:'two\nlines'},{permissions:['--allow-rerun-blocked-step'],reason}]){
    const refused=f.drive('rewrite_step',extra);
    assert.equal(refused.status,2,refused.output);assert.match(refused.output,/rewrite_step 需要 PLAN\.reason（单行，最多 1000 字节）和 --allow-rewrite-step/);
    assert.deepEqual(f.bytes(),before);
  }
  const rerun=f.drive('rerun_blocked_step',{permissions:[FLAG],reason});
  assert.equal(rerun.status,2,rerun.output);assert.match(rerun.output,/rerun_blocked_step 需要 .*--allow-rerun-blocked-step/);assert.deepEqual(f.bytes(),before);
  const done=f.drive('rewrite_step',{permissions:[FLAG],reason});
  assert.equal(done.status,0,done.output);assert.match(done.output,/"stage": "repair_required"/);
  assert.deepEqual(f.records().at(-1).payload.reason,reason);assert.equal(f.records().at(-1).id,'fix-rewrite-1');
  const again=f.bytes(),stale=f.drive('rewrite_step',{permissions:[FLAG],reason});
  assert.equal(stale.status,1,stale.output);assert.match(stale.output,/fix_rewrite_unavailable/);assert.deepEqual(f.bytes(),again);
});

test('TC-013 the host maps the operation to its own flag and documents it',async t=>{
  const f=await fixture(t),config={...f.config,specsRoot:f.specsRoot,identity:f.identity},request={requestId:'r',operation:'rewrite_step',reason};
  const host=permissions=>createFixHost({owner:f.owner,config,permissions}),before=f.bytes();
  await assert.rejects(host(['--allow-repair','--allow-rerun-blocked-step']).handle(request),{code:'fix_rewrite_authorization_required'});
  await assert.rejects(host([FLAG]).handle({requestId:'r',operation:'rewrite_step'}),{code:'fix_rewrite_reason_required'});
  assert.deepEqual(f.bytes(),before);
  assert.equal((await host([FLAG]).handle(request)).stage,'repair_required');
  const help=spawnSync(process.execPath,[HOST,'--help'],{encoding:'utf8'}).stdout;
  assert.match(help,/rewrite_step requires --allow-rewrite-step/);assert.match(help,/A confirmed red test is never rewritten/);
});

test('TC-013 a QA fix sub-run never reaches the operation: refused before the parent or the child is touched',async()=>{
  const identity={repositoryId:'fixture',runId:'qa-parent',taskId:'T-001',attempt:1},packageDigest='a'.repeat(64),testRunId='qa-1';
  const untouched=()=>assert.fail('neither parent nor child may be touched');
  const owner=createQaFixOwnerHost({parent:{host:{handle:untouched},close:untouched},reopenParent:untouched,hostContextId:'host',parentHostContextId:'host',allowStart:true,
    fixPermissions:[FLAG],fix:{specsRoot:'/no-such-fixture',identity:{...identity,runId:'qa-child'},configuration:{qaSource:{identity,packageDigest,testRunId}}}});
  await assert.rejects(owner.handle({version:1,requestId:'r',operation:'fix_action',identity,packageDigest,testRunId,fixOperation:'rewrite_step'}),{code:'fix_operation_unavailable'});
});

test('TC-011 guidance names the operation, flag, count, order and why a test did not run',async t=>{
  const f=await fixture(t),status=f.owner.status(),live=fixProgress(status,f.config);
  assert.equal(live.current,'修复后回归没有通过');assert.equal(live.requiresUser,true);
  assert.match(live.nextAction,/rewrite_step（--allow-rewrite-step、单行 reason）重写修复；已用 0\/2 次/);
  assert.match(live.nextAction,/先发 rewrite_step，在这之前不要改动或还原任何文件；再更新答案文件；.*这时才还原/);
  assert.match(live.nextAction,/环境原因，改用 rerun_blocked_step/);
  assert.doesNotMatch(fixProgress({...status,blockedRerun:{pending:'regression',used:2,limit:2}},f.config).nextAction,/rerun_blocked_step/);
  const progress=(stage,used,evidence)=>fixProgress({stage,rewrite:{target:'test_author',used,limit:2},redTest:{observation:{evidence}}},f.config),at=(...args)=>progress(...args).nextAction;
  assert.equal(progress('red_test_not_confirmed',0).current,'红灯测试没有按预期失败');assert.equal(progress('red_test_blocked',0).current,'红灯测试没跑成');
  assert.match(fixProgress({stage:'red_test_not_confirmed',rewrite:{target:'test_author',used:0,limit:2},commandCorrectionAvailable:true},f.config).nextAction,/测试命令或测试框架配置的问题.*prepare_command_correction，它只能在重写之前用/);
  assert.match(at('red_test_not_confirmed',1),/重写测试；已用 1\/2 次/);assert.doesNotMatch(at('red_test_not_confirmed',1),/没跑成|rerun_blocked_step/);
  assert.match(at('red_test_blocked',0,'check timed out'),/测试没跑成（check timed out）.*确认上次的测试进程已经结束/);
  assert.match(at('red_test_blocked',2,'check timed out'),/重写测试已用满 2 次；保留历史，交用户判断/);
  assert.doesNotMatch(at('red_test_blocked',2,'check timed out'),/先发 rewrite_step/);
  // Runs without a rewrite keep the original blocked-step guidance.
  assert.match(fixProgress({stage:'regression_blocked',blockedRerun:{pending:'regression',used:0,limit:2}},f.config).nextAction,/^先处理阻断原因/);
});

// Gaps found by the independent review of the journal task.
test('a rewrite whose records could not replay is not offered, and a forged stage is refused',async t=>{
  const f=await fixture(t),clean=f.bytes();
  f.owner.rewriteStep({authorized:true,reason});const {payload}=f.records().at(-1),statePath=path.join(f.specsRoot,'.reviews/.execution',f.identity.runId,'state.json');
  const restore=()=>{f.close();fs.writeFileSync(statePath,clean);f.open();};
  restore();assert.throws(()=>f.append('fix-rewrite-1','result',{...payload,stage:'red_test_blocked'}),{code:'fix_history_invalid'});
  restore();assert.equal(f.owner.rerunBlockedStep({authorized:true,reason}).stage,'regression_required');
  for(let n=1;n<8;n++){
    const at=f.owner.status();
    f.append(`fix-regression-retry-${n}-intent`,'intent',{repairDigest:digest(at.repair),redDigest:digest(at.redTest),baselineDigest:digest(at.baseline)});
    assert.equal(f.owner.abandonStep({authorized:true,reason}).stage,'regression_required');
  }
  assert.equal((await f.owner.runRegression({authorized:true})).regression.status,'defect_remaining');
  assert(f.records().some(row=>row.id==='fix-regression-retry-8-result'));
  assert(!Object.hasOwn(f.owner.status(),'rewrite'));const full=f.bytes();
  assert.throws(()=>f.owner.rewriteStep({authorized:true,reason}),{code:'fix_rewrite_unavailable'});assert.deepEqual(f.bytes(),full);
});
