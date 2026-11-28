// Executor release recorded at run creation (0.22.0). Two executors are real copies
// of this tree that differ only in their VERSION file, so the older one runs its
// own code against a run the newer one created; no version string is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {digest} from '../runtime/js/cm-ai/contracts.mjs';
import {executorRelease,compareReleases} from '../runtime/js/executor-version.mjs';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const identity={repositoryId:'executor-version',runId:'run-1'};
const fingerprints={workflow:digest('workflow'),config:digest('config'),inputs:digest('inputs')};
const temp=(t,prefix)=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),prefix)));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
// A workflow root holding this tree's runtime/ and scripts/ and the given markers.
function executor(t,{version='0.30.0',claude=null}={}){
  const root=temp(t,'cm-executor-');
  for(const part of ['runtime','scripts'])fs.cpSync(path.join(repo,part),path.join(root,part),{recursive:true,
    filter:source=>!source.endsWith('.test.mjs')&&!source.includes(`${path.sep}fixtures${path.sep}`)});
  if(version!==null)fs.writeFileSync(path.join(root,'VERSION'),version+'\n');
  if(claude!==null){fs.mkdirSync(path.join(root,'templates'));fs.writeFileSync(path.join(root,'templates','cm-VERSION'),claude+'\n');}
  const load=file=>import(pathToFileURL(path.join(root,file)).href);
  return {root,store:()=>load('runtime/js/cm-ai/execution-store.mjs'),snapshot:()=>load('runtime/js/cm-ai/execution-snapshot.mjs'),
    run:()=>load('scripts/cm-ai-run.mjs'),version:()=>load('runtime/js/executor-version.mjs')};
}
const specs=t=>temp(t,'cm-specs-');
const stateFile=root=>path.join(root,'.reviews','.execution',identity.runId,'state.json');
const options=(specsRoot,create)=>({specsRoot,identity,fingerprints,create});
// Rewrite the stored state as another executor would have left it, resealed so
// only the field under test differs.
function rewrite(specsRoot,change){
  const file=stateFile(specsRoot),{revision,...data}=JSON.parse(fs.readFileSync(file,'utf8'));
  const next=change(data);fs.writeFileSync(file,JSON.stringify({...next,revision:digest(next)})+'\n');
}
const entry=(store,id)=>({id,kind:'intent',payload:{value:id},expectedRevision:store.snapshot().revision});

test('the release comes from VERSION, from a Claude install marker, or stops the caller',async t=>{
  assert.equal(executorRelease(),fs.readFileSync(path.join(repo,'VERSION'),'utf8').trim());
  const cases=[[{version:'0.30.0'},'0.30.0'],[{version:null,claude:'0.29.1'},'0.29.1'],[{version:'0.30.0',claude:'0.30.0'},'0.30.0'],
    [{version:'0.30.0+codex.20261128'},'0.30.0']];
  for(const [markers,expected] of cases){
    const root=temp(t,'cm-marker-');
    if(markers.version!==null)fs.writeFileSync(path.join(root,'VERSION'),markers.version+'\n');
    if(markers.claude){fs.mkdirSync(path.join(root,'templates'));fs.writeFileSync(path.join(root,'templates','cm-VERSION'),markers.claude);}
    assert.equal(executorRelease(root),expected);
  }
  for(const write of [()=>{},root=>fs.writeFileSync(path.join(root,'VERSION'),'next\n'),
    root=>{fs.writeFileSync(path.join(root,'VERSION'),'0.30.0');fs.mkdirSync(path.join(root,'templates'));
      fs.writeFileSync(path.join(root,'templates','cm-VERSION'),'0.29.0');}]){
    const root=temp(t,'cm-marker-');write(root);
    assert.throws(()=>executorRelease(root),error=>error.code==='executor_version_unavailable'&&/重新安装 CM/.test(error.reason));
  }
  assert.equal(compareReleases('0.10.0','0.9.9'),1);assert.equal(compareReleases('0.22.0','0.22.0'),0);
});

test('a new run records its creator once; appends keep it and a read-only snapshot shows it',async t=>{
  const newer=executor(t,{version:'0.30.0'}),{openExecutionStore}=await newer.store(),root=specs(t);
  const store=openExecutionStore(options(root,true));
  try{store.append(entry(store,'first'));store.append(entry(store,'second'));}finally{store.close();}
  const state=JSON.parse(fs.readFileSync(stateFile(root),'utf8'));
  assert.equal(state.version,2);assert.deepEqual(state.createdBy,{version:1,release:'0.30.0'});assert.equal(state.records.length,2);
  const {readExecutionSnapshot}=await newer.snapshot();
  assert.deepEqual(readExecutionSnapshot({specsRoot:root,identity}).createdBy,{version:1,release:'0.30.0'});
  const {inspectRunHistory}=await newer.run();
  assert.deepEqual(inspectRunHistory({specsDir:root,identity}).createdBy,{version:1,release:'0.30.0'});
});

test('an install without a release marker creates nothing',async t=>{
  const broken=executor(t,{version:null}),{openExecutionStore}=await broken.store(),root=specs(t);
  assert.throws(()=>openExecutionStore(options(root,true)),error=>error.code==='executor_version_unavailable');
  assert.equal(fs.existsSync(path.join(root,'.reviews')),false);
});

test('an older executor refuses a run a newer one created before anything is written; same or newer resumes',async t=>{
  const newer=executor(t,{version:'0.30.0'}),older=executor(t,{version:'0.29.9'}),root=specs(t);
  const created=(await newer.store()).openExecutionStore(options(root,true));created.close();
  const before=fs.readFileSync(stateFile(root));
  const {openExecutionStore:openOld}=await older.store();
  assert.throws(()=>openOld(options(root,false)),error=>error.code==='run_created_by_newer_executor'
    &&/此运行由 CM 0\.30\.0 创建，当前是 0\.29\.9/.test(error.reason));
  const {assertSupportedResumeHistory}=await older.run();
  assert.throws(()=>assertSupportedResumeHistory({specsDir:root,identity}),error=>error.code==='run_created_by_newer_executor');
  assert.deepEqual(fs.readFileSync(stateFile(root)),before);
  for(const opener of [newer,executor(t,{version:'0.31.0'})]){
    const store=(await opener.store()).openExecutionStore(options(root,false));
    try{assert.deepEqual(store.snapshot().createdBy,{version:1,release:'0.30.0'});}finally{store.close();}
  }
});

test('a run created before releases were recorded resumes as before and stays unversioned',async t=>{
  const current=executor(t,{version:'0.30.0'}),{openExecutionStore}=await current.store(),root=specs(t);
  openExecutionStore(options(root,true)).close();
  rewrite(root,({createdBy,...data})=>({...data,version:1}));
  const store=openExecutionStore(options(root,false));
  try{store.append(entry(store,'after-upgrade'));assert.equal(store.snapshot().version,1);}finally{store.close();}
  const state=JSON.parse(fs.readFileSync(stateFile(root),'utf8'));
  assert.equal(state.version,1);assert.equal(Object.hasOwn(state,'createdBy'),false);
  const {inspectRunHistory}=await current.run();
  assert.equal(inspectRunHistory({specsDir:root,identity}).createdBy,null);
});

test('a damaged creator record is refused, never treated as an unversioned run',async t=>{
  const current=executor(t,{version:'0.30.0'}),root=specs(t);
  const {openExecutionStore}=await current.store(),{readExecutionSnapshot}=await current.snapshot();
  openExecutionStore(options(root,true)).close();
  for(const createdBy of [{version:1,release:'latest'},{version:2,release:'0.30.0'},{version:1,release:'0.30.0',extra:true},null]){
    rewrite(root,data=>({...data,createdBy}));
    assert.throws(()=>openExecutionStore(options(root,false)),error=>error.code==='run_created_by_invalid');
    assert.throws(()=>readExecutionSnapshot({specsRoot:root,identity}),error=>error.code==='run_created_by_invalid');
  }
  // A v2 state without the field is damage too, not a legacy run.
  rewrite(root,({createdBy,...data})=>data);
  assert.throws(()=>openExecutionStore(options(root,false)),error=>error.code==='run_created_by_invalid');
  assert.throws(()=>readExecutionSnapshot({specsRoot:root,identity}),error=>error.code==='run_created_by_invalid');
});

test('an unreadable release marker is the same unavailable refusal',{skip:process.getuid?.()===0?'root 可读任何文件':false},t=>{
  const root=temp(t,'cm-marker-'),file=path.join(root,'VERSION');
  fs.writeFileSync(file,'0.30.0\n');fs.chmodSync(file,0o000);
  try{assert.throws(()=>executorRelease(root),error=>error.code==='executor_version_unavailable');}finally{fs.chmodSync(file,0o600);}
});

// The owners check the release before writing their own files: the cm-ai task
// owner binding, and cm-fix's bare archive directory, evidence and run guard.
function taskOptions(specsRoot,create){
  const tasksPath=path.join(specsRoot,'1.work','tasks.md');fs.mkdirSync(path.dirname(tasksPath),{recursive:true});
  if(!fs.existsSync(tasksPath))fs.writeFileSync(tasksPath,'- [ ] T-001: fixture\n');
  return {tasksPath,feature:'work',specsRoot,identity,fingerprints,create};
}
const binding=specsRoot=>path.join(specsRoot,'1.work','.reviews','.cm-task-owner.json');
test('the cm-ai task owner writes no binding when the release is unknown or newer',async t=>{
  const broken=executor(t,{version:null}),root=specs(t);
  const {openTaskExecutionStore:openBroken}=await import(pathToFileURL(path.join(broken.root,'runtime/js/cm-ai/task-owner.mjs')).href);
  assert.throws(()=>openBroken(taskOptions(root,true)),error=>error.code==='executor_version_unavailable');
  assert.equal(fs.existsSync(binding(root)),false);
  const newer=executor(t,{version:'0.30.0'}),older=executor(t,{version:'0.29.9'}),other=specs(t);
  const owner=path=>import(pathToFileURL(path).href);
  (await owner(path.join(newer.root,'runtime/js/cm-ai/task-owner.mjs'))).openTaskExecutionStore(taskOptions(other,true)).close();
  const before={binding:fs.readFileSync(binding(other)),state:fs.readFileSync(stateFile(other))};
  fs.rmSync(binding(other));
  const {openTaskExecutionStore:openOld}=await owner(path.join(older.root,'runtime/js/cm-ai/task-owner.mjs'));
  assert.throws(()=>openOld(taskOptions(other,false)),error=>error.code==='run_created_by_newer_executor');
  assert.equal(fs.existsSync(binding(other)),false,'the binding is not rewritten before the refusal');
  assert.deepEqual(fs.readFileSync(stateFile(other)),before.state);
});

function fixOptions(root,{bare=false,create=true,executionPolicy=null}={}){
  const cwd=path.join(root,'code');fs.mkdirSync(cwd,{recursive:true});
  const specsRoot=path.join(root,'specs');if(!bare)fs.mkdirSync(specsRoot,{recursive:true});
  return {...(bare?{}:{specsRoot}),identity:{repositoryId:'fix-fixture',runId:'fix-demo',taskId:'T-FIX-demo',attempt:1},create,
    configuration:{hostContextId:'actual-fixture-host',defect:'Synthetic failure',reproduction:{cwd,
      command:[process.execPath,'-e',"process.stderr.write('BUG');process.exit(3)"],expectedFailure:{exitCode:3,outputIncludes:'BUG'},timeoutMs:1000},
      ...(executionPolicy?{executionPolicy}:{})}};
}
test('cm-fix creates no archive directory without a release and never opens a run a newer release created',async t=>{
  const fixModule=tree=>import(pathToFileURL(path.join(tree.root,'runtime/js/cm-fix/execution.mjs')).href);
  const broken=executor(t,{version:null}),bare=temp(t,'cm-fix-bare-');
  const {openFixExecution:openBroken}=await fixModule(broken);
  assert.throws(()=>openBroken(fixOptions(bare,{bare:true})),error=>error.code==='executor_version_unavailable');
  assert.equal(fs.existsSync(path.join(bare,'code','docs')),false,'no docs/fixes before the refusal');
  const newer=executor(t,{version:'0.30.0'}),older=executor(t,{version:'0.29.9'}),root=temp(t,'cm-fix-');
  // With execution optimization the owner takes a run guard and a code-root binding
  // before its store; a resume in a copy lacking the binding must not recreate it.
  const {EXECUTION_POLICY_V1}=await import(pathToFileURL(path.join(newer.root,'runtime/js/cm-ai/execution-policy.mjs')).href);
  (await fixModule(newer)).openFixExecution(fixOptions(root,{executionPolicy:EXECUTION_POLICY_V1})).close();
  const file=path.join(root,'specs','.reviews','.execution','fix-demo','state.json'),before=fs.readFileSync(file);
  for(const name of fs.readdirSync(path.join(root,'code')))if(name.startsWith('.cm-external'))fs.rmSync(path.join(root,'code',name),{recursive:true,force:true});
  const tree=dir=>fs.readdirSync(dir,{recursive:true}).sort();
  const entries={specs:tree(path.join(root,'specs')),code:tree(path.join(root,'code'))};
  const {openFixExecution:openOld}=await fixModule(older);
  assert.throws(()=>openOld(fixOptions(root,{create:false,executionPolicy:EXECUTION_POLICY_V1})),error=>error.code==='run_created_by_newer_executor'
    &&/此运行由 CM 0\.30\.0 创建/.test(error.reason));
  assert.deepEqual(fs.readFileSync(file),before);
  assert.deepEqual({specs:tree(path.join(root,'specs')),code:tree(path.join(root,'code'))},entries,'no guard, binding or other store was written');
});


// A serial batch opens its first member before writing batch_start. Interrupted
// there, the batch takes that member's release, never the resuming executor's.
test('a batch takes its release from batch_start, else from a member an interrupted start left, else this executor',async t=>{
  const {batchCreatedBy}=await import('./cm-ai-batch-run.mjs'),{openExecutionStore}=await import('../runtime/js/cm-ai/execution-store.mjs');
  const root=specs(t),log=path.join(root,'运行日志.jsonl'),config={batchId:'batch-a',specsDir:root};
  const plans=new Map([['1.work/T-001',{identity:{repositoryId:identity.repositoryId,runId:identity.runId}}]]);
  assert.deepEqual(batchCreatedBy(config,plans,log),{version:1,release:executorRelease()},'new batch: this executor');
  openExecutionStore(options(root,true)).close();
  rewrite(root,data=>({...data,createdBy:{version:1,release:'0.0.1'}}));
  assert.deepEqual(batchCreatedBy(config,plans,log),{version:1,release:'0.0.1'},'interrupted start: the member store');
  rewrite(root,({createdBy,...data})=>({...data,version:1}));
  assert.equal(batchCreatedBy(config,plans,log),null,'a pre-0.22.0 member: unversioned batch');
  const row=release=>JSON.stringify({workflow:'cm-ai',event:'decision',phase:'batch_start',run_id:'batch-a',
    ...(release?{created_by:{version:1,release}}:{})})+'\n';
  fs.writeFileSync(log,row('0.0.2'));
  assert.deepEqual(batchCreatedBy(config,plans,log),{version:1,release:'0.0.2'},'batch_start wins');
  fs.writeFileSync(log,row(null));assert.equal(batchCreatedBy(config,plans,log),null);
  fs.writeFileSync(log,row('99.0.0'));
  assert.throws(()=>batchCreatedBy(config,plans,log),error=>error.code==='run_created_by_newer_executor');
});

// A batch host settles its release when built and again under batch.lock: a row or
// member another executor wrote in between (long-lived host, race) stops it there.
function batchProject(t){
  const root=temp(t,'cm-batch-release-'),specsDir=path.join(root,'specs'),codeProject=path.join(root,'code');
  fs.mkdirSync(path.join(specsDir,'1.work'),{recursive:true});fs.mkdirSync(codeProject);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,'1.work',name),'# Fixture\n');
  fs.writeFileSync(path.join(specsDir,'1.work','tasks.md'),'- [ ] T-001: first\n  - 范围: `a.mjs`\n');
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Fixture\n');
  return {root,specsDir,codeProject,batch:{version:1,repositoryId:'r',batchId:'release-batch',specsDir,codeProject,
    tasks:[{feature:'1.work',taskId:'T-001',scope:['a.mjs'],requirements:['requirements.md']}]}};
}
const approve=async f=>{const {buildManifest}=await import('./cm-spec-manifest.mjs');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));};
const startRow=release=>JSON.stringify({schema_version:1,workflow:'cm-ai',event:'decision',phase:'batch_start',run_id:'release-batch',
  created_by:{version:1,release}})+'\n';
test('a built batch host re-checks its release under the lock and writes nothing when it changed',async t=>{
  const {createCmAiBatch}=await import('./cm-ai-batch-run.mjs');
  const f=batchProject(t);await approve(f);
  const lock=path.join(f.specsDir,'.reviews','.execution','batch.lock'),log=path.join(f.specsDir,'运行日志.jsonl');
  for(const change of [()=>fs.writeFileSync(log,startRow('99.0.0')),()=>{
    // An older executor's first member (v1, no createdBy) written after this host was built.
    const {openExecutionStore}=awaited.store;const runId=`task-${digest({batchId:'release-batch',task:'1.work/T-001'}).slice(0,48)}`;
    const ident={repositoryId:'r',runId};openExecutionStore({specsRoot:f.specsDir,identity:ident,fingerprints,create:true}).close();
    const file=path.join(f.specsDir,'.reviews','.execution',runId,'state.json'),{revision,createdBy,...data}=JSON.parse(fs.readFileSync(file,'utf8'));
    const v1={...data,version:1};fs.writeFileSync(file,JSON.stringify({...v1,revision:digest(v1)})+'\n');}]){
    for(const name of ['.reviews'])fs.rmSync(path.join(f.specsDir,name),{recursive:true,force:true});fs.rmSync(log,{force:true});
    const batch=createCmAiBatch({configuration:f.batch,executionFor:async()=>{throw Error('no member may open');},logHome:path.join(f.root,'logs')});
    change();const before=fs.existsSync(log)?fs.readFileSync(log):null;
    await assert.rejects(batch.handle({requestId:'r1',operation:'advance'}),
      error=>['run_created_by_newer_executor','batch_history_changed'].includes(error.code));
    assert.equal(fs.existsSync(lock),false,'the lock is released');
    assert.deepEqual(fs.existsSync(log)?fs.readFileSync(log):null,before,'no row written');
  }
});
const awaited={store:await import('../runtime/js/cm-ai/execution-store.mjs')};

test('the batch host entry shows the upgrade exit of a release refusal',async t=>{
  const f=batchProject(t);await approve(f);
  fs.writeFileSync(path.join(f.specsDir,'运行日志.jsonl'),startRow('99.0.0'));
  const config=path.join(f.root,'batch.json');fs.writeFileSync(config,JSON.stringify({batch:f.batch,workflows:{'1.work/T-001':null}}));
  const {spawnSync}=await import('node:child_process'),{configFingerprint}=await import('../runtime/js/cm-ai/codex-config.mjs');
  const review=path.join(f.root,'review.json');fs.writeFileSync(review,JSON.stringify({model:'fixture',preflight:{passed:true,cli_model:'fixture',
    prompt_transport:'stdin',config_fingerprint:configFingerprint({cwd:f.codeProject,model:'fixture'})}}));
  const result=spawnSync(process.execPath,[path.join(repo,'scripts','cm-ai-batch-host.mjs'),'serve','--config',config,'--host-context','h',
    '--allow-development','--review-config',review],{encoding:'utf8',input:'',timeout:60000});
  assert.equal(result.status,1,result.stderr);
  const error=JSON.parse(result.stderr.trim().split('\n').at(-1)).error;
  assert.equal(error.code,'run_created_by_newer_executor',result.stderr);assert.match(error.reason,/此运行由 CM 99\.0\.0 创建/);
});
