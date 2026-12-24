// Machine-wide stop switch (runtime/js/stop-flag.mjs, scripts/cm-stop.mjs): every
// driver and host refuses to start a step, a cm-ai advance stops between its phases,
// a batch stops between its tasks, and removing the switch continues the same run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {PassThrough} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {main} from './cm-stop.mjs';
import {stopRequested,STOP_CODE} from '../runtime/js/stop-flag.mjs';
import {serveCmAiHost} from '../runtime/js/cm-ai/host-session.mjs';
import {classifyDriveResult} from '../runtime/js/notify.mjs';
import {cmAiNextStep} from '../runtime/js/cm-ai/drive-next-step.mjs';
import {isSupportedExecutionPlatform} from '../runtime/js/cm-ai/execution-platform.mjs';
import {gapFixture,gapExecution,gapSession,records} from './cm-ai-answer-gap-fixture.mjs';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';

const scripts=path.dirname(fileURLToPath(import.meta.url));
const skip=!isSupportedExecutionPlatform()||process.platform==='win32';
// The in-process hosts read process.env: give this file its own home.
const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-stop-'))),flag=path.join(home,'STOP.flag');
process.env.CM_WORKFLOW_HOME=home;
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));
test.beforeEach(()=>fs.rmSync(flag,{recursive:true,force:true}));
const on=()=>fs.writeFileSync(flag,''),off=()=>fs.rmSync(flag);
const command=(...argv)=>{const out=[],err=[];
  const code=main(argv,{env:process.env,stdout:{write:s=>out.push(s)},stderr:{write:s=>err.push(s)}});
  return {code,out:out.join(''),err:err.join('')};};

test('the switch goes on by command or by touch, and off only with the person\'s own words',()=>{
  assert.match(command().out,/急停没开/);assert.equal(stopRequested(),false);
  assert.equal(command('on','--reason','跑偏了').code,0);assert.equal(stopRequested(),true);
  assert.match(command('status').out,/急停开着[\s\S]*跑偏了/);
  const first=fs.readFileSync(flag,'utf8');
  assert.match(command('on').out,/本来就开着/);assert.equal(fs.readFileSync(flag,'utf8'),first);
  for(const argv of [['off'],['off','--response','  '],['off','--reason','x'],['on','x'],['toggle']])assert.equal(command(...argv).code,2,argv.join(' '));
  assert.equal(stopRequested(),true);
  assert.match(command('off','--response','可以继续了').out,/已解除（用户原话：可以继续了）/);assert.equal(stopRequested(),false);
  assert.equal(command('off','--response','继续').code,0);
  on();assert.equal(stopRequested(),true);assert.match(command().out,/急停开着/);
  // A path that cannot be inspected is never permission to go on.
  off();const file=path.join(home,'plain');fs.writeFileSync(file,'');
  assert.equal(stopRequested({CM_WORKFLOW_HOME:file}),true);
  // A test process without its own home never reads the user's switch.
  assert.equal(stopRequested({NODE_TEST_CONTEXT:'child',CM_WORKFLOW_HOME:''}),false);
});

test('every driver refuses to start a step while the switch is on, before it reads anything else',()=>{
  const drivers=fs.readdirSync(scripts).filter(name=>/^cm-.*-drive\.mjs$/.test(name));
  assert.ok(drivers.length>=8,drivers.join());
  const plan=path.join(home,'PLAN.json');fs.writeFileSync(plan,'{}');
  const run=(name,operation)=>spawnSync(process.execPath,[path.join(scripts,name),'--plan',plan,operation],{encoding:'utf8',env:process.env});
  for(const name of drivers){
    const operation=['cm-refactor-drive.mjs','cm-test-drive.mjs','cm-check-drive.mjs'].includes(name)?'start':'advance';
    assert.doesNotMatch(run(name,operation).stderr,/急停|不认识的步骤/,`${name}: off`);
    on();
    const refused=run(name,operation);
    assert.equal(refused.status,2,`${name}: ${refused.stderr}`);assert.match(refused.stderr,/急停开关开着/,name);
    assert.doesNotMatch(run(name,'status').stderr,/急停/,`${name}: status stays available`);
    off();
  }
});

test('a host started directly refuses the same operations; status and cancel still work',async()=>{
  const handled=[],exchange=async operations=>{
    const input=new PassThrough(),output=new PassThrough(),replies=[];
    output.on('data',chunk=>{for(const line of chunk.toString().split('\n'))if(line.trim())replies.push(JSON.parse(line));});
    const serving=serveCmAiHost({host:{handle:async request=>{handled.push(request.operation);return {ok:true};}},input,output,errorOutput:new PassThrough()});
    for(const operation of operations){
      input.write(JSON.stringify({requestId:operation,operation})+'\n');
      for(let i=0;i<200&&!replies.some(row=>row.requestId===operation);i++)await new Promise(resolve=>setTimeout(resolve,5));
    }
    input.end();await serving;return replies;
  };
  on();
  const replies=await exchange(['advance','fix_run','save_draft','status','cancel']);
  assert.deepEqual(handled,['status','cancel']);
  for(const row of replies.slice(0,3)){assert.equal(row.error?.code,STOP_CODE);assert.match(row.error.message,/急停开关开着/);}
  off();handled.length=0;await exchange(['advance']);assert.deepEqual(handled,['advance']);
});

test('a stop is the person\'s own act: no notice, and the next step never tells the session to go on',()=>{
  const result={workflow:'cm-ai',outcome:'awaiting',state:'awaiting_review',code:STOP_CODE,pendingAction:'resume'};
  for(const workflow of ['cm-ai','cm-ai-batch'])assert.equal(classifyDriveResult(workflow,{result}),null);
  for(const workflow of ['cm-ai','cm-fix','cm-prd'])assert.equal(classifyDriveResult(workflow,{error:{code:STOP_CODE}}),null);
  assert.equal(classifyDriveResult('cm-ai',{error:{code:'host_request_failed'}}),'stuck');
  for(const surface of ['single','batch'])
    assert.match(cmAiNextStep({result},{surface,v2Conversation:true,mode:'resume'}),/下一步：需要你｜急停开关开着.*不要自行解除/);
});

for(const [when,state,left] of [['develop','awaiting_review',{developer:1,review:0}],['review','approved',{developer:1,review:1}]])
test(`single task: a switch set during ${when} lets that step finish, then stops; lifting it continues the same run`,{skip},async t=>{
  const f=gapFixture(t,'stop');f.calls.review=0;
  const execution=()=>{const value=gapExecution(f,{developer:['new\n'],verdicts:['approved']}),{developer,reviewers:[reviewer]}=value;
    const develop=developer.run,review=reviewer.run;
    return {...value,developer:{...developer,run:(...args)=>{if(when==='develop')on();return develop(...args);}},
      reviewers:[{...reviewer,run:(...args)=>{f.calls.review++;if(when==='review')on();return review(...args);}}]};};
  const [stopped]=await gapSession(f,'create',execution(),[['advance',1]]);
  assert.equal(stopped.code,STOP_CODE,JSON.stringify(stopped));assert.equal(stopped.state,state);assert.equal(stopped.outcome,'awaiting');
  assert.deepEqual({developer:f.calls.developer,review:f.calls.review},left);
  // Still on: another advance dispatches and writes nothing.
  const before=fs.readFileSync(f.store);
  const [again]=await gapSession(f,'resume',execution(),[['advance',1]]);
  assert.equal(again.code,STOP_CODE);assert.deepEqual(fs.readFileSync(f.store),before);
  off();
  const resumed=execution();if(when==='develop')resumed.developer.run=()=>{throw Error('develop must not run twice');};
  const [done]=await gapSession(f,'resume',resumed,[['advance',1]]);
  assert.equal(done.state,'fixture_completed',JSON.stringify(done));
  assert.deepEqual({developer:f.calls.developer,review:f.calls.review},{developer:1,review:1});
  assert.ok(!JSON.stringify(records(f)).includes(STOP_CODE),'the run record never names the switch');
});

const batch=(mode,fixture)=>batchFixture(mode,{setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},...fixture}});
const finish=async({open,specsDir,feature})=>{
  let result;for(let count=0;count<4&&result?.state!=='run_done';count++)result=await open().handle({operation:'advance',requestId:`finish-${count}`});
  assert.equal(result.state,'run_done',JSON.stringify(result));
  assert.doesNotMatch(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),/- \[ \]/);
};
const logText=specsDir=>{const file=path.join(specsDir,'运行日志.jsonl');return fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';};

test('batch: with the switch already on, advance starts no task and writes nothing',{skip},()=>batch('parallel',{exercise:async context=>{
  on();const before=logText(context.specsDir);
  const stopped=await context.open().handle({operation:'advance',requestId:'stopped'});
  assert.equal(stopped.code,STOP_CODE,JSON.stringify(stopped));assert.deepEqual(context.calls,[]);assert.equal(logText(context.specsDir),before);
  assert.notEqual((await context.open().handle({operation:'status',requestId:'look'})).code,STOP_CODE);
  off();await finish(context);
}}));

test('batch: a switch set while members develop in parallel stops them all, reschedules none, and the batch finishes later',{skip},()=>{
  let armed=true;
  return batch('parallel',{duringDevelop:()=>{if(armed){armed=false;on();}},exercise:async context=>{
    const stopped=await context.open().handle({operation:'advance',requestId:'first'});
    assert.equal(stopped.code,STOP_CODE,JSON.stringify(stopped));
    assert.ok(!context.calls.includes('T-003'),'no later task starts');
    assert.doesNotMatch(logText(context.specsDir),/batch_member_blocked|batch_member_ready/);
    off();await finish(context);
    assert.doesNotMatch(logText(context.specsDir),/batch_member_blocked/);
    assert.deepEqual([...context.calls].sort(),['T-001','T-002','T-003'],'no task is developed twice');
  }});
});

// Turns the switch on at an exact point: the first time the run looks at it after `phase` is logged.
function onceLogged(t,context,pattern){
  const real=fs.lstatSync;let armed=true;
  fs.lstatSync=function(file,...args){
    if(armed&&file===flag&&pattern.test(logText(context.specsDir))){armed=false;on();}
    return real.call(this,file,...args);
  };
  t.after(()=>{fs.lstatSync=real;});
}
for(const [name,mode,pattern,check] of [
  ['between two serial tasks','continuous',/"phase":\s*"batch_handoff"/,({calls})=>assert.deepEqual(calls,['T-001'])],
  ['before a ready member is merged','parallel',/"phase":\s*"batch_member_ready"[^\n]*T-002|T-002[^\n]*"phase":\s*"batch_member_ready"/,
    ({specsDir})=>assert.doesNotMatch(logText(specsDir),/"phase":\s*"batch_(merge|integration|handoff)/)],
  ['after QA is decided and before it runs','executor',/qa_triggered|"status":\s*"triggered"/,
    ({specsDir})=>assert.doesNotMatch(logText(specsDir),/"phase":\s*"(qa_)?start"[^\n]*test_run|"event":\s*"test_run"/)],
])test(`batch: a switch set ${name} stops there and the batch finishes later`,{skip},t=>batch(mode,{exercise:async context=>{
  onceLogged(t,context,pattern);
  const stopped=await context.open().handle({operation:'advance',requestId:'first'});
  assert.equal(stopped.code,STOP_CODE,JSON.stringify(stopped));check(context);
  off();await finish(context);
}}));
