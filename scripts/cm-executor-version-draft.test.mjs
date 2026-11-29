// Executor release recorded by the shared cm-idea / cm-init draft session (0.22.0).
// Two executors are real copies of this tree that differ only in VERSION, so the
// older one runs its own code against a session the newer one created.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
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
    // A creator on a v1 session is damage too, refused before the lock (a dead writer's stale lock stays as found).
    [{...v1(),createdBy:{version:1,release:'0.30.0'}},'run_created_by_invalid'],[{...v1(),createdBy:{version:1,release:'next'}},'run_created_by_invalid']]){
    const file=sessionIn(t);saveState(file,state);
    unchanged(file,()=>assert.throws(()=>openDraftSession(file,binding,'cm-idea'),error=>error.code===code&&/格式不对/.test(error.reason),code));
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

// The drivers judge the session themselves first, so the upgrade exit is shown
// instead of the pending-call or archived-draft guidance it would otherwise get.
const driverRefusal=/\[drive\] run_created_by_newer_executor: 此运行由 CM 99\.0\.0 创建.*升级到 99\.0\.0/;
test('the idea driver shows the upgrade exit even for a session with a pending call',t=>{
  const project=temp(t,'cm-draft-project-');
  for(const pending of [null,{request:{operation:'advance'},call:{kind:'idea_interview',callId:'call-1',requestDigest:'d'.repeat(64)},writing:false}]){
    const file=newerSession(t,'cm-idea',{binding:{...binding,cwd:project},checkpoint:{stage:'question'},pending});
    const plan=path.join(path.dirname(file),'plan.json');
    fs.writeFileSync(plan,JSON.stringify({project,sessionFile:file,mode:'resume'}));
    const before=fs.readFileSync(file);
    const ran=spawnSync(process.execPath,[path.join(repo,'scripts/cm-idea-drive.mjs'),'--plan',plan,'status'],{encoding:'utf8'});
    assert.equal(ran.status,2,ran.stderr);assert.match(ran.stderr,driverRefusal);assert.doesNotMatch(ran.stderr,/pending/);
    assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.existsSync(file+'.lock'),false);
  }
});

test('the init driver shows the upgrade exit for a newer session whose write is unknown',t=>{
  const project=temp(t,'cm-draft-project-');fs.writeFileSync(path.join(project,'README.md'),'# p\n');
  const file=newerSession(t,'cm-init',{binding:{...binding,project},checkpoint:{stage:'reviewed_draft',authorContextId:'author-a',reviewPackage:{packageDigest:'e'.repeat(64)}},
    pending:{request:{operation:'advance'},call:{kind:'init_write',callId:'call-1',requestDigest:'d'.repeat(64)},writing:true}});
  const plan=path.join(path.dirname(file),'plan.json');
  fs.writeFileSync(plan,JSON.stringify({project,sessionFile:file,mode:'resume',hostContext:'author-a',originalHostContext:'author-a',resolution:null}));
  const before=fs.readFileSync(file);
  const ran=spawnSync(process.execPath,[path.join(repo,'scripts/cm-init-drive.mjs'),'--plan',plan,'resume'],{encoding:'utf8'});
  assert.equal(ran.status,2,ran.stderr);assert.match(ran.stderr,driverRefusal);assert.doesNotMatch(ran.stderr,/--resume-draft/);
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

// cm-init review archive (.reviews/cm-init-<digest>.md): the --resume-draft entry
// restarts from it without any session, so it records its creator too (version 2).
const analyzed={status:'analyzed',selection:{versionControl:'none',modules:[],analysis:'Synthetic local project'},
  evidence:'Synthetic source observation',noGitDecision:'explicit_user_refusal'};
const verified={checks:Object.fromEntries(['commands','globs','file_references','constraint_preservation','rule_applicability']
  .map(category=>[category,{status:'verified',evidence:'Synthetic fixture evidence'}])),constraintChanges:[]};
function initReply(message){
  if(message.kind==='init_analyze')return analyzed;
  if(message.kind==='init_generate')return {status:'generated',documents:message.payload.targets.map(file=>({path:file,content:'# Synthetic rules\n'}))};
  if(message.kind==='init_verify')return verified;
  if(message.kind==='init_review')return {reviewer:'codex-subagent',contextId:'reviewer-fixture',independent:true,at:new Date().toISOString(),
    result:{verdict:'approved',packageDigest:message.payload.package.packageDigest,examinedPaths:message.payload.package.examinedPaths,findings:[],summary:'Synthetic independent review'}};
  // The write is interrupted before any file lands: its outcome is unknown, the archive stays.
  if(message.kind==='init_write')return 'kill';
  assert.fail('unexpected host call '+message.kind);
}
const initArgs=(project,{allowWrite=false,sessionFile=null,resumeDraft=null}={})=>[path.join(repo,'scripts/cm-init-host.mjs'),'serve',
  '--skill-dir',path.join(repo,'skills/cm-init'),'--project',project,'--host-context','author-a',...(allowWrite?['--allow-write']:[]),
  ...(resumeDraft?['--resume-draft',resumeDraft]:sessionFile?['--session-file',sessionFile]:[])];
// Sends the operations in order, answers host calls, then closes; resolves when the process exits.
function runInitHost(args,ops,respond=initReply){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,args,{stdio:['pipe','pipe','pipe']});child.stdin.on('error',()=>{});
    let stderr='',sessionId=null,index=0;const replies=[];
    const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
    const next=()=>index<ops.length?send({requestId:`r${index}`,operation:ops[index++]}):send({type:'host_close',sessionId});
    child.stderr.on('data',bytes=>stderr+=bytes);
    createInterface({input:child.stdout}).on('line',line=>{const message=JSON.parse(line);
      if(message.type==='host_ready'){sessionId=message.sessionId;next();}
      else if(message.type==='host_request'){const result=respond(message);if(result==='kill'){child.kill('SIGKILL');return;}
        send({type:'host_result',sessionId,callId:message.callId,requestDigest:message.requestDigest,result});}
      else if(typeof message.requestId==='string'){replies.push(message);next();}
    });
    child.on('error',reject);child.on('close',code=>resolve({code,stderr,replies,ready:sessionId!==null}));
  });
}
async function initArchive(t){
  const dir=temp(t,'cm-init-archive-'),project=path.join(dir,'project');
  fs.mkdirSync(project);fs.writeFileSync(path.join(project,'README.md'),'# Synthetic project\n');
  const run=await runInitHost(initArgs(project,{allowWrite:true,sessionFile:path.join(dir,'init.json')}),['start','advance','advance','advance','advance']);
  assert.equal(run.ready,true,run.stderr);
  const name=fs.readdirSync(path.join(project,'.reviews')).find(item=>/^cm-init-[a-f0-9]{64}\.md$/.test(item));assert.ok(name,run.stderr);
  const file=path.join(project,'.reviews',name),original=fs.readFileSync(file);
  return {project,file,original,digest:name.slice('cm-init-'.length,-3),saved:()=>JSON.parse(fs.readFileSync(file,'utf8').split('\n').at(-3))};
}
// Rewrites the archive's JSON body; the rendered header never carries createdBy, so the bytes stay self-consistent.
function rewriteArchive(a,mutate){
  const lines=a.original.toString('utf8').split('\n'),{reviewPackage,review}=JSON.parse(lines.at(-3));
  lines[lines.length-3]=JSON.stringify(mutate({reviewPackage,review}));fs.chmodSync(a.file,0o600);fs.writeFileSync(a.file,lines.join('\n'));
}
const projectTree=dir=>Object.fromEntries(fs.readdirSync(dir,{recursive:true}).sort().map(name=>{const file=path.join(dir,name);
  return [name,fs.lstatSync(file).isFile()?fs.readFileSync(file,'base64'):'dir'];}));

test('a new cm-init review archive records its creator; --resume-draft refuses a newer one before any write, inspection still reads it',{timeout:60000},async t=>{
  const a=await initArchive(t),{inspectCmInitRecovery}=await import('../runtime/js/cm-init/review-evidence.mjs');
  assert.equal(a.saved().version,2);assert.deepEqual(a.saved().createdBy,{version:1,release:executorRelease()});
  rewriteArchive(a,body=>({version:2,createdBy:{version:1,release:'99.0.0'},...body}));
  const before=projectTree(a.project);
  const run=await runInitHost(initArgs(a.project,{resumeDraft:a.digest}),['status'],()=>assert.fail('a refused archive never asks the host'));
  assert.equal(run.ready,false);assert.equal(run.code,1);
  assert.match(refusal(run.stderr,'run_created_by_newer_executor').reason,/由 CM 99\.0\.0 创建.*npx @aibyzero\/cm-workflow@99\.0\.0 install/);
  assert.deepEqual(projectTree(a.project),before,'nothing written');
  assert.equal(inspectCmInitRecovery({project:a.project,packageDigest:a.digest}).status,'incomplete','read-only inspection does not compare releases');
});

test('a version 1 cm-init archive resumes and inspects as before; a damaged creator is refused, never read as version 1',{timeout:60000},async t=>{
  const a=await initArchive(t),{inspectCmInitRecovery,loadCmInitRecoveryDraft}=await import('../runtime/js/cm-init/review-evidence.mjs');
  rewriteArchive(a,body=>({version:1,...body}));
  assert.equal(inspectCmInitRecovery({project:a.project,packageDigest:a.digest}).status,'incomplete');
  const run=await runInitHost(initArgs(a.project,{resumeDraft:a.digest}),['status']);
  assert.equal(run.ready,true,run.stderr);assert.equal(run.code,0,run.stderr);assert.equal(run.replies[0].result.stage,'draft_generated');
  for(const mutate of [body=>({version:1,createdBy:{version:1,release:'0.30.0'},...body}),body=>({version:2,...body}),
    body=>({version:2,createdBy:{version:1,release:'next'},...body}),body=>({version:2,createdBy:{version:1,release:'0.30.0',extra:true},...body})]){
    rewriteArchive(a,mutate);
    for(const read of [()=>inspectCmInitRecovery({project:a.project,packageDigest:a.digest}),()=>loadCmInitRecoveryDraft({project:a.project,packageDigest:a.digest})])
      assert.throws(read,error=>error.code==='run_created_by_invalid'&&/格式不对/.test(error.reason));
  }
  const before=projectTree(a.project);
  const refused=await runInitHost(initArgs(a.project,{resumeDraft:a.digest}),['status'],()=>assert.fail('never asks'));
  assert.equal(refused.ready,false);assert.match(refusal(refused.stderr,'run_created_by_invalid').reason,/格式不对/);
  assert.deepEqual(projectTree(a.project),before);
});

test('the real 0.21.7 code refuses a version 2 cm-init archive',
  {timeout:60000,skip:release0217Available?false:`${RELEASE_0_21_7} 不在本地历史（浅克隆），跳过真实旧代码运行`},async t=>{
  const a=await initArchive(t),old=temp(t,'cm-init-0217-');
  const archive=spawnSync('sh',['-c',`git -C "$1" archive ${RELEASE_0_21_7} runtime scripts | tar -x -C "$2"`,'archive',repo,old],{encoding:'utf8'});
  assert.equal(archive.status,0,archive.stderr);
  const legacy=await import(pathToFileURL(path.join(old,'runtime/js/cm-init/review-evidence.mjs')).href);
  assert.equal(a.saved().version,2);
  for(const read of [()=>legacy.loadCmInitRecoveryDraft({project:a.project,packageDigest:a.digest}),()=>legacy.inspectCmInitRecovery({project:a.project,packageDigest:a.digest})])
    assert.throws(read,error=>error.code==='init_archive_invalid');
  assert.deepEqual(fs.readFileSync(a.file),a.original);
});
