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
  assert.throws(()=>openExecutionStore(options(root,false)));
});
