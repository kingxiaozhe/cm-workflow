// Executor release recorded by the shared cm-idea / cm-init draft session (0.22.0).
// Two executors are real copies of this tree that differ only in VERSION, so the
// older one runs its own code against a session the newer one created.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {executorRelease} from '../runtime/js/executor-version.mjs';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temp=(t,prefix)=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),prefix)));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
function executor(t,version){
  const root=temp(t,'cm-draft-executor-');
  for(const part of ['runtime','scripts'])fs.cpSync(path.join(repo,part),path.join(root,part),{recursive:true,
    filter:source=>!source.endsWith('.test.mjs')&&!source.includes(`${path.sep}fixtures${path.sep}`)});
  if(version!==null)fs.writeFileSync(path.join(root,'VERSION'),version+'\n');
  return import(pathToFileURL(path.join(root,'runtime/js/cm-idea/session.mjs')).href);
}
const binding={workflowRoot:'/w',cwd:'/c',policyDigest:'a'.repeat(64)};
const sessionIn=t=>path.join(temp(t,'cm-draft-session-'),'session.json');
const saveState=(file,state)=>fs.writeFileSync(file,JSON.stringify(state),{mode:0o600});
const v1=()=>({version:1,workflow:'cm-idea',binding,checkpoint:null,pending:null,cancelled:false});
const v2=release=>({version:2,workflow:'cm-idea',binding,createdBy:{version:1,release},checkpoint:null,pending:null,cancelled:false});
// Nothing may be written: same state bytes, no lock, and a dead writer's stale lock left as found.
function unchanged(file,run){
  const lock=file+'.lock';fs.writeFileSync(lock,JSON.stringify({pid:2147483646,nonce:'stale'}),{mode:0o600});
  const before={state:fs.existsSync(file)?fs.readFileSync(file):null,lock:fs.readFileSync(lock)};
  run();
  assert.deepEqual({state:fs.existsSync(file)?fs.readFileSync(file):null,lock:fs.readFileSync(lock)},before,'nothing written');
}

test('a new draft session records its creator; reopening and writes keep it',async t=>{
  const {openDraftSession}=await executor(t,'0.30.0'),file=sessionIn(t);
  let session=openDraftSession(file,binding,'cm-idea');
  session.begin({operation:'start'},{stage:'ready'});session.commit({stage:'question'});session.close();
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(saved.version,2);assert.deepEqual(saved.createdBy,{version:1,release:'0.30.0'});
  session=openDraftSession(file,binding,'cm-idea');session.cancel({stage:'cancelled'});session.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).createdBy,{version:1,release:'0.30.0'});
  const init=sessionIn(t),opened=openDraftSession(init,{...binding,project:'/p'},'cm-init');
  opened.begin({operation:'start'},{stage:'ready'});opened.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(init,'utf8')).createdBy,{version:1,release:'0.30.0'});
});

test('an older executor refuses a session a newer one created before writing anything',async t=>{
  const {openDraftSession}=await executor(t,'0.29.0'),file=sessionIn(t);saveState(file,v2('0.30.0'));
  unchanged(file,()=>assert.throws(()=>openDraftSession(file,binding,'cm-idea'),
    error=>error.code==='run_created_by_newer_executor'&&/由 CM 0\.30\.0 创建，当前是 0\.29\.0/.test(error.reason)));
});

test('a session a newer executor wrote between the pre-check and the lock is still refused under the lock',async t=>{
  const {openDraftSession}=await executor(t,'0.29.0'),file=sessionIn(t),open=fs.openSync;
  // The other writer lands right as this one takes its lock.
  fs.openSync=(target,...rest)=>{if(target===file+'.lock'&&rest[0]==='wx'&&!fs.existsSync(file))saveState(file,v2('0.30.0'));return open(target,...rest);};
  t.after(()=>{fs.openSync=open;});
  assert.throws(()=>openDraftSession(file,binding,'cm-idea'),error=>error.code==='run_created_by_newer_executor');
  fs.openSync=open;
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).createdBy.release,'0.30.0');assert.equal(fs.existsSync(file+'.lock'),false);
});

test('a v1 session without a creator resumes and stays v1',async t=>{
  const {openDraftSession}=await executor(t,'0.30.0'),file=sessionIn(t);saveState(file,v1());
  const session=openDraftSession(file,binding,'cm-idea');session.begin({operation:'start'},{stage:'ready'});session.close();
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(saved.version,1);assert.equal(Object.hasOwn(saved,'createdBy'),false);
});

test('a damaged creator record is refused, never read as a v1 session',async t=>{
  const {openDraftSession}=await executor(t,'0.30.0');
  const {createdBy,...missing}=v2('0.30.0');
  for(const [state,code] of [[missing,'run_created_by_invalid'],[{...v2('0.30.0'),createdBy:{version:1,release:'next'}},'run_created_by_invalid'],
    [{...v2('0.30.0'),createdBy:{version:1,release:'0.30.0',extra:true}},'run_created_by_invalid'],
    [{...v1(),createdBy:{version:1,release:'0.30.0'}},'invalid_input']]){
    const file=sessionIn(t);saveState(file,state);const refuse=()=>assert.throws(()=>openDraftSession(file,binding,'cm-idea'),error=>error.code===code,code);
    // A version refusal comes before any write; other damage is found by the shape check under the lock, as before.
    if(code==='invalid_input'){const before=fs.readFileSync(file);refuse();assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.existsSync(file+'.lock'),false);}
    else unchanged(file,refuse);
  }
});

test('without a readable release no new session starts and nothing is written',async t=>{
  const {openDraftSession}=await executor(t,null),file=sessionIn(t);
  unchanged(file,()=>assert.throws(()=>openDraftSession(file,binding,'cm-idea'),
    error=>error.code==='executor_version_unavailable'&&/重新安装 CM/.test(error.reason)));
  assert.equal(fs.existsSync(file),false);
});

// The refusal reaches the person through each entry: host stderr carries the reason,
// and the driver passes the host's stderr through.
const newerSession=(t,workflow,extra={})=>{
  const file=sessionIn(t);saveState(file,{...v2('99.0.0'),workflow,...extra});return file;};
const refusal=(stderr,code)=>{const row=stderr.split('\n').filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return null;}})
  .find(item=>item?.error?.code===code);assert.ok(row,stderr);return row.error;};
test('the idea and init hosts show the upgrade exit of a release refusal',t=>{
  const idea=newerSession(t,'cm-idea');
  const ran=spawnSync(process.execPath,[path.join(repo,'scripts/cm-idea-host.mjs'),'serve','--skill-dir',path.join(repo,'skills/cm-idea'),
    '--session-file',idea],{encoding:'utf8',input:''});
  assert.equal(ran.status,1);
  assert.match(refusal(ran.stderr,'run_created_by_newer_executor').reason,new RegExp(`由 CM 99\\.0\\.0 创建，当前是 ${executorRelease().replaceAll('.','\\.')}`));
  const project=temp(t,'cm-draft-project-');fs.writeFileSync(path.join(project,'README.md'),'# p\n');
  const init=newerSession(t,'cm-init');
  const initRun=spawnSync(process.execPath,[path.join(repo,'scripts/cm-init-host.mjs'),'serve','--skill-dir',path.join(repo,'skills/cm-init'),
    '--project',project,'--host-context','ctx-1','--session-file',init],{encoding:'utf8',input:''});
  assert.equal(initRun.status,1);
  assert.match(refusal(initRun.stderr,'run_created_by_newer_executor').reason,/npx @aibyzero\/cm-workflow@99\.0\.0 install/);
});

test('the idea driver passes the host refusal and its reason through',t=>{
  const project=temp(t,'cm-draft-project-');
  const file=newerSession(t,'cm-idea',{binding:{...binding,cwd:project},checkpoint:{stage:'question'}});
  const plan=path.join(path.dirname(file),'plan.json');
  fs.writeFileSync(plan,JSON.stringify({project,sessionFile:file,mode:'resume'}));
  const before=fs.readFileSync(file);
  const ran=spawnSync(process.execPath,[path.join(repo,'scripts/cm-idea-drive.mjs'),'--plan',plan,'status'],{encoding:'utf8'});
  assert.notEqual(ran.status,0);
  assert.match(refusal(ran.stderr,'run_created_by_newer_executor').reason,/升级到 99\.0\.0/);
  assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.existsSync(file+'.lock'),false);
});

// The real 0.21.7 code: its strict shape check stops on createdBy; the session stays intact.
const RELEASE_0_21_7='034d460';
const release0217Available=spawnSync('git',['-C',repo,'cat-file','-e',`${RELEASE_0_21_7}^{commit}`]).status===0;
test('the real 0.21.7 code refuses a draft session this release created',
  {skip:release0217Available?false:`${RELEASE_0_21_7} 不在本地历史（浅克隆），跳过真实旧代码运行`},async t=>{
  const old=temp(t,'cm-draft-0217-');
  const archive=spawnSync('sh',['-c',`git -C "$1" archive ${RELEASE_0_21_7} runtime scripts | tar -x -C "$2"`,'archive',repo,old],{encoding:'utf8'});
  assert.equal(archive.status,0,archive.stderr);
  const {openDraftSession:current}=await import('../runtime/js/cm-idea/session.mjs');
  const {openDraftSession:legacy}=await import(pathToFileURL(path.join(old,'runtime/js/cm-idea/session.mjs')).href);
  const file=sessionIn(t),created=current(file,binding,'cm-idea');created.begin({operation:'start'},{stage:'ready'});created.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).createdBy,{version:1,release:executorRelease()});
  const before=fs.readFileSync(file);
  assert.throws(()=>legacy(file,binding,'cm-idea'));
  assert.deepEqual(fs.readFileSync(file),before,'0.21.7 left the session bytes as they were');
  assert.equal(fs.existsSync(file+'.lock'),false,'0.21.7 removed its temporary lock');
});
