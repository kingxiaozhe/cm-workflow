// Executor release recorded in a cm-prd session (0.22.0 phase two). A new session is
// format 3 with createdBy, which 0.21.7 (formats 1/2 only) refuses. Executors are
// real copies of this tree that differ only in their VERSION file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';
import {executorRelease} from '../runtime/js/executor-version.mjs';
import {aiDraftAnalyzed} from './cm-prd-ai-draft-fixture.mjs';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const sessionId='prd-executor-version',identity={entry:{project:'/p',specs:'/s'},runtime:'codex'};
const temp=(t,prefix)=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),prefix)));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
function executor(t,version){
  const root=temp(t,'cm-prd-executor-');
  for(const part of ['runtime','scripts'])fs.cpSync(path.join(repo,part),path.join(root,part),{recursive:true,
    filter:source=>!source.endsWith('.test.mjs')&&!source.includes(`${path.sep}fixtures${path.sep}`)});
  if(version!==null)fs.writeFileSync(path.join(root,'VERSION'),version+'\n');
  return {session:()=>import(pathToFileURL(path.join(root,'runtime/js/cm-prd/session.mjs')).href)};
}
const dir=specs=>path.join(specs,'.reviews','prd-sessions',sessionId);
const stateFile=specs=>path.join(dir(specs),'state.json');
// Every byte under .reviews, so a refusal is proven to have written nothing.
function tree(specs){
  const out={},walk=current=>{if(!fs.existsSync(current))return;
    for(const name of fs.readdirSync(current).sort()){const file=path.join(current,name);
      if(fs.statSync(file).isDirectory())walk(file);else out[path.relative(specs,file)]=fs.readFileSync(file,'utf8');}};
  walk(path.join(specs,'.reviews'));return out;
}
function writeState(specs,state){
  fs.mkdirSync(dir(specs),{recursive:true,mode:0o700});fs.writeFileSync(stateFile(specs),JSON.stringify(state),{mode:0o600});
}
const legacy=(version,extra={})=>({version,identity,checkpoint:null,active:null,segments:{},taskGrammar:2,selfCheckRules:3,...extra});

test('a new prd session is format 3 with its creator; reopening keeps both and a policy is read from its key',async t=>{
  const {openPrdSession,prdSessionHasPolicy}=await executor(t,'0.30.0').session();
  for(const executionPolicy of [null,EXECUTION_POLICY_V1]){
    const specs=temp(t,'cm-prd-specs-');
    const session=openPrdSession({specs,sessionId,identity,executionPolicy});session.checkpoint({step:1});session.close();
    const saved=JSON.parse(fs.readFileSync(stateFile(specs),'utf8'));
    assert.equal(saved.version,3);assert.deepEqual(saved.createdBy,{version:1,release:'0.30.0'});
    assert.equal(prdSessionHasPolicy(saved),executionPolicy!==null);
    const again=openPrdSession({specs,sessionId,identity,executionPolicy});again.checkpoint({step:2});again.close();
    const reread=JSON.parse(fs.readFileSync(stateFile(specs),'utf8'));
    assert.deepEqual(reread.createdBy,saved.createdBy);assert.deepEqual(reread.checkpoint,{step:2});
  }
});

test('a session created by a newer release is refused before any directory, lock or state write',async t=>{
  const specs=temp(t,'cm-prd-specs-');
  const created=(await executor(t,'0.30.0').session()).openPrdSession({specs,sessionId,identity});created.checkpoint({step:1});created.close();
  const before=tree(specs),{openPrdSession}=await executor(t,'0.29.9').session();
  assert.throws(()=>openPrdSession({specs,sessionId,identity}),error=>error.code==='run_created_by_newer_executor'
    &&/CM 0\.30\.0 创建/.test(error.reason)&&/npx @aibyzero\/cm-workflow@0\.30\.0 install/.test(error.reason));
  assert.deepEqual(tree(specs),before);
  // The same release and a newer one continue it.
  for(const version of ['0.30.0','0.31.0']){const s=(await executor(t,version).session()).openPrdSession({specs,sessionId,identity});s.close();}
});

// A stale writer lock (its pid has exited) would be removed and replaced by the locked
// open; it stays in place only when the preflight refuses first.
test('a newer session is refused before a stale writer lock is cleared or replaced',async t=>{
  const specs=temp(t,'cm-prd-specs-');
  const created=(await executor(t,'0.30.0').session()).openPrdSession({specs,sessionId,identity});created.checkpoint({step:1});created.close();
  const lock=path.join(dir(specs),'writer.json');
  fs.writeFileSync(lock,JSON.stringify({pid:spawnSync(process.execPath,['-e','0']).pid,nonce:'stale'}),{mode:0o600});
  const before=tree(specs),{openPrdSession}=await executor(t,'0.29.9').session();
  assert.throws(()=>openPrdSession({specs,sessionId,identity}),{code:'run_created_by_newer_executor'});
  assert.deepEqual(tree(specs),before,'the stale lock is still the one left behind');
});

test('format 1 and 2 sessions continue without a creator, even when the release cannot be read',async t=>{
  for(const [version,extra,executionPolicy] of [[1,{},null],[2,{executionPolicy:EXECUTION_POLICY_V1,responseRepairs:[]},EXECUTION_POLICY_V1]]){
    const specs=temp(t,'cm-prd-specs-');writeState(specs,legacy(version,extra));
    const {openPrdSession}=await executor(t,null).session();
    const session=openPrdSession({specs,sessionId,identity,executionPolicy});session.checkpoint({step:1});session.close();
    const saved=JSON.parse(fs.readFileSync(stateFile(specs),'utf8'));
    assert.equal(saved.version,version);assert.equal(Object.hasOwn(saved,'createdBy'),false);
  }
  // A format-1 session never gains the optimization policy.
  const specs=temp(t,'cm-prd-specs-');writeState(specs,legacy(1));
  const {openPrdSession}=await executor(t,'0.30.0').session();
  assert.throws(()=>openPrdSession({specs,sessionId,identity,executionPolicy:EXECUTION_POLICY_V1}),error=>error.code==='execution_policy_legacy_run');
});

test('a damaged creator is refused as such, never read as an older session, and nothing is written',async t=>{
  const {openPrdSession}=await executor(t,'0.30.0').session();
  const createdBy={version:1,release:'0.30.0'};
  for(const state of [legacy(3),legacy(3,{createdBy:{version:1,release:'next'}}),legacy(3,{createdBy:{...createdBy,extra:1}}),
    legacy(1,{createdBy}),legacy(2,{createdBy,executionPolicy:EXECUTION_POLICY_V1,responseRepairs:[]})]){
    const specs=temp(t,'cm-prd-specs-');writeState(specs,state);const before=tree(specs);
    assert.throws(()=>openPrdSession({specs,sessionId,identity}),error=>error.code==='run_created_by_invalid'&&typeof error.reason==='string');
    assert.deepEqual(tree(specs),before);
  }
});

test('without a readable release no new session is created and .reviews is not touched',async t=>{
  const specs=temp(t,'cm-prd-specs-'),{openPrdSession}=await executor(t,null).session();
  assert.throws(()=>openPrdSession({specs,sessionId,identity}),error=>error.code==='executor_version_unavailable'&&/重新安装 CM/.test(error.reason));
  assert.equal(fs.existsSync(path.join(specs,'.reviews')),false);
});

// The real entry points: the driver stops with the reason before starting the host,
// and a host started directly prints the reason in its startup error.
function prdProject(t){
  const base=temp(t,'cm-prd-entry-'),project=path.join(base,'project'),answers=path.join(base,'answers');
  fs.mkdirSync(path.join(project,'docs'),{recursive:true});fs.mkdirSync(answers);
  fs.writeFileSync(path.join(project,'docs/input.md'),'Synthetic requirement');
  fs.writeFileSync(path.join(answers,'analyze.json'),JSON.stringify(aiDraftAnalyzed({status:'analyzed',summary:'Developer need',sourcePaths:['docs/input.md'],openQuestions:[]})));
  const env={...process.env,CM_WORKFLOW_LOG_HOME:path.join(base,'mirror')};
  const drive=(operation,patch={})=>{fs.writeFileSync(path.join(base,'plan.json'),JSON.stringify({project,specs:project,answers,request:{text:'Analyze'},...patch}));
    return spawnSync(process.execPath,[path.join(repo,'scripts/cm-prd-drive.mjs'),'--plan',path.join(base,'plan.json'),operation],{encoding:'utf8',env,timeout:60000});};
  return {project,env,drive};
}
test('the driver and a directly started host both show the upgrade exit of a newer session',{timeout:120000},async t=>{
  const f=prdProject(t),started=f.drive('start');assert.equal(started.status,0,started.stderr);
  const [id]=fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'));
  const file=path.join(f.project,'.reviews/prd-sessions',id,'state.json'),state=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.deepEqual(state.createdBy,{version:1,release:executorRelease()});
  fs.writeFileSync(file,JSON.stringify({...state,createdBy:{version:1,release:'99.0.0'}}));
  const before=tree(f.project);
  const driven=f.drive('advance',{session:id});
  assert.equal(driven.status,2,driven.stderr);
  assert.match(driven.stderr,/run_created_by_newer_executor: 此运行由 CM 99\.0\.0 创建/);
  assert.deepEqual(tree(f.project),before);
  const host=spawnSync(process.execPath,[path.join(repo,'scripts/cm-prd-host.mjs'),'serve','--skill-dir',path.join(repo,'skills/cm-prd'),
    '--project',f.project,'--specs',f.project,'--runtime','codex','--allow-log-write','--session',id],{encoding:'utf8',env:f.env,input:'',timeout:60000});
  assert.equal(host.status,1,host.stderr);
  const error=JSON.parse(host.stderr.trim().split('\n').at(-1)).error;
  assert.equal(error.code,'run_created_by_newer_executor');assert.match(error.reason,/npx @aibyzero\/cm-workflow@99\.0\.0 install/);
  assert.deepEqual(tree(f.project),before);
});

// The real 0.21.7 code accepts only formats 1 and 2, so it refuses a format-3 session.
const RELEASE_0_21_7='034d460';
const available=spawnSync('git',['-C',repo,'cat-file','-e',`${RELEASE_0_21_7}^{commit}`]).status===0;
test('the real 0.21.7 code refuses a session this release created and leaves its state bytes alone',
  {skip:available?false:`${RELEASE_0_21_7} 不在本地历史（浅克隆），跳过真实旧代码运行`,timeout:120000},async t=>{
  const old=temp(t,'cm-prd-0217-');
  const archive=spawnSync('sh',['-c',`git -C "$1" archive ${RELEASE_0_21_7} runtime scripts VERSION | tar -x -C "$2"`,'archive',repo,old],{encoding:'utf8'});
  assert.equal(archive.status,0,archive.stderr);
  const specs=temp(t,'cm-prd-specs-');
  const {openPrdSession}=await import(pathToFileURL(path.join(repo,'runtime/js/cm-prd/session.mjs')).href);
  const created=openPrdSession({specs,sessionId,identity});created.checkpoint({step:1});created.close();
  const before=tree(specs);assert.equal(JSON.parse(before[path.relative(specs,stateFile(specs))]).version,3);
  const legacyModule=await import(pathToFileURL(path.join(old,'runtime/js/cm-prd/session.mjs')).href);
  assert.throws(()=>legacyModule.openPrdSession({specs,sessionId,identity}),error=>error.code==='prd_session_identity_changed');
  assert.deepEqual(tree(specs),before,'0.21.7 left the state and removed its lock');
});
