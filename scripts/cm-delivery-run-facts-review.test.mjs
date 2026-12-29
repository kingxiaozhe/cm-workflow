// What the delivery manifest states about the reviews of a cm-ai task run straight from its
// journal (runtime/js/cm-ai/delivery-run-facts.mjs): the last conclusion, whether any review
// ever turned the work down, and where the last report is. Rejections, approvals, the reports
// and a conclusion the runner never registered come from real runs; shapes no real run writes
// on demand are resealed copies of those journals that still pass readExecutionSnapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {openControlRun} from './cm-ai-run.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {readRunFacts} from '../runtime/js/cm-ai/delivery-run-facts.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

process.env.CM_WORKFLOW_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'cm-run-review-home-'));
process.on('exit',()=>fs.rmSync(process.env.CM_WORKFLOW_HOME,{recursive:true,force:true}));
const DELIVERY=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
const REPOSITORY='review-facts-fixture',FEATURE='1.work',REPORT='.reviews/work-T-001-r2.md',MIB=1024*1024;
const UNREADABLE={state:'unreadable',last:null,everRejected:null},NO_REPORT={path:null,state:'unreadable'};
const recorded=(findings,{verdict='approved',round=2,everRejected=true}={})=>({state:'recorded',last:{verdict,round,findings},everRejected});
const storeFile=(specsDir,runId)=>path.join(specsDir,'.reviews','.execution',runId,'state.json');
const readStore=(specsDir,runId)=>JSON.parse(fs.readFileSync(storeFile(specsDir,runId),'utf8'));

// Everything under a directory, files by content, links by target.
function contents(root){
  const seen={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    const file=path.join(entry.parentPath,entry.name);
    seen[path.relative(root,file)]=entry.isFile()?createHash('sha256').update(fs.readFileSync(file)).digest('hex')
      :entry.isSymbolicLink()?`link ${fs.readlinkSync(file)}`:'directory';
  }
  return seen;
}
// Every reading in this file goes through here: the command and the reader write nothing.
function readingOnly({specsDir,codeProject},read){
  const before=[contents(specsDir),contents(codeProject)],result=read();
  assert.deepEqual([contents(specsDir),contents(codeProject)],before,'the manifest reads only');
  return result;
}
// The rows of `otherRuns` by run id, as the manifest command prints them.
const rowsOf=run=>readingOnly(run,()=>{
  const shown=spawnSync(process.execPath,[DELIVERY,'manifest','--specs',run.specsDir,'--code-project',run.codeProject,'--repository',REPOSITORY,'--json'],{encoding:'utf8'});
  assert.equal(shown.status,0,shown.stderr);
  return Object.fromEntries(JSON.parse(shown.stdout).otherRuns.map(row=>[row.runId,row]));
});
const factsOf=(run,runId,specsDir=run.specsDir)=>readingOnly({...run,specsDir},()=>
  readRunFacts({snapshot:readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId:REPOSITORY,runId}}),specsRoot:specsDir}));

// One real task run in its own worktree, beside the code project the manifest is asked about.
// verdicts: what the reviewer answers per round; none: the run stops waiting for its first review.
// duringReview: what happens on disk while the reviewer works.
async function reviewedRun(t,{verdicts,duringReview=()=>{}}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-run-review-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const codeProject=path.join(root,'app'),worktree=path.join(root,'worktree'),specsDir=path.join(root,'specs'),runId='review-facts';
  for(const directory of [codeProject,worktree,path.join(specsDir,FEATURE)])fs.mkdirSync(directory,{recursive:true});
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,FEATURE,name),'# Synthetic fixture\n');
  fs.writeFileSync(path.join(specsDir,FEATURE,'tasks.md'),'- [ ] T-001: synthetic local task\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[FEATURE],specFiles:buildManifest(specsDir)}));
  fs.writeFileSync(path.join(worktree,'requirements.md'),'# Synthetic fixture\n');
  const file='part-a.mjs',identity={repositoryId:REPOSITORY,runId,taskId:'T-001',attempt:1};
  fs.writeFileSync(path.join(worktree,file),'export const value = 0;\n');
  let developed=0;
  const run=await openControlRun({version:1,codeProject:worktree,specsDir,feature:FEATURE,identity,scope:[file],requirements:['requirements.md']},'create',{
    configuration:{kind:'run-review-fixture',controlPolicy:{version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'}},
    timeoutMs:10000,excludedContexts:['host'],
    developer:{provider:'codex',requestedModel:'fixture',contextId:'author',run:createCodexDeveloperRun({requestedModel:'fixture',worker:async()=>{
      fs.writeFileSync(path.join(worktree,file),`export const value = ${++developed};\n`);
      return {status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
        retrospective:{status:'no_new_lesson',candidates:[],reason:null}}};}})},
    check:async()=>[{id:'local',command:['fixture'],outcome:'passed',exitCode:0,evidence:'synthetic passed check'}],
    reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-1','review-2'],run:async({identity:{attempt},payload:{reviewPackage}},{onEvent})=>{
        for(const event of [{event:'thread.started',provider_thread:`review-thread-${attempt}`},{event:'turn.started',item_type:null},
          {event:'item.completed',item_type:'agent_message'},{event:'turn.completed',item_type:null},
          {event:'process_closed',exit_code:0,signal:null,timed_out:false}])onEvent(event);
        duringReview({specsDir});
        const verdict=verdicts[attempt-1];
        return {status:'succeeded',value:{verdict,packageDigest:reviewPackage.packageDigest,examinedPaths:reviewPaths(reviewPackage),
          findings:verdict==='approved'?[]:[{id:'F1',severity:'P2',path:file,message:'Synthetic repair',evidence:'First implementation'}],
          summary:'Synthetic independent review'}};}}],
    reviewInvocation:{developerThreadId:'author',excludedThreadIds:['host']}});
  let result;
  try{
    result=await run.controlHost.handle({version:2,operation:'start',requestId:'start',identity});
    assert.equal(result.state,'awaiting_review',JSON.stringify(result));
    if(verdicts.length)result=await run.controlHost.handle({version:2,operation:'advance',requestId:'advance',identity});
  }finally{run.close();}
  return {specsDir,codeProject,worktree,runId,result};
}
// A copy of a real journal under another run id with one thing changed, resealed the way the
// store seals it; factsOf and the manifest command read it through readExecutionSnapshot.
function resealedCopy({specsDir,runId},copyId,change){
  const {revision,...store}=readStore(specsDir,runId);
  store.identity={...store.identity,runId:copyId};change(store.records);
  store.records.forEach((record,index)=>{
    const {digest:dropped,...body}=record;body.seq=index+1;body.previousDigest=index?store.records[index-1].digest:null;
    store.records[index]={...body,digest:digest(body)};
  });
  const file=storeFile(specsDir,copyId);
  fs.mkdirSync(path.dirname(file),{mode:0o700});
  fs.writeFileSync(file,JSON.stringify({...store,revision:digest(store)})+'\n',{mode:0o600});
}
const changedFacts=(run,copyId,change)=>{resealedCopy(run,copyId,change);return factsOf(run,copyId);};
const append=(records,payload)=>{
  const last=records.at(-1);
  records.push({...last,id:`runner.extra.${records.length+1}`,payload:{version:last.payload.version,protocol:last.payload.protocol,...payload}});
};
const receiptLists=records=>records.filter(record=>record.payload.checkpoint).map(record=>record.payload.checkpoint);
const resultsOf=records=>records.filter(record=>record.payload.type==='review-invocation-result');
const isConclusion=record=>/^review-invocation-(result|receipt)$/.test(record.payload.type);

test('a run turned down once and then approved states both, and points at the report of its last review only while that report is there',async t=>{
  const run=await reviewedRun(t,{verdicts:['changes_requested','approved']}),{specsDir,runId}=run;
  assert.equal(run.result.state,'fixture_completed',JSON.stringify(run.result));
  // The worktree is gone, so the run is no replayable delivery and stays in `otherRuns`.
  fs.rmSync(run.worktree,{recursive:true});
  const report=path.join(specsDir,REPORT),written=fs.readFileSync(report);
  // TC-006: the receipts and the report are what the run itself wrote.
  const row=rowsOf(run)[runId];
  assert.equal(row.code,'root_missing');assert.deepEqual(row.committed,{state:'recorded'});
  const present=recorded({path:REPORT,state:'present'});
  assert.deepEqual(row.review,present);
  fs.rmSync(report);
  assert.deepEqual(rowsOf(run)[runId].review,recorded({path:REPORT,state:'missing'}));

  // TC-009, run A: another review's real report under the same name is not this review's.
  fs.copyFileSync(path.join(specsDir,'.reviews/work-T-001-r1.md'),report);
  assert.deepEqual(rowsOf(run)[runId].review,recorded(NO_REPORT));
  // Neither is anything that is not a plain file of at most 1 MiB, even when the text would match.
  const elsewhere=path.join(specsDir,'.reviews','kept.md');fs.writeFileSync(elsewhere,written);
  fs.rmSync(report);fs.symlinkSync(elsewhere,report);
  assert.deepEqual(factsOf(run,runId).review,recorded(NO_REPORT),'symlink');
  fs.rmSync(report);fs.mkdirSync(report);
  assert.deepEqual(factsOf(run,runId).review,recorded(NO_REPORT),'directory');
  fs.rmdirSync(report);fs.writeFileSync(report,Buffer.concat([written,Buffer.alloc(MIB+1-written.length,0x20)]));
  assert.deepEqual(factsOf(run,runId).review,recorded(NO_REPORT),'one byte over the limit');
  fs.truncateSync(report,MIB);assert.deepEqual(factsOf(run,runId).review,present,'exactly the limit');
  fs.writeFileSync(report,written);

  // TC-009, run B: a third controlled review keeps its report under another name.
  resealedCopy(run,'third-review',records=>append(records,{type:'review-continuation-authorized'}));
  // TC-009, run C: the journal names the feature's own report directory.
  resealedCopy(run,'feature-reviews',([{payload:{config:{completion}}}])=>{completion.reviewsDir=path.join(path.dirname(completion.owner.tasksPath),'.reviews');});
  const own=path.join(specsDir,FEATURE,'.reviews');fs.mkdirSync(own,{recursive:true});fs.writeFileSync(path.join(own,'work-T-001-r2.md'),written);
  const rows=rowsOf(run);
  assert.deepEqual(rows['third-review'].review,recorded(NO_REPORT));
  assert.deepEqual(rows['feature-reviews'].review,recorded({path:`${FEATURE}/.reviews/work-T-001-r2.md`,state:'present'}));
  // A report directory that is a link leads out of the specs root.
  fs.renameSync(own,path.join(specsDir,'moved'));fs.symlinkSync(path.join(specsDir,'moved'),own);
  assert.deepEqual(factsOf(run,'feature-reviews').review,recorded(NO_REPORT),'linked directory');
  // Only "no such file" is missing. Any other error is unreadable: a plain file where the directory
  // was (this fails for every user), and a directory without permissions.
  fs.rmSync(own);fs.writeFileSync(own,'not a directory\n');
  assert.deepEqual(factsOf(run,'feature-reviews').review,recorded(NO_REPORT),'no directory');
  // The real directory is back from here on: the layouts below must not fail on the link instead.
  fs.rmSync(own);fs.renameSync(path.join(specsDir,'moved'),own);
  const snapshot=readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId:REPOSITORY,runId:'feature-reviews'}});
  fs.chmodSync(own,0o000);
  try{
    // Permission bits do not stop root; whoever can still look at the file is told it is there.
    let denied=false;try{fs.lstatSync(path.join(own,'work-T-001-r2.md'));}catch{denied=true;}
    assert.deepEqual(readRunFacts({snapshot,specsRoot:specsDir}).review,
      recorded(denied?NO_REPORT:{path:`${FEATURE}/.reviews/work-T-001-r2.md`,state:'present'}),'closed directory');
  }finally{fs.chmodSync(own,0o700);}

  // The recorded paths are compared with each other, never with where the store is read now.
  const moved=path.join(path.dirname(specsDir),'archived');fs.cpSync(specsDir,moved,{recursive:true,verbatimSymlinks:true});
  // cpSync on Node 24.14 gives copied directories the default mode; the store's private directories stay private in the copy.
  for(const entry of fs.readdirSync(specsDir,{recursive:true,withFileTypes:true})){
    const from=path.join(entry.parentPath,entry.name);
    if(entry.isDirectory())fs.chmodSync(path.join(moved,path.relative(specsDir,from)),fs.statSync(from).mode&0o777);
  }
  assert.deepEqual(factsOf(run,runId,moved).review,present);

  // Names that could lead out of the report directory, and layouts this version does not know.
  const bait=path.join(specsDir,'work-T-001-r2.md');fs.writeFileSync(bait,written);
  for(const [name,change] of Object.entries({
    feature:config=>{config.completion.owner.feature='../work';},
    'feature-text':config=>{config.completion.owner.feature=7;},
    task:config=>{config.identity.taskId='x/../../work-T-001';},
    nested:config=>{const {completion}=config,at=path.join(completion.owner.specsRoot,'group','2.other');
      completion.owner.tasksPath=path.join(at,'tasks.md');completion.reviewsDir=path.join(at,'.reviews');},
    foreign:config=>{config.completion.reviewsDir='/work/other/.reviews';},
    unbound:config=>{delete config.completion;},
    nameless:config=>{delete config.identity;},
    ownerless:config=>{delete config.completion.owner;},
    'no-specs-root':config=>{delete config.completion.owner.specsRoot;},
    'no-tasks-path':config=>{delete config.completion.owner.tasksPath;},
    'no-reviews-dir':config=>{delete config.completion.reviewsDir;},
  }))assert.deepEqual(changedFacts(run,`place-${name}`,([{payload}])=>change(payload.config)).review,recorded(NO_REPORT),name);
  // The feature directory's name is checked too, even where such a report exists.
  const spaced=path.join(specsDir,'1 work','.reviews');fs.mkdirSync(spaced,{recursive:true});fs.writeFileSync(path.join(spaced,'work-T-001-r2.md'),written);
  assert.deepEqual(changedFacts(run,'place-spaced',([{payload:{config:{completion}}}])=>{
    completion.owner.tasksPath=path.join(specsDir,'1 work','tasks.md');completion.reviewsDir=spaced;}).review,recorded(NO_REPORT),'spaced directory');
  // A digest that is no digest binds nothing: an empty one is contained in every text.
  assert.deepEqual(changedFacts(run,'empty-digest',records=>receiptLists(records).at(-1).receipts.at(-1).packageDigest='').review,recorded(NO_REPORT));
});

test('a run without any review and a run whose reviews cannot be read are told apart',async t=>{
  // TC-007: developed and waiting for its first review.
  const waiting=await reviewedRun(t,{verdicts:[]});
  assert.deepEqual(rowsOf(waiting)[waiting.runId].review,{state:'none',last:null,everRejected:false});

  const run=await reviewedRun(t,{verdicts:['changes_requested','approved']}),intact=factsOf(run,run.runId);
  fs.rmSync(run.worktree,{recursive:true});
  const lastReceipt=records=>receiptLists(records).at(-1).receipts.at(-1);
  resealedCopy(run,'bad-receipt',records=>{lastReceipt(records).result.verdict='fine';});
  assert.deepEqual(rowsOf(run)['bad-receipt'].review,UNREADABLE);
  for(const [name,change] of Object.entries({
    'no-list':records=>{receiptLists(records)[0].receipts={};},
    'text-checkpoint':records=>{records.find(record=>record.payload.checkpoint).payload.checkpoint='none';},
    'null-checkpoint':records=>{records.find(record=>record.payload.checkpoint).payload.checkpoint=null;},
    'round-zero':records=>{lastReceipt(records).identity.attempt=0;},
    'round-text':records=>{lastReceipt(records).identity.attempt='2';},
    'round-part':records=>{lastReceipt(records).identity.attempt=1.5;},
    'receipt-digest':records=>{lastReceipt(records).receiptDigest=null;},
    'package-digest':records=>{delete lastReceipt(records).packageDigest;},
    // An earlier receipt counts as much as the last one.
    'first-receipt':records=>{receiptLists(records).at(-1).receipts[0].result.verdict='maybe';},
    'result-verdict':records=>{resultsOf(records)[0].payload.inspection.review.verdict='maybe';},
    // These two make the reader throw instead of finding a wrong value.
    'null-receipt':records=>{receiptLists(records).at(-1).receipts=[null];},
    'no-inspection':records=>{resultsOf(records)[0].payload.inspection=null;},
  }))assert.deepEqual(changedFacts(run,`shape-${name}`,change),{...intact,review:UNREADABLE},name);
  assert.equal(intact.codeRoot.state,'recorded');assert.equal(intact.scope.state,'recorded');assert.deepEqual(intact.committed,{state:'recorded'});
});

test('a review conclusion the runner never registered is not passed over',async t=>{
  // TC-008, journal A, from a real run: the specs changed while the reviewer worked, so its
  // rejection is in the journal and no receipt was registered for it.
  const drifted=await reviewedRun(t,{verdicts:['changes_requested'],duringReview:({specsDir})=>
    fs.appendFileSync(path.join(specsDir,FEATURE,'design.md'),'changed during review\n')});
  assert.equal(drifted.result.code,'spec_drift',JSON.stringify(drifted.result));
  const journal=readStore(drifted.specsDir,drifted.runId).records;
  assert.deepEqual(resultsOf(journal).map(({payload})=>[payload.outcome,payload.inspection.review.verdict]),[['observed','changes_requested']]);
  assert.ok(receiptLists(journal).every(({receipts})=>receipts.length===0));
  assert.deepEqual(rowsOf(drifted)[drifted.runId].review,UNREADABLE);

  // TC-008, journal B: that rejection stayed unregistered, the approval after it was registered.
  const run=await reviewedRun(t,{verdicts:['changes_requested','approved']});
  fs.rmSync(run.worktree,{recursive:true});
  const present={path:REPORT,state:'present'};
  resealedCopy(run,'later-approved',records=>{for(const checkpoint of receiptLists(records))
    checkpoint.receipts=checkpoint.receipts.filter(receipt=>receipt.result.verdict==='approved');});
  assert.deepEqual(rowsOf(run)['later-approved'].review,recorded(present));
  // Cut right after the second conclusion, before its checkpoint: the first receipt is not the last word.
  const cut=records=>records.splice(records.findLastIndex(isConclusion)+1);
  assert.deepEqual(changedFacts(run,'cut-short',cut).review,UNREADABLE);
  // A checkpoint that follows without a new receipt changes nothing about that.
  assert.deepEqual(changedFacts(run,'not-taken',records=>{
    const kept=receiptLists(records)[1].receipts;for(const checkpoint of receiptLists(records).slice(2))checkpoint.receipts=kept;
  }).review,UNREADABLE);
  // A late answer waiting to be reconciled is a conclusion too, whatever it says.
  assert.deepEqual(changedFacts(run,'late-answer',records=>append(records,{type:'review-invocation-receipt',receipt:{}})).review,UNREADABLE);
  // A review that ended without an answer is none.
  assert.deepEqual(changedFacts(run,'no-answer',records=>append(records,{type:'review-invocation-result',outcome:'timed_out',inspection:null})).review,recorded(present));

  // Receipts alone (journals older than the result records) carry the history as well.
  const receiptsOnly=records=>{records.splice(0,records.length,...records.filter(record=>!isConclusion(record)));};
  assert.deepEqual(changedFacts(run,'older-journal',receiptsOnly).review,recorded(present));
  assert.deepEqual(changedFacts(run,'older-approved',records=>{receiptsOnly(records);
    for(const {receipts} of receiptLists(records))for(const receipt of receipts)receipt.result.verdict='approved';
  }).review,recorded(present,{everRejected:false}));
  assert.deepEqual(changedFacts(run,'older-blocked',records=>{receiptsOnly(records);
    for(const {receipts} of receiptLists(records))for(const receipt of receipts)receipt.result.verdict=receipt.identity.attempt===2?'blocked':'approved';
  }).review,recorded(present,{verdict:'blocked'}));

  // Approved at the first review, by a real run: never turned down.
  const approved=await reviewedRun(t,{verdicts:['approved']});
  fs.rmSync(approved.worktree,{recursive:true});
  assert.deepEqual(rowsOf(approved)[approved.runId].review,
    recorded({path:'.reviews/work-T-001-r1.md',state:'present'},{round:1,everRejected:false}));
});
