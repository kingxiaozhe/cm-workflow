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
import {buildDeliveryManifest,foldReviewedFiles,appliedDeliveries,deliveryGaps} from '../runtime/js/cm-ai/delivery-manifest.mjs';
import {GAP_TEXT} from './cm-delivery.mjs';
import {batchTaskRunId} from './cm-ai-batch-run.mjs';
import {openControlRun} from './cm-ai-run.mjs';
import {batchSegment} from '../runtime/js/cm-ai/batch-location.mjs';
import {parkTask} from '../runtime/js/autonomy.mjs';
import os from 'node:os';

// Parked-task records are read from the CM home: always a fresh one here, never the developer's own.
process.env.CM_WORKFLOW_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'cm-delivery-test-home-'));
process.on('exit',()=>fs.rmSync(process.env.CM_WORKFLOW_HOME,{recursive:true,force:true}));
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
    {runId:'run-x',packageDigest:'c'.repeat(64),reviewedAt:null,changes:[{path:'a.js',before:null,after:file('a.js','9'.repeat(64))},
      {path:'only-unordered.js',before:null,after:file('only-unordered.js','8'.repeat(64))}]}];
  const {files,unordered}=foldReviewedFiles(packages);
  assert.deepEqual(files.map(row=>[row.path,row.state,row.sha256,row.runId]),
    [['a.js','present','2'.repeat(64),'run-b'],['gone.js','deleted',null,'run-b'],['kept.js','present','4'.repeat(64),'run-a']]);
  // A package without a durable review time has no place in the order: it is reported, never applied
  // (not even to a path no ordered package touches).
  assert.deepEqual(unordered,[{runId:'run-x',packageDigest:'c'.repeat(64)}]);
  assert.equal(files.some(row=>row.path==='only-unordered.js'||row.runId==='run-x'),false);
  // The same instant is ordered by run id, so the result does not depend on input order.
  const tie=[{runId:'run-2',packageDigest:'2'.repeat(64),reviewedAt:5,changes:[{path:'t.js',before:null,after:file('t.js','b'.repeat(64))}]},
    {runId:'run-1',packageDigest:'1'.repeat(64),reviewedAt:5,changes:[{path:'t.js',before:null,after:file('t.js','a'.repeat(64))}]}];
  assert.equal(foldReviewedFiles(tie).files[0].runId,'run-2');assert.equal(foldReviewedFiles([...tie].reverse()).files[0].runId,'run-2');
});

test('only a delivery made in this code root and not replaced by a rerun describes its files',()=>{
  const delivery=(runId,via,superseded)=>({runId,via,superseded});
  assert.deepEqual(appliedDeliveries([delivery('a','direct',false),delivery('b','elsewhere',false),delivery('c','direct',true),delivery('d','elsewhere',true)])
    .map(item=>item.runId),['a']);
});

test('every kind of thing that could not be read is a named gap; nothing unreadable leaves the list empty',()=>{
  const pkg=(handoff,qa)=>({handoff,qa:{decision:qa,run:null}});
  const clean={log:'ok',runCount:2,deliveries:[{packages:[pkg({state:'ok'},'skipped'),pkg(null,null)]}],otherRuns:[{state:'blocked'}],unordered:[],
    features:[{feature:'1.work',open:[]}],parked:{tasks:[],unreadable:0}};
  assert.deepEqual(deliveryGaps(clean),[]);
  const cases={run_log_unreadable:{log:'unreadable'},run_log_missing:{log:'missing'},runs_unreadable:{otherRuns:[{state:'unreadable'}]},
    packages_unordered:{unordered:[{runId:'r',packageDigest:'d'}]},handoff_unreadable:{deliveries:[{packages:[pkg({state:'unreadable'},'skipped')]}]},
    qa_unreadable:{deliveries:[{packages:[pkg({state:'ok'},'unreadable')]}]},features_unreadable:{features:[{feature:'1.work',error:'tasks_unreadable'}]},
    parked_unreadable:{parked:{tasks:[],unreadable:1}}};
  for(const [code,change] of Object.entries(cases))assert.deepEqual(deliveryGaps({...clean,...change}),[code],code);
  // The text output has a sentence for exactly these codes.
  assert.deepEqual(Object.keys(GAP_TEXT).sort(),Object.keys(cases).sort());
  // No run store and no log is simply a project nothing ran in; a changed or missing handoff is a fact of its package, not an unread one.
  assert.deepEqual(deliveryGaps({...clean,log:'missing',runCount:0}),[]);
  assert.deepEqual(deliveryGaps({...clean,deliveries:[{packages:[pkg({state:'changed'},'skipped'),pkg({state:'missing'},'triggered')]}]}),[]);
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
      // No file content travels in the manifest: digests only.
      assert.equal(JSON.stringify(pkg).includes('contentBase64'),false);
    }
    // QA as the log recorded it for exactly these packages: skipped for the first task, run and passed for the last.
    assert.deepEqual(manifest.deliveries.map(delivery=>delivery.packages[0].qa),[{decision:'skipped',run:null},{decision:'triggered',run:'passed'}]);
    assert.equal(manifest.log,'ok');assert.deepEqual(manifest.gaps,[]);assert.deepEqual(manifest.parked,{tasks:[],unreadable:0});
    // The spec files are still the approved ones: the two ticked tasks are the only bytes changed since approval.
    const statusFile=path.join(specsDir,'.cm-specs-status'),approvedFiles=JSON.parse(fs.readFileSync(statusFile,'utf8')).specFiles.map(row=>row.path);
    assert.ok(approvedFiles.includes(`${feature}/tasks.md`)&&approvedFiles.includes(`${feature}/requirements.md`));
    assert.deepEqual(manifest.specs,{approved:true,files:approvedFiles});
    // The closeout the batch recorded: one run_done row, bound to the run and review package of the last task.
    const last=task(manifest,'T-002'),closeout={runId:last.runId,taskId:'T-002',feature,packageDigest:last.packages[0].packageDigest,scope:[feature],qaSkippedByPolicy:null};
    assert.deepEqual(manifest.closeouts,[closeout]);
    {
      const log=path.join(specsDir,'运行日志.jsonl'),logged=fs.readFileSync(log,'utf8'),rows=logged.trim().split('\n').map(line=>JSON.parse(line));
      const done=rows.filter(row=>row.event==='run_done');assert.equal(done.length,1);
      const shown=()=>spawnSync(process.execPath,[fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url)),'manifest','--specs',specsDir,'--code-project',codeProject],{encoding:'utf8'});
      const withRow=(change,read=()=>buildDeliveryManifest({specsDir,codeProject}))=>{
        fs.writeFileSync(log,rows.map(row=>JSON.stringify(row===done[0]?change(row):row)).join('\n')+'\n');
        try{return read();}finally{fs.writeFileSync(log,logged);}
      };
      assert.deepEqual(withRow(row=>row).closeouts,[closeout],'rewriting the log as parsed changes nothing');
      // Without the row there is no closeout, and that is a fact, not a gap.
      const none=withRow(row=>({...row,event:'task_done'}));assert.deepEqual(none.closeouts,[]);assert.deepEqual(none.gaps,[]);
      assert.match(withRow(row=>({...row,event:'task_done'}),shown).stdout,/\n运行日志里没有收尾记录（还没走到收尾，或记录是不带仓库编号和范围的旧格式）\n/);
      // A row that is not this repository's closeout, or lacks what the closeout gate writes, is not one.
      const without=key=>row=>{const {[key]:dropped,...rest}=row;return rest;};
      for(const [name,change] of Object.entries({otherRepository:row=>({...row,repository_id:'another-repository'}),legacy:without('repository_id'),noScope:without('scope_features'),
        scopeNotList:row=>({...row,scope_features:feature}),scopeWithoutFeature:row=>({...row,scope_features:['2.other']}),scopeEntry:row=>({...row,scope_features:[feature,7]}),
        node:row=>({...row,node:'N5'}),workflow:row=>({...row,workflow:'cm-fix'}),schema:row=>({...row,schema_version:2}),runId:row=>({...row,run_id:'../x'}),noRun:without('run_id'),
        noTask:without('task'),noFeature:without('feature'),packageDigest:row=>({...row,package_digest:'short'}),contextDigest:without('context_digest'),
        syncId:row=>({...row,documentation_sync_id:'not an id'}),noSync:without('documentation_sync_id'),
        emptyTask:row=>({...row,task:''}),emptyFeature:row=>({...row,feature:'',scope_features:['']}),emptyScopeEntry:row=>({...row,scope_features:[feature,'']}),
        digestList:row=>({...row,package_digest:[row.package_digest]}),contextList:row=>({...row,context_digest:[row.context_digest]}),
        policyFlag:row=>({...row,qa_skipped_by_policy:true}),policyEmpty:row=>({...row,qa_skipped_by_policy:''})})){
        // The row is left out and nothing else changes: the log was read to its end, and nothing is a gap.
        const read=withRow(change);
        assert.deepEqual([read.closeouts,read.log,read.gaps],[[],'ok',[]],name);
      }
      assert.deepEqual(withRow(row=>({...row,qa_skipped_by_policy:null})).closeouts,[closeout]);
      // What the row says is passed on as it is: a wider scope, a required QA skipped by policy.
      const wider=row=>({...row,scope_features:['0.first',feature],qa_skipped_by_policy:'external'});
      assert.deepEqual(withRow(wider).closeouts,[{...closeout,scope:['0.first',feature],qaSkippedByPolicy:'external'}]);
      assert.ok(withRow(wider,shown).stdout.includes(`覆盖功能 0.first、${feature}；必需 QA 按策略 external 未在本运行执行\n`));
      // Every closeout is listed, in log order; which one still covers the latest work is the reader's comparison.
      fs.writeFileSync(log,logged+JSON.stringify({...done[0],task:'T-001',package_digest:'f'.repeat(64)})+'\n');
      try{assert.deepEqual(buildDeliveryManifest({specsDir,codeProject}).closeouts,[closeout,{...closeout,taskId:'T-001',packageDigest:'f'.repeat(64)}]);}
      finally{fs.writeFileSync(log,logged);}
      const told=shown();
      assert.equal(told.status,0,told.stderr);assert.ok(told.stdout.includes(`已收尾的运行：${feature}/T-002（${last.runId}），覆盖功能 ${feature}\n`),told.stdout);
      assert.doesNotMatch(told.stdout,/没有收尾记录/);
    }
    // Read for another code root, the same deliveries were made elsewhere: none of their files counts there.
    const other=fs.mkdtempSync(path.join(root,'other-root-'));
    const elsewhere=buildDeliveryManifest({specsDir,codeProject:other});
    assert.deepEqual(elsewhere.deliveries.map(delivery=>[delivery.taskId,delivery.via]),[['T-001','elsewhere'],['T-002','elsewhere']]);
    assert.deepEqual(elsewhere.files,[]);
    // A log that cannot be read is a named gap: QA and merge facts come from it.
    const log=path.join(specsDir,'运行日志.jsonl'),logged=fs.readFileSync(log);
    fs.appendFileSync(log,'{"not json\n');
    const unreadable=buildDeliveryManifest({specsDir,codeProject});
    assert.equal(unreadable.log,'unreadable');assert.deepEqual(unreadable.gaps,['run_log_unreadable','qa_unreadable']);
    assert.deepEqual(unreadable.closeouts,[],'nothing is taken from a log that could not be read to its end');
    assert.deepEqual(unreadable.deliveries.map(delivery=>delivery.packages[0].qa.decision),['unreadable','unreadable']);
    const shown=spawnSync(process.execPath,[fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url)),'manifest','--specs',specsDir,'--code-project',codeProject],{encoding:'utf8'});
    assert.equal(shown.status,0,shown.stderr);assert.match(shown.stdout,/清单不完整，不能当作全貌：运行日志读不了/);
    assert.match(shown.stdout,new RegExp(`规格文件与批准时一致（${approvedFiles.length} 个）`));assert.match(shown.stdout,/QA 记录读不了：1\.work\/T-001/);
    // A log that was not read to its end cannot say that no closeout was recorded.
    assert.doesNotMatch(shown.stdout,/没有收尾记录/);assert.doesNotMatch(shown.stdout,/已收尾的运行/);
    // The same with the log gone: with run stores present, "no log" is not "nothing happened".
    fs.rmSync(log);
    const missing=buildDeliveryManifest({specsDir,codeProject});
    assert.equal(missing.log,'missing');assert.deepEqual(missing.gaps,['run_log_missing']);assert.deepEqual(missing.closeouts,[]);
    const absent=spawnSync(process.execPath,[fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url)),'manifest','--specs',specsDir,'--code-project',codeProject],{encoding:'utf8'});
    assert.match(absent.stdout,/有运行存档却没有运行日志/);assert.doesNotMatch(absent.stdout,/没有收尾记录/);
    assert.deepEqual(missing.deliveries.map(delivery=>delivery.packages[0].qa),[{decision:null,run:null},{decision:null,run:null}]);
    fs.writeFileSync(log,logged);
    // A handoff that cannot be read is a gap; one that changed or is missing is reported on its package.
    const sealed=path.join(specsDir,'.reviews','work-T-002-a1-handoff.json');
    if(process.platform!=='win32'&&process.getuid?.()!==0){
      fs.chmodSync(sealed,0o000);
      const locked=buildDeliveryManifest({specsDir,codeProject});
      assert.deepEqual(task(locked,'T-002').packages[0].handoff,{state:'unreadable'});assert.deepEqual(locked.gaps,['handoff_unreadable']);
      fs.chmodSync(sealed,0o600);
    }
    // Spec files changed after approval, an approval that is gone, one that cannot be read and one
    // never given are all "not approved"; none is a gap, and no file is named as covered.
    const requirement=path.join(specsDir,feature,'requirements.md'),approvedBytes=fs.readFileSync(requirement),status=fs.readFileSync(statusFile);
    const notApproved=()=>{
      const read=buildDeliveryManifest({specsDir,codeProject});
      assert.deepEqual(read.specs,{approved:false,files:[]});assert.deepEqual(read.gaps,[]);
    };
    fs.appendFileSync(requirement,'\n- [ ] [AC-99] 批准之后加的一条\n');notApproved();
    const said=spawnSync(process.execPath,[fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url)),'manifest','--specs',specsDir,'--code-project',codeProject],{encoding:'utf8'});
    assert.equal(said.status,0,said.stderr);assert.match(said.stdout,/规格文件对不上批准记录（没批准、批准后被改过，或批准记录读不了、不带文件清单）/);assert.doesNotMatch(said.stdout,/规格文件与批准时一致/);
    fs.writeFileSync(requirement,approvedBytes);
    fs.rmSync(statusFile);notApproved();
    fs.writeFileSync(statusFile,'{"status":"approved"');notApproved();
    fs.writeFileSync(statusFile,JSON.stringify({...JSON.parse(status),status:'awaiting_review'}));notApproved();
    // A record admission itself would refuse is no approval either, even with matching files:
    // one that lives outside the specs directory, a malformed one, one naming other features,
    // and an older one without a file manifest (it cannot say which files it covers).
    const outside=path.join(root,'status-outside.json');
    fs.writeFileSync(outside,status);fs.rmSync(statusFile);fs.symlinkSync(outside,statusFile);notApproved();
    fs.rmSync(statusFile);
    fs.writeFileSync(statusFile,JSON.stringify({...JSON.parse(status),revisionDigest:'not-a-digest'}));notApproved();
    fs.writeFileSync(statusFile,JSON.stringify({...JSON.parse(status),features:[...JSON.parse(status).features,'9.never-written']}));notApproved();
    // Its test-case entries are part of the record: not a list, or naming a file that is not there.
    fs.writeFileSync(statusFile,JSON.stringify({...JSON.parse(status),testCases:'all'}));notApproved();
    fs.writeFileSync(statusFile,JSON.stringify({...JSON.parse(status),testCases:[{path:`${feature}/test-cases.json`,sha256:'0'.repeat(64)}]}));notApproved();
    fs.writeFileSync(statusFile,JSON.stringify({...JSON.parse(status),testCases:[]}));
    assert.equal(buildDeliveryManifest({specsDir,codeProject}).specs.approved,true,'an empty list matches a feature without test cases');
    const {specFiles,...legacy}=JSON.parse(status);
    fs.writeFileSync(statusFile,JSON.stringify(legacy));notApproved();
    fs.writeFileSync(statusFile,status);
    assert.equal(buildDeliveryManifest({specsDir,codeProject}).specs.approved,true);
    // A task list that cannot be read is a gap too.
    const tasksFile=path.join(specsDir,feature,'tasks.md'),tasks=fs.readFileSync(tasksFile);
    fs.rmSync(tasksFile);
    const listless=buildDeliveryManifest({specsDir,codeProject});
    assert.deepEqual(listless.features,[{feature,tasksPath:`${feature}/tasks.md`,error:'tasks_unreadable'}]);assert.deepEqual(listless.gaps,['features_unreadable']);
    fs.writeFileSync(tasksFile,tasks);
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
    assert.deepEqual(manifest.gaps,['runs_unreadable']);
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
    assert.deepEqual(manifest.deliveries,[]);assert.deepEqual(manifest.closeouts,[],'a run that stopped midway has no closeout');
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
    // A mistyped id is an error naming the ids that exist, never an empty manifest.
    assert.throws(()=>buildDeliveryManifest({specsDir,codeProject,repositoryId:'batch-fixtur'}),{code:'delivery_repository_unknown',reason:/another-repository、batch-fixture/});
    // A task parked for the person's answer in this project is listed.
    const home={...process.env,CM_WORKFLOW_HOME:fs.mkdtempSync(path.join(os.tmpdir(),'cm-delivery-home-'))};
    parkTask({project:codeProject,specsDir,task:`${feature}/T-003`,reason:'等用户确认文案'},{env:home});
    assert.deepEqual(buildDeliveryManifest({specsDir,codeProject,repositoryId:'batch-fixture',env:home}).parked,{tasks:[`${feature}/T-003`],unreadable:0});
    // A parked record that cannot be read is counted and named, never taken for "nothing parked".
    fs.writeFileSync(path.join(home.CM_WORKFLOW_HOME,'autonomy-parked',`${'0'.repeat(32)}.json`),'{"broken"');
    const parked=buildDeliveryManifest({specsDir,codeProject,repositoryId:'batch-fixture',env:home});
    assert.equal(parked.parked.unreadable,1);assert.ok(parked.gaps.includes('parked_unreadable'));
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
    assert.match(text.stdout,/清单不完整，不能当作全貌：有运行的存档读不了/);
  }));

// Stores that cannot even name their repository must not read as "nothing ran here".
test('a specs root whose only run stores are unreadable reports them; a store directory that cannot be listed is an error',
  {skip:process.platform==='win32'||process.getuid?.()===0},()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-delivery-broken-'))),specsDir=path.join(root,'specs'),codeProject=path.join(root,'code');
  const execution=path.join(specsDir,'.reviews','.execution');
  for(const name of ['run-a','run-b']){fs.mkdirSync(path.join(execution,name),{recursive:true});fs.writeFileSync(path.join(execution,name,'state.json'),'{"version":2,"identity":{"repo');}
  fs.mkdirSync(codeProject);
  try{
    const manifest=buildDeliveryManifest({specsDir,codeProject});
    assert.equal(manifest.repositoryId,null);
    assert.deepEqual(manifest.otherRuns.map(run=>[run.runId,run.kind,run.state,run.where]),[['run-a','unreadable','unreadable','unknown'],['run-b','unreadable','unreadable','unknown']]);
    assert.deepEqual(manifest.gaps,['run_log_missing','runs_unreadable']);assert.equal(manifest.log,'missing');
    const shown=spawnSync(process.execPath,[fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url)),'manifest','--specs',specsDir,'--code-project',codeProject],{encoding:'utf8'});
    assert.equal(shown.status,0,shown.stderr);assert.match(shown.stdout,/仓库编号：（读不出来）/);assert.match(shown.stdout,/有运行存档却没有运行日志/);
    fs.chmodSync(execution,0o000);
    assert.throws(()=>buildDeliveryManifest({specsDir,codeProject}),{code:'delivery_store_unreadable'});
    assert.throws(()=>buildDeliveryManifest({specsDir,codeProject,repositoryId:'any'}),{code:'delivery_store_unreadable'});
  }finally{fs.chmodSync(execution,0o700);fs.rmSync(root,{recursive:true,force:true});}
});

// A real rerun: the member left unknown is superseded by a run in its worktree. Read for
// that worktree the rerun is a delivery and its file is reviewed; read for the main
// checkout it was delivered elsewhere and its file does not count; the replaced run is marked.
test('a rerun that superseded an unfinished run: the old run is marked superseded, and the rerun counts only in the root it ran in',()=>
  scenario('parallel-unknown',async({root,specsDir,codeProject,feature,config,open,git,executionFor})=>{
    const stopped=await open().handle({operation:'advance',requestId:'first'});
    assert.equal(stopped.code,'batch_parallel_member_unresolved',JSON.stringify(stopped));
    assert.equal((await open().handle({operation:'cancel',requestId:'cancel'})).code,'cancelled');
    const worktree=path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-002'),old=batchTaskRunId(config.batchId,`${feature}/T-002`);
    git(worktree,['checkout','--','.']);git(worktree,['clean','-fdq']);
    const definition={specsDir,codeProject:worktree,feature,scope:['file1.js'],requirements:['requirements.md'],
      identity:{repositoryId:config.repositoryId,runId:'member-redo',taskId:'T-002',attempt:1}};
    const opened=await openControlRun(definition,'create',await executionFor(definition),{supersedeReason:'并行成员结果未确认，批次外重做'});
    try{
      const done=await opened.host.handle({version:1,operation:'advance',requestId:'redo',identity:definition.identity});
      assert.equal(done.state,'fixture_completed',JSON.stringify(done));
    }finally{opened.close();}
    const inWorktree=buildDeliveryManifest({specsDir,codeProject:worktree});
    assert.deepEqual(inWorktree.deliveries.map(delivery=>[delivery.runId,delivery.taskId,delivery.via,delivery.superseded]),[['member-redo','T-002','direct',false]]);
    assert.equal(byPath(inWorktree)['file1.js'].sha256,sha(path.join(worktree,'file1.js')));
    assert.deepEqual(inWorktree.otherRuns.filter(run=>run.runId===old).map(run=>[run.state,run.superseded,run.where]),[['unknown',true,'here']]);
    const inMain=buildDeliveryManifest({specsDir,codeProject});
    assert.deepEqual(inMain.deliveries.map(delivery=>[delivery.runId,delivery.via]),[['member-redo','elsewhere']]);
    assert.equal(Object.hasOwn(byPath(inMain),'file1.js'),false);
    assert.deepEqual(inMain.otherRuns.filter(run=>run.runId===old).map(run=>[run.superseded,run.where]),[[true,'elsewhere']]);
  }));
