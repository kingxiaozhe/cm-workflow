// What the delivery manifest states about a cm-ai task run straight from its journal
// (runtime/js/cm-ai/delivery-run-facts.mjs): code root, scope and committed completion.
// The recorded facts are read from journals real runs wrote; only the unreadable shapes
// are resealed copies of such a journal, and every copy still passes readExecutionSnapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';
import {openControlRun,controlLaunchTarget} from './cm-ai-run.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {buildDeliveryManifest} from '../runtime/js/cm-ai/delivery-manifest.mjs';
import {readRunFacts} from '../runtime/js/cm-ai/delivery-run-facts.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

process.env.CM_WORKFLOW_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'cm-run-facts-home-'));
process.on('exit',()=>fs.rmSync(process.env.CM_WORKFLOW_HOME,{recursive:true,force:true}));
const DELIVERY=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
const UNREADABLE_SCOPE={state:'unreadable',paths:null,revisions:null};
const storeFile=(specsDir,runId)=>path.join(specsDir,'.reviews','.execution',runId,'state.json');
const readStore=(specsDir,runId)=>JSON.parse(fs.readFileSync(storeFile(specsDir,runId),'utf8'));
const ORIGINAL_KEYS=['runId','kind','taskId','feature','state','code','pending','where','superseded','mergedByBatch'];
const originalPart=row=>Object.fromEntries(ORIGINAL_KEYS.map(key=>[key,row[key]]));
// Everything under a directory, files by content, so "nothing was written" is checked on bytes.
function contents(root){
  const seen={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    const file=path.join(entry.parentPath,entry.name);
    seen[path.relative(root,file)]=entry.isFile()?createHash('sha256').update(fs.readFileSync(file)).digest('hex'):'not a file';
  }
  return seen;
}
// TC-017: every manifest read in this file goes through here, the first one included, so a file
// the command creates once and then rewrites with the same bytes cannot hide in a later "before".
function readingOnly({specsDir,codeProject},read){
  const before=[contents(specsDir),contents(codeProject)],result=read();
  assert.deepEqual([contents(specsDir),contents(codeProject)],before,'the manifest reads only');
  return result;
}
// What the manifest command prints; with '--json', the manifest itself.
const manifestText=({specsDir,codeProject,repositoryId},...flags)=>readingOnly({specsDir,codeProject},()=>{
  const shown=spawnSync(process.execPath,[DELIVERY,'manifest','--specs',specsDir,'--code-project',codeProject,'--repository',repositoryId,...flags],{encoding:'utf8'});
  assert.equal(shown.status,0,shown.stderr);return shown.stdout;
});
const manifestJson=run=>JSON.parse(manifestText(run,'--json'));

test('a stopped task run and a merged member whose worktree is gone both state code root, scope and commit from their journals',()=>
  batchFixture('parallel-unknown',{setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},exercise:async({specsDir,codeProject,feature,open})=>{
    const stopped=await open().handle({operation:'advance',requestId:'first'});
    assert.equal(stopped.code,'batch_parallel_member_unresolved',JSON.stringify(stopped));
    const manifest=manifestJson({specsDir,codeProject,repositoryId:'batch-fixture'});
    assert.equal(manifest.version,1);assert.deepEqual(manifest.gaps,['runs_unreadable']);
    const row=taskId=>manifest.otherRuns.find(run=>run.taskId===taskId);
    for(const run of manifest.otherRuns)
      assert.deepEqual(Object.keys(run),[...ORIGINAL_KEYS,'repositoryId','codeRoot','scope','committed','review']);
    // TC-001: stopped midway, its worktree still there.
    const open2=row('T-002'),init2=readStore(specsDir,open2.runId).records[0].payload;
    assert.deepEqual(originalPart(open2),{runId:open2.runId,kind:'task',taskId:'T-002',feature,state:'unknown',code:'transport_incomplete',
      pending:false,where:'elsewhere',superseded:false,mergedByBatch:null});
    assert.equal(open2.repositoryId,'batch-fixture');
    assert.ok(fs.existsSync(init2.config.root));assert.deepEqual(open2.codeRoot,{state:'recorded',path:init2.config.root});
    assert.deepEqual(open2.committed,{state:'absent'});
    // TC-003: the run writes its lessons back, so its review baseline covers AGENTS.md beyond the task's own scope.
    assert.deepEqual(init2.config.scope,['file1.js']);assert.ok(init2.baseline.scope.includes('AGENTS.md'));
    assert.deepEqual(open2.scope,{state:'recorded',paths:['AGENTS.md','file1.js'],revisions:0});
    // TC-004: committed and merged; the batch removed its worktree, so it cannot be replayed.
    const merged=row('T-001'),init1=readStore(specsDir,merged.runId).records[0].payload;
    assert.match(merged.mergedByBatch,/^[a-f0-9]{40}$/);
    assert.deepEqual(originalPart(merged),{runId:merged.runId,kind:'task',taskId:'T-001',feature,state:'unreadable',code:'root_missing',
      pending:false,where:'elsewhere',superseded:false,mergedByBatch:merged.mergedByBatch});
    assert.equal(fs.existsSync(init1.config.root),false);
    assert.deepEqual(merged.codeRoot,{state:'recorded',path:init1.config.root});
    assert.deepEqual(merged.scope,{state:'recorded',paths:['AGENTS.md','file0.js'],revisions:0});
    assert.deepEqual(merged.committed,{state:'recorded'});assert.equal(merged.repositoryId,'batch-fixture');
  }}}));

// One real run whose development check failed and whose scope was then widened through the
// runner's own entry (openControlRun with scopeRevision), stopped there.
async function revisedRun(root){
  const codeProject=path.join(root,'app'),specsDir=path.join(root,'specs'),feature='1.work';
  fs.mkdirSync(codeProject);fs.mkdirSync(path.join(specsDir,feature),{recursive:true});
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,name),'# Synthetic fixture\n');
  fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: synthetic local task\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir)}));
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Synthetic fixture\n');
  const scope=['part-a.mjs','part-b.mjs'],added='added.test.mjs';
  for(const file of [...scope,added])fs.writeFileSync(path.join(codeProject,file),'export const value = 0;\n');
  const identity={repositoryId:'facts-fixture',runId:'facts-revised',taskId:'T-001',attempt:1};
  const definition={version:1,codeProject,specsDir,feature,identity,scope,requirements:['requirements.md']};
  const execution={configuration:{kind:'run-facts-fixture',controlPolicy:{version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'}},
    timeoutMs:10000,excludedContexts:['host'],
    developer:{provider:'codex',requestedModel:'fixture',contextId:'author',run:createCodexDeveloperRun({requestedModel:'fixture',worker:async()=>{
      fs.writeFileSync(path.join(codeProject,scope[0]),'export const value = 1;\n');
      return {status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
        retrospective:{status:'no_new_lesson',candidates:[],reason:null}}};}})},
    check:async()=>[{id:'local',command:['fixture'],outcome:'failed',exitCode:1,evidence:'synthetic failed check'}],
    reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-1','review-2'],run:async()=>{throw new Error('review must not run');}}],
    reviewInvocation:{developerThreadId:'author',excludedThreadIds:['host']}};
  let run=await openControlRun(definition,'create',execution);
  try{
    const result=await run.controlHost.handle({version:2,operation:'start',requestId:'start',identity});
    assert.equal(result.code,'develop_checks_not_passed',JSON.stringify(result));
  }finally{run.close();}
  run=await openControlRun(definition,'resume',execution,{scopeRevision:{scope:[...scope,added],reason:'Include the local regression test'},
    expectedControl:controlLaunchTarget(readStore(specsDir,identity.runId))});
  run.close();
  return {codeProject,specsDir,repositoryId:identity.repositoryId,runId:identity.runId,scope,added};
}
// A copy of a real journal under another run id with one thing changed, resealed the way
// the store seals it. The caller proves it by reading it through readExecutionSnapshot.
function resealedCopy({specsDir,runId},copyId,change){
  const {revision,...store}=readStore(specsDir,runId);
  store.identity={...store.identity,runId:copyId};change(store.records);
  store.records.forEach((record,index)=>{
    const {digest:dropped,...body}=record;body.previousDigest=index?store.records[index-1].digest:null;
    store.records[index]={...body,digest:digest(body)};
  });
  writeStore(specsDir,copyId,JSON.stringify({...store,revision:digest(store)})+'\n');
}
function writeStore(specsDir,runId,text){
  const file=storeFile(specsDir,runId);
  fs.mkdirSync(path.dirname(file),{mode:0o700});fs.writeFileSync(file,text,{mode:0o600});
}
const extraRecord=(records,payload)=>{
  const seq=records.length+1,last=records.at(-1);
  records.push({...last,seq,id:`runner.${String(seq).padStart(6,'0')}`,payload:{version:last.payload.version,protocol:last.payload.protocol,...payload}});
};

test('a widened scope is part of the facts, a scope that cannot be read is never an empty list, and the command writes nothing',async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-run-facts-')));
  try{
    const run=await revisedRun(root),{specsDir,codeProject,repositoryId,runId,scope,added}=run;
    // TC-017: a specs root nothing has read yet, its journal holding a scope revision; the text output first, then --json.
    assert.match(manifestText(run),/T-001 blocked/);
    // TC-002: exactly one revision was recorded, and the file it added is in the scope.
    const records=readStore(specsDir,runId).records;
    assert.equal(records.filter(record=>record.payload.type==='scope-revised').length,1);
    const [revised]=manifestJson(run).otherRuns;
    assert.equal(revised.runId,runId);assert.equal(revised.state,'blocked');assert.equal(revised.where,'here');
    assert.deepEqual(revised.scope,{state:'recorded',paths:['AGENTS.md',added,...scope],revisions:1});
    assert.deepEqual(revised.codeRoot,{state:'recorded',path:codeProject});assert.deepEqual(revised.committed,{state:'absent'});

    // TC-005: one journal that cannot be read at all, and three that pass the integrity check
    // but whose scope records are not what this version knows.
    const revision=list=>list.find(record=>record.payload.type==='scope-revised').payload;
    resealedCopy(run,'bad-opening',list=>{list[0].payload.config.scope=[];});
    resealedCopy(run,'unknown-scope-record',list=>extraRecord(list,{type:'scope-narrowed',scope:['part-a.mjs']}));
    resealedCopy(run,'bad-revision',list=>{revision(list).scope='added.test.mjs';});
    // Still valid JSON naming its repository, but the seal does not hold.
    writeStore(specsDir,'broken-seal',JSON.stringify({...readStore(specsDir,runId),identity:{repositoryId,runId:'broken-seal'}})+'\n');
    writeStore(specsDir,'cut-short','{"version":2,"identity":{"repo');
    // The opening record lost its review baseline: reading the scope throws, and only the scope is lost.
    resealedCopy(run,'no-baseline',list=>{delete list[0].payload.baseline;});
    const rows=Object.fromEntries(manifestJson(run).otherRuns.map(row=>[row.runId,row]));
    assert.deepEqual(Object.keys(rows).sort(),['bad-opening','bad-revision','broken-seal','cut-short',runId,'no-baseline','unknown-scope-record'].sort());
    for(const [name,owner] of [['broken-seal',repositoryId],['cut-short',null]]){
      const {codeRoot,scope:read,committed,review}=rows[name];
      assert.deepEqual({codeRoot,scope:read,committed,review},{codeRoot:{state:'unreadable',path:null},scope:UNREADABLE_SCOPE,
        committed:{state:'unreadable'},review:{state:'unreadable',last:null,everRejected:null}},name);
      // The repository id is what the store file names, read before the integrity check.
      assert.equal(rows[name].repositoryId,owner,name);
      assert.deepEqual(originalPart(rows[name]),{runId:name,kind:'unreadable',taskId:null,feature:null,state:'unreadable',code:null,pending:false,
        where:'unknown',superseded:false,mergedByBatch:null});
    }
    for(const name of ['bad-opening','unknown-scope-record','bad-revision','no-baseline']){
      readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId,runId:name}});
      assert.deepEqual(rows[name].scope,UNREADABLE_SCOPE,name);
      assert.deepEqual(rows[name].codeRoot,{state:'recorded',path:codeProject},name);
      assert.deepEqual(rows[name].committed,{state:'absent'},name);
    }

    // Both outputs also read these malformed journals without failing or writing.
    assert.match(manifestText(run),/broken-seal unreadable/);

    // Each fact stands alone, and every other malformed value is unreadable too.
    const facts=(name,change)=>{
      resealedCopy(run,name,change);
      return readRunFacts({snapshot:readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId,runId:name}}),specsRoot:specsDir});
    };
    const malformed={empty:[],text:'part-a.mjs',entry:['part-a.mjs',7],blank:['part-a.mjs',''],control:['part-a.mjs','part\nb.mjs'],missing:undefined};
    for(const [name,value] of Object.entries(malformed)){
      const put=target=>{if(value===undefined)delete target.scope;else target.scope=value;};
      assert.deepEqual(facts(`task-${name}`,list=>put(list[0].payload.config)).scope,UNREADABLE_SCOPE,`task scope ${name}`);
      assert.deepEqual(facts(`baseline-${name}`,list=>put(list[0].payload.baseline)).scope,UNREADABLE_SCOPE,`baseline scope ${name}`);
      assert.deepEqual(facts(`revision-${name}`,list=>put(revision(list))).scope,UNREADABLE_SCOPE,`revised scope ${name}`);
    }
    for(const [name,value] of Object.entries({empty:'',control:'/work/a\tb',number:7})){
      const read=facts(`root-${name}`,list=>{list[0].payload.config.root=value;});
      assert.deepEqual(read.codeRoot,{state:'unreadable',path:null},name);
      assert.deepEqual(read.scope,revised.scope,name);assert.deepEqual(read.committed,{state:'absent'},name);
    }
    // A commit that was only intended, or ended any other way, is no committed completion.
    for(const [name,type,outcome] of [['intended','task-commit-intent','fixture_committed'],['other','task-commit-result','unknown']])
      assert.deepEqual(facts(`commit-${name}`,list=>extraRecord(list,{type,commit:{outcome}})).committed,{state:'absent'},name);
    // A journal opened by no workflow this version knows, and no journal at all: nothing is readable.
    const nothing={codeRoot:{state:'unreadable',path:null},scope:UNREADABLE_SCOPE,committed:{state:'unreadable'},
      review:{state:'unreadable',last:null,everRejected:null}};
    assert.deepEqual(facts('foreign-opening',list=>{list[0].payload.protocol='another-runner';}),nothing);
    assert.deepEqual(readRunFacts({snapshot:null,specsRoot:specsDir}),nothing);
    // A record without a payload object makes no reader fail: the commit is still searched for behind it.
    assert.deepEqual(facts('null-payload',list=>{extraRecord(list,{});list.at(-1).payload=null;}).committed,{state:'absent'});
    // A row for the same runs read in process is the row the command printed.
    assert.deepEqual(readingOnly(run,()=>buildDeliveryManifest({specsDir,codeProject,repositoryId})).otherRuns.find(row=>row.runId===runId),revised);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
