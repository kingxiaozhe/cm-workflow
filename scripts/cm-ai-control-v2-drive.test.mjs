import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
const digestForFile=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readRunnerHistory,completionReworkBinding,pendingDevelopStart,developTimeoutBasis} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {checkN5,activeCompletionReworkOwner} from './cm-task-gate.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {readDriverControl,controlDevelopAttempts,buildCmAiDriveHostArgs,buildCmAiDriveRequest} from './cm-ai-drive.mjs';
import {batchDevelopAttempts,buildCmAiBatchDriveHostArgs,buildCmAiBatchDriveRequest} from './cm-ai-batch-drive.mjs';
import {inspectDriverBootstrap} from '../runtime/js/cm-ai/drive-bootstrap.mjs';
import {createHostWorkflowCapabilities,createExternalQaDecisionProvider} from '../runtime/js/cm-ai/host-workflow-capabilities.mjs';
import {verifyExternalQaSkip,explainExternalQaSkip,policySkipVerifierFor,currentSpecification} from '../runtime/js/cm-ai/qa-external-evidence.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {openExecutionStore} from '../runtime/js/cm-ai/execution-store.mjs';
import {outstandingFeatureQa} from '../runtime/js/cm-ai/project-qa-gate.mjs';
import {planCmAiBatch} from '../runtime/js/cm-ai/batch-plan.mjs';
import {withFreshCompletionChecks} from './fixtures/fresh-completion-checks.mjs';
import {analyzeRunRows} from '../runtime/js/run-analysis.mjs';

// Control-protocol recovery uses its frozen legacy review fixture.
process.env.CM_AI_REVIEW_ACCOUNTING='off';

const SINGLE=fileURLToPath(new URL('./cm-ai-drive.mjs',import.meta.url));
const BATCH=fileURLToPath(new URL('./cm-ai-batch-drive.mjs',import.meta.url));
const REVIEW=fileURLToPath(new URL('./fixtures/codex-review-process.mjs',import.meta.url));
const policy={version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'};
const identity={repositoryId:'v2-drive-fixture',runId:'v2-drive-run',taskId:'T-001',attempt:1};
const key='1.work/T-001';
const answer={status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
  retrospective:{status:'no_new_lesson',candidates:[],reason:null}},edits:{'target.mjs':'target.txt'}};
function fixture(t,batch=false,qaRun=false){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-v2-drive-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs5'),codeProject=path.join(root,'app'),bin=path.join(root,'bin');
  fs.mkdirSync(path.join(specsDir,'1.work'),{recursive:true});fs.mkdirSync(codeProject);fs.mkdirSync(bin);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,'1.work',name),'# Fixture\n');
  fs.writeFileSync(path.join(specsDir,'1.work/tasks.md'),'- [ ] T-001: fixture\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(specsDir)}));
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Fixture\n');
  if(batch)for(const args of [['init','-b','main'],['config','user.name','Fixture'],['config','user.email','fixture@example.invalid'],['add','-A'],['commit','-m','baseline']]){
    const r=spawnSync('git',['-C',codeProject,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);
  }
  const definition={version:1,specsDir,codeProject,feature:'1.work',identity,scope:['target.mjs'],requirements:['requirements.md']};
  const config=batch?{batch:{version:1,repositoryId:identity.repositoryId,batchId:'v2-batch-drive-run',specsDir,codeProject,
    tasks:[{feature:'1.work',taskId:'T-001',scope:['target.mjs'],requirements:['requirements.md']}]},
    workflows:{[key]:{qa:qaRun?{commands:[{id:'value',caseIds:[],command:[process.execPath,'-e',
      "import('./target.mjs').then(m=>{if(m.value!==43)process.exit(1)})"]}],
      environment:{kind:'web',carrier:'browser',target:'fixture-target',scope:'local'}}:null,
      documentationPaths:[],applicableAgentFiles:[]}}}:definition;
  fs.writeFileSync(path.join(root,'run.json'),JSON.stringify(config));
  fs.writeFileSync(path.join(root,'control.json'),JSON.stringify({...policy,...(qaRun?{qa:'run'}:{})}));
  fs.writeFileSync(path.join(root,'review.json'),JSON.stringify({model:'fixture',preflight:{passed:true,cli_model:'fixture',
    prompt_transport:'stdin',config_fingerprint:configFingerprint({cwd:codeProject,model:'fixture'})}}));
  const answers=path.join(root,'answers',...(batch?['1.work','T-001']:[]));fs.mkdirSync(answers,{recursive:true});
  fs.writeFileSync(path.join(answers,'develop.json'),JSON.stringify(answer));
  fs.writeFileSync(path.join(answers,'target.txt'),'export const value = 42;\n');
  fs.writeFileSync(path.join(answers,'documentation-inspect.json'),JSON.stringify({status:'completed',reason:'Fixture inspected'}));
  fs.writeFileSync(path.join(answers,'qa-assess.json'),JSON.stringify({confirmed:true}));
  const review=verdict=>{
    let source=fs.readFileSync(REVIEW,'utf8');
    if(verdict==='changes_requested')source=source.replace("verdict:'approved'","verdict:'changes_requested'")
      .replace('findings:[]',"findings:[{id:'F1',severity:'P2',path:'target.mjs',message:'Revise value',evidence:'Fixture finding'}]");
    fs.writeFileSync(path.join(bin,'codex'),source,{mode:0o700});
  };review('changes_requested');
  const plan=extra=>{
    const file=path.join(root,`plan-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file,JSON.stringify({config:'run.json',mode:'create',hostContext:'v2-fixture-host',controlConfig:'control.json',
      permissions:['--review-config','review.json'],answers:'answers',
      checks:batch?{[key]:[{id:'syntax',command:[process.execPath,'--check','target.mjs']}]}:[{id:'syntax',command:[process.execPath,'--check','target.mjs']}],...extra}));
    return file;
  };
  const drive=(file,operation='advance')=>spawnSync(process.execPath,[batch?BATCH:SINGLE,'--plan',file,operation],{encoding:'utf8',timeout:60000,
    env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,CM_WORKFLOW_HOME:path.join(root,'home'),CM_WORKFLOW_LOG_HOME:path.join(root,'logs')}});
  return {root,codeProject,specsDir,answers,plan,drive,review,env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,
    CM_WORKFLOW_HOME:path.join(root,'home'),CM_WORKFLOW_LOG_HOME:path.join(root,'logs')}};
}

// 防回归（Wue 规格 17）：空运行取消后驾驶员写「需要你」，会话停下来等用户 29 小时。做过开发的运行取消后照旧要问。
test('the driver lets the session go on after cancelling a run that did nothing, and asks after real work',t=>{
  const last=run=>run.stderr.trim().split('\n').at(-1);
  let f=fixture(t),run=f.drive(f.plan(),'status');assert.equal(run.status,0,run.stderr);
  run=f.drive(f.plan({mode:'resume'}),'cancel');assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).result.state,'cancelled');
  assert.match(last(run),/下一步：继续｜这个运行没做过开发和审查就取消了/);
  f=fixture(t);run=f.drive(f.plan(),'start');assert.equal(run.status,0,run.stderr);
  run=f.drive(f.plan({mode:'resume'}),'cancel');assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).result.state,'cancelled');
  assert.match(last(run),/下一步：需要你｜/);
});

test('v2 launch arguments replace the development grant and leave legacy launch intact',()=>{
  const plan={mode:'create',hostContext:'host',controlConfig:'policy.json'};
  assert.deepEqual(buildCmAiDriveHostArgs(plan,[],'run.json','/fixture/policy.json').slice(0,9),
    ['serve','--config','run.json','--mode','create','--host-context','host','--control-config','/fixture/policy.json']);
  assert.deepEqual(buildCmAiBatchDriveHostArgs(plan,[],'batch.json','/fixture/policy.json').slice(0,9),
    ['serve','--config','batch.json','--mode','create','--host-context','host','--control-config','/fixture/policy.json']);
  assert.ok(buildCmAiDriveHostArgs({mode:'create',hostContext:'host'},[],'run.json').includes('--allow-development'));
  assert.deepEqual(buildCmAiBatchDriveHostArgs({mode:'create',hostContext:'host'},[],'run.json'),
    ['serve','--config','run.json','--host-context','host','--allow-development']);
});
test('v2 batch accepts direct policy launch with or without mode',t=>{
  const host=fileURLToPath(new URL('./cm-ai-batch-host.mjs',import.meta.url));
  for(const mode of [null,'create','resume']){
    const f=fixture(t,true),context='direct-v2-'+(mode??'no-mode');
    const args=['serve','--config',path.join(f.root,'run.json'),
      ...(mode?['--mode',mode]:[]),'--host-context',context,'--control-config',path.join(f.root,'control.json'),
      '--review-config',path.join(f.root,'review.json')];
    const request={version:2,operation:'status',requestId:'direct-status'};
    const result=spawnSync(process.execPath,[host,...args],{encoding:'utf8',timeout:20000,
      input:JSON.stringify(request)+'\n',env:{...process.env,CM_WORKFLOW_HOME:path.join(f.root,'home'),
        CM_WORKFLOW_LOG_HOME:path.join(f.root,'logs')}});
    assert.equal(result.status,0,result.stderr);
    const rows=result.stdout.trim().split('\n').map(JSON.parse);
    assert.equal(rows[0].type,'host_ready');
    const response=rows.find(row=>row.requestId==='direct-status');assert.ok(response,result.stdout);
    assert.notEqual(response.result.outcome,'rejected',result.stdout);
    assert.ok(response.result.state,result.stdout);
  }
});

test('v2 policy determines both rounds independently of legacy grant flags',()=>{
  assert.deepEqual(controlDevelopAttempts({state:'ready',attempt:1},'advance').attempts,[1,2]);
  assert.deepEqual(controlDevelopAttempts({state:'awaiting_review',attempt:1},'advance').attempts,[2]);
  assert.deepEqual(controlDevelopAttempts({state:'changes_requested',attempt:2},'advance').attempts,[2]);
  // #361 review minor: a review rejected as too long stops; advance asks for no round-2 answer.
  const tooLong={state:'pending_review',code:'review_provider_failed',attempt:1,reviewInvocation:{result:{inspection:
    {kind:'cm-provider-review-failure',category:'provider',failure:'reviewer_prompt_too_long'}}}};
  assert.deepEqual(controlDevelopAttempts(tooLong,'advance').attempts,[]);
  assert.deepEqual(controlDevelopAttempts({...tooLong,code:'review_transport_timeout'},'advance').attempts,[2]);
  assert.deepEqual(batchDevelopAttempts({state:'ready',attempt:1},key,[],policy),[1,2]);
  assert.deepEqual(batchDevelopAttempts({state:'ready',attempt:1},key,[],{...policy,development:'provider'}),[]);
  assert.match(inspectDriverBootstrap({advance:true,definition:{},permissions:['--bootstrap-config','unused.json'],controlPolicy:policy}).gap,
    /invalid_arguments.*bootstrap disabled/,'disabled bootstrap refuses its configured writer without reading it');
});
test('v2 recovery preserves the caller target while ordinary advance needs no target',t=>{
  const f=fixture(t),base={controlConfig:'control.json',mode:'resume',permissions:[]};
  assert.deepEqual(readDriverControl(base,f.root,'advance').policy,policy);
  assert.throws(()=>readDriverControl(base,f.root,'develop_redo'),/expectedControl/);
  const target={version:2,identity,state:'unknown',revision:'preview-bound'};
  const p={...base,expectedControl:target};
  assert.equal(buildCmAiDriveRequest('develop_redo',p,{identity}).expectedControl,target);
  assert.equal(buildCmAiDriveRequest('advance',p,{identity}).expectedControl,undefined);
  assert.equal(buildCmAiDriveRequest('advance',p,{identity}).version,2);
  assert.equal(buildCmAiDriveRequest('advance',{},{identity}).version,1);
  const attempt2={...p,expectedControl:{...target,identity:{...identity,attempt:2}}};
  assert.equal(buildCmAiDriveRequest('develop_redo',attempt2,{identity},identity).identity.attempt,2,
    'recovery uses the preview identity rather than the definition or a new journal read');
  const batchTarget={version:2,batchId:'batch',taskKey:key,member:target,batchDigest:'preview'};
  assert.equal(buildCmAiBatchDriveRequest('develop_redo',{...p,taskKey:key,expectedControl:batchTarget}).expectedControl,batchTarget);
  assert.throws(()=>readDriverControl({...p,mode:'create'},f.root,'advance'),/create 禁止/);
});
test('v2 always separates QA disposition from execution while qa:null keeps legacy behavior',()=>{
  const options={definition:{specsDir:'/fixture/specs',codeProject:'/fixture/code',feature:'1.work',requirements:[]},
    configuration:{qa:null,documentationPaths:[],applicableAgentFiles:[]},bridge:{call:async()=>{}},allowQa:false};
  const old=createHostWorkflowCapabilities(options);
  assert.equal(old.qaDecisionProvider,undefined);assert.equal(old.qaExecutor,undefined);
  const v2=createHostWorkflowCapabilities({...options,controlPolicy:policy});
  assert.equal(typeof v2.qaDecisionProvider.decide,'function');assert.equal(v2.qaExecutor,undefined);
  const configured={...options,configuration:{...options.configuration,qa:{commands:[{id:'local',caseIds:[],command:[process.execPath,'-e','0']}],
    environment:{kind:'web',carrier:'browser',target:'fixture-target',scope:'local'}}}};
  assert.equal(createHostWorkflowCapabilities({...configured,controlPolicy:policy}).qaExecutor,undefined,
    'a stored execution recipe does not enable a disabled executor');
  // qa:"external" attaches no executor either, and still decides.
  const external=createHostWorkflowCapabilities({...configured,controlPolicy:{...policy,qa:'external'}});
  assert.equal(typeof external.qaDecisionProvider.decide,'function');assert.equal(external.qaExecutor,undefined);
  assert.throws(()=>createHostWorkflowCapabilities(configured),{code:'qa_authorization_required'},
    'legacy configured QA still requires its original authorization');
});
test('the qa:"external" provider turns only a triggered decision into a skip by policy',async()=>{
  const base={decisionId:'qa-1',identity,packageDigest:'a'.repeat(64),score:null,at:'2026-12-07T00:00:00Z'};
  const decide=async decision=>createExternalQaDecisionProvider({timeoutMs:1000,decide:async()=>decision}).decide({},new AbortController().signal);
  assert.deepEqual(await decide({...base,status:'triggered',reason:'feature_complete,five_tasks_without_qa'}),
    {...base,status:'skipped',reason:'external_qa:feature_complete,five_tasks_without_qa'});
  for(const decision of [{...base,status:'skipped',reason:'no_fixed_trigger'},{...base,status:'blocked',reason:'host_request_timeout'}])
    assert.deepEqual(await decide(decision),decision);
});
test('v2 rejects every allow flag as a migration error before opening a run',t=>{
  const f=fixture(t);
  for(const flag of ['--allow-development','--allow-review-attempt','--allow-unrecognized']){
    const r=f.drive(f.plan({permissions:[flag,'1']}));assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,/迁移错误.*--allow-\*/);
    assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
  }
});
test('disabled bootstrap and QA Fix refuse configured capabilities before reading their files',t=>{
  const f=fixture(t);
  for(const flag of ['--bootstrap-config','--qa-fix-owner-config','--qa-fix-template-config','--protected-config']){
    const r=f.drive(f.plan({permissions:[flag,'missing.json']}));
    assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/invalid_arguments/);
    assert.doesNotMatch(r.stderr,/文件不存在|ENOENT/);
    assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
  }
});
for(const batch of [false,true])test(`v2 ${batch?'batch':'single'} explicit recovery refuses missing preview before host launch`,t=>{
  const f=fixture(t,batch);
  const r=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',taskKey:key,reason:'Fixture stopped'}),'develop_redo');
  assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/expectedControl/);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
});
for(const batch of [false,true])test(`v2 ${batch?'batch':'single'} real host holds absent a2 and resumes with its own second-round answer`,t=>{
  const f=fixture(t,batch,batch),first=f.drive(f.plan());
  assert.equal(first.status,0,first.stderr);
  const result=JSON.parse(first.stdout).result;
  assert.equal(result.code,'revision_answer_required',first.stdout);
  assert.match(first.stderr,/应答 develop/);assert.match(first.stderr,/develop-a2\.json/);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 42;\n');
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify({...answer,edits:{'target.mjs':'second.txt'}}));
  fs.writeFileSync(path.join(f.answers,'second.txt'),'export const value = 43;\n');f.review('approved');
  const second=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host'}));
  assert.equal(second.status,0,second.stderr);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 43;\n');
  let result2=JSON.parse(second.stdout).result;
  if(batch)for(let n=0;n<4&&result2.state!=='run_done';n++){
    const next=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host'}));
    assert.equal(next.status,0,next.stderr);result2=JSON.parse(next.stdout).result;
  }
  assert.equal(result2.state,batch?'run_done':'fixture_completed',second.stdout);
  // Both drivers recorded handing the revision to the session; analysis paired it with
  // the member run's next host operation (dogfood 2026-12-10: coding time was invisible).
  const logged=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(logged.filter(r=>r.event==='session_handoff').map(r=>[r.work_kind,r.run_id]),[['revision',result.identity.runId]]);
  const work=analyzeRunRows(logged).sessionWork;
  assert.equal(work.kinds.revision.count,1);assert.equal(work.unpaired,0);
  if(batch){
    assert.match(second.stderr,/应答 qa_assess/);
    assert.match(second.stderr,/检查结束.*value.*passed/,'actual QA command supplies the passed result');
    const rows=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(rows.some(row=>row.node==='N6'&&row.event==='test_run'&&row.phase==='complete'&&row.result==='PASS'));
  }
});

test('v2 protected provider real host dispatches two fresh independent reviews after a rejected first round',t=>{
  const f=fixture(t),bin=path.join(f.root,'bin'),witness=path.join(f.root,'protected-dispatch.jsonl');
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,development:'provider'}));
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.json'),JSON.stringify({version:1,runtimes:{available:'codex'},
    roles:{coder:{adapter:'codex-cli'},reviewer:{adapter:'codex-cli'}}}));
  fs.writeFileSync(path.join(f.root,'protected.json'),JSON.stringify({model:'fixture',timeoutMs:5000,
    checkCommands:[{id:'syntax',command:[process.execPath,'--check','target.mjs']}]}));
  // Only fixture Node processes run. The sandbox shim verifies the formal
  // profile/command arguments; this witness does not test native OS isolation.
  fs.writeFileSync(path.join(bin,'codex'),`#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict');
const args=process.argv.slice(2),witness=${JSON.stringify(witness)};
const record=row=>fs.appendFileSync(witness,JSON.stringify(row)+'\\n');
if(args[0]==='sandbox'){
  assert.equal(args[args.indexOf('-P')+1],'cm-specs');assert(args.includes('--include-managed-config'));
  const settings=args.filter((_,index)=>args[index-1]==='-c');
  assert(settings.includes('default_permissions="cm-specs"'));
  assert(settings.some(value=>value.startsWith('permissions.cm-specs=')&&value.includes('network={enabled=false}')));
  const command=args.slice(args.indexOf('--')+1);assert.deepEqual(command,[${JSON.stringify(process.execPath)},'--check','target.mjs']);
  record({type:'check'});const checked=cp.spawnSync(command[0],command.slice(1),{cwd:process.cwd(),encoding:'utf8'});
  process.stdout.write(checked.stdout??'');process.stderr.write(checked.stderr??'');process.exit(checked.status??1);
}
let prompt='';process.stdin.on('data',part=>prompt+=part);process.stdin.on('end',()=>{
  let value,thread;
  if(prompt.includes('<cm-developer-data-json>')){
    const data=JSON.parse(prompt.split('<cm-developer-data-json>\\n')[1].split('\\n')[0]),attempt=data.identity.attempt;
    assert.deepEqual(data.scope,['target.mjs']);assert.equal(data.specification.task.id,'T-001');
    const settings=args.filter((_,index)=>args[index-1]==='-c');assert(settings.includes('default_permissions="cm-specs"'));
    assert(args.includes('--output-schema'));record({type:'develop',attempt});
    fs.writeFileSync('target.mjs','export const value = '+(41+attempt)+';\\n');
    value={outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
      retrospective:{status:'no_new_lesson',candidates:[],reason:null}};thread='fixture-protected-author-'+attempt;
  }else{
    const data=JSON.parse(prompt.split('<cm-review-data-json>\\n')[1]),attempt=data.reviewPackage.identity.attempt;
    assert.equal(args[args.indexOf('--sandbox')+1],'read-only');
    if(attempt===2)assert.equal(data.priorReview.verdict,'changes_requested');
    thread='fixture-protected-independent-review-'+attempt;
    value={verdict:attempt===1?'changes_requested':'approved',packageDigest:data.reviewPackage.packageDigest,
      examinedPaths:data.examinedPaths,findings:attempt===1?[{id:'F1',severity:'P2',path:'target.mjs',
      message:'Use the revised constant',evidence:'First synthetic review rejects 42'}]:[],summary:'Synthetic independent review'};
    record({type:'review',attempt,thread,verdict:value.verdict,packageDigest:value.packageDigest});
  }
  for(const event of [{type:'thread.started',thread_id:thread},{type:'turn.started'},
    {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(value)}},{type:'turn.completed'}])
    process.stdout.write(JSON.stringify(event)+'\\n');
});
`,{mode:0o700});
  const result=f.drive(f.plan({permissions:['--review-config','review.json','--protected-config','protected.json']}));
  assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).result.state,'fixture_completed',result.stdout);
  const dispatched=fs.readFileSync(witness,'utf8').trim().split('\n').map(JSON.parse),reviews=dispatched.filter(row=>row.type==='review');
  assert.deepEqual(dispatched.filter(row=>row.type==='develop').map(row=>row.attempt),[1,2]);
  assert.deepEqual(reviews.map(row=>[row.attempt,row.verdict]),[[1,'changes_requested'],[2,'approved']]);
  assert.equal(new Set(reviews.map(row=>row.thread)).size,2);assert.notEqual(reviews[0].packageDigest,reviews[1].packageDigest);
  assert.equal(dispatched.filter(row=>row.type==='check').length,2,'both rounds run the real syntax command; the new run completes on the reviewed checks');
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 43;\n');
  assert.match(fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8'),/\[x\] T-001/);
  const state=JSON.parse(fs.readFileSync(path.join(f.specsDir,'.reviews','.execution',identity.runId,'state.json')));
  const registrations=state.records.filter(row=>row.payload.type==='review-invocation-registered');
  assert.deepEqual(registrations.map(row=>row.payload.binding.identity.attempt),[1,2]);
  assert.equal(new Set(registrations.map(row=>row.payload.binding.invocationId)).size,2);
  for(const row of registrations){assert.equal(Object.hasOwn(row.payload,'grant'),false);assert.equal(Object.hasOwn(row.payload,'authorizationAt'),false);}
  assert.equal(state.records[0].payload.config.controlPolicy.development,'provider','v2 is bound in the actual durable run');
});
test('v2 disabled QA still assesses mandatory feature completion and cannot report run_done or passed',t=>{
  const f=fixture(t,true);f.review('approved');
  let r=f.drive(f.plan());assert.equal(r.status,0,r.stderr);
  let result=JSON.parse(r.stdout).result,combined=r.stderr;
  for(let n=0;n<3&&result.code!=='qa_triggered';n++){
    r=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host'}));assert.equal(r.status,0,r.stderr);
    result=JSON.parse(r.stdout).result;combined+=r.stderr;
  }
  // qa:"disabled": the host confirms the read-only assessment itself; the decision is still made.
  assert.doesNotMatch(combined,/应答 qa_assess/);
  assert.equal(result.code,'qa_triggered',JSON.stringify(result));assert.equal(result.pendingAction,'qa_execution');
  assert.notEqual(result.state,'run_done');
  const rows=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(row=>row.event==='qa'&&row.status==='triggered'&&row.reason==='feature_complete'));
  assert.equal(rows.some(row=>row.node==='N6'&&row.event==='test_run'&&row.phase==='complete'&&row.result==='PASS'),false);
});
test('regression: single-task v2 without --workflow-config still decides QA instead of stalling at qa_decision_required',t=>{
  const f=fixture(t);f.review('approved');
  let r=f.drive(f.plan());assert.equal(r.status,0,r.stderr);
  let result=JSON.parse(r.stdout).result,combined=r.stderr;
  for(let n=0;n<3&&!['qa_triggered','qa_decision_required'].includes(result.code);n++){
    r=f.drive(f.plan({mode:'resume'}));assert.equal(r.status,0,r.stderr);
    result=JSON.parse(r.stdout).result;combined+=r.stderr;
  }
  assert.notEqual(result.code,'qa_decision_required',JSON.stringify(result));
  // qa:"disabled": the host confirms the read-only assessment itself; the decision is still made.
  assert.doesNotMatch(combined,/应答 qa_assess/);
  // 唯一任务完成即 feature 完成：必需 QA 被触发，但 disabled 没有执行器，停在 qa_execution，不能报 run_done。
  assert.equal(result.code,'qa_triggered',JSON.stringify(result));assert.equal(result.pendingAction,'qa_execution');
});

test('regression: serial batch member with workflows[key]:null still gets the implicit QA decision',t=>{
  const f=fixture(t,true);f.review('approved');
  const run=path.join(f.root,'run.json'),config=JSON.parse(fs.readFileSync(run,'utf8'));
  config.workflows[key]=null;fs.writeFileSync(run,JSON.stringify(config));
  let r=f.drive(f.plan());assert.equal(r.status,0,r.stderr);
  let result=JSON.parse(r.stdout).result,combined=r.stderr;
  for(let n=0;n<3&&result.code!=='qa_triggered';n++){
    r=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host'}));assert.equal(r.status,0,r.stderr);
    result=JSON.parse(r.stdout).result;combined+=r.stderr;
  }
  // qa:"disabled": the host confirms the read-only assessment itself; the decision is still made.
  assert.doesNotMatch(combined,/应答 qa_assess/);
  assert.equal(result.code,'qa_triggered',JSON.stringify(result));assert.equal(result.pendingAction,'qa_execution');
});

test('batch refuses reviewContinuation:"auto" before starting the host; manual is accepted like an absent field',t=>{
  const f=fixture(t,true);fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,reviewContinuation:'auto'}));
  const r=f.drive(f.plan());assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/invalid_arguments: 批次成员不支持第三次受控审查/);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
  // The host itself refuses the same policy when it is launched without the driver.
  const direct=spawnSync(process.execPath,[fileURLToPath(new URL('./cm-ai-batch-host.mjs',import.meta.url)),'serve','--config',path.join(f.root,'run.json'),
    '--host-context','v2-fixture-host','--control-config',path.join(f.root,'control.json'),'--review-config',path.join(f.root,'review.json')],
    {encoding:'utf8',timeout:60000,env:f.env,input:''});
  assert.notEqual(direct.status,0,direct.stdout);assert.match(direct.stdout+direct.stderr,/invalid_arguments/);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,reviewContinuation:'manual'}));
  const manual=f.drive(f.plan());assert.doesNotMatch(manual.stderr,/invalid_arguments/,manual.stderr);
});
// The new-run reviewContinuation default never reaches batch members: with the field
// omitted, every member saves the policy exactly as given (no auto, no refusal).
test('batch members never save the reviewContinuation default',t=>{
  const f=fixture(t,true);
  const r=f.drive(f.plan());assert.doesNotMatch(r.stderr,/invalid_arguments/,r.stderr);
  const root=path.join(f.specsDir,'.reviews/.execution'),runs=fs.readdirSync(root);
  assert(runs.length>0,'the batch created member runs');
  for(const run of runs){
    const state=JSON.parse(fs.readFileSync(path.join(root,run,'state.json'),'utf8'));
    assert.deepEqual(state.records[0].payload.config.controlPolicy,policy,run);
  }
});
test('batch refuses unavailable QA Fix mode before starting the host',t=>{
  const f=fixture(t,true);fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,qa:'run',qaFix:'auto'}));
  const r=f.drive(f.plan());assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/invalid_arguments/);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
});


test('completion_rework keeps the original run and failure, requires fresh a2 review (real CLI)',t=>withFreshCompletionChecks(()=>(t=>{
  const f=fixture(t);f.review('approved');
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),'  -   [ ]   T-001：fixture\n\n```md\n- [ ] T-001: example\n```\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',taskGrammar:2,
    features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const marker=path.join(f.root,'checks-pass');fs.writeFileSync(marker,'pass');
  const checks=[{id:'gate',command:[process.execPath,'-e',`process.exit(require('node:fs').existsSync(${JSON.stringify(marker)})?0:1)`]}];
  const run=(op,extra={})=>{const r=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',checks,...extra}),op);
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout).result;};
  const delivered=run('start',{mode:'create',originalHostContext:undefined});
  const pkg=delivered.packageDigest;assert.equal(run('decision',{packageDigest:pkg}).state,'approved');
  const reviewDir=path.join(f.specsDir,'.reviews'),r1=path.join(reviewDir,'work-T-001-r1.md');
  const handoff=path.join(reviewDir,'work-T-001-a1-handoff.json');
  const oldReview=fs.readFileSync(r1),oldHandoff=fs.readFileSync(handoff);
  fs.rmSync(marker);assert.equal(run('complete',{packageDigest:pkg}).code,'completion_checks_changed');
  const status=run('status'),target=status.controlTarget;
  assert.equal(run('completion_rework',{reason:'Fix the failed test',expectedControl:{...target,revision:'0'.repeat(64)}}).code,'snapshot_changed');
  const store=path.join(f.specsDir,'.reviews/.execution',identity.runId,'state.json');
  const blockedBytes=fs.readFileSync(store);
  const reject=(expected)=>{
    const result=run('completion_rework',{reason:'Fix the failed test',expectedControl:target});
    assert.equal(result.code,expected);assert.deepEqual(fs.readFileSync(store),blockedBytes);
  };
  const r2=path.join(reviewDir,'work-T-001-r2.md');fs.writeFileSync(r2,'occupied');
  reject('completion_rework_evidence_exists');fs.rmSync(r2);
  const source=path.join(f.codeProject,'target.mjs'),beforeSource=fs.readFileSync(source);
  fs.appendFileSync(source,'// drift\n');
  assert.equal(run('completion_rework',{reason:'Fix the failed test',expectedControl:target}).outcome,'rejected');
  assert.deepEqual(fs.readFileSync(store),blockedBytes);fs.writeFileSync(source,beforeSource);
  const rows=JSON.parse(blockedBytes).records,config=rows[0].payload.config;
  const state=readRunnerHistory(rows,config,3).state;
  for(const change of [{attempt:2},{state:'approved',code:null},{taskCommit:{}},{cancellationRequested:true},{workflowError:'workflow_error'},
    {receipt:null},{code:'completion_package_changed'}])
    assert.throws(()=>completionReworkBinding({...state,...change},config),{code:'completion_rework_unavailable'});
  assert.throws(()=>completionReworkBinding(state,{...config,controlPolicy:{...config.controlPolicy,development:'provider'}}),
    {code:'completion_rework_unavailable'},'this entry is limited to conversation-owned development');
  assert.throws(()=>completionReworkBinding(state,{...config,parallelSelection:{version:1,group:['T-001','T-002']}}),
    {code:'completion_rework_unavailable'},'batch completion rework is forbidden at the durable binding');
  const rework=run('completion_rework',{reason:'Fix the failed test',expectedControl:target});
  const reworkedRows=JSON.parse(fs.readFileSync(store)).records;
  assert.equal(reworkedRows.at(-1).payload.type,'completion-rework-requested');
  assert.equal(readRunnerHistory(reworkedRows,config,3).state.priorReview.verdict,'approved');
  const reworkedState=readRunnerHistory(reworkedRows,config,3).state;
  assert.equal(pendingDevelopStart(reworkedState),'reviewed_package');
  const {receipts:ignoredReceipts,...slimReworked}=reworkedState;
  assert.equal(pendingDevelopStart(slimReworked),'reviewed_package','compact live states match replay without a receipts array');
  const oldOwner={snapshot:{identity:{runId:identity.runId},records:reworkedRows},history:{supersession:null}};
  const successor={snapshot:{identity:{runId:'successor'},records:[]},history:{supersession:{previousRunIds:[identity.runId]}}};
  assert.equal(activeCompletionReworkOwner([oldOwner,successor]),null,'retired evidence is retained but does not own successor gates');
  const freshOwner={...successor,snapshot:{...successor.snapshot,records:reworkedRows}};
  assert.equal(activeCompletionReworkOwner([oldOwner,freshOwner]).identity.runId,'successor');
  for(const field of ['failedCheckpointDigest','packageDigest','receiptDigest','artifactDigest','handoffDigest']){
    const forged=structuredClone(reworkedRows);forged.at(-1).payload[field]='0'.repeat(64);
    let previous=null;for(const row of forged){row.previousDigest=previous;const {digest:old,...body}=row;row.digest=digest(body);previous=row.digest;}
    assert.throws(()=>readRunnerHistory(forged,config,3),{code:'runner_history_mismatch'});
  }

  assert.equal(rework.state,'changes_requested');assert.equal(rework.identity.attempt,2);
  assert.deepEqual(fs.readFileSync(r1),oldReview);assert.deepEqual(fs.readFileSync(handoff),oldHandoff);
  assert.equal(run('completion_rework',{reason:'Duplicate',expectedControl:target}).code,'snapshot_changed');
  const beforeMissing=fs.readFileSync(store);
  const missing=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',checks}),'start');
  assert.equal(missing.status,2);assert.match(missing.stderr,/develop-a2/);assert.deepEqual(fs.readFileSync(store),beforeMissing);
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify(answer));fs.writeFileSync(marker,'pass');
  assert.equal(run('start').code,'develop_unchanged_after_review','unchanged approved artifact cannot spend r2');
  fs.writeFileSync(path.join(f.answers,'target.txt'),'export const value = 43;\n');
  const revised=run('start');assert.equal(revised.identity.attempt,2);assert.notEqual(revised.packageDigest,pkg);
  assert.equal(run('complete',{identity:{...identity,attempt:2},packageDigest:pkg}).code,'stale_completion');
  const revisedHandoff=path.join(reviewDir,'work-T-001-a2-handoff.json');
  const handoffSha=digestForFile(revisedHandoff);
  fs.writeFileSync(r2,oldReview.toString().replace('attempt: 1','attempt: 2').replace('round: 1','round: 2')
    .replace('a1-handoff.json','a2-handoff.json').replace(/handoff_sha256: [a-f0-9]{64}/,'handoff_sha256: '+handoffSha));
  assert.throws(()=>checkN5({handoff:revisedHandoff,reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot:f.codeProject}),/completion rework/,
    'a forged r2 cannot stand in for the real second review');
  fs.writeFileSync(r1,oldReview.toString().replace('verdict: approved','verdict: changes_requested').replace('blocking_findings: 0','blocking_findings: 1'));
  assert.throws(()=>checkN5({handoff:revisedHandoff,reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot:f.codeProject}),/completion rework/,
    'changing a textual r1 verdict cannot downgrade to legacy gates');
  const originalA2=fs.readFileSync(revisedHandoff),withoutMarker=JSON.parse(originalA2);
  withoutMarker.evidence=withoutMarker.evidence.filter(x=>!x.startsWith('cm-completion-rework-v1: '));
  fs.writeFileSync(revisedHandoff,JSON.stringify(withoutMarker,null,2)+'\n');
  fs.writeFileSync(r2,fs.readFileSync(r2,'utf8').replace(/handoff_sha256: [a-f0-9]{64}/,'handoff_sha256: '+digestForFile(revisedHandoff)));
  assert.throws(()=>checkN5({handoff:revisedHandoff,reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot:f.codeProject}),/completion rework/,
    'removing the marker cannot downgrade the retained JS owner');
  const alias=path.join(f.root,'app-alias');fs.symlinkSync(f.codeProject,alias,'dir');
  for(const projectRoot of [f.codeProject+'/',f.codeProject+'/.',path.relative(process.cwd(),f.codeProject),alias])
    assert.throws(()=>checkN5({handoff:revisedHandoff,reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot}),/completion rework/,
      'aliases of the same root must still find its owner');

  delete withoutMarker.implementation_sha256;fs.writeFileSync(revisedHandoff,JSON.stringify(withoutMarker,null,2)+'\n');
  fs.writeFileSync(r2,fs.readFileSync(r2,'utf8').replace(/handoff_sha256: [a-f0-9]{64}/,'handoff_sha256: '+digestForFile(revisedHandoff)));
  assert.throws(()=>checkN5({handoff:revisedHandoff,reviewsDir:reviewDir,feature:'work',task:'T-001',allowLegacyUnbound:true}),/completion rework/,
    'omitting projectRoot and enabling legacy unbound cannot hide a retained owner');
  fs.writeFileSync(revisedHandoff,originalA2);fs.writeFileSync(r1,oldReview);fs.rmSync(r2);

  assert.equal(run('decision',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'approved');
  checkN5({handoff:path.join(reviewDir,'work-T-001-a2-handoff.json'),reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot:f.codeProject});
  checkN5({handoff:revisedHandoff,reviewsDir:path.relative(process.cwd(),reviewDir),feature:'work',task:'T-001',projectRoot:f.codeProject});
  const registeredR2=fs.readFileSync(r2);
  fs.writeFileSync(r2,registeredR2.toString().replace(/Registered receipt: [a-f0-9]{64}/,'Registered receipt: '+'0'.repeat(64)));
  assert.throws(()=>checkN5({handoff:revisedHandoff,reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot:f.codeProject}),/completion rework/);
  fs.writeFileSync(r2,registeredR2);

  const completed=run('complete',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest});
  assert.equal(completed.state,'fixture_completed',JSON.stringify(completed));
  assert.ok(fs.existsSync(path.join(reviewDir,'work-T-001-r2.md')));
  const finalRows=JSON.parse(fs.readFileSync(store)).records;
  for(let n=1;n<=finalRows.length;n++)readRunnerHistory(finalRows.slice(0,n),config,3);
  assert.deepEqual(finalRows.slice(0,rows.length),rows,'all previous failure and review records unchanged');
  assert.deepEqual(fs.readFileSync(r1),oldReview);assert.deepEqual(fs.readFileSync(handoff),oldHandoff);
})(t)));


// review-capacity: an approved a1 package too large to repeat inline is stored
// once and referenced by its review checkpoint; the N5 owner gate must still
// find that original approved review instead of reporting it missing.
test('review-capacity: completion rework gate resolves a referenced a1 review package',t=>withFreshCompletionChecks(()=>(t=>{
  const f=fixture(t);f.review('approved');
  fs.writeFileSync(path.join(f.answers,'target.txt'),'export const value = 42;\n//'+'x'.repeat(600*1024)+'\n');
  const marker=path.join(f.root,'checks-pass');fs.writeFileSync(marker,'pass');
  const checks=[{id:'gate',command:[process.execPath,'-e',`process.exit(require('node:fs').existsSync(${JSON.stringify(marker)})?0:1)`]}];
  const run=(op,extra={})=>{const r=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',checks,...extra}),op);
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout).result;};
  const delivered=run('start',{mode:'create',originalHostContext:undefined});
  assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
  const pkg=delivered.packageDigest;assert.equal(run('decision',{packageDigest:pkg}).state,'approved');
  const store=path.join(f.specsDir,'.reviews/.execution',identity.runId,'state.json');
  const records=()=>JSON.parse(fs.readFileSync(store)).records;
  assert.ok(records().some(row=>row.payload.packageMaterial===true),'a1 package is archived once');
  assert.ok(records().some(row=>row.payload.packageRef&&row.payload.checkpoint.receipt),'the approved review checkpoint references it');
  fs.rmSync(marker);assert.equal(run('complete',{packageDigest:pkg}).code,'completion_checks_changed');
  const target=run('status').controlTarget;
  assert.equal(run('completion_rework',{reason:'Fix the failed test',expectedControl:target}).identity.attempt,2);
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify(answer));fs.writeFileSync(marker,'pass');
  fs.writeFileSync(path.join(f.answers,'target.txt'),'export const value = 43;\n');
  const revised=run('start');assert.equal(revised.identity.attempt,2,JSON.stringify(revised));
  assert.equal(run('decision',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'approved');
  const reviewDir=path.join(f.specsDir,'.reviews');
  checkN5({handoff:path.join(reviewDir,'work-T-001-a2-handoff.json'),reviewsDir:reviewDir,feature:'work',task:'T-001',projectRoot:f.codeProject});
  assert.equal(run('complete',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'fixture_completed');
})(t)));

test('completion_rework resumes a real interrupted a2 developer without changing r1',t=>withFreshCompletionChecks(()=>(async t=>{
  const f=fixture(t);f.review('approved');const marker=path.join(f.root,'gate');fs.writeFileSync(marker,'pass');
  const checks=[{id:'gate',command:[process.execPath,'-e',`process.exit(require('node:fs').existsSync(${JSON.stringify(marker)})?0:1)`]}];
  const run=(op,extra={})=>{const out=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',checks,...extra}),op);
    assert.ok(out.status===0||op==='status'&&out.status===1,out.stderr);return JSON.parse(out.stdout).result;};
  const pkg=run('start',{mode:'create',originalHostContext:undefined}).packageDigest;
  assert.equal(run('decision',{packageDigest:pkg}).state,'approved');fs.rmSync(marker);
  assert.equal(run('complete',{packageDigest:pkg}).code,'completion_checks_changed');
  const expectedControl=run('status').controlTarget;
  assert.equal(run('completion_rework',{reason:'Fix the failed check',expectedControl}).identity.attempt,2);
  const host=fileURLToPath(new URL('./cm-ai-host.mjs',import.meta.url));
  const child=spawn(process.execPath,[host,'serve','--config',path.join(f.root,'run.json'),'--mode','resume',
    '--host-context','v2-fixture-host','--control-config',path.join(f.root,'control.json'),
    '--original-host-context','v2-fixture-host','--runtime','codex','--review-config',path.join(f.root,'review.json')],
    {cwd:f.codeProject,env:f.env,detached:true,stdio:['pipe','pipe','pipe']});
  let buffer='',received=false,stderr='';child.stderr.on('data',part=>stderr+=part);
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('fixture host did not dispatch develop: '+stderr));},30000);
    child.stdout.on('data',part=>{buffer+=part;let newline;
      while((newline=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);let row;try{row=JSON.parse(line);}catch{continue;}
        if(row.type==='host_ready')child.stdin.write(JSON.stringify({version:2,operation:'start',requestId:'interrupted-a2',identity:{...identity,attempt:2}})+'\n');
        if(row.type==='host_request'&&row.kind==='develop'){received=true;child.kill('SIGKILL');}
      }});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',()=>{clearTimeout(timer);resolve();});
  });
  assert.ok(received,stderr);
  const store=path.join(f.specsDir,'.reviews/.execution',identity.runId,'state.json');
  const interruptedRows=JSON.parse(fs.readFileSync(store)).records,config=interruptedRows[0].payload.config;
  const history=readRunnerHistory(interruptedRows,config,3);assert.equal(history.pending.kind,'develop');
  assert.equal(pendingDevelopStart(history.state),'reviewed_package');
  const status=run('status');
  assert.equal(run('abandon_effect',{reason:'Fixture host exited before answering',expectedControl:status.controlTarget}).code,'develop_interrupted');
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify(answer));
  fs.writeFileSync(path.join(f.answers,'target.txt'),'export const value = 43;\n');fs.writeFileSync(marker,'pass');
  const revised=run('start');assert.equal(revised.state,'awaiting_review');assert.equal(revised.identity.attempt,2);
  assert.equal(run('decision',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'approved');
  assert.equal(run('complete',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'fixture_completed');
})(t)));


test('completion_rework accepts a reviewed mode-only repair (real CLI)',t=>withFreshCompletionChecks(()=>(t=>{
  const f=fixture(t);f.review('approved');const marker=path.join(f.root,'gate');fs.writeFileSync(marker,'pass');
  const checks=[{id:'gate',command:[process.execPath,'-e',`process.exit(require('node:fs').existsSync(${JSON.stringify(marker)})?0:1)`]}];
  const run=(op,extra={})=>{const out=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',checks,...extra}),op);
    assert.equal(out.status,0,out.stderr);return JSON.parse(out.stdout).result;};
  const pkg=run('start',{mode:'create',originalHostContext:undefined}).packageDigest;
  assert.equal(run('decision',{packageDigest:pkg}).state,'approved');fs.rmSync(marker);
  assert.equal(run('complete',{packageDigest:pkg}).code,'completion_checks_changed');
  assert.equal(run('completion_rework',{reason:'Repair executable permissions',expectedControl:run('status').controlTarget}).identity.attempt,2);
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify({...answer,edits:{'target.mjs':{mode:'0755'}}}));
  const before=fs.readFileSync(path.join(f.codeProject,'target.mjs'));fs.writeFileSync(marker,'pass');
  const revised=run('start');assert.equal(revised.state,'awaiting_review');assert.deepEqual(fs.readFileSync(path.join(f.codeProject,'target.mjs')),before);
  assert.equal(fs.statSync(path.join(f.codeProject,'target.mjs')).mode&0o777,0o755);
  assert.equal(run('decision',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'approved');
  assert.equal(run('complete',{identity:{...identity,attempt:2},packageDigest:revised.packageDigest}).state,'fixture_completed');
})(t)));

// Design 3.4: a session member of a v2 provider batch answers develop only live.
test('v2 provider batch with a session member refuses a plan without live develop before launch',t=>{
  const f=fixture(t,true),run=path.join(f.root,'run.json'),config=JSON.parse(fs.readFileSync(run,'utf8'));
  config.batch.memberDevelopment={[key]:'session'};fs.writeFileSync(run,JSON.stringify(config));
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,development:'provider'}));
  const r=f.drive(f.plan({permissions:['--protected-config','protected.json','--review-config','review.json']}));
  assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/1\.work\/T-001.*liveEvidence\.kinds 需要声明 develop/);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
});
// Design 3.5: a new qa:"run" batch needs every member's QA workflow; an existing batch keeps its boundary.
test('new v2 qa:"run" batch with a member lacking its QA workflow is refused with batch_workflow_missing',t=>{
  const f=fixture(t,true,true),run=path.join(f.root,'run.json'),config=JSON.parse(fs.readFileSync(run,'utf8'));
  config.workflows[key]=null;fs.writeFileSync(run,JSON.stringify(config));
  const r=f.drive(f.plan());
  assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/batch_workflow_missing: .*1\.work\/T-001.*cm-ai-batch-plan --workflow-config/);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews/.execution')),false);
  // An existing batch (its scheduler rows are in the project log) is not refused by this new check.
  fs.writeFileSync(path.join(f.specsDir,'运行日志.jsonl'),JSON.stringify({workflow:'cm-ai',event:'decision',run_id:'v2-batch-drive-run',phase:'batch_start'})+'\n');
  const resumed=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host'}));
  // The driver launches the host, which keeps judging the batch as before (here the fake log mismatches its plan).
  assert.doesNotMatch(resumed.stderr,/batch_workflow_missing/);assert.equal(JSON.parse(resumed.stdout).requestId,'drive',resumed.stderr);
});

// AI潮 specs6 (2026-10-29): every run of the batch was created with qa:"disabled"; each feature's
// last task stopped at qa_triggered/qa_execution and the project could never reach run_done.
// Such a completed run may turn QA on once: same policy except qa:"run", with a QA workflow.
const repro=async t=>{
  const f=fixture(t);f.review('approved');
  let r=f.drive(f.plan());assert.equal(r.status,0,r.stderr);
  let result=JSON.parse(r.stdout).result;
  for(let n=0;n<3&&result.code!=='qa_triggered';n++){
    r=f.drive(f.plan({mode:'resume'}));assert.equal(r.status,0,r.stderr);result=JSON.parse(r.stdout).result;
  }
  assert.equal(result.code,'qa_triggered',JSON.stringify(result));assert.equal(result.pendingAction,'qa_execution');
  fs.writeFileSync(path.join(f.root,'control-run.json'),JSON.stringify({...policy,qa:'run'}));
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify({documentationPaths:[],applicableAgentFiles:[],
    qa:{commands:[{id:'syntax',command:[process.execPath,'--check','target.mjs'],caseIds:[],reuseCheck:'syntax'}],
      environment:{kind:'web',carrier:'browser',target:'fixture-target',scope:'local'},timeoutMs:60000}}));
  return f;
};
test('a completed v2 run created with qa:"disabled" turns QA on once and reaches run_done',async t=>{
  const f=await repro(t);
  const plan=extra=>f.plan({mode:'resume',controlConfig:'control-run.json',
    permissions:['--review-config','review.json','--workflow-config','workflow.json'],...extra});
  const r=f.drive(plan());
  assert.equal(r.status,0,r.stderr);
  const result=JSON.parse(r.stdout).result;
  assert.equal(result.state,'run_done',JSON.stringify(result));
  const rows=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(row=>row.event==='test_run'&&row.phase==='complete'&&row.result==='PASS'));
  assert.equal(rows.filter(row=>row.event==='decision'&&row.phase==='qa_attach').length,1);
  // The task check result was taken over, not rerun.
  const start=rows.filter(row=>row.event==='test_run'&&row.phase==='start').at(-1);
  const report=fs.readFileSync(path.join(f.specsDir,'.reviews',`${start.operation_id}-execution.md`),'utf8');
  assert.match(report,/"reusedCheck": "syntax"/);
  const stateFile=path.join(f.specsDir,'.reviews','.execution',identity.runId,'state.json');
  const state=JSON.parse(fs.readFileSync(stateFile,'utf8'));
  assert.equal(state.records.filter(row=>row.payload.type==='qa-attached').length,1);
  assert.equal(state.records[0].payload.config.controlPolicy.qa,'disabled','the saved policy is never rewritten');
  // The upgraded run resumes with the upgraded launch; nothing new is attached.
  const again=f.drive(plan());assert.equal(again.status,0,again.stderr);
  assert.equal(JSON.parse(again.stdout).result.state,'run_done');
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile,'utf8')).records.filter(row=>row.payload.type==='qa-attached'),
    state.records.filter(row=>row.payload.type==='qa-attached'));
  // QA cannot be taken back off once it was attached.
  const back=f.drive(f.plan({mode:'resume'}));
  assert.notEqual(back.status,0);assert.match(back.stdout+back.stderr,/fingerprint_mismatch/);
});

test('turning QA on is refused before completion, with another policy change, or without a QA workflow',async t=>{
  const f=fixture(t);f.review('approved');
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify({documentationPaths:[],applicableAgentFiles:[],
    qa:{commands:[{id:'syntax',command:[process.execPath,'--check','target.mjs'],caseIds:[]}],
      environment:{kind:'web',carrier:'browser',target:'fixture-target',scope:'local'},timeoutMs:60000}}));
  const upgrade=(control,extra={})=>{fs.writeFileSync(path.join(f.root,'control-up.json'),JSON.stringify(control));
    return f.drive(f.plan({mode:'resume',controlConfig:'control-up.json',
      permissions:['--review-config','review.json','--workflow-config','workflow.json'],...extra}),'status');};
  // Created, but the task is not complete yet: review is still to come.
  f.review('changes_requested');
  let r=f.drive(f.plan());assert.equal(r.status,0,r.stderr);
  const stateFile=path.join(f.specsDir,'.reviews','.execution',identity.runId,'state.json');
  const before=fs.readFileSync(stateFile,'utf8');
  r=upgrade({...policy,qa:'run'});
  assert.notEqual(r.status,0);assert.match(r.stdout+r.stderr,/qa_attach_not_completed|fingerprint_mismatch/);
  assert.equal(fs.readFileSync(stateFile,'utf8'),before);
  // Another field changed together with qa: never an upgrade.
  r=upgrade({...policy,qa:'run',verification:'auto'});
  assert.notEqual(r.status,0);assert.match(r.stdout+r.stderr,/fingerprint_mismatch/);
  assert.equal(fs.readFileSync(stateFile,'utf8'),before);
  // qa:"run" with no QA workflow is not an upgrade either.
  fs.writeFileSync(path.join(f.root,'control-up.json'),JSON.stringify({...policy,qa:'run'}));
  r=f.drive(f.plan({mode:'resume',controlConfig:'control-up.json'}),'status');
  assert.notEqual(r.status,0);assert.match(r.stdout+r.stderr,/fingerprint_mismatch|QA 执行需要同时提供 --workflow-config/);
  assert.equal(fs.readFileSync(stateFile,'utf8'),before);
});

test('a QA upgrade is exactly saved qa:"disabled" to qa:"run", and only where the launch allows it',async()=>{
  const {isControlQaUpgrade,assertControlEntry}=await import('../runtime/js/cm-ai/control-policy.mjs');
  const snapshot=saved=>({records:[{payload:{type:'init',config:{controlPolicy:saved}}}]});
  assert.equal(isControlQaUpgrade(policy,{...policy,qa:'run'}),true);
  assert.equal(isControlQaUpgrade(policy,{...policy,qa:'run',verification:'auto'}),false);
  assert.equal(isControlQaUpgrade({...policy,qa:'run'},policy),false);
  assert.equal(isControlQaUpgrade(policy,policy),false);
  assert.equal(isControlQaUpgrade(policy,{...policy,qa:'run',qaFix:'manual'}),false);
  assert.equal(isControlQaUpgrade(null,{...policy,qa:'run'}),false);
  assert.equal(assertControlEntry(snapshot(policy),policy),null);
  assert.throws(()=>assertControlEntry(snapshot(policy),{...policy,qa:'run'}),{code:'fingerprint_mismatch'});
  assert.deepEqual(assertControlEntry(snapshot(policy),{...policy,qa:'run'},{allowQaUpgrade:true}),policy);
  assert.throws(()=>assertControlEntry(snapshot(policy),{...policy,qa:'run',verification:'auto'},{allowQaUpgrade:true}),{code:'fingerprint_mismatch'});
});

const qaWorkflow=command=>({documentationPaths:[],applicableAgentFiles:[],
  qa:{commands:[{id:'syntax',command,caseIds:[]}],environment:{kind:'web',carrier:'browser',target:'fixture-target',scope:'local'},timeoutMs:60000}});
const toTriggered=(f,extra={})=>{
  let r=f.drive(f.plan(extra));assert.equal(r.status,0,r.stderr);let result=JSON.parse(r.stdout).result;
  for(let n=0;n<3&&result.code!=='qa_triggered';n++){
    r=f.drive(f.plan({mode:'resume',...extra}));assert.equal(r.status,0,r.stderr);result=JSON.parse(r.stdout).result;
  }
  assert.equal(result.code,'qa_triggered',JSON.stringify(result));
};
for(const initial of ['qa-null','qa-config'])
test(`a completed qa:"disabled" run created with a ${initial} workflow turns QA on too`,t=>{
  const f=fixture(t);f.review('approved');
  const check=[process.execPath,'--check','target.mjs'];
  fs.writeFileSync(path.join(f.root,'workflow-initial.json'),JSON.stringify(initial==='qa-null'?{...qaWorkflow(check),qa:null}:qaWorkflow(check)));
  toTriggered(f,{permissions:['--review-config','review.json','--workflow-config','workflow-initial.json']});
  fs.writeFileSync(path.join(f.root,'control-run.json'),JSON.stringify({...policy,qa:'run'}));
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify(qaWorkflow(check)));
  const r=f.drive(f.plan({mode:'resume',controlConfig:'control-run.json',
    permissions:['--review-config','review.json','--workflow-config','workflow.json']}));
  assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).result.state,'run_done',r.stdout);
});

test('after turning QA on, a wrong QA configuration is revised on the same run and QA then passes',t=>{
  const f=fixture(t);f.review('approved');toTriggered(f);
  fs.writeFileSync(path.join(f.root,'control-run.json'),JSON.stringify({...policy,qa:'run'}));
  fs.writeFileSync(path.join(f.root,'workflow-wrong.json'),JSON.stringify(qaWorkflow([path.join(f.root,'missing-command')])));
  const upgraded=f.drive(f.plan({mode:'resume',controlConfig:'control-run.json',
    permissions:['--review-config','review.json','--workflow-config','workflow-wrong.json']}));
  assert.equal(upgraded.status,0,upgraded.stderr);
  assert.equal(JSON.parse(upgraded.stdout).result.code,'qa_result_blocked',upgraded.stdout);
  const status=f.drive(f.plan({mode:'resume',controlConfig:'control-run.json',
    permissions:['--review-config','review.json','--workflow-config','workflow-wrong.json']}),'status');
  assert.equal(status.status,0,status.stderr);
  const target=JSON.parse(status.stdout).result.launchControlTarget;assert.ok(target,status.stdout);
  fs.writeFileSync(path.join(f.root,'launch-target.json'),JSON.stringify(target));
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify(qaWorkflow([process.execPath,'--check','target.mjs'])));
  const revised=f.drive(f.plan({mode:'resume',controlConfig:'control-run.json',
    permissions:['--review-config','review.json','--workflow-config','workflow.json','--revise-qa-config','workflow-wrong.json',
      '--qa-config-revision-reason','QA 命令填错，改为语法检查','--expected-control','launch-target.json']}));
  assert.equal(revised.status,0,revised.stderr);
  assert.equal(JSON.parse(revised.stdout).result.state,'run_done',revised.stdout);
  const again=f.drive(f.plan({mode:'resume',controlConfig:'control-run.json',
    permissions:['--review-config','review.json','--workflow-config','workflow.json']}));
  assert.equal(again.status,0,again.stderr);assert.equal(JSON.parse(again.stdout).result.state,'run_done');
});

test('third controlled review via the driver: no creation switch, grant once, answer from its own file (real CLI)',t=>withFreshCompletionChecks(()=>(t=>{
  const f=fixture(t);
  // New runs default to the automatic continuation; manual opts out and keeps the launch grant.
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,reviewContinuation:'manual'}));
  const write=(name,value)=>{fs.writeFileSync(path.join(f.answers,`${name}.txt`),`export const value = ${value};\n`);
    return {...answer,edits:{'target.mjs':`${name}.txt`}};};
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify(write('round2',43)));
  const base=['--review-config','review.json'];
  const created=f.drive(f.plan({permissions:base}));
  assert.equal(created.status,0,created.stderr);assert.equal(JSON.parse(created.stdout).result.code,'review_limit',created.stdout);
  assert.match(created.stderr,/决策卡（只读/);
  const status=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',permissions:base}),'status');
  assert.equal(status.status,0,status.stderr);
  fs.writeFileSync(path.join(f.root,'launch-target.json'),JSON.stringify(JSON.parse(status.stdout).result.launchControlTarget));
  const grantPlan=f.plan({mode:'resume',originalHostContext:'v2-fixture-host',permissions:[...base,'--expected-control','launch-target.json',
    '--review-continuation','--review-continuation-reason','Owner disputes round two; one bounded correction']});
  const combined=f.drive(grantPlan);assert.equal(combined.status,2);assert.match(combined.stderr,/授权与推进分两次/);
  const granted=f.drive(grantPlan,'status');
  assert.equal(granted.status,0,granted.stderr);assert.equal(JSON.parse(granted.stdout).result.state,'changes_requested',granted.stdout);
  // The continuation never reuses the round-2 answer the driver already applied.
  const refused=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',permissions:base}));
  assert.equal(refused.status,2,refused.stdout);assert.match(refused.stderr,/develop-a2-continuation\.json/);
  fs.writeFileSync(path.join(f.answers,'develop-a2-continuation.json'),JSON.stringify(write('continuation',44)));
  f.review('approved');
  const done=f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',permissions:base}));
  assert.equal(done.status,0,done.stderr);
  assert(['fixture_completed','run_done'].includes(JSON.parse(done.stdout).result.state),done.stdout);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 44;\n');
  assert(fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8').includes('[x]'));
})(t)));

// dogfood 2026-12-10（Wue 14.ideas-pond）：7 个任务因 review_limit 人工重开 24 次，手动续审一次没被用上。
// 策略 reviewContinuation:"auto" 时由运行自己拿这一次续审：驾驶员不带任何授权参数，下一步直接要补正答案。
test('policy reviewContinuation:"auto" via the driver: no grant flags, the next step asks for the continuation answer (real CLI)',t=>withFreshCompletionChecks(()=>(t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,reviewContinuation:'auto'}));
  const write=(name,value)=>{fs.writeFileSync(path.join(f.answers,`${name}.txt`),`export const value = ${value};\n`);
    return {...answer,edits:{'target.mjs':`${name}.txt`}};};
  fs.writeFileSync(path.join(f.answers,'develop-a2.json'),JSON.stringify(write('round2',43)));
  const base=['--review-config','review.json'];
  const created=f.drive(f.plan({permissions:base}));
  assert.equal(created.status,0,created.stderr);
  const stopped=JSON.parse(created.stdout).result;
  assert.equal(stopped.state,'changes_requested',created.stdout);assert.equal(stopped.code,'revision_answer_required');
  assert.deepEqual(stopped.reviewContinuationAuto,{granted:true,code:null,round1Blocking:1,round2Blocking:1});
  assert.match(created.stderr,/下一步：继续｜两轮审查都要求修改；策略 reviewContinuation:"auto" 已自动授权第三次受控审查.*answers\/develop-a2-continuation\.json/);
  assert.doesNotMatch(created.stderr,/决策卡（只读/);
  // The continuation never reuses the round-2 answer the driver already applied.
  const resume=()=>f.drive(f.plan({mode:'resume',originalHostContext:'v2-fixture-host',permissions:base}));
  const refused=resume();
  assert.equal(refused.status,2,refused.stdout);assert.match(refused.stderr,/develop-a2-continuation\.json/);
  fs.writeFileSync(path.join(f.answers,'develop-a2-continuation.json'),JSON.stringify(write('continuation',44)));
  f.review('approved');
  const done=resume();
  assert.equal(done.status,0,done.stderr);
  assert(['fixture_completed','run_done'].includes(JSON.parse(done.stdout).result.state),done.stdout);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 44;\n');
  assert(fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8').includes('[x]'));
  // The real driver recorded handing the continuation to the session, and analysis
  // paired it with the run's next host operation (dogfood 2026-12-10: coding time was invisible).
  const rows=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.filter(r=>r.event==='session_handoff').map(r=>r.work_kind),['continuation']);
  const work=analyzeRunRows(rows).sessionWork;
  assert.equal(work.paired,1);assert.equal(work.kinds.continuation.count,1);assert.equal(work.unpaired,0);
})(t)));

// 2026-12-07 使用方反馈（CM 0.26，需求 25070284）：交付流水线用 qa:"disabled" 建运行，QA 由后面的联调、提测负责；
// 功能最后一个任务、连续第五个未 QA 的任务都会触发必需 QA，没有执行器就停在 qa_triggered 等人，无人值守时卡死。
// disabled 的停机是明文约定（上面的用例），不改；qa:"external" 是建运行时的显式选择：必需 QA 记为按策略跳过，运行继续。
// earlier: 本功能里已勾选、没有任何 QA 记录的任务数；tasks: 本次要跑的任务（最后一个之后还可留一个不跑的任务）。
function externalFixture(t,{batch=false,earlier=0,tasks=['T-001'],later=false}={}){
  const f=fixture(t,batch);f.review('approved');
  const workflow={qa:null,documentationPaths:[],applicableAgentFiles:[]};
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify({...policy,qa:'external'}));
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify(workflow));
  // The host confirms qa_assess itself under this policy: the driver must not ask for the answer.
  fs.rmSync(path.join(f.answers,'qa-assess.json'));
  const done=Array.from({length:earlier},(_,index)=>`- [x] T-9${String(index+1).padStart(2,'0')}: earlier\n`).join('');
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),done+tasks.map(id=>`- [ ] ${id}: fixture\n`).join('')+(later?'- [ ] T-999: later\n':''));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const file=id=>id===tasks[0]?'target':`target-${id.toLowerCase()}`;
  const run=path.join(f.root,'run.json'),config=JSON.parse(fs.readFileSync(run,'utf8'));
  if(batch){
    config.batch.tasks=tasks.map(id=>({feature:'1.work',taskId:id,scope:[`${file(id)}.mjs`],requirements:['requirements.md']}));
    config.workflows=Object.fromEntries(tasks.map(id=>[`1.work/${id}`,workflow]));
    for(const id of tasks){
      const answers=path.join(f.root,'answers','1.work',id);fs.mkdirSync(answers,{recursive:true});
      fs.writeFileSync(path.join(answers,'develop.json'),JSON.stringify({...answer,edits:{[`${file(id)}.mjs`]:`${file(id)}.txt`}}));
      fs.writeFileSync(path.join(answers,`${file(id)}.txt`),'export const value = 42;\n');
      fs.writeFileSync(path.join(answers,'documentation-inspect.json'),JSON.stringify({status:'completed',reason:'Fixture inspected'}));
    }
  }else config.identity={...identity,taskId:tasks[0]};
  fs.writeFileSync(run,JSON.stringify(config));
  const plan=extra=>f.plan({...(batch?{checks:Object.fromEntries(tasks.map(id=>[`1.work/${id}`,[{id:'syntax',command:[process.execPath,'--check',`${file(id)}.mjs`]}]]))}
    :{permissions:['--review-config','review.json','--workflow-config','workflow.json']}),...extra});
  // Drive until the run leaves the task: run_done, or the hand-over to the next task.
  const finish=()=>{
    let r=f.drive(plan());assert.equal(r.status,0,r.stderr);
    let result=JSON.parse(r.stdout).result,stderr=r.stderr;
    for(let n=0;n<4&&result.state!=='run_done'&&result.pendingAction!=='start_next_task';n++){
      r=f.drive(plan({mode:'resume',originalHostContext:'v2-fixture-host'}));assert.equal(r.status,0,r.stderr);
      result=JSON.parse(r.stdout).result;stderr+=r.stderr;
    }
    const rows=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    return {result,stderr,rows,qa:rows.filter(row=>row.event==='qa'&&row.node==='N6'),fixture:f};
  };
  return {...f,finish,plan,workflow};
}
const policySkipped=(out,triggers)=>{
  assert.deepEqual(out.result.qaSkippedByPolicy,{policy:'external',triggers},JSON.stringify(out.result));
  // Never a QA PASS: no QA round ran, the host answered the read-only assessment itself.
  assert.equal(out.rows.some(row=>row.event==='test_run'),false);
  assert.equal(out.qa.some(row=>row.status==='triggered'),false);
  assert.doesNotMatch(out.stderr,/应答 qa_assess/);
  assert.match(out.stderr,/QA SKIPPED（策略 qa:"external"：必需 QA 未在本运行执行，不是 PASS）/);
};
const finalized=(out,taskId)=>{
  assert.equal(out.result.state,'run_done',JSON.stringify(out.result));
  const done=out.rows.filter(row=>row.event==='run_done');
  assert.deepEqual(done.map(row=>[row.task,row.qa_skipped_by_policy]),[[taskId,'external']]);
  assert.match(done[0].detail,/必需 QA 按策略 qa:"external" 未在本运行执行，不是 QA PASS/);
  assert.equal(out.result.completion.feature.qa.byPolicy,'external');assert.notEqual(out.result.completion.feature.status,'passed');
  assert.deepEqual([out.result.completion.run.status,out.result.completion.run.reason],['finalized','qa_skipped_by_policy']);
  assert.match(out.stderr,/本运行收尾：已收尾（必需 QA 按策略未执行）/);
};
test('qa:"external" single task: the feature\'s last task skips its required QA by policy and reaches run_done',t=>{
  const out=externalFixture(t).finish();
  policySkipped(out,['feature_complete']);finalized(out,'T-001');
  assert.deepEqual(out.qa.map(row=>[row.task,row.status,row.reason]),[['T-001','skipped','external_qa:feature_complete']]);
  assert.match(out.stderr,/\[drive\] 下一步：完成｜/);
  // The boundary no longer sends the session back to the run for a QA that CM will not execute.
  assert.match(out.stderr,/新会话里运行：无，1\.work 的任务已全部完成；必需 QA 按策略 qa:"external" 未在 CM 执行，由后续环节负责（不是 QA PASS）/);
  assert.doesNotMatch(out.stderr,/恢复原运行核对 QA/);
  // Codex review: the exemption is bound to the owner run (frozen policy, round, package), not to the row's words.
  const f=out.fixture,row=out.qa[0],gate=()=>outstandingFeatureQa({specsDir:f.specsDir,features:[{name:'1.work',pending:0}],
    currentRunId:'a-later-run',verifyPolicySkip:verifyExternalQaSkip}).map(item=>item.status);
  assert.equal(verifyExternalQaSkip({specsDir:f.specsDir,row}),true);assert.deepEqual(gate(),[]);
  // Codex review r2: a real external run's row cannot be borrowed by another feature either.
  for(const forged of [{...row,package_digest:'b'.repeat(64)},{...row,task:'T-002'},{...row,attempt:2},{...row,run_id:'no-such-run'},
    {...row,repository_id:'other-repository'},{...row,status:'triggered'},{...row,reason:'no_fixed_trigger'},{...row,feature:'2.other'}])
    assert.equal(verifyExternalQaSkip({specsDir:f.specsDir,row:forged}),false,JSON.stringify(forged));
  // A later row for the feature that only claims the policy (its run does not exist) is held by the gate.
  // Codex review r3: never a row of another repository.
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row,repositoryId:'another-repository'}),'记录属于另一个仓库的运行');
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row,repositoryId:identity.repositoryId}),true);
  assert.equal(policySkipVerifierFor('another-repository')({specsDir:f.specsDir,row}),'记录属于另一个仓库的运行');
  assert.equal(policySkipVerifierFor(identity.repositoryId)({specsDir:f.specsDir,row}),true);
  // The row handed in must be the round's effective decision as logged, not a variant of it.
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row:{...row,reason:'external_qa:feature_complete,api'}}),'记录不是该任务轮次唯一有效的 QA 决定');
  // A duplicate row of the same round (only its reason differs) is not one effective decision.
  const log=path.join(f.specsDir,'运行日志.jsonl'),original=fs.readFileSync(log);
  fs.appendFileSync(log,JSON.stringify({...row,reason:'external_qa:feature_complete,api'})+'\n');
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),'该任务轮次的 QA 决定读不出或不止一条');assert.deepEqual(gate(),['qa_policy_skip_unverified']);
  fs.writeFileSync(log,original);
  // A later row for the feature that only claims the policy (its run does not exist) is held by the gate.
  fs.appendFileSync(log,JSON.stringify({...row,run_id:'no-such-run',decision_id:'qa-forged'})+'\n');
  assert.deepEqual(gate(),['qa_policy_skip_unverified']);
});
// Codex review r4: a feature-completion skip decided under an older approval does not close the
// feature once it was re-approved with more tasks (checked off outside N6 here).
test('qa:"external": a feature-completion skip no longer closes the feature after a re-approval adds tasks',t=>{
  const out=externalFixture(t).finish(),f=out.fixture,row=out.qa[0];
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),true);
  fs.appendFileSync(path.join(f.specsDir,'1.work/tasks.md'),'- [x] T-002: added later\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),'原运行绑定的规格已不是当前批准的版本');
  assert.deepEqual(outstandingFeatureQa({specsDir:f.specsDir,features:[{name:'1.work',pending:0}],currentRunId:'a-later-run',
    verifyPolicySkip:explainExternalQaSkip}).map(item=>item.status),['qa_policy_skip_unverified']);
  // Codex review r5: the run accepts its baseline and its last explicit rebind alike, so a current
  // approval equal to either one is current (a rebind to B, then back to the original A).
  const records=readExecutionSnapshot({specsRoot:f.specsDir,identity:{repositoryId:identity.repositoryId,runId:identity.runId}}).records;
  const manifest=JSON.parse(fs.readFileSync(path.join(f.specsDir,'.cm-specs-status'),'utf8')).specFiles.filter(item=>item.path.startsWith('1.work/'));
  const original=records[0].payload.baseline.specification.sources;
  const rebound=[...records,{payload:{type:'specification-rebound',record:{sources:manifest}}}];
  assert.equal(currentSpecification(rebound,f.specsDir,'1.work'),true,'current approval equals the last rebind');
  const back=[...records,{payload:{type:'specification-rebound',record:{sources:original.map(item=>({...item,sha256:'0'.repeat(64)}))}}}];
  assert.equal(currentSpecification(back,f.specsDir,'1.work'),false);
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8').replace('- [x] T-002: added later\n',''));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  assert.equal(currentSpecification(back,f.specsDir,'1.work'),true,'current approval equals the baseline despite a later rebind');
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),true);
});
// Codex review r3: "feature_complete" in a row is a claim; the host's own evidence is the tasks.md
// bytes the run's completion wrote. A real mid-feature skip rewritten to claim feature completion
// (its later tasks checked off outside N6) is refused.
test('qa:"external": a mid-feature skip rewritten as feature completion is refused by the completion evidence',t=>{
  const out=externalFixture(t,{earlier:4,tasks:['T-005'],later:true}).finish(),f=out.fixture,row=out.qa[0];
  assert.equal(row.reason,'external_qa:five_tasks_without_qa');
  const log=path.join(f.specsDir,'运行日志.jsonl');
  fs.writeFileSync(log,fs.readFileSync(log,'utf8').replace('"reason":"external_qa:five_tasks_without_qa"','"reason":"external_qa:feature_complete"'));
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8').replace('- [ ] T-999','- [x] T-999'));
  const forged={...row,reason:'external_qa:feature_complete'};
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row:forged}),'原运行勾选该任务后功能仍有未完成任务，不是功能收尾');
  assert.deepEqual(outstandingFeatureQa({specsDir:f.specsDir,features:[{name:'1.work',pending:0}],currentRunId:'a-later-run',
    verifyPolicySkip:explainExternalQaSkip}).map(item=>item.status),['qa_policy_skip_unverified']);
});
// Codex review r2: once a later run superseded the external run (a controlled restart of the
// task), its skip no longer stands for the feature, even though its own journal is unchanged.
test('qa:"external": a skip whose run was superseded by a later run no longer closes the feature',t=>{
  const out=externalFixture(t).finish(),f=out.fixture,row=out.qa[0];
  assert.equal(verifyExternalQaSkip({specsDir:f.specsDir,row}),true);
  const owner=readExecutionSnapshot({specsRoot:f.specsDir,identity:{repositoryId:identity.repositoryId,runId:identity.runId}});
  const store=openExecutionStore({specsRoot:f.specsDir,identity:{repositoryId:identity.repositoryId,runId:'v2-drive-run-restart'},
    fingerprints:owner.fingerprints,create:true});
  try{
    let current=store.snapshot();
    current=store.append({id:'init',kind:'result',payload:{type:'init'},expectedRevision:current.revision});
    store.append({id:'superseded',kind:'result',expectedRevision:current.revision,payload:{type:'evidence-superseded',record:{version:1,
      feature:'1.work',taskId:'T-001',newRunId:'v2-drive-run-restart',previousRunIds:[identity.runId],reason:'fixture restart',files:[],
      authorizedAt:'2026-12-07T00:00:00.000Z'}}});
  }finally{store.close();}
  assert.equal(verifyExternalQaSkip({specsDir:f.specsDir,row}),false);
  assert.match(explainExternalQaSkip({specsDir:f.specsDir,row}),/^原运行已被运行 v2-drive-run-restart 替代$/);
  assert.deepEqual(outstandingFeatureQa({specsDir:f.specsDir,features:[{name:'1.work',pending:0}],currentRunId:'a-later-run',
    verifyPolicySkip:verifyExternalQaSkip}).map(item=>item.status),['qa_policy_skip_unverified']);
  // Codex review r3: a store that cannot be read (here a permission error) cannot be ruled out either.
  fs.rmSync(path.join(f.specsDir,'.reviews','.execution','v2-drive-run-restart'),{recursive:true,force:true});
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),true);
  const locked=path.join(f.specsDir,'.reviews','.execution','locked-run');fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked,'state.json'),'{}');fs.chmodSync(locked,0o000);
  try{assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),'存档 locked-run 无法读取，不能排除它替代了原运行');}
  finally{fs.chmodSync(locked,0o700);}
  // Codex review r4: a store of this repository whose run id does not match its directory (a restored
  // backup, say) is not skipped as if it belonged to another repository.
  const misplaced=path.join(f.specsDir,'.reviews','.execution','misplaced-run');fs.rmSync(locked,{recursive:true,force:true});
  openExecutionStore({specsRoot:f.specsDir,identity:{repositoryId:identity.repositoryId,runId:'another-id'},
    fingerprints:owner.fingerprints,create:true}).close();
  fs.renameSync(path.join(f.specsDir,'.reviews','.execution','another-id'),misplaced);
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),'存档 misplaced-run 无法读取，不能排除它替代了原运行');
  // A real store of another repository sharing the specs root is skipped.
  fs.rmSync(misplaced,{recursive:true,force:true});
  openExecutionStore({specsRoot:f.specsDir,identity:{repositoryId:'another-repository',runId:'misplaced-run'},
    fingerprints:owner.fingerprints,create:true}).close();
  assert.equal(explainExternalQaSkip({specsDir:f.specsDir,row}),true);
});
test('qa:"external" single task: the fifth task without QA skips by policy and hands over to the next task',t=>{
  const out=externalFixture(t,{earlier:4,tasks:['T-005'],later:true}).finish();
  policySkipped(out,['five_tasks_without_qa']);
  assert.deepEqual([out.result.state,out.result.code,out.result.pendingAction],['fixture_completed','context_refreshed','start_next_task']);
  assert.equal(out.result.nextTask.id,'T-999');
  // The project is unfinished, so no run_done follows: the time bill comes with the hand-over, once.
  assert.match(out.stderr,/本运行收尾：.*\n\[drive\] 耗时｜准备与读规则：无记录\n\[drive\] 耗时｜写代码与跑检查：.*\n\[drive\] 耗时｜审查与打回返工：.*审查调用返回 1 次/);
  assert.equal(out.stderr.match(/耗时｜准备与读规则/g).length,1);
  // Mid-feature the summary shows the same policy skip; the feature is simply not finished.
  assert.deepEqual([out.result.completion.feature.qa.byPolicy,out.result.completion.feature.status],['external','pending']);
  assert.deepEqual(out.qa.map(row=>[row.task,row.status,row.reason]),[['T-005','skipped','external_qa:five_tasks_without_qa']]);
  assert.equal(out.rows.some(row=>row.event==='run_done'),false);
});
test('qa:"external" batch: the feature\'s last task skips its required QA by policy and the batch reaches run_done',t=>{
  const out=externalFixture(t,{batch:true}).finish();
  policySkipped(out,['feature_complete']);finalized(out,'T-001');
  assert.deepEqual(out.qa.map(row=>[row.task,row.status,row.reason]),[['T-001','skipped','external_qa:feature_complete']]);
  assert.match(out.stderr,/\[drive\] 下一步：完成｜本批次已收尾/);
});
test('qa:"external" batch: the fifth task without QA hands over, and the last task then reaches run_done',t=>{
  const out=externalFixture(t,{batch:true,earlier:4,tasks:['T-005','T-006']}).finish();
  policySkipped(out,['feature_complete']);finalized(out,'T-006');
  assert.deepEqual(out.qa.map(row=>[row.task,row.status,row.reason]),
    [['T-005','skipped','external_qa:five_tasks_without_qa'],['T-006','skipped','external_qa:feature_complete']]);
  // The fifth task did not stop the batch: it was handed over to the last one.
  assert.ok(out.rows.some(row=>row.event==='decision'&&row.phase==='batch_handoff'&&row.from_key==='1.work/T-005'&&row.to_key==='1.work/T-006'));
});
// Codex review (follow-up): the batch driver checks the plan before the host starts. Given the
// launch policy, a generator plan that puts the fifth task in a one-member group under
// qa:"external" passes that check, as it does in the host.
test('qa:"external" batch: the driver accepts the generator plan with a one-member group at the fifth task',t=>{
  const f=externalFixture(t,{batch:true,earlier:4,tasks:['T-005','T-006']});
  const policyFile=path.join(f.root,'control.json'),policyValue=JSON.parse(fs.readFileSync(policyFile,'utf8'));
  const workflow={qa:null,documentationPaths:[],applicableAgentFiles:[]};
  // The generator plans from declared scopes and a dependency order (T-006 after T-005).
  const done=Array.from({length:4},(_,index)=>`- [x] T-9${String(index+1).padStart(2,'0')}: earlier\n`).join('');
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),done+'- [ ] T-005: fixture\n  - 范围: `target-t-005.mjs`\n'
    +'- [ ] T-006: fixture\n  - 范围: `target-t-006.mjs`\n\n- T-006 依赖 T-005\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const planned=planCmAiBatch({specsDir:f.specsDir,codeProject:f.codeProject,repositoryId:identity.repositoryId,batchId:'v2-batch-drive-run',
    workflow,controlPolicy:policyValue});
  assert.equal(planned.mode,'batch',JSON.stringify(planned));
  assert.deepEqual(planned.config.batch.parallel,[['1.work/T-005']],JSON.stringify(planned));
  // Without the policy the generator keeps the fifth task in the main checkout (no one-member group).
  const plain=planCmAiBatch({specsDir:f.specsDir,codeProject:f.codeProject,repositoryId:identity.repositoryId,batchId:'v2-batch-drive-run',workflow});
  assert.equal(plain.config.batch.parallel,undefined,JSON.stringify(plain));
  // The fixture's first task writes target.mjs; the generator scopes T-005 to its own file.
  const answers005=path.join(f.root,'answers','1.work','T-005');
  fs.writeFileSync(path.join(answers005,'develop.json'),JSON.stringify({...answer,edits:{'target-t-005.mjs':'target-t-005.txt'}}));
  fs.writeFileSync(path.join(answers005,'target-t-005.txt'),'export const value = 42;\n');
  fs.writeFileSync(path.join(f.root,'run.json'),JSON.stringify(planned.config));
  const r=f.drive(f.plan({checks:{'1.work/T-005':[{id:'syntax',command:[process.execPath,'--check','target-t-005.mjs']}],
    '1.work/T-006':[{id:'syntax',command:[process.execPath,'--check','target-t-006.mjs']}]}}));
  assert.doesNotMatch(r.stderr,/parallel_solo_qa_checkpoint|批次定义、scope 或 workflow 无效/,r.stderr);
  // Codex review r2: and the host really started (the answers write each task's own scope file).
  assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).requestId,'drive',r.stdout);
});
// The same fixtures under qa:"disabled" keep the documented stop (control-policy doc: 必需 QA 不能靠 disabled 跳过).
test('qa:"disabled" is unchanged: the fifth task without QA still stops at qa_triggered',t=>{
  const f=externalFixture(t,{earlier:4,tasks:['T-005'],later:true});
  fs.writeFileSync(path.join(f.root,'control.json'),JSON.stringify(policy));
  const out=f.finish();
  assert.deepEqual([out.result.state,out.result.code,out.result.pendingAction],['fixture_completed','qa_triggered','qa_execution']);
  assert.equal(out.result.qaSkippedByPolicy,undefined);
  assert.deepEqual(out.qa.map(row=>[row.status,row.reason]),[['triggered','five_tasks_without_qa']]);
  assert.equal(out.result.qaExecutor,'missing');
  // A row written into this disabled run's log that claims the policy is not one: the run's frozen policy decides.
  assert.equal(verifyExternalQaSkip({specsDir:out.fixture.specsDir,row:{...out.qa[0],status:'skipped',reason:'external_qa:feature_complete'}}),false);
  // The three hints agree: QA cannot run here, and the person decides between the same two exits.
  assert.match(out.stderr,/\[drive\] 下一步：需要你｜运行停在 fixture_completed\/qa_triggered：必需 QA 已触发但本运行没挂 QA 执行器，重发 advance 不会执行 QA/);
  assert.match(out.result.guidance.nextStep,/说「继续」或重发 advance 不会执行 QA.*qa:"external"/);
});

// The pipeline's real shape: every run of the project is created with qa:"external". The second
// feature's closeout checks the first feature's QA (run_done is a project claim) and must not hold a
// skip that the first feature's own run recorded by policy; a row that only claims it is held.
function secondFeature(t,{forged}){
  const f=externalFixture(t);
  fs.mkdirSync(path.join(f.specsDir,'2.next'));
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(f.specsDir,'2.next',name),'# Fixture\n');
  fs.writeFileSync(path.join(f.specsDir,'2.next/tasks.md'),'- [ ] T-002: fixture\n');
  if(forged)fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),'- [x] T-001: fixture\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work','2.next'],specFiles:buildManifest(f.specsDir)}));
  const second={...identity,runId:'v2-drive-run-2',taskId:'T-002'};
  fs.writeFileSync(path.join(f.root,'run2.json'),JSON.stringify({version:1,specsDir:f.specsDir,codeProject:f.codeProject,feature:'2.next',
    identity:second,scope:['next.mjs'],requirements:['requirements.md']}));
  const answers=path.join(f.root,'answers2');fs.mkdirSync(answers);
  fs.writeFileSync(path.join(answers,'develop.json'),JSON.stringify({...answer,edits:{'next.mjs':'next.txt'}}));
  fs.writeFileSync(path.join(answers,'next.txt'),'export const value = 42;\n');
  fs.writeFileSync(path.join(answers,'documentation-inspect.json'),JSON.stringify({status:'completed',reason:'Fixture inspected'}));
  const plan=extra=>f.plan({config:'run2.json',answers:'answers2',checks:[{id:'syntax',command:[process.execPath,'--check','next.mjs']}],...extra});
  const drive=(resume=false)=>{
    let r=f.drive(plan(resume?{mode:'resume',originalHostContext:'v2-fixture-host'}:{}));assert.equal(r.status,0,r.stderr);let result=JSON.parse(r.stdout).result;
    for(let n=0;n<4&&result.state!=='run_done'&&result.code!=='project_qa_not_passed';n++){
      r=f.drive(plan({mode:'resume',originalHostContext:'v2-fixture-host'}));assert.equal(r.status,0,r.stderr);result=JSON.parse(r.stdout).result;
    }
    return result;
  };
  return {...f,drive,second};
}
test('qa:"external" project: the next feature reaches run_done after a feature whose own run skipped its QA by policy',t=>{
  const f=secondFeature(t,{forged:false});
  const first=f.finish();
  assert.deepEqual([first.result.code,first.result.pendingAction,first.result.nextTask.feature],['context_refreshed','start_next_task','2.next']);
  assert.deepEqual(first.qa.map(row=>[row.feature,row.reason]),[['1.work','external_qa:feature_complete']]);
  const result=f.drive();
  assert.equal(result.state,'run_done',JSON.stringify(result));
  assert.deepEqual(result.qaSkippedByPolicy,{policy:'external',triggers:['feature_complete']});
  // Neither feature is shown as passed, and the project is not claimed complete.
  assert.deepEqual(result.completion.project.features.map(item=>[item.name,item.status,item.qa.byPolicy]),
    [['1.work','unknown','external'],['2.next','unknown','external']]);
  assert.notEqual(result.completion.project.status,'completed');
});
test('qa:"external" project: a finished feature whose QA row only claims the policy still blocks run_done',t=>{
  const f=secondFeature(t,{forged:true});
  // 1.work was checked off by hand; its only QA row names a run that does not exist.
  fs.writeFileSync(path.join(f.specsDir,'运行日志.jsonl'),JSON.stringify({schema_version:1,workflow:'cm-ai',event:'qa',node:'N6',feature:'1.work',
    repository_id:identity.repositoryId,run_id:'no-such-run',task:'T-001',attempt:1,package_digest:'a'.repeat(64),decision_id:'qa-forged',
    status:'skipped',reason:'external_qa:feature_complete',score:null,at:'2026-12-07T00:00:00+00:00'})+'\n');
  const result=f.drive();
  assert.deepEqual([result.state,result.code],['fixture_completed','project_qa_not_passed'],JSON.stringify(result));
  assert.deepEqual(result.outstandingQa.map(item=>[item.feature,item.status]),[['1.work','qa_policy_skip_unverified']]);
  assert.match(result.reason,/原运行 no-such-run 的存档读不出/);assert.match(result.reason,/不能靠恢复原运行补跑/);
  // Codex review r5: the only gap is an unverified policy skip, so no "resume the run to pass QA" line.
  assert.doesNotMatch(result.reason,/先恢复对应运行让 QA 通过/);
  // A mid-feature policy skip of a feature whose last task was checked off outside N6: the reason
  // names both exits for the last task (its own run, or uncheck and rerun), not a QA rerun.
  const log=path.join(f.specsDir,'运行日志.jsonl');
  fs.writeFileSync(log,fs.readFileSync(log,'utf8').replace('"reason":"external_qa:feature_complete"','"reason":"external_qa:five_tasks_without_qa"'));
  const mid=f.drive(true);
  assert.deepEqual(mid.outstandingQa.map(item=>[item.feature,item.status,item.midFeaturePolicySkip]),[['1.work','qa_skipped',true]]);
  assert.match(mid.reason,/中途跳过不代表功能收尾：末任务若在 cm-ai 里完成，恢复它的原运行.*若是在流程外勾选的，把末任务改回未勾选后用 cm-ai 重跑/);
  assert.doesNotMatch(mid.reason,/先恢复该运行让 QA 通过/);
});
// Codex review: without a workflow configuration an external run would skip its required QA and
// then stall before run_done with no way to add one (the fingerprint is frozen). Refused before launch.
test('qa:"external" without a workflow configuration is refused before launch, single task and batch',t=>{
  const single=externalFixture(t);
  const r=single.drive(single.plan({permissions:['--review-config','review.json']}));
  assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/invalid_arguments: 策略 qa:"external" 需要 workflow 配置/);
  assert.equal(fs.existsSync(path.join(single.specsDir,'.reviews')),false,'no run was created');
  const batch=externalFixture(t,{batch:true});
  const run=path.join(batch.root,'run.json'),config=JSON.parse(fs.readFileSync(run,'utf8'));
  config.workflows[key]=null;fs.writeFileSync(run,JSON.stringify(config));
  const b=batch.drive(batch.plan());
  assert.equal(b.status,2,b.stderr);assert.match(b.stderr,/batch_workflow_missing: 策略 qa:"external" 的成员缺少 workflow.*1\.work\/T-001/);
});
