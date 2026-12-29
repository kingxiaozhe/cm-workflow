// `otherRunsAllRepositories` of the delivery manifest (runtime/js/cm-ai/delivery-manifest.mjs):
// one reading lists the unfinished runs of every repository id in a specs root, each judged by
// its own repository's deliveries, supersessions and merges. The runs of both ids are written by
// the real runner; only stores that cannot be read are damaged by hand. Rows are checked by their
// keys and by what the manifest itself decides, not by the journal facts in them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import {batchTaskRunId} from './cm-ai-batch-run.mjs';
import {openControlRun} from './cm-ai-run.mjs';
import {batchSegment} from '../runtime/js/cm-ai/batch-location.mjs';
import {buildDeliveryManifest} from '../runtime/js/cm-ai/delivery-manifest.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';

process.env.CM_WORKFLOW_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'cm-repositories-home-'));
process.on('exit',()=>fs.rmSync(process.env.CM_WORKFLOW_HOME,{recursive:true,force:true}));
const DELIVERY=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
const ROW_KEYS=['runId','kind','taskId','feature','state','code','pending','where','superseded','mergedByBatch',
  'repositoryId','codeRoot','scope','committed','review'];
const MANIFEST_KEYS=['version','specsDir','codeProject','repositoryId','deliveries','files','unordered','otherRuns','otherRunsAllRepositories',
  'features','parked','specs','closeouts','log','gaps'];
const NO_FACTS={codeRoot:{state:'unreadable',path:null},scope:{state:'unreadable',paths:null,revisions:null},
  committed:{state:'unreadable'},review:{state:'unreadable',last:null,everRejected:null}};
// The batch's repository and a second one whose id sorts first while its run id sorts last.
const BATCH='batch-fixture',OTHER='another-app',OTHER_RUN='zz-other-run';
const storeFile=(specsDir,runId)=>path.join(specsDir,'.reviews','.execution',runId,'state.json');
function writeStore(specsDir,runId,text){
  const file=storeFile(specsDir,runId);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,text,{mode:0o600});
}
// A real journal under another run id without resealing it: it still names its repository.
function breakSeal(specsDir,from,runId,repositoryId){
  writeStore(specsDir,runId,JSON.stringify({...JSON.parse(fs.readFileSync(storeFile(specsDir,from),'utf8')),identity:{repositoryId,runId}})+'\n');
  assert.throws(()=>readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId,runId}}));
}
// Everything under a directory, files by content, so "nothing was written" is checked on bytes.
function contents(root){
  const seen={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    const file=path.join(entry.parentPath,entry.name);
    seen[path.relative(root,file)]=entry.isFile()?createHash('sha256').update(fs.readFileSync(file)).digest('hex'):'not a file';
  }
  return seen;
}
// TC-017: every manifest read in this file goes through here, the first one included. The
// directory given holds the specs root and every code directory of the scenario.
function readingOnly(root,read){
  const before=contents(root),result=read();
  assert.deepEqual(contents(root),before,'the manifest reads only');
  return result;
}
const command=(root,...args)=>readingOnly(root,()=>spawnSync(process.execPath,[DELIVERY,'manifest',...args],{encoding:'utf8'}));
function manifestText(root,...args){
  const shown=command(root,...args);
  assert.equal(shown.status,0,shown.stderr);return shown.stdout;
}
const ids=rows=>rows.map(row=>[row.repositoryId,row.runId]);
const sorted=values=>[...values].sort();

test('one reading lists the unfinished runs of every repository id, each judged by its own repository, and writes nothing',()=>
  batchFixture('parallel-unknown',{setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},exercise:async({root,specsDir,codeProject,feature,config,open,git,executionFor})=>{
    // Batch repository: T-001 merged by the batch (its worktree is gone), T-002 stopped midway,
    // then superseded by a rerun that completed its delivery in T-002's worktree.
    const stopped=await open().handle({operation:'advance',requestId:'first'});
    assert.equal(stopped.code,'batch_parallel_member_unresolved',JSON.stringify(stopped));
    assert.equal((await open().handle({operation:'cancel',requestId:'cancel'})).code,'cancelled');
    const merged=batchTaskRunId(config.batchId,`${feature}/T-001`),replaced=batchTaskRunId(config.batchId,`${feature}/T-002`),delivered='member-redo';
    const worktree=path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-002');
    git(worktree,['checkout','--','.']);git(worktree,['clean','-fdq']);
    const run=async(definition,change,options,expected)=>{
      const opened=await openControlRun(definition,'create',{...await executionFor(definition),...change},options);
      try{
        const result=await opened.host.handle({version:1,operation:'advance',requestId:'run',identity:definition.identity});
        assert.equal(result.state,expected,JSON.stringify(result));
      }finally{opened.close();}
    };
    const definition=(repositoryId,runId,taskId,code,file)=>({specsDir,codeProject:code,feature,scope:[file],requirements:['requirements.md'],
      identity:{repositoryId,runId,taskId,attempt:1}});
    await run(definition(BATCH,delivered,'T-002',worktree,'file1.js'),{},{supersedeReason:'并行成员结果未确认，批次外重做'},'fixture_completed');
    // Second repository: a run of the last task in the main checkout, stopped by its failed check.
    await run(definition(OTHER,OTHER_RUN,'T-003',codeProject,'file2.js'),
      {check:async()=>[{id:'fixture',command:['fixture'],outcome:'failed',exitCode:1,evidence:'Synthetic failed check'}]},{},'blocked');

    const where=(code,repositoryId)=>['--specs',specsDir,'--code-project',code,'--repository',repositoryId];
    // TC-017: a specs root of two repository ids nothing has read yet; the text output first, then --json.
    assert.match(manifestText(root,...where(codeProject,BATCH)),/T-002 unknown/);
    const read=(repositoryId,code=codeProject)=>JSON.parse(manifestText(root,...where(code,repositoryId),'--json'));
    const own={[BATCH]:sorted([merged,replaced]),[OTHER]:[OTHER_RUN]};
    const every=[...own[OTHER].map(id=>[OTHER,id]),...own[BATCH].map(id=>[BATCH,id])];
    const row=(manifest,runId)=>manifest.otherRunsAllRepositories.find(item=>item.runId===runId);
    // TC-013: whichever id is named, both ids' open runs, by id; the completed delivery is never among them.
    const manifests={[BATCH]:read(BATCH),[OTHER]:read(OTHER)};
    for(const [selected,manifest] of Object.entries(manifests)){
      assert.deepEqual(Object.keys(manifest),MANIFEST_KEYS,selected);
      assert.equal(manifest.version,1);assert.equal(manifest.repositoryId,selected);
      assert.deepEqual(ids(manifest.otherRunsAllRepositories),every,selected);
      for(const item of manifest.otherRunsAllRepositories)assert.deepEqual(Object.keys(item),ROW_KEYS,item.runId);
      assert.deepEqual(ids(manifest.otherRuns),own[selected].map(id=>[selected,id]),selected);
      assert.deepEqual(manifest.otherRunsAllRepositories.filter(item=>item.repositoryId===selected),manifest.otherRuns,selected);
      // Judged by the batch's own records even when the other repository is the one named.
      assert.equal(row(manifest,replaced).superseded,true,selected);assert.equal(row(manifest,replaced).state,'unknown',selected);
      assert.equal(row(manifest,merged).superseded,false,selected);assert.equal(row(manifest,merged).code,'root_missing',selected);
      assert.match(row(manifest,merged).mergedByBatch,/^[a-f0-9]{40}$/,selected);assert.equal(row(manifest,replaced).mergedByBatch,null,selected);
      git(codeProject,['merge-base','--is-ancestor',row(manifest,merged).mergedByBatch,'HEAD']);
      assert.deepEqual([OTHER_RUN,replaced,merged].map(id=>row(manifest,id).where),['here','elsewhere','elsewhere'],selected);
      assert.deepEqual([row(manifest,OTHER_RUN).state,row(manifest,OTHER_RUN).superseded,row(manifest,OTHER_RUN).mergedByBatch],['blocked',false,null],selected);
    }
    assert.deepEqual(manifests[OTHER].otherRunsAllRepositories,manifests[BATCH].otherRunsAllRepositories,'the named id does not change the list');
    // The rest of the manifest still describes only the named id: the other id's unreadable run is no gap here.
    assert.deepEqual(manifests[BATCH].deliveries.map(item=>item.runId),[delivered]);assert.deepEqual(manifests[OTHER].deliveries,[]);
    assert.deepEqual(manifests[BATCH].gaps,['runs_unreadable']);assert.deepEqual(manifests[OTHER].gaps,[]);
    // Where a run ran and whether the batch merged it into this project follow the code project named.
    const inWorktree=read(OTHER,worktree);
    assert.deepEqual([OTHER_RUN,replaced,merged].map(id=>row(inWorktree,id).where),['elsewhere','here','elsewhere']);
    assert.equal(row(inWorktree,merged).mergedByBatch,null);assert.equal(row(inWorktree,replaced).superseded,true);
    // The named id's rows are the ones already read, not a second replay of the same runs.
    const inProcess=readingOnly(root,()=>buildDeliveryManifest({specsDir,codeProject,repositoryId:BATCH}));
    assert.equal(inProcess.otherRuns.length,2);
    for(const item of inProcess.otherRuns)assert.strictEqual(row(inProcess,item.runId),item);
    // No id, or one that does not exist, is still refused.
    for(const [args,code] of [[[],/^delivery_repository_ambiguous: /],[['--repository','another-ap'],/^delivery_repository_unknown: /]]){
      const refused=command(root,'--specs',specsDir,'--code-project',codeProject,...args,'--json');
      assert.equal(refused.status,1);assert.equal(refused.stdout,'');assert.match(refused.stderr,code);
    }

    // TC-014: a store that names its repository but fails its integrity check, in each repository.
    breakSeal(specsDir,OTHER_RUN,'broken-other',OTHER);breakSeal(specsDir,replaced,'broken-batch',BATCH);
    assert.deepEqual(ids(read(BATCH).otherRunsAllRepositories),
      [[OTHER,'broken-other'],[OTHER,OTHER_RUN],[BATCH,'broken-batch'],...own[BATCH].map(id=>[BATCH,id])]);
    // Two that cannot name theirs. Their run ids sort first; their rows still come last, once.
    writeStore(specsDir,'aa-nameless','{"version":2,"identity":{"repo');writeStore(specsDir,'ab-nameless','{"version":2,"identity":{"repositoryId":7}}');
    const nameless=[[null,'aa-nameless'],[null,'ab-nameless']];
    for(const selected of [BATCH,OTHER]){
      const manifest=read(selected),all=manifest.otherRunsAllRepositories;
      assert.deepEqual(ids(all),[[OTHER,'broken-other'],[OTHER,OTHER_RUN],[BATCH,'broken-batch'],...own[BATCH].map(id=>[BATCH,id]),...nameless],selected);
      assert.equal(new Set(all.map(item=>item.runId)).size,all.length,selected);
      for(const [repositoryId,runId] of [[OTHER,'broken-other'],[BATCH,'broken-batch'],...nameless])
        assert.deepEqual(row(manifest,runId),{runId,kind:'unreadable',taskId:null,feature:null,state:'unreadable',code:null,pending:false,
          where:'unknown',superseded:false,mergedByBatch:null,repositoryId,...NO_FACTS},`${selected} ${runId}`);
      // otherRuns keeps its own shape: the named id's runs, then the stores that name none.
      assert.deepEqual(ids(manifest.otherRuns),[...ids(all).filter(([id])=>id===selected),...nameless],selected);
      assert.deepEqual(manifest.gaps,['runs_unreadable'],selected);
    }
    // Both outputs also read the damaged stores without writing.
    assert.match(manifestText(root,...where(codeProject,OTHER)),/aa-nameless unreadable/);
  }}}));

test('a specs root without any readable repository id lists its nameless stores once, and one without runs lists none',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-repositories-'))),specsDir=path.join(root,'specs'),codeProject=path.join(root,'code');
  fs.mkdirSync(specsDir);fs.mkdirSync(codeProject);
  const read=repositoryId=>readingOnly(root,()=>buildDeliveryManifest({specsDir,codeProject,repositoryId}));
  try{
    for(const repositoryId of [null,'any'])assert.deepEqual(read(repositoryId).otherRunsAllRepositories,[]);
    writeStore(specsDir,'run-a','{"version":2,"identity":{"repo');
    for(const repositoryId of [null,'any']){
      const manifest=read(repositoryId);
      assert.deepEqual(ids(manifest.otherRunsAllRepositories),[[null,'run-a']]);
      assert.deepEqual(manifest.otherRunsAllRepositories,manifest.otherRuns);
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
