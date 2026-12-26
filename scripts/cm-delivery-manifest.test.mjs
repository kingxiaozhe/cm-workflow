// The read-only delivery manifest (runtime/js/cm-ai/delivery-manifest.mjs): which file
// states of a code project an independent review approved, and what is still open.
// Every case reads the records of a real batch; the manifest itself never writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import {buildDeliveryManifest,foldReviewedFiles} from '../runtime/js/cm-ai/delivery-manifest.mjs';

const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const scenario=(mode,exercise,options={})=>batchFixture(mode,{...options,setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},exercise}});
async function finish(open){
  let result;
  for(let count=0;count<6&&result?.state!=='run_done';count++)result=await open().handle({operation:'advance',requestId:`advance-${count}`});
  assert.equal(result.state,'run_done',JSON.stringify(result));
}
// Everything under a directory, so "the manifest wrote nothing" is checked on bytes.
function snapshot(root){
  const seen={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    if(!entry.isFile())continue;
    const file=path.join(entry.parentPath,entry.name);seen[path.relative(root,file)]=sha(file);
  }
  return seen;
}
const byPath=manifest=>Object.fromEntries(manifest.files.map(file=>[file.path,file]));
const task=(manifest,taskId)=>manifest.deliveries.find(delivery=>delivery.taskId===taskId);

test('reviewed file states fold in review order: a later review wins, a reviewed deletion stays deleted',()=>{
  const file=(name,hash)=>({path:name,type:'file',mode:420,size:1,sha256:hash});
  const packages=[
    {runId:'run-b',packageDigest:'b'.repeat(64),reviewedAt:20,changes:[{path:'a.js',before:file('a.js','1'.repeat(64)),after:file('a.js','2'.repeat(64))},
      {path:'gone.js',before:file('gone.js','3'.repeat(64)),after:null}]},
    {runId:'run-a',packageDigest:'a'.repeat(64),reviewedAt:10,changes:[{path:'a.js',before:null,after:file('a.js','1'.repeat(64))},
      {path:'gone.js',before:null,after:file('gone.js','3'.repeat(64))},{path:'kept.js',before:null,after:file('kept.js','4'.repeat(64))}]},
    {runId:'run-x',packageDigest:'c'.repeat(64),reviewedAt:null,changes:[{path:'a.js',before:null,after:file('a.js','9'.repeat(64))}]}];
  const {files,unordered}=foldReviewedFiles(packages);
  assert.deepEqual(files.map(row=>[row.path,row.state,row.sha256,row.runId]),
    [['a.js','present','2'.repeat(64),'run-b'],['gone.js','deleted',null,'run-b'],['kept.js','present','4'.repeat(64),'run-a']]);
  // A package without a durable review time has no place in the order: it is reported, never applied.
  assert.deepEqual(unordered,[{runId:'run-x',packageDigest:'c'.repeat(64)}]);
  // The same instant is ordered by run id, so the result does not depend on input order.
  const tie=[{runId:'run-2',packageDigest:'2'.repeat(64),reviewedAt:5,changes:[{path:'t.js',before:null,after:file('t.js','b'.repeat(64))}]},
    {runId:'run-1',packageDigest:'1'.repeat(64),reviewedAt:5,changes:[{path:'t.js',before:null,after:file('t.js','a'.repeat(64))}]}];
  assert.equal(foldReviewedFiles(tie).files[0].runId,'run-2');assert.equal(foldReviewedFiles([...tie].reverse()).files[0].runId,'run-2');
});

test('a finished serial batch: every delivered file is listed with the reviewed content, and nothing is written',()=>
  scenario('serial',async({specsDir,codeProject,feature,open,root})=>{
    await finish(open);
    const before=snapshot(root);
    const manifest=buildDeliveryManifest({specsDir,codeProject});
    assert.deepEqual(snapshot(root),before,'the manifest reads only');
    assert.equal(manifest.version,1);assert.equal(manifest.repositoryId,'batch-fixture');
    assert.deepEqual(manifest.deliveries.map(delivery=>[delivery.taskId,delivery.kind,delivery.via,delivery.superseded]),
      [['T-001','task','direct',false],['T-002','task','direct',false]]);
    const files=byPath(manifest);
    for(const name of ['file0.js','file1.js']){
      assert.equal(files[name].state,'present');assert.equal(files[name].sha256,sha(path.join(codeProject,name)),name);
    }
    assert.deepEqual(Object.keys(files).sort(),['file0.js','file1.js']);
    assert.deepEqual(manifest.features,[{feature,tasksPath:`${feature}/tasks.md`,total:2,done:2,open:[]}]);
    assert.deepEqual(manifest.otherRuns,[]);assert.deepEqual(manifest.unordered,[]);
    for(const delivery of manifest.deliveries)for(const pkg of delivery.packages){
      assert.match(pkg.packageDigest,/^[a-f0-9]{64}$/);assert.ok(Number.isSafeInteger(pkg.reviewedAt));
      assert.deepEqual(pkg.handoff,{state:'ok',status:'ready_for_review',failedVerification:0,blockers:0,scopeDeviation:0});
      assert.ok(Object.hasOwn(pkg.qa,'decision')&&Object.hasOwn(pkg.qa,'run'));
      // No file content travels in the manifest: digests only.
      assert.equal(JSON.stringify(pkg).includes('contentBase64'),false);
    }
    // A handoff edited after its review no longer backs the package.
    const handoff=path.join(specsDir,'.reviews','work-T-001-a1-handoff.json');
    fs.writeFileSync(handoff,fs.readFileSync(handoff,'utf8').replace('ready_for_review','blocked'));
    assert.deepEqual(task(buildDeliveryManifest({specsDir,codeProject}),'T-001').packages[0].handoff,{state:'changed'});
    fs.rmSync(handoff);
    assert.deepEqual(task(buildDeliveryManifest({specsDir,codeProject}),'T-001').packages[0].handoff,{state:'missing'});
  }));

// A parallel member runs in its own worktree, which the batch removes after the merge.
// The replay binds a journal to its code root, so such a member can no longer be
// replayed: the manifest names it, says where the batch merged it, and does not count
// its files as reviewed. (Counting them needs a change to the replay itself.)
test('parallel members merged by the batch are named with their merge commit but not counted as reviewed files',()=>
  scenario('parallel',async({specsDir,codeProject,open,git})=>{
    await finish(open);
    const manifest=buildDeliveryManifest({specsDir,codeProject});
    assert.deepEqual(manifest.deliveries.map(delivery=>[delivery.taskId,delivery.via]),[['T-003','direct']]);
    assert.deepEqual(manifest.otherRuns.map(run=>[run.taskId,run.kind,run.state,run.code,run.where]),
      [['T-002','task','unreadable','root_missing','elsewhere'],['T-001','task','unreadable','root_missing','elsewhere']]
        .sort((left,right)=>manifest.otherRuns.findIndex(run=>run.taskId===left[0])-manifest.otherRuns.findIndex(run=>run.taskId===right[0])));
    for(const run of manifest.otherRuns){
      assert.match(run.mergedByBatch,/^[a-f0-9]{40}$/);git(codeProject,['merge-base','--is-ancestor',run.mergedByBatch,'HEAD']);
    }
    assert.deepEqual(Object.keys(byPath(manifest)),['file2.js']);
    assert.equal(byPath(manifest)['file2.js'].sha256,sha(path.join(codeProject,'file2.js')));
    assert.deepEqual(manifest.features.map(row=>[row.done,row.open]),[[3,[]]]);
    // The merge record only says where the work went; without it the member is still named.
    const log=path.join(specsDir,'运行日志.jsonl'),rows=fs.readFileSync(log,'utf8').trim().split('\n');
    const kept=rows.filter(line=>{const row=JSON.parse(line);return !(row.phase==='batch_merge_verified'&&row.identity?.taskId==='T-002');});
    assert.equal(kept.length,rows.length-1);fs.writeFileSync(log,kept.join('\n')+'\n');
    const without=buildDeliveryManifest({specsDir,codeProject});
    assert.equal(without.otherRuns.find(run=>run.taskId==='T-002').mergedByBatch,null);
    assert.match(without.otherRuns.find(run=>run.taskId==='T-001').mergedByBatch,/^[a-f0-9]{40}$/);
  }));

test('an unfinished member is listed as an open run and its file is not reviewed; unknown repositories are never guessed',()=>
  scenario('parallel-unknown',async({specsDir,codeProject,feature,open})=>{
    const stopped=await open().handle({operation:'advance',requestId:'first'});
    assert.equal(stopped.code,'batch_parallel_member_unresolved',JSON.stringify(stopped));
    const manifest=buildDeliveryManifest({specsDir,codeProject});
    assert.deepEqual(manifest.deliveries,[]);
    const others=Object.fromEntries(manifest.otherRuns.map(run=>[run.taskId,[run.kind,run.state,run.code,run.superseded,run.where]]));
    // T-001 was merged (its worktree is gone); T-002 stopped in its worktree, which is still there.
    assert.deepEqual(others,{'T-001':['task','unreadable','root_missing',false,'elsewhere'],'T-002':['task','unknown','transport_incomplete',false,'elsewhere']});
    assert.deepEqual(manifest.files,[]);
    assert.deepEqual(manifest.features.map(row=>[row.feature,row.done,row.open]),[[feature,1,['T-002','T-003']]]);
    // Another repository's run in the same specs root: the manifest refuses to pick one, and reads only the named one.
    const foreign=path.join(specsDir,'.reviews','.execution','foreign-run');fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign,'state.json'),JSON.stringify({version:2,identity:{repositoryId:'another-repository',runId:'foreign-run'},records:[]}));
    assert.throws(()=>buildDeliveryManifest({specsDir,codeProject}),{code:'delivery_repository_ambiguous'});
    const named=buildDeliveryManifest({specsDir,codeProject,repositoryId:'batch-fixture'});
    assert.deepEqual(named.otherRuns.map(run=>run.taskId).sort(),['T-001','T-002']);
    assert.deepEqual(buildDeliveryManifest({specsDir,codeProject,repositoryId:'another-repository'}).otherRuns.map(run=>run.taskId),[null]);
    // A journal that cannot be read is reported, never skipped silently.
    const broken=path.join(specsDir,'.reviews','.execution','broken-run');fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken,'state.json'),'{"version":2,"identity":{"repositoryId":"batch-fixture","runId":"broken-run"},"records":');
    const withBroken=buildDeliveryManifest({specsDir,codeProject,repositoryId:'batch-fixture'});
    assert.deepEqual(withBroken.otherRuns.filter(run=>run.runId==='broken-run').map(run=>[run.kind,run.state]),[['unreadable','unreadable']]);
    // The command prints the same facts and never succeeds on bad input.
    const script=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
    const run=(...args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    const json=run('manifest','--specs',specsDir,'--code-project',codeProject,'--repository','batch-fixture','--json');
    assert.equal(json.status,0,json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).otherRuns.map(run=>run.runId==='broken-run'?'broken-run':run.taskId).sort(),['T-001','T-002','broken-run']);
    const text=run('manifest','--specs',specsDir,'--code-project',codeProject,'--repository','batch-fixture');
    assert.equal(text.status,0,text.stderr);assert.match(text.stdout,/已审交付 0 个/);assert.match(text.stdout,/T-002 unknown\/transport_incomplete/);
    assert.match(text.stdout,/T-001 unreadable\/root_missing（它的工作区已删除，存档无法回放；批次记录它已合并为 [a-f0-9]{12}）/);
    assert.equal(run('manifest','--specs',specsDir,'--code-project',codeProject).status,1);
    for(const args of [[],['manifest'],['manifest','--specs',specsDir],['manifest','--specs',specsDir,'--code-project',codeProject,'--nope'],['run']])
      assert.equal(run(...args).status,1,args.join(' '));
  }));
