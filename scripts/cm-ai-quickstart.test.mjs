import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {runLiveDriver} from './fixtures/live-evidence-driver.mjs';

const script=name=>fileURLToPath(new URL(name,import.meta.url));
const QUICKSTART=script('./cm-ai-quickstart.mjs'),DRIVE=script('./cm-ai-drive.mjs'),REVIEW=script('./fixtures/codex-review-process.mjs');

function fixture(t,{approved=true}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-quickstart-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs'),codeProject=path.join(root,'app'),bin=path.join(root,'bin'),runDir=path.join(root,'run');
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
  assert.ok(started.stdout.includes(`--plan ${path.join(f.runDir,'PLAN.json')} advance`));
  assert.doesNotMatch(started.stdout,/cm-drive-watch/);
  // Nothing is concluded for the session: every judgement is a placeholder no validator accepts.
  assert.deepEqual(f.read('answers/develop.json'),{status:'succeeded',edits:'disk',value:{outcome:'<implemented|blocked>',reason:null,
    application:{status:'<applied|no_relevant_lesson>',note:null},
    retrospective:{status:'<no_new_lesson|lesson_candidate|writeback_pending>',candidates:[],reason:null},
    requirements:[{requirement:'<逐条写任务描述与验证要求，一条一项>',satisfied:null,evidence:'',run:null}]}});
  const inspect=f.read('answers/documentation-inspect.json');
  assert.deepEqual([inspect.status,inspect.closeout.items.map(item=>item.area),[...new Set(inspect.closeout.items.map(item=>item.status))]],
    ['<completed|blocked>',['code','runtime','documentation','rules','memory','residue'],['<checked|issues|unverified|out_of_scope|not_applicable>']]);
  assert.equal(fs.existsSync(path.join(f.runDir,'answers/qa-assess.json')),false);

  // The untouched skeleton is not an answer: the driver refuses it before any review.
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  let advanced=f.drive();
  assert.equal(advanced.status,2,advanced.stderr);
  assert.equal(fs.existsSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md')),false);
  f.write('answers/develop.json',filled(f.read('answers/develop.json')));
  advanced=f.drive();
  assert.equal(advanced.status,2,'the documentation skeleton must be refused too');
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});

  advanced=f.drive();
  assert.equal(advanced.status,0,advanced.stderr);
  const review=fs.readFileSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md'),'utf8');
  assert.match(review,/^verdict: approved$/m);
  assert.match(fs.readFileSync(path.join(f.specsDir,'1.work/tasks.md'),'utf8'),/- \[x\] T-001/);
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
  assert.match(started.stdout,/cm-drive-watch\.mjs --output <后台任务的输出文件> --plan /);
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

test('approved mandatory acceptance items are listed word for word, left unanswered, and accepted once answered',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.specsDir,'1.work/tasks.md'),'- [ ] T-001: fixture\n  - 范围: `target.mjs`\n  - 必跑检查: `node --check target.mjs`\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const started=f.start('--qa','disabled','--verification','disabled');
  assert.equal(started.status,0,started.stderr+started.stdout);
  assert.match(started.stdout,/必验条款已列好/);
  const develop=f.read('answers/develop.json'),items=develop.value.requirements;
  assert.ok(items.length>=1&&items.every(item=>typeof item.id==='string'&&item.requirement&&item.satisfied===null&&item.evidence===''),JSON.stringify(items));
  fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
  f.write('answers/develop.json',{...filled(develop),value:{...filled(develop).value,
    requirements:items.map(item=>({...item,satisfied:true,evidence:'node --check target.mjs exited 0'}))}});
  f.write('answers/documentation-inspect.json',{status:'completed',reason:'Fixture inspected'});
  const advanced=f.drive();
  assert.equal(advanced.status,0,advanced.stderr);
  assert.match(fs.readFileSync(path.join(f.specsDir,'.reviews','work-T-001-r1.md'),'utf8'),/^verdict: approved$/m);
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
