import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {runLiveDriver} from './fixtures/live-evidence-driver.mjs';
import {nextSteps} from './cm-ai-quickstart.mjs';

const script=name=>fileURLToPath(new URL(name,import.meta.url));
const QUICKSTART=script('./cm-ai-quickstart.mjs'),DRIVE=script('./cm-ai-drive.mjs'),REVIEW=script('./fixtures/codex-review-process.mjs');

function fixture(t,{approved=true}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-quickstart-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs'),codeProject=path.join(root,'app'),bin=path.join(root,'bin'),runDir=path.join(root,'run dir');
  fs.mkdirSync(path.join(specsDir,'1.work'),{recursive:true});fs.mkdirSync(codeProject);fs.mkdirSync(bin);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,'1.work',name),'# Fixture\n');
  fs.writeFileSync(path.join(specsDir,'1.work/tasks.md'),'- [ ] T-001: fixture\n  - 范围: `target.mjs`\n- [ ] T-002: later\n  - 范围: `other.mjs`\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify(approved
    ?{status:'approved',features:['1.work'],specFiles:buildManifest(specsDir)}:{status:'awaiting_review',summaryDigest:null}));
  fs.writeFileSync(path.join(codeProject,'target.mjs'),'export const value = 41;\n');
  // Only the reviewer is synthetic; admission, preflight, start check and driver are the real ones.
  fs.writeFileSync(path.join(bin,'codex'),fs.readFileSync(REVIEW),{mode:0o700});
  const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,CM_WORKFLOW_HOME:path.join(root,'home'),
    CM_WORKFLOW_LOG_HOME:path.join(root,'logs'),CM_NOTIFY_OFF:'1',CM_AI_REVIEW_ACCOUNTING:'off'};
  delete env.CLAUDE_CODE_SESSION_ID;
  const base=['--specs-dir',specsDir,'--code-project',codeProject,'--run-dir',runDir,'--runtime','codex','--review-model','fixture',
    '--repository-id','quickstart-fixture','--run-id','quickstart-run-1','--host-context','quickstart-host',
    '--check',`syntax=${JSON.stringify([process.execPath,'--check','target.mjs'])}`];
  const start=(...extra)=>spawnSync(process.execPath,[QUICKSTART,...base,...extra],{encoding:'utf8',env,timeout:120000});
  const drive=()=>spawnSync(process.execPath,[DRIVE,'--plan',path.join(runDir,'PLAN.json'),'advance'],{encoding:'utf8',env,timeout:120000});
  const read=name=>JSON.parse(fs.readFileSync(path.join(runDir,name),'utf8'));
  const write=(name,value)=>fs.writeFileSync(path.join(runDir,name),JSON.stringify(value));
  return {root,specsDir,codeProject,runDir,env,base,start,drive,read,write};
}
const filled=value=>({...value,value:{...value.value,outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
  retrospective:{status:'no_new_lesson',candidates:[],reason:null},
  requirements:[{requirement:'value is 42',satisfied:true,evidence:'target.mjs exports 42',run:null}]}});

test('one command leaves a run the real driver takes from frozen baseline to an approved review',t=>{
  const f=fixture(t);
  const started=f.start('--qa','disabled','--verification','disabled');
  assert.equal(started.status,0,started.stderr+started.stdout);
  const plan=f.read('PLAN.json');
  assert.equal(plan.mode,'resume');
  assert.deepEqual([plan.config,plan.controlConfig,plan.hostContext,plan.runtime,plan.answers],['run.json','POLICY.json','quickstart-host','codex','answers']);
  assert.deepEqual(f.read('run.json').scope,['target.mjs']);
  assert.deepEqual(f.read('POLICY.json'),{version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled',verification:'disabled'});
  assert.equal(f.read('review.json').preflight.passed,true);
  assert.match(started.stdout,/基线已冻结/);
  // The printed command is copied into a shell as it stands, so a path with a space is quoted.
  assert.ok(started.stdout.includes(`--plan '${path.join(f.runDir,'PLAN.json')}' advance`),started.stdout);
  assert.doesNotMatch(started.stdout,/cm-drive-watch|live_evidence_request/);
  // Nothing is concluded for the session: every judgement is a placeholder no validator accepts.
  assert.deepEqual(f.read('answers/develop.json'),{status:'succeeded',edits:'disk',value:{outcome:'<implemented|blocked>',reason:null,
    application:{status:'<applied|no_relevant_lesson>',note:null},
    retrospective:{status:'<no_new_lesson|lesson_candidate|writeback_pending>',candidates:[],reason:null}}});
  const inspect=f.read('answers/documentation-inspect.json');
  assert.deepEqual([inspect.status,inspect.closeout.items.map(item=>item.area),[...new Set(inspect.closeout.items.map(item=>item.status))]],
    ['<completed|blocked>',['code','runtime','documentation','rules','memory','residue'],['<checked|issues|unverified|out_of_scope|not_applicable>']]);
  assert.equal(fs.existsSync(path.join(f.runDir,'answers/qa-assess.json')),false);

  // Every placeholder blocks on its own: with all the others answered, the one left is still refused.
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  const develop=f.read('answers/develop.json'),done=filled(develop),documented={status:'completed',reason:'Fixture inspected'};
  const refused=(label,developAnswer,inspectAnswer)=>{
    f.write('answers/develop.json',developAnswer);f.write('answers/documentation-inspect.json',inspectAnswer);
    assert.equal(f.drive().status,2,`${label} left as a placeholder must be refused`);
    assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md')),false,label);
  };
  refused('the whole skeleton',develop,inspect);
  for(const key of ['outcome','application','retrospective'])refused(key,{...done,value:{...done.value,[key]:develop.value[key]}},documented);
  refused('inspect status',done,{...documented,status:inspect.status});
  refused('one closeout item',done,{...documented,closeout:{version:1,items:inspect.closeout.items.map((item,index)=>
    index===0?item:{...item,status:'unverified',detail:'not checked'})}});
  f.write('answers/develop.json',done);f.write('answers/documentation-inspect.json',documented);

  const advanced=f.drive();
  assert.equal(advanced.status,0,advanced.stderr);
  const review=fs.readFileSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md'),'utf8');
  assert.match(review,/^verdict: approved$/m);
  assert.match(fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8'),/- \[x\] T-001/);

  // 防回归（审查 r2）：同一任务再跑一次必然撞上已有存档；以前留下一份 create 的 PLAN 并让人跑必然失败的 status。
  const again=path.join(f.root,'second run');
  const repeated=spawnSync(process.execPath,[QUICKSTART,...f.base.map((value,index)=>f.base[index-1]==='--run-dir'?again:value),'--qa','disabled'],{encoding:'utf8',env:f.env});
  assert.equal(repeated.status,2);
  assert.match(repeated.stderr,/运行 quickstart-run-1 已有存档.*本次什么都没建.*回到建它的运行目录/);
  assert.deepEqual(fs.readdirSync(again),[]);
});

test('the default asks for the verification answer through a private exchange and points at the self-ending watch',t=>{
  const f=fixture(t);
  const started=f.start('--qa','run','--qa-environment',JSON.stringify({kind:'library',carrier:'none',target:'node --check',scope:'local'}));
  assert.equal(started.status,0,started.stderr+started.stdout);
  assert.equal(f.read('POLICY.json').verification,'precheck');
  assert.deepEqual(f.read('PLAN.json').liveEvidence,{directory:'exchange',kinds:['verification_precheck']});
  const check=[process.execPath,'--check','target.mjs'];
  assert.deepEqual(f.read('workflow.json').qa,{commands:[{id:'syntax',command:check,caseIds:[],reuseCheck:'syntax'}],
    environment:{kind:'library',carrier:'none',target:'node --check',scope:'local'}});
  assert.deepEqual(f.read('answers/qa-assess.json'),{confirmed:null});
  assert.match(started.stdout,/在前台运行并读它的 stderr/);
  assert.match(started.stdout,/confirmed 改成 true/);
  // The QA confirmation is the session's to give: left as written, the driver refuses it.
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  f.write('answers/develop.json',filled(f.read('answers/develop.json')));
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});
  assert.equal(f.drive().status,2);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md')),false);
});

test('the printed steps follow the runtime, the verification mode and the approved acceptance items',()=>{
  const facts={definition:{identity:{runId:'r-12345678',taskId:'T-001'},feature:'1.work',scope:['a.js']},runDir:'/runs/one',
    policy:{qa:'disabled',verification:'precheck'},obligations:[],reported:false,runtime:'claude'};
  const claude=nextSteps(facts);
  assert.match(claude,/放后台启动，并用 Monitor 运行：node \S*cm-drive-watch\.mjs --output <后台任务的输出文件> --plan \/runs\/one\/PLAN\.json\n/);
  assert.ok(claude.includes('"result":{"items":[{"requirement":"…","satisfied":true,"evidence":"…"}]}}'));
  assert.doesNotMatch(claude,/requirements/);
  assert.match(claude,/reviewResponses/);
  assert.match(claude,/qa_triggered/);
  const bound=nextSteps({...facts,obligations:[{id:'A1'}]});
  assert.ok(bound.includes('"items":[{"id":"…","requirement":"…","evidenceType":"…","environment":"…","run":null,"satisfied":true,"evidence":"…"}]'));
  assert.match(bound,/payload\.acceptanceContract\.obligations 的每一条必验条款/);
  assert.doesNotMatch(bound,/requirements 是已批准的必验条款/);
  const auto=nextSteps({...facts,policy:{qa:'run',verification:'auto'},reported:true});
  assert.doesNotMatch(auto,/live_evidence_request|cm-drive-watch|qa_triggered/);
  assert.match(auto,/宿主据此自动作答验证闸门/);
  assert.match(auto,/\n5\. 送审/);
});

test('options that shape the plan and the skeletons reach them, and a config the script cannot serve is refused up front',t=>{
  let f=fixture(t);
  const workflow=path.join(f.root,'workflow-in.json');
  fs.writeFileSync(workflow,JSON.stringify({qa:null,documentationPaths:[],applicableAgentFiles:[],knowledgeCloseout:false}));
  let run=f.start('--qa','disabled','--verification','auto','--check-timeout-ms','60000','--workflow-config',workflow);
  assert.equal(run.status,0,run.stderr+run.stdout);
  assert.equal(f.read('PLAN.json').checkTimeoutMs,60000);
  assert.equal(Object.hasOwn(f.read('PLAN.json'),'liveEvidence'),false);
  assert.equal(f.read('workflow.json').knowledgeCloseout,false);
  assert.equal(Object.hasOwn(f.read('answers/documentation-inspect.json'),'closeout'),false);
  // verification "auto" is answered from these, so here the host does enforce them.
  assert.deepEqual(f.read('answers/develop.json').value.requirements,[{requirement:'<逐条写任务描述与验证要求，一条一项>',satisfied:null,evidence:'',run:null}]);

  for(const [label,extra,pattern] of [
    ['documentation sync',['--workflow-config',(fs.writeFileSync(workflow,JSON.stringify({qa:null,documentationPaths:['NOTES.md'],applicableAgentFiles:[]})),workflow)],/documentationPaths 非空/],
    ['a duplicate check id',['--check',`syntax=${JSON.stringify(['true'])}`],/检查命令/],
    ['a check id with a space',['--check',`my tests=${JSON.stringify(['true'])}`],/检查命令/],
    ['an incomplete QA environment',['--qa-environment',JSON.stringify({kind:'library'})],/--qa-environment 要恰好四项/],
    ['a mismatched QA carrier',['--qa-environment',JSON.stringify({kind:'library',carrier:'browser',target:'x',scope:'local'})],/--qa-environment 要恰好四项/],
    ['a reviewer provider other than the runtime',['--external-provider','claude'],/要与 --runtime 相同/]]){
    f=fixture(t);
    const args=extra[0]==='--external-provider'?f.base.filter((value,index)=>value!=='--review-model'&&f.base[index-1]!=='--review-model'):f.base;
    run=spawnSync(process.execPath,[QUICKSTART,...args,'--qa',extra[0]==='--qa-environment'?'run':'disabled',...extra],{encoding:'utf8',env:f.env,timeout:120000});
    assert.equal(run.status,2,`${label}: ${run.stderr}`);
    assert.match(run.stderr,pattern,label);
    assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false,label);
    assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','.execution')),false,label);
  }
});

test('a run the driver refuses to create leaves nothing to clean up before the retry',t=>{
  const f=fixture(t),blocker=path.join(f.specsDir,'.reviews','.execution');
  // A file where the host keeps its stores: nothing before the driver looks there, so the driver is what refuses.
  fs.mkdirSync(path.dirname(blocker));fs.writeFileSync(blocker,'');
  const refused=f.start('--qa','disabled');
  assert.notEqual(refused.status,0);
  assert.match(refused.stderr,/运行没有建/);
  assert.match(refused.stderr,/驾驶员拒绝建运行/);
  assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','.execution','quickstart-run-1')),false);
  fs.rmSync(blocker);
  assert.equal(f.start('--qa','disabled').status,0);
});

test('the default run reaches an approved review once the session answers the one live request as printed',async t=>{
  const f=fixture(t);
  assert.equal(f.start('--qa','disabled').status,0);
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  f.write('answers/develop.json',filled(f.read('answers/develop.json')));
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});
  const advanced=await runLiveDriver(DRIVE,path.join(f.runDir,'PLAN.json'),'advance',
    ()=>({items:[{requirement:'value is 42',satisfied:true,evidence:'target.mjs exports 42'}]}),{env:f.env,timeoutMs:90000});
  assert.equal(advanced.status,0,advanced.stderr);
  assert.deepEqual(advanced.requests.map(row=>row.kind),['verification_precheck']);
  assert.ok(fs.realpathSync(path.join(f.runDir,'exchange')).startsWith(f.runDir+path.sep));
  assert.match(fs.readFileSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md'),'utf8'),/^verdict: approved$/m);
});

test('a reviewer chosen through an external-models file is named at creation only, and the run still completes',t=>{
  const f=fixture(t),models=path.join(f.root,'models.json');
  fs.writeFileSync(models,JSON.stringify({schemaVersion:1,providers:{codex:{model:'fixture',effort:'medium'}}}));
  const args=f.base.filter((value,index)=>value!=='--review-model'&&f.base[index-1]!=='--review-model');
  const started=spawnSync(process.execPath,[QUICKSTART,...args,'--external-provider','codex','--external-models-config',models,
    '--qa','disabled','--verification','disabled'],{encoding:'utf8',env:f.env,timeout:120000});
  assert.equal(started.status,0,started.stderr+started.stdout);
  assert.equal(f.read('review.json').effort,'medium');
  // Resume reads the frozen snapshot: naming the file again is what the host refuses.
  assert.deepEqual(f.read('PLAN.json').permissions,['--review-config','review.json','--workflow-config','workflow.json','--external-models']);
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  f.write('answers/develop.json',filled(f.read('answers/develop.json')));
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});
  const advanced=f.drive();
  assert.equal(advanced.status,0,advanced.stderr);
  assert.match(fs.readFileSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md'),'utf8'),/^verdict: approved$/m);
});

// 防回归（审查 r1）：有必验条款时照旧的打印格式应答，运行停在 blocked；开发答复里留着的占位在不把关的模式下照样通过。
for(const mode of ['precheck','disabled'])for(const complete of [false,true])
test(`approved mandatory acceptance items under verification ${mode}: ${complete?'a full answer in the printed shape passes':'an answer that drops them does not'}`,async t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),'- [ ] T-001: fixture\n  - 范围: `target.mjs`\n  - 必跑检查: `node --check target.mjs`\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const started=f.start('--qa','disabled','--verification',mode);
  assert.equal(started.status,0,started.stderr+started.stdout);
  const develop=f.read('answers/develop.json'),listed=develop.value.requirements;
  const answer=item=>({...item,satisfied:true,evidence:'node --check target.mjs exited 0'});
  if(mode==='disabled'){
    // With the gate off the host reads the answer from develop.json, so the items are listed there, unanswered.
    assert.match(started.stdout,/requirements 是已批准的必验条款/);
    assert.ok(listed.length>=1&&listed.every(item=>typeof item.id==='string'&&item.requirement&&item.satisfied===null&&item.evidence===''),JSON.stringify(listed));
  }else{
    // Under precheck the live answer is the one that counts: nothing to leave unfilled in develop.json.
    assert.equal(listed,undefined);
    assert.match(started.stdout,/payload\.acceptanceContract\.obligations 的每一条必验条款/);
  }
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  f.write('answers/develop.json',{...filled(develop),value:{...filled(develop).value,
    requirements:mode==='disabled'?(complete?listed.map(answer):listed):undefined}});
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});
  const advanced=await runLiveDriver(DRIVE,path.join(f.runDir,'PLAN.json'),'advance',row=>({items:complete
    ?row.payload.acceptanceContract.obligations.map(({id,requirement,evidenceType,environment,run})=>answer({id,requirement,evidenceType,environment,run}))
    :[{requirement:'value is 42',satisfied:true,evidence:'target.mjs exports 42'}]}),{env:f.env,timeoutMs:90000});
  assert.deepEqual(advanced.requests.map(row=>row.kind),mode==='precheck'?['verification_precheck']:[]);
  const review=path.join(f.specsDir,'.reviews','work-T-001-r1.md');
  if(complete){
    assert.equal(advanced.status,0,advanced.stderr);
    assert.match(fs.readFileSync(review,'utf8'),/^verdict: approved$/m);
  }else{
    assert.equal(JSON.parse(advanced.stdout).result.code,'verification_precheck_failed');
    assert.equal(fs.existsSync(review),false);
  }
});

test('it does not approve specs, overwrite a run, or invent a session',t=>{
  let f=fixture(t,{approved:false}),run=f.start('--qa','disabled');
  assert.equal(run.status,1);
  assert.match(run.stderr,/规格还没批准/);
  assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.specsDir,'.cm-specs-status'),'utf8')).status,'awaiting_review');

  f=fixture(t);
  fs.mkdirSync(f.runDir);fs.writeFileSync(path.join(f.runDir,'PLAN.json'),'{"kept":true}');
  run=f.start('--qa','disabled');
  assert.equal(run.status,2);
  assert.equal(fs.readFileSync(path.join(f.runDir,'PLAN.json'),'utf8'),'{"kept":true}');

  f=fixture(t);
  const without=f.base.filter((value,index)=>value!=='--host-context'&&f.base[index-1]!=='--host-context');
  run=spawnSync(process.execPath,[QUICKSTART,...without,'--qa','disabled'],{encoding:'utf8',env:f.env});
  assert.equal(run.status,2);
  assert.match(run.stderr,/不要编造/);
  assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false);

  f=fixture(t);
  const inside=f.base.map((value,index)=>f.base[index-1]==='--run-dir'?path.join(f.codeProject,'run'):value);
  run=spawnSync(process.execPath,[QUICKSTART,...inside,'--qa','disabled'],{encoding:'utf8',env:f.env});
  assert.equal(run.status,2);
  assert.match(run.stderr,/代码根之外/);
  assert.deepEqual(fs.readdirSync(f.codeProject),['target.mjs'],'a refused run directory must not be left in the project');

  const help=spawnSync(process.execPath,[QUICKSTART,'--help'],{encoding:'utf8',env:f.env});
  assert.equal(help.status,0);
  assert.match(help.stdout,/^用法: cm-ai-quickstart\.mjs/);
  run=f.start('--qa','disabled','--check-timeout-ms','soon');
  assert.equal(run.status,2);
  assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false);
});

test('a failed reviewer preflight leaves no run behind',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.root,'bin','codex'),'#!/bin/sh\nexit 3\n',{mode:0o700});
  const run=f.start('--qa','disabled');
  assert.equal(run.status,1);
  assert.match(run.stderr,/审查方预检没过/);
  assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','.execution')),false);
  // Nothing was created, so the same command works once the reviewer does.
  fs.writeFileSync(path.join(f.root,'bin','codex'),fs.readFileSync(REVIEW),{mode:0o700});
  assert.equal(f.start('--qa','disabled').status,0);
});

test('a start-check error stops before the run exists and can be retried in place',t=>{
  const f=fixture(t);
  // A task without a declared scope takes --scope; a protected file in it is what creation refuses.
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),'- [ ] T-001: fixture\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const refused=f.start('--qa','disabled','--scope','AGENTS.md,target.mjs');
  assert.equal(refused.status,1,refused.stderr);
  assert.match(refused.stdout,/\[error\] protected_scope/);
  assert.equal(fs.existsSync(path.join(f.runDir,'PLAN.json')),false);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','.execution')),false);
  assert.equal(f.start('--qa','disabled','--scope','target.mjs').status,0);
});

// Registered paths are the QA decision's input, not the executor's: they must not stop the run (review r1).
const CRITICAL={authentication:['target.mjs']};
const LIBRARY={kind:'library',carrier:'none',target:'node --check',scope:'local'};
// Approves the feature with these logic cases; T-001 is its last task unless more are named.
function withLogicCases(f,overrides,{tasks=['T-001']}={}){
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),tasks.map(id=>`- [ ] ${id}: fixture\n  - 范围: \`${id==='T-001'?'target':'other'}.mjs\`\n`).join(''));
  const cases=overrides.map((item,index)=>({id:`TC-00${index+1}`,origin:'user',kind:'logic',blocking:true,acIds:[],taskIds:['T-001'],
    title:'Exported value',preconditions:[],steps:['Read target.mjs'],expected:['value is 42'],cleanup:[],...item}));
  fs.writeFileSync(path.join(f.specsDir,'1.work/test-cases.json'),JSON.stringify({schemaVersion:'1.0',feature:'work',cases}));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
}
function ownWorkflow(f,qa){
  const file=path.join(f.root,'workflow-in.json');
  fs.writeFileSync(file,JSON.stringify({qa:{commands:[{id:'syntax',command:[process.execPath,'--check','target.mjs'],caseIds:['TC-001'],reuseCheck:'syntax'}],
    environment:LIBRARY,...qa},documentationPaths:[],applicableAgentFiles:[]}));
  return file;
}

// The row the executor wrote into its one QA report.
function qaRow(f,id){
  const reviews=path.join(f.specsDir,'.reviews'),reports=fs.readdirSync(reviews).filter(name=>name.endsWith('-execution.md'));
  assert.equal(reports.length,1,reports.join());
  const section=fs.readFileSync(path.join(reviews,reports[0]),'utf8').split(/^## /m).find(part=>part.startsWith(`${id}\n`));
  return JSON.parse(section.slice(id.length));
}
const ENVIRONMENT=['--qa-environment',JSON.stringify(LIBRARY)];
// Nothing may be left that a corrected retry would trip over.
function assertNothingCreated(f,label){
  assert.deepEqual(fs.existsSync(f.runDir)?fs.readdirSync(f.runDir):[],[],label);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','.execution')),false,label);
}

for(const [label,mapped,args] of [
  ['generated workflow, no check named for the case',false,()=>ENVIRONMENT],
  ['--case-check names the check',true,()=>[...ENVIRONMENT,'--case-check','TC-001=syntax']],
  ['own workflow that maps the case and registers critical paths',true,f=>['--workflow-config',ownWorkflow(f,{timeoutMs:900000,criticalPaths:CRITICAL})]]])
test(`a run with a logic case goes from creation to its answered QA without editing a file (${label})`,async t=>{
  const f=fixture(t);withLogicCases(f,[{}]);
  const started=f.start('--qa','run',...args(f));
  assert.equal(started.status,0,started.stderr+started.stdout);
  assert.deepEqual(f.read('PLAN.json').liveEvidence,{directory:'exchange',kinds:['verification_precheck','qa_logic']});
  // The host's window must not close before the driver stops waiting for the session.
  assert.equal(f.read('workflow.json').qa.timeoutMs,900000);
  assert.match(started.stdout,/kind 是 qa_logic（这次 QA 可能会问 TC-001）/);
  // No command is declared as a case's evidence by guesswork, so the session hears the consequence up front.
  assert.deepEqual(f.read('workflow.json').qa.commands[0].caseIds,mapped?['TC-001']:[]);
  assert[mapped?'doesNotMatch':'match'](started.stdout,/TC-001 没有对应的 QA 命令.*BLOCKED.*--case-check/);
  if(mapped)assert.doesNotMatch(started.stdout,/没有对应的 QA 命令/);
  const frozen=['run.json','POLICY.json','workflow.json','review.json','PLAN.json'].map(name=>[name,fs.readFileSync(path.join(f.runDir,name),'utf8')]);
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  f.write('answers/develop.json',filled(f.read('answers/develop.json')));
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});
  f.write('answers/qa-assess.json',{confirmed:true});
  const advanced=await runLiveDriver(DRIVE,path.join(f.runDir,'PLAN.json'),'advance',row=>row.kind==='qa_logic'
    ?{verdict:'SUPPORTED',evidence:['target.mjs exports 42']}
    :{items:[{requirement:'value is 42',satisfied:true,evidence:'target.mjs exports 42'}]},{env:f.env,timeoutMs:90000});
  assert.equal(advanced.status,0,advanced.stderr);
  assert.deepEqual(advanced.requests.map(row=>row.kind),['verification_precheck','qa_logic']);
  assert.equal(advanced.requests[1].payload.case.id,'TC-001');
  assert.doesNotMatch(advanced.stderr,/宿主会先超时|QA 请求预测失败/);
  for(const [name,content] of frozen)assert.equal(fs.readFileSync(path.join(f.runDir,name),'utf8'),content,name);
  assert.equal(JSON.parse(advanced.stdout).result.code,mapped?'run_done':'qa_result_blocked');
  const row=qaRow(f,'TC-001');
  assert.deepEqual([row.verdict,row.commandEvidence],mapped?['PASS',['syntax']]:['BLOCKED',[]]);
});

test('a --case-check that cannot be honoured stops before the run exists',t=>{
  const pair=value=>['--case-check',value],run=['--qa','run',...ENVIRONMENT];
  for(const [label,args,pattern] of [
    ['no separator',()=>[...run,...pair('TC-001')],/--case-check 写成/],
    ['no case',()=>[...run,...pair('=syntax')],/--case-check 写成/],
    ['no check',()=>[...run,...pair('TC-001=')],/--case-check 写成/],
    ['the same pair twice',()=>[...run,...pair('TC-001=syntax'),...pair('TC-001=syntax')],/--case-check 重复：TC-001=syntax/],
    ['QA disabled',()=>['--qa','disabled',...pair('TC-001=syntax')],/--case-check 只在 --qa run/],
    ['QA external',()=>['--qa','external',...pair('TC-001=syntax')],/--case-check 只在 --qa run/],
    ['an own workflow',f=>['--qa','run','--workflow-config',ownWorkflow(f,{timeoutMs:900000}),...pair('TC-001=syntax')],/--case-check 不能与 --workflow-config 同用/],
    ['an unknown check',()=>[...run,...pair('TC-001=tests')],/没有 id 为 tests 的 --check；可用的检查 id：syntax/],
    ['an unknown case',()=>[...run,...pair('TC-009=syntax')],/TC-009 不是这次 QA 要问的 logic 用例.*可用的用例编号：TC-001$/m],
    ['a case of a later task',()=>[...run,...pair('TC-002=syntax')],/TC-002 不是这次 QA 要问的 logic 用例/],
    ['a browser case',()=>[...run,...pair('TC-004=syntax')],/TC-004 不是这次 QA 要问的 logic 用例/],
    ['an unconfirmed expectation',()=>[...run,...pair('TC-003=syntax')],/TC-003 的预期结果还带 \[需确认\].*要先改规格/]]){
    const f=fixture(t);
    withLogicCases(f,[{},{taskIds:['T-002']},{expected:['[需确认] value is 42']},{kind:'browser'}],{tasks:['T-001','T-002']});
    const refused=f.start(...args(f));
    assert.equal(refused.status,2,`${label}: ${refused.stderr}${refused.stdout}`);
    assert.match(refused.stderr,pattern,label);
    assertNothingCreated(f,label);
  }
});

test('many-to-many case checks reach the workflow exactly as written',t=>{
  const f=fixture(t);withLogicCases(f,[{},{}]);
  const run=f.start('--qa','run',...ENVIRONMENT,'--check',`again=${JSON.stringify([process.execPath,'--check','./target.mjs'])}`,
    '--case-check','TC-001=syntax','--case-check','TC-001=again','--case-check','TC-002=again');
  assert.equal(run.status,0,run.stderr+run.stdout);
  assert.deepEqual(f.read('workflow.json').qa.commands.map(({id,caseIds})=>[id,caseIds]),[['syntax',['TC-001']],['again',['TC-001','TC-002']]]);
  assert.doesNotMatch(run.stdout,/没有对应的 QA 命令/);
});

test('a case with an unconfirmed expectation is announced as blocked until the specification changes',t=>{
  for(const own of [false,true]){
    const f=fixture(t);withLogicCases(f,[{expected:['value is 42','结果 [需确认]']}]);
    // Mapped or not, the executor blocks it, so the notice is the same.
    const run=f.start('--qa','run',...(own?['--workflow-config',ownWorkflow(f,{timeoutMs:900000})]:ENVIRONMENT));
    assert.equal(run.status,0,run.stderr+run.stdout);
    assert.match(run.stdout,/TC-001 的预期结果还带 \[需确认\].*必然判 BLOCKED.*要先改规格/);
    assert.doesNotMatch(run.stdout,/--case-check|没有对应的 QA 命令/);
  }
});

test('a QA configuration the prediction cannot use stops early and names both places to look',t=>{
  const f=fixture(t),workflow=path.join(f.root,'workflow-in.json');
  // Shallow validation accepts this; only the host's QA executor knows the environment is unusable.
  fs.writeFileSync(workflow,JSON.stringify({qa:{commands:[],environment:{a:1}},documentationPaths:[],applicableAgentFiles:[]}));
  const refused=f.start('--qa','run','--workflow-config',workflow);
  assert.equal(refused.status,2,refused.stderr+refused.stdout);
  assert.match(refused.stderr,/运行没有建：[a-z_]+。.*工作流配置的 qa 一节.*test-cases\.json/);
  assertNothingCreated(f);
  assert.equal(f.start('--qa','disabled').status,0);
});

test('logic cases are served with the verification gate off too, and only when this QA will ask for them',t=>{
  for(const mode of ['auto','disabled']){
    const f=fixture(t);withLogicCases(f,[{}]);
    const run=f.start('--qa','run',...ENVIRONMENT,'--verification',mode);
    assert.equal(run.status,0,run.stderr+run.stdout);
    assert.deepEqual(f.read('PLAN.json').liveEvidence,{directory:'exchange',kinds:['qa_logic']});
    assert.match(run.stdout,/在前台运行并读它的 stderr/);
    assert.match(run.stdout,/"type":"host_result".*"verdict"/);
    assert.doesNotMatch(run.stdout,/verification_precheck：/);
  }
  for(const [label,cases,tasks,extra] of [
    ['QA disabled',[{}],undefined,['--qa','disabled']],
    ['QA external',[{}],undefined,['--qa','external']],
    ['a case that waits for a later task',[{taskIds:['T-002']}],['T-001','T-002'],['--qa','run',...ENVIRONMENT]]]){
    const f=fixture(t);withLogicCases(f,cases,{tasks});
    const run=f.start(...extra);
    assert.equal(run.status,0,`${label}: ${run.stderr}${run.stdout}`);
    assert.deepEqual(f.read('PLAN.json').liveEvidence,{directory:'exchange',kinds:['verification_precheck']},label);
    assert.equal(Object.hasOwn(f.read('workflow.json').qa??{},'timeoutMs'),false,label);
    assert.doesNotMatch(run.stdout,/qa_logic/,label);
  }
});

test('an own workflow whose answer window is shorter than the live wait is refused before anything is created',t=>{
  for(const qa of [{},{timeoutMs:899999}]){
    const f=fixture(t);withLogicCases(f,[{}]);
    const run=f.start('--qa','run','--workflow-config',ownWorkflow(f,qa));
    assert.equal(run.status,2,run.stderr+run.stdout);
    assert.match(run.stderr,/qa\.timeoutMs.*900000/);
    assertNothingCreated(f);
  }
  // Without a logic case this QA asks for, the same short window stays as it was.
  const f=fixture(t);withLogicCases(f,[{taskIds:['T-002']}],{tasks:['T-001','T-002']});
  const run=f.start('--qa','run','--workflow-config',ownWorkflow(f,{criticalPaths:CRITICAL}));
  assert.equal(run.status,0,run.stderr+run.stdout);
});
