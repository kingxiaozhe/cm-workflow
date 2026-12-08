import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {semanticDigest} from './cm-spec-manifest.mjs';
import {inspectPrdChangeSnapshot,inspectPrdChangeProposal,applyPrdChange,assertPrdReviewsSettled} from '../runtime/js/cm-prd/change.mjs';
import {loadConfig} from './cm-workflow-config.mjs';
import {readCmInitSource,readCmWorkflowRecord,CM_WORKFLOW_RECORD_LIMIT} from '../runtime/js/cm-init/draft-inspection.mjs';
import {recordPrdReview} from './cm-prd-review-gate.mjs';
import {parseFeatureTaskText} from '../runtime/js/cm-ai/cm-ai-admission.mjs';
import {aiDraftAnalyzed,withAiDraftSections} from './cm-prd-ai-draft-fixture.mjs';

// Keep runtime declarations and log mirrors independent of the invoking user's home.
const isolatedWorkflowHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-completion-home-'));
process.env.CM_WORKFLOW_HOME=path.join(isolatedWorkflowHome,'user');
process.env.CM_WORKFLOW_LOG_HOME=path.join(isolatedWorkflowHome,'logs');
after(()=>fs.rmSync(isolatedWorkflowHome,{recursive:true,force:true}));
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const version='\n| 日期 | 版本 | 说明 |\n| --- | --- | --- |\n| 2026-09-08 | v1 | original |\n';
const docs=()=>[
  {path:'requirements.md',content:'## 需求版本'+version+'\n## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Read guide\n'},
  {path:'design.md',content:'## 设计版本'+version+'\n## 方案摘要\nExisting guide\n'},
  {path:'tasks.md',content:'## 任务版本'+version+'\n- [x] T-001: Existing guide\n  - 范围: `README.md`\n- [ ] T-002: Draft appendix\n  - 范围: `README.md`\n'}];
const revised=()=>docs().map(doc=>({path:doc.path,content:doc.content.replace('| 2026-09-08 | v1 | original |','| 2026-09-08 | v1 | original |\n| 2026-09-08 | v2 | change |')
  .replace('Existing guide\n','Existing guide\n')+(doc.path==='tasks.md'?'\n- [ ] T-003: [NEW] Add example\n  - 范围: `README.md`\n':'\nUpdated example\n')}));
function fixture(t){const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-complete-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.mkdirSync(path.join(dir,'docs'));fs.mkdirSync(path.join(dir,'mirror'));
  fs.writeFileSync(path.join(dir,'docs/input.md'),'Synthetic guide');fs.mkdirSync(path.join(dir,'1.guide'));
  for(const doc of docs())fs.writeFileSync(path.join(dir,'1.guide',doc.path),doc.content,{mode:0o600});return dir;}
async function client(t,dir,respond,{session,change=true,review=false}={}){
  const child=spawn(process.execPath,[path.join(root,'scripts/cm-prd-host.mjs'),'serve','--skill-dir',path.join(root,'skills/cm-prd'),
    '--project',dir,'--specs',dir,'--runtime','codex','--allow-log-write','--allow-spec-write',
    ...(change?['--change','1.guide']:[]),...(session?['--session',session]:[]),
    ...(review?['--allow-review-write','--allow-disposition-write','--host-context','synthetic-author']:[])],
    {env:{...process.env,TZ:'America/Los_Angeles',CM_WORKFLOW_LOG_HOME:path.join(dir,'mirror')},stdio:['pipe','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill();});let error='',sessionId,seq=0;
  child.stderr.on('data',bytes=>error+=bytes);const pending=new Map();let readyResolve,readyReject;
  const ready=new Promise((yes,no)=>{readyResolve=yes;readyReject=no;});
  const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{const message=JSON.parse(line);
    if(message.type==='host_ready'){sessionId=message.sessionId;readyResolve();}
    else if(message.type==='host_request')Promise.resolve().then(()=>respond(message,child)).then(result=>{
      if(result!==undefined)send({type:'host_result',sessionId,callId:message.callId,requestDigest:message.requestDigest,result});
    }).catch(readyReject);
    else if(message.requestId&&pending.has(message.requestId)){pending.get(message.requestId)(message);pending.delete(message.requestId);}
  });
  child.on('close',code=>{if(!sessionId)readyReject(Error(error));for(const resolve of pending.values())resolve({closed:code,error});pending.clear();});
  await ready;
  return {child,stderr:()=>error,request:async(operation,fields={})=>{const requestId=`test-${++seq}`;return new Promise(resolve=>{
    pending.set(requestId,resolve);send({requestId,operation,...fields});});},
    close:async()=>{send({type:'host_close',sessionId});const [code]=await once(child,'close');assert.equal(code,0,error);}};
}
function changeResponse({kind,payload}){
  if(kind==='prd_analyze')return {status:'analyzed',summary:'Add example',openQuestions:[]};
  if(kind==='prd_generate'){
    const all=revised(),full=payload.phase==='change_tasks';
    return {status:full?'draft':'documents',summary:'Add example',features:[{directory:'1.guide',
      documents:all.filter(doc=>full||doc.path==='requirements.md'||payload.phase==='change_design'&&doc.path==='design.md'),
      ...(full?{testCasesReason:'no_observable_behavior'}:{})}],removed:[]};
  }
  assert.equal(kind,'prd_self_check');return {draftDigest:payload.draft.draftDigest,features:payload.draft.features.map(f=>({directory:f.directory,
    checks:payload.draft.mechanicalSelfCheck.pending.map(id=>({id,status:'passed',evidence:['Synthetic fixture exact original task and code inspection']}))}))};
}
test('actual change CLI resumes unsaved phase across processes and stops at human review', {timeout:25000},async t=>{
  const dir=fixture(t);let calls=0;const respond=message=>{calls++;return changeResponse(message);};
  let c=await client(t,dir,respond);let result=await c.request('start',{text:'Add example'});assert.equal(result.result.stage,'change_requirements');
  result=await c.request('advance',{text:'Requirements'});assert.equal(result.result.stage,'change_design');
  const {runId}= (await c.request('status')).result;await c.close();
  c=await client(t,dir,respond,{session:runId});assert.equal((await c.request('status')).result.stage,'change_design');
  for(const text of ['Design','Tasks','Check']){result=await c.request('advance',{text});assert.ok(result.result,JSON.stringify(result));}
  assert.equal(result.result.stage,'change_confirmation');const proposalDigest=result.result.proposal.proposalDigest;
  assert.equal(result.result.acceptancePreview.proposalDigest,proposalDigest);
  assert.equal(result.result.acceptancePreview.sourceKind,'proposed_documents');
  assert.equal(result.result.acceptancePreview.taskGrammar,1,'unpublished existing change retains legacy grammar');
  assert.equal(result.result.acceptancePreview.approvalAuthorized,false);
  assert.equal(result.result.acceptancePreview.executionAuthorized,false);
  const checkpointPath=path.join(dir,'.reviews/prd-sessions',runId,'state.json'),checkpoint=fs.readFileSync(checkpointPath);
  const sourcePath=path.join(dir,'1.guide/requirements.md'),originalSource=fs.readFileSync(sourcePath);
  fs.appendFileSync(sourcePath,'\nExternal edit\n');
  const stale=await c.request('status');assert.equal(stale.result.acceptancePreview.status,'stale');
  assert.equal(stale.result.acceptancePreview.proposalDigest,proposalDigest);
  assert.deepEqual(fs.readFileSync(checkpointPath),checkpoint,'preview status does not rewrite the session');
  fs.writeFileSync(sourcePath,originalSource);
  assert.equal((await c.request('save_draft')).error.code,'host_request_failed');
  assert.ok((await c.request('decision',{proposalDigest,approved:true,allowUserCaseChanges:false})).result);
  result=await c.request('save_draft');assert.equal(result.result.status,'awaiting_review');assert.equal(result.result.counts.preservedCompletedTasks,1);
  assert.equal(calls,5);assert.match(fs.readFileSync(path.join(dir,'1.guide/tasks.md'),'utf8'),/- \[x\] T-001: Existing guide/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'.cm-specs-status'))).specFiles.length,3);await c.close();
  const rows=fs.readFileSync(path.join(dir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const progress=rows.filter(row=>row.event==='progress');assert.ok(progress.length>0);
  // dogfood 2026-12-01（问题 21）：awaiting_review 行用规格状态的发布时间，审批写入才能按同一秒找到它记下等待时长。
  const published=JSON.parse(fs.readFileSync(path.join(dir,'.cm-specs-status'))).at;
  const publishedRows=rows.filter(row=>row.event==='spec_lifecycle'&&row.phase==='awaiting_review');
  assert.equal(publishedRows.length,1);assert.equal(publishedRows[0].at,`${published.slice(0,19)}+00:00`);
  for(const row of progress.filter(row=>row.phase==='start'))assert.equal(progress.filter(other=>other.phase==='complete'
    &&other.operation_id===row.operation_id&&other.segment===row.segment).length,1);
  c=await client(t,dir,()=>assert.fail('completed recovery must not call host'),{session:runId});
  assert.equal((await c.request('status')).result.stage,'awaiting_review');await c.close();
});
test('approved change retains revision history for the next real cm-prd change',t=>{
  const dir=fixture(t),reviews=path.join(dir,'.reviews');fs.mkdirSync(reviews);
  const evidence=path.join(reviews,'prd-guide-split-r1.md'),receipt=path.join(reviews,'prd-guide-split-disposition.json');
  fs.writeFileSync(evidence,'---\nat: 2026-09-08T00:00:00Z\nreviewer: codex-subagent\nindependent: true\nscope:\n  - 1.guide/tasks.md\n---\nSynthetic original review');
  recordPrdReview({stage:'split',feature:'guide',evidence,receipt,disposition:'no_findings',finding_count:0,unresolved_count:0,
    artifact:docs().map(doc=>path.join(dir,'1.guide',doc.path))});
  const selected=['1.guide'],config=loadConfig({projectRoot:dir});
  const before=inspectPrdChangeSnapshot(dir);
  const proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'Add example',removed:[],features:[
    {directory:'1.guide',documents:revised(),testCasesReason:'no_observable_behavior'}]},selected,config);
  const proposalDigest=proposal.proposalDigest;
  const saved=applyPrdChange({specs:dir,before,proposal,selected});
  assert.equal(saved.status,'awaiting_review');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'.cm-specs-status'))).revisionDigest,proposalDigest);
  const approval=spawnSync(process.execPath,[path.join(root,'scripts/cm-ai-admission.mjs'),'--specs-dir',dir,
    '--code-project',dir,'--approve','--approval-response','开始'],{encoding:'utf8'});
  assert.equal(approval.status,0,approval.stdout+approval.stderr);
  assert.doesNotThrow(()=>assertPrdReviewsSettled(dir,['1.guide'],{requireSplit:true}));
  const nextDocs=revised().map(doc=>({path:doc.path,content:doc.content.replace('| 2026-09-08 | v2 | change |',
      '| 2026-09-08 | v2 | change |\n| 2026-09-08 | v3 | another change |')+
      (doc.path==='tasks.md'?'\n- [ ] T-004: [NEW] More examples\n  - 范围: `README.md`\n':'\nMore detail\n')}));
  const nextBefore=inspectPrdChangeSnapshot(dir);
  const nextProposal=inspectPrdChangeProposal(nextBefore,{status:'draft',summary:'Another guide change',removed:[],features:[
    {directory:'1.guide',documents:nextDocs,testCasesReason:'no_observable_behavior'}]},selected,config);
  const secondSaved=applyPrdChange({specs:dir,before:nextBefore,proposal:nextProposal,selected});
  assert.equal(secondSaved.status,'awaiting_review');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'.cm-specs-status'))).revisionDigest,nextProposal.proposalDigest);
});
// 回归（2026-12-08 本机手改补丁）：cm-prd 自己写的修改存档会带上所有规格全文，项目一大就超过 1 MiB；
// 旧版用普通源文件的 1 MiB 上限读回自己的存档，重试或下一次变更都报 init_draft_target_invalid 卡死。
test('change archive larger than 1 MiB is read back on retry instead of blocking the change',t=>{
  const dir=fixture(t);
  for(const name of ['2.alpha','3.beta']){const bulk=path.join(dir,name);fs.mkdirSync(bulk);
    for(const doc of docs())fs.writeFileSync(path.join(bulk,doc.path),doc.path==='requirements.md'
      ?doc.content+'\n'+'Bulk requirement detail line.\n'.repeat(26000):doc.content,{mode:0o600});}
  const selected=['1.guide'],config=loadConfig({projectRoot:dir}),before=inspectPrdChangeSnapshot(dir);
  const proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'Add example',removed:[],features:[
    {directory:'1.guide',documents:revised(),testCasesReason:'no_observable_behavior'}]},selected,config);
  assert.equal(applyPrdChange({specs:dir,before,proposal,selected}).status,'awaiting_review');
  const archive=path.join(dir,'.reviews',`prd-change-${proposal.proposalDigest}.json`);
  assert.ok(fs.statSync(archive).size>1024*1024,`archive is ${fs.statSync(archive).size} bytes`);
  assert.equal(applyPrdChange({specs:dir,before,proposal,selected}).status,'awaiting_review');
});
test('workflow records read up to the 16 MiB write cap; ordinary sources keep the 1 MiB cap',t=>{
  const dir=fixture(t),big='x'.repeat(2*1024*1024);
  fs.writeFileSync(path.join(dir,'.cm-specs-status'),big,{mode:0o600});fs.writeFileSync(path.join(dir,'docs/big.md'),big);
  assert.equal(readCmWorkflowRecord(dir,'.cm-specs-status').length,big.length);
  assert.throws(()=>readCmInitSource(dir,'.cm-specs-status'),/init_draft_target_invalid/);
  assert.throws(()=>readCmInitSource(dir,'docs/big.md'),/init_draft_target_invalid/);
  fs.writeFileSync(path.join(dir,'.cm-specs-status'),'x'.repeat(CM_WORKFLOW_RECORD_LIMIT+1),{mode:0o600});
  assert.throws(()=>readCmWorkflowRecord(dir,'.cm-specs-status'),/init_draft_target_invalid/);
});
test('unknown host generation resumes only its exact original receipt, no repeat call', {timeout:25000},async t=>{
  const dir=fixture(t);let original;
  let c=await client(t,dir,message=>{
    if(message.kind==='prd_generate'){original=message;setImmediate(()=>c.child.kill('SIGKILL'));return undefined;}
    return changeResponse(message);
  });await c.request('start',{text:'Add example'});const runId=(await c.request('status')).result.runId;
  const crashed=await c.request('advance',{text:'Requirements'});assert.equal(crashed.closed,null);
  c=await client(t,dir,()=>assert.fail('unknown call may not be dispatched again'),{session:runId});
  assert.equal((await c.request('advance',{text:'Try again'})).result.reason,'prd_operation_recovery_required');
  assert.equal((await c.request('resume',{resolution:null})).result.reason,'prd_host_result_unknown');
  const recovery=original.payload.recovery;
  const result=await c.request('resume',{resolution:{callId:recovery.callId,requestDigest:recovery.requestDigest,
    result:changeResponse(original),evidence:'Synthetic original host saved output, not a new generation'}});
  assert.equal(result.result.stage,'change_design');await c.close();
});
test('controlled inventory revision retains old review and archives removed feature/assets',t=>{
  const dir=fixture(t);fs.mkdirSync(path.join(dir,'2.obsolete'));for(const doc of docs())
    fs.writeFileSync(path.join(dir,'2.obsolete',doc.path),doc.content.replace('[x]','[ ]'),{mode:0o600});
  fs.writeFileSync(path.join(dir,'2.obsolete','asset.txt'),'original retained asset');fs.mkdirSync(path.join(dir,'.reviews'));
  const evidence=path.join(dir,'.reviews/prd-guide-split-r1.md'),receipt=path.join(dir,'.reviews/prd-guide-split-disposition.json');
  fs.writeFileSync(evidence,'---\nat: 2026-09-08T00:00:00Z\nreviewer: codex-subagent\nindependent: true\nscope:\n  - 1.guide/tasks.md\n---\nSynthetic original review',{mode:0o600});
  recordPrdReview({stage:'split',feature:'guide',evidence,receipt,disposition:'no_findings',finding_count:0,unresolved_count:0,
    artifact:docs().map(doc=>path.join(dir,'1.guide',doc.path))});
  // The approval covers 1.guide's tasks, so they may stay without scope in the change.
  fs.writeFileSync(path.join(dir,'.cm-specs-status'),JSON.stringify({status:'approved',taskGrammar:2,features:['1.guide','2.obsolete'],
    specFiles:[{path:'1.guide/tasks.md',sha256:semanticDigest(path.join(dir,'1.guide/tasks.md'))}]}),{mode:0o600});
  const originalReview=fs.readFileSync(evidence),before=inspectPrdChangeSnapshot(dir),raw={status:'draft',summary:'Explicit inventory revision',removed:['2.obsolete'],features:[
    {directory:'1.guide',documents:revised(),testCasesReason:'no_observable_behavior'},
    {directory:'3.examples',documents:docs().map(doc=>({...doc,content:doc.content.replace('[x]','[ ]')})),testCasesReason:'no_observable_behavior'}]};
  const selected=['1.guide','2.obsolete'],proposal=inspectPrdChangeProposal(before,raw,selected,loadConfig({projectRoot:dir}));
  const result=applyPrdChange({specs:dir,before,proposal,selected});assert.deepEqual(result.features,['1.guide','3.examples']);
  // Later re-checks of these files keep the scope rule; approved tasks stay exempt.
  const record=name=>JSON.parse(fs.readFileSync(path.join(dir,`.reviews/prd-${name}-task-scope.json`),'utf8'));
  assert.deepEqual(record('guide').exempt,parseFeatureTaskText(before.files['1.guide/tasks.md']).tasks.map(task=>task.id).sort());
  assert.deepEqual(record('examples').exempt,[]);
  assert.ok(fs.readFileSync(evidence).equals(originalReview));assert.equal(fs.existsSync(path.join(dir,'2.obsolete')),false);
  assert.equal(fs.readFileSync(path.join(dir,`.reviews/prd-change-${proposal.proposalDigest}-removed/2.obsolete/asset.txt`),'utf8'),'original retained asset');
  assert.equal(applyPrdChange({specs:dir,before,proposal,selected}).status,'awaiting_review');
  fs.writeFileSync(path.join(dir,'1.guide/design.md'),'User third version');
  assert.throws(()=>applyPrdChange({specs:dir,before,proposal,selected}),/conflict/);
  assert.equal(fs.readFileSync(path.join(dir,'1.guide/design.md'),'utf8'),'User third version');
});
// A session's snapshot keeps its own version: one taken before scope records were
// bound still matches; a version-2 snapshot notices a changed record.
test('change snapshot binds scope records only from version 2; earlier snapshots still resume',t=>{
  const dir=fixture(t),config=loadConfig({projectRoot:dir}),selected=['1.guide'];
  fs.mkdirSync(path.join(dir,'.reviews'));const record=path.join(dir,'.reviews/prd-guide-task-scope.json');
  fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:[]})+'\n',{mode:0o600});
  const current=inspectPrdChangeSnapshot(dir);assert.equal(current.snapshotVersion,2);assert.ok(current.scopeRecords['1.guide']);
  const {snapshotVersion,scopeRecords,...legacy}=current;
  const raw={status:'draft',summary:'Change',removed:[],features:[{directory:'1.guide',documents:revised(),testCasesReason:'no_observable_behavior'}]};
  const fresh=inspectPrdChangeProposal(current,raw,selected,config);
  fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:['T-001']})+'\n',{mode:0o600});
  assert.throws(()=>applyPrdChange({specs:dir,before:current,proposal:fresh,selected}),/prd_change_inputs_changed/);
  // Unversioned with scopeRecords (bound only when a record existed): unchanged resumes, drift is refused.
  const unversioned={...legacy,scopeRecords:{'1.guide':JSON.stringify({version:1,enforced:true,exempt:['T-001']})+'\n'}};
  const middle=inspectPrdChangeProposal(unversioned,raw,selected,config);
  fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:[]})+'\n',{mode:0o600});
  assert.throws(()=>applyPrdChange({specs:dir,before:unversioned,proposal:middle,selected}),/prd_change_inputs_changed/);
  fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:['T-001']})+'\n',{mode:0o600});
  // Neither field: the oldest shape binds no record.
  const old=inspectPrdChangeProposal(legacy,raw,selected,config);
  assert.equal(applyPrdChange({specs:dir,before:legacy,proposal:old,selected}).status,'awaiting_review');
});
test('an unversioned snapshot with scopeRecords resumes while its records are unchanged',t=>{
  const dir=fixture(t),config=loadConfig({projectRoot:dir}),selected=['1.guide'];
  fs.mkdirSync(path.join(dir,'.reviews'));
  fs.writeFileSync(path.join(dir,'.reviews/prd-guide-task-scope.json'),JSON.stringify({version:1,enforced:true,exempt:[]})+'\n',{mode:0o600});
  const {snapshotVersion,...unversioned}=inspectPrdChangeSnapshot(dir);
  const raw={status:'draft',summary:'Change',removed:[],features:[{directory:'1.guide',documents:revised(),testCasesReason:'no_observable_behavior'}]};
  const proposal=inspectPrdChangeProposal(unversioned,raw,selected,config);
  assert.equal(applyPrdChange({specs:dir,before:unversioned,proposal,selected}).status,'awaiting_review');
});
test('change cannot invent completion or erase completed lines; user case changes are surfaced',t=>{
  const dir=fixture(t),before=inspectPrdChangeSnapshot(dir),config=loadConfig({projectRoot:dir});
  const raw={status:'draft',summary:'Change',removed:[],features:[{directory:'1.guide',documents:revised(),testCasesReason:'no_observable_behavior'}]};
  for(const mode of ['erase','invent']){const bad=structuredClone(raw);const task=bad.features[0].documents.find(doc=>doc.path==='tasks.md');
    task.content=mode==='erase'?task.content.replace('[x]','[ ]'):task.content.replace('- [ ] T-002: Draft appendix\n  - 范围: `README.md`','- [x] T-002: Draft appendix [CHANGED]');
    assert.throws(()=>inspectPrdChangeProposal(before,bad,['1.guide'],config),/prd_completed_task/);}
  const synthetic={...before,files:{...before.files,'1.guide/test-cases.json':JSON.stringify({cases:[{id:'TC-001',origin:'user',expected:'Original user intent'}]})}};
  const proposal=inspectPrdChangeProposal(synthetic,raw,['1.guide'],config);assert.equal(proposal.changedUserCases.length,1);
});
// Same declaration grammar as admission/N5: a completed task without a colon is still guarded.
test('change guards completed tasks written without a colon or with a full-width colon',t=>{
  const dir=fixture(t),config=loadConfig({projectRoot:dir});
  // Approved under the shared grammar (taskGrammar 2), where both spellings are declarations.
  fs.writeFileSync(path.join(dir,'.cm-specs-status'),JSON.stringify({status:'approved',taskGrammar:2}),{mode:0o600});
  for(const spelling of ['- [x] T-001 Existing guide','- [x] T-001：Existing guide']){
    fs.writeFileSync(path.join(dir,'1.guide/tasks.md'),docs()[2].content.replace('- [x] T-001: Existing guide',spelling),{mode:0o600});
    const before=inspectPrdChangeSnapshot(dir),task=revised().find(doc=>doc.path==='tasks.md');
    const erased={status:'draft',summary:'Change',removed:[],features:[{directory:'1.guide',
      documents:revised().map(doc=>doc.path==='tasks.md'?{...doc,content:task.content.replace('- [x] T-001: Existing guide',spelling.replace('[x]','[ ]'))}:doc),
      testCasesReason:'no_observable_behavior'}]};
    assert.throws(()=>inspectPrdChangeProposal(before,erased,['1.guide'],config),/prd_completed_task_changed/,spelling);
  }
});
// The approved original is read with its approval's grammar: under a legacy
// approval an unfenced full-width example is prose, not the completed task.
test('change guard reads the approved original with the legacy grammar',t=>{
  const dir=fixture(t),config=loadConfig({projectRoot:dir}),example='- [ ] T-001：旧写法示例';
  // The example sits after T-001's own sub-item, so it never splits a task from its scope.
  const owned='- [x] T-001: Existing guide\n  - 范围: `README.md`\n';
  fs.writeFileSync(path.join(dir,'1.guide/tasks.md'),docs()[2].content.replace(owned,`${owned}${example}\n`),{mode:0o600});
  const before=inspectPrdChangeSnapshot(dir),task=revised().find(doc=>doc.path==='tasks.md');
  const fenced={status:'draft',summary:'Fence the old example',removed:[],features:[{directory:'1.guide',
    documents:revised().map(doc=>doc.path==='tasks.md'?{...doc,content:task.content.replace(owned,
      `${owned}\`\`\`md\n${example}\n\`\`\`\n`)}:doc),testCasesReason:'no_observable_behavior'}]};
  const proposal=inspectPrdChangeProposal(before,fenced,['1.guide'],config);
  assert.equal(proposal.proposalDigest.length,64);
});
// Fifth review: two cm-prd --change runs before re-approval keep the grammar the
// last approval bound, carried through the awaiting_review status of the first.
function sharedGrammarFixture(t){
  const dir=fixture(t),tasks=path.join(dir,'1.guide/tasks.md');
  fs.writeFileSync(tasks,fs.readFileSync(tasks,'utf8').replace('- [ ] T-002: Draft appendix\n  - 范围: `README.md`','- [ ] T-002：Draft appendix'),{mode:0o600});
  // A real approval lists the approved bytes; its tasks may stay without scope in a change.
  fs.writeFileSync(path.join(dir,'.cm-specs-status'),JSON.stringify({status:'approved',taskGrammar:2,features:['1.guide'],
    specFiles:[{path:'1.guide/tasks.md',sha256:semanticDigest(tasks)}]}),{mode:0o600});
  return dir;
}
const fullWidth=docs=>docs.map(doc=>doc.path==='tasks.md'?{...doc,content:doc.content.replace('- [ ] T-002: Draft appendix\n  - 范围: `README.md`','- [ ] T-002：Draft appendix')}:doc);
const status=dir=>JSON.parse(fs.readFileSync(path.join(dir,'.cm-specs-status'),'utf8'));
test('a second change of the same feature before re-approval keeps the approved grammar',t=>{
  const dir=sharedGrammarFixture(t),config=loadConfig({projectRoot:dir}),selected=['1.guide'];
  const first=fullWidth(revised());
  let before=inspectPrdChangeSnapshot(dir);
  let proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'First',removed:[],features:[{directory:'1.guide',
    documents:first,testCasesReason:'no_observable_behavior'}]},selected,config);
  applyPrdChange({specs:dir,before,proposal,selected});
  assert.equal(status(dir).status,'awaiting_review');assert.equal(status(dir).taskGrammar,2);
  const second=first.map(doc=>({...doc,content:doc.content+'\n| 2026-09-08 | v3 | again |\n'
    +(doc.path==='tasks.md'?'- [ ] T-004: [NEW] Another example\n  - 范围: `README.md`\n':'Again\n')}));
  before=inspectPrdChangeSnapshot(dir);
  proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'Second',removed:[],features:[{directory:'1.guide',
    documents:second,testCasesReason:'no_observable_behavior'}]},selected,config);
  applyPrdChange({specs:dir,before,proposal,selected});
  assert.equal(status(dir).taskGrammar,2);
});
test('a second change of another feature before re-approval still carries the approved grammar',t=>{
  const dir=sharedGrammarFixture(t),config=loadConfig({projectRoot:dir});
  let before=inspectPrdChangeSnapshot(dir);
  let proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'First',removed:[],features:[{directory:'1.guide',
    documents:fullWidth(revised()),testCasesReason:'no_observable_behavior'}]},['1.guide'],config);
  applyPrdChange({specs:dir,before,proposal,selected:['1.guide']});
  before=inspectPrdChangeSnapshot(dir);
  proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'Second',removed:[],features:[{directory:'2.extra',
    documents:docs().map(doc=>({...doc,content:doc.content.replace('[x]','[ ]')})),testCasesReason:'no_observable_behavior'}]},[],config);
  applyPrdChange({specs:dir,before,proposal,selected:[]});
  assert.equal(status(dir).status,'awaiting_review');assert.equal(status(dir).taskGrammar,2);
});
test('an unapproved legacy status never switches the change guard to the shared grammar',t=>{
  const dir=fixture(t),config=loadConfig({projectRoot:dir}),tasks=path.join(dir,'1.guide/tasks.md');
  fs.writeFileSync(tasks,fs.readFileSync(tasks,'utf8').replace('- [ ] T-002: Draft appendix\n  - 范围: `README.md`','- [ ] T-002：Draft appendix'),{mode:0o600});
  fs.writeFileSync(path.join(dir,'.cm-specs-status'),JSON.stringify({status:'awaiting_review'}),{mode:0o600});
  const before=inspectPrdChangeSnapshot(dir);
  // Under the old grammar the full-width line is prose, so rewriting it as a
  // task in the proposal is a new task and needs its [NEW] mark.
  assert.throws(()=>inspectPrdChangeProposal(before,{status:'draft',summary:'Change',removed:[],features:[{directory:'1.guide',
    documents:revised(),testCasesReason:'no_observable_behavior'}]},['1.guide'],config),/prd_change_new_task_invalid/);
});
test('generate_cases false retains unchanged existing generated cases, forbids new generation',t=>{
  const dir=fixture(t),before=inspectPrdChangeSnapshot(dir),config=loadConfig({projectRoot:dir});
  const contract={schemaVersion:'1.0',feature:'guide',cases:[{id:'TC-001',origin:'generated',kind:'logic',blocking:true,
    acIds:['AC-001'],taskIds:['T-002'],title:'Existing case',preconditions:[],steps:['Read guide'],expected:['Guide available'],cleanup:[]}]};
  const content=JSON.stringify(contract),source={...before,files:{...before.files,'1.guide/test-cases.json':content}};
  const raw={status:'draft',summary:'Keep original cases',removed:[],features:[{directory:'1.guide',testCasesReason:null,
    documents:[...revised(),{path:'test-cases.json',content}]}]};
  const disabled={...config,policies:{...config.policies,generate_cases:false}};
  assert.equal(inspectPrdChangeProposal(source,raw,['1.guide'],disabled).changedUserCases.length,0);
  const modified=structuredClone(raw);contract.cases[0].expected=['New generated expectation'];
  modified.features[0].documents.at(-1).content=JSON.stringify(contract);
  assert.throws(()=>inspectPrdChangeProposal(source,modified,['1.guide'],disabled),/prd_generated_cases_disabled/);
  const noCases={...raw,features:[{directory:'1.guide',documents:revised(),testCasesReason:'generation_disabled'}]};
  assert.equal(inspectPrdChangeProposal(before,noCases,['1.guide'],disabled).features[0].testCasesReason,'generation_disabled');
});
for(const recoveryMode of ['process-loss','mode-mismatch','publication-conflict'])test(`new draft/original review recovery: ${recoveryMode}`, {timeout:25000},async t=>{
  const dir=fixture(t);let original,calls=0;
  const reviewResult=payload=>({reviewer:'codex-subagent',contextId:recoveryMode==='publication-conflict'?'/root/synthetic_independent':'synthetic-independent',independent:true,at:'2026-09-08T00:00:00.000Z',
    result:{verdict:'approved',packageDigest:payload.package.packageDigest,examinedPaths:payload.examinedPaths,findings:[],summary:'Synthetic no findings'}});
  const respond=message=>{
    calls++;const {kind,payload}=message;
    if(kind==='prd_analyze')return aiDraftAnalyzed({status:'analyzed',summary:'New documentation',sourcePaths:['docs/input.md'],openQuestions:[]});
    if(kind==='prd_generate')return {status:'draft',summary:'New guide',features:[{name:'new-guide',documents:withAiDraftSections(docs()).map(doc=>({
      ...doc,content:doc.content.replace('[x]','[ ]')})),testCasesReason:'no_observable_behavior'}]};
    if(kind==='prd_self_check')return {draftDigest:payload.draft.draftDigest,features:payload.draft.features.map(f=>({directory:f.directory,
      checks:payload.draft.mechanicalSelfCheck.pending.map(id=>({id,status:'passed',evidence:['Synthetic original context check']}))}))};
    assert.equal(kind,'prd_review');original=message;
    if(recoveryMode==='publication-conflict'){
      fs.mkdirSync(path.join(dir,'.reviews/prd-new-guide-split-r1.md'));return reviewResult(payload);
    }
    setImmediate(()=>c.child.kill('SIGKILL'));return undefined;
  };
  let c=await client(t,dir,respond,{change:false,review:true});
  await c.request('start',{text:'New guide'});await c.request('advance',{text:'Draft'});
  const prior=(await c.request('status')).result,runId=prior.runId;await c.close();
  c=await client(t,dir,respond,{session:runId,change:false,review:true});
  const restored=(await c.request('status')).result;assert.deepEqual(restored.draft,prior.draft);assert.equal(restored.selfCheckRound,1);
  await c.request('advance',{text:'Check'});await c.request('save_draft');
  assert.ok((await c.request('prepare_revision',{reason:'Cannot bypass original split'})).error);
  const initial=await c.request('final_review',{stage:'split',feature:'2.new-guide',mode:'independent'});
  if(recoveryMode==='publication-conflict'){
    assert.equal(initial.result.reviewState.status,'review_unknown');
    const pending=(await c.request('status')).result.recovery;
    assert.equal(pending.calls[0].status,'recorded');await c.close();
    fs.rmdirSync(path.join(dir,'.reviews/prd-new-guide-split-r1.md'));
  }
  c=await client(t,dir,()=>assert.fail('original review must not be dispatched again'),{session:runId,change:false,review:true});
  const {payload}=original,recovery=payload.recovery;
  const result=reviewResult(payload);
  if(recoveryMode==='mode-mismatch')Object.assign(result,{reviewer:'self-degraded',contextId:'synthetic-author',independent:false,degradedReason:'Synthetic original host selected an unapproved mode'});
  let reply=await c.request('resume',{resolution:recoveryMode==='publication-conflict'?null:{callId:recovery.callId,requestDigest:recovery.requestDigest,result,
    evidence:'Synthetic retained original reviewer output'}});
  if(recoveryMode==='mode-mismatch'){
    assert.ok(reply.error);assert.equal(fs.existsSync(path.join(dir,'.reviews/prd-new-guide-split-r1.md')),false);
    assert.equal((await c.request('status')).result.recovery.calls[0].status,'recorded');await c.close();return;
  }
  assert.equal(reply.result.reviewState.status,'review_recorded',JSON.stringify(reply));
  const evidence=fs.readFileSync(path.join(dir,'.reviews/prd-new-guide-split-r1.md'));
  assert.ok(evidence.toString().includes(JSON.stringify(result)), 'Recovery preserves the original response unchanged');
  const findings=(await c.request('review_findings',{stage:'split',feature:'2.new-guide'})).result;
  reply=await c.request('review_disposition',{stage:'split',feature:'2.new-guide',packageDigest:findings.packageDigest,decisions:[],artifacts:findings.reviewedArtifacts});
  assert.equal(reply.result.status,'disposition_recorded');
  reply=await c.request('prepare_revision',{reason:'Explicit requirements revision and inventory changes for human confirmation'});
  assert.equal(reply.result.mode,'change');assert.equal(reply.result.stage,'ready');assert.deepEqual(reply.result.selected,['2.new-guide']);
  assert.ok(fs.readFileSync(path.join(dir,'.reviews/prd-new-guide-split-r1.md')).equals(evidence));
  assert.equal(fs.existsSync(path.join(dir,'.reviews/prd-new-guide-split-r2.md')),false);assert.equal(calls,4);await c.close();
});
// A feature whose four documents exceed 64 KiB could not take even a format-only
// change: every change_tasks reply had to resend requirements/design (wue 8.todo-inbox, ~94 KB).
// Omitted documents of an existing feature mean byte-identical and are restored; the limit counts what is sent.
test('change_tasks may omit unchanged documents of an existing feature; the 64 KiB limit counts only sent ones',t=>{
  const dir=fixture(t),config=loadConfig({projectRoot:dir}),pad='\n'+'x'.repeat(40*1024)+'\n';
  const big=docs().map(doc=>doc.path==='tasks.md'?doc:{...doc,content:doc.content+pad});
  for(const doc of big)fs.writeFileSync(path.join(dir,'1.guide',doc.path),doc.content,{mode:0o600});
  const contract={schemaVersion:'1.0',feature:'guide',cases:[{id:'TC-001',origin:'generated',kind:'logic',blocking:true,
    acIds:['AC-001'],taskIds:['T-002'],title:'Existing case',preconditions:[],steps:['Read guide'],expected:['Guide available'],cleanup:[]}]};
  fs.writeFileSync(path.join(dir,'1.guide/test-cases.json'),JSON.stringify(contract),{mode:0o600});
  const before=inspectPrdChangeSnapshot(dir);
  const tasks=big[2].content.replace('| 2026-09-08 | v1 | original |','| 2026-09-08 | v1 | original |\n| 2026-09-08 | v2 | format |');
  const full={status:'draft',summary:'Format',removed:[],features:[{directory:'1.guide',testCasesReason:null,
    documents:[...big.slice(0,2),{path:'tasks.md',content:tasks},{path:'test-cases.json',content:JSON.stringify(contract)}]}]};
  assert.throws(()=>inspectPrdChangeProposal(before,full,['1.guide'],config),/limit_exceeded/);
  const sent={...full,features:[{...full.features[0],documents:[{path:'tasks.md',content:tasks}]}]};
  const proposal=inspectPrdChangeProposal(before,sent,['1.guide'],config);
  assert.equal(proposal.files['1.guide/requirements.md'],big[0].content);
  assert.equal(proposal.files['1.guide/design.md'],big[1].content);
  assert.equal(proposal.files['1.guide/tasks.md'],tasks);
  assert.equal(proposal.files['1.guide/test-cases.json'],JSON.stringify(contract));
  // Same proposal whichever unchanged documents the reply carried.
  const partial={...full,features:[{...full.features[0],documents:[big[0],{path:'tasks.md',content:tasks}]}]};
  assert.equal(inspectPrdChangeProposal(before,partial,['1.guide'],config).proposalDigest,proposal.proposalDigest);
  // Requirements/design are restored from the accepted parts, not the disk original, when an earlier phase changed them.
  const accepted={features:[{directory:'1.guide',documents:[{path:'requirements.md',content:big[0].content.replace('| 2026-09-08 | v1 | original |','| 2026-09-08 | v1 | original |\n| 2026-09-08 | v2 | format |')},big[1]]}],removed:[]};
  assert.equal(inspectPrdChangeProposal(before,sent,['1.guide'],config,{parts:accepted}).files['1.guide/requirements.md'],accepted.features[0].documents[0].content);
  // A non-null testCasesReason still removes the contract: omission never resurrects it.
  const dropped={...full,features:[{directory:'1.guide',testCasesReason:'no_observable_behavior',documents:[{path:'tasks.md',content:tasks}]}]};
  assert.equal(inspectPrdChangeProposal(before,dropped,['1.guide'],config).files['1.guide/test-cases.json'],undefined);
  // The reply as sent is still bounded at 64 KiB, and a new feature is never filled in.
  const oversent={...sent,features:[{...sent.features[0],documents:[{path:'tasks.md',content:tasks+'\n'+'y'.repeat(70*1024)}]}]};
  assert.throws(()=>inspectPrdChangeProposal(before,oversent,['1.guide'],config),/limit_exceeded/);
  const fresh={status:'draft',summary:'New',removed:[],features:[...sent.features,{directory:'2.extra',testCasesReason:'no_observable_behavior',
    documents:[{path:'tasks.md',content:'## 任务版本'+'\n| 日期 | 版本 | 说明 |\n| --- | --- | --- |\n| 2026-09-08 | v1 | new |\n- [ ] T-001: [NEW] Extra\n'}]}]};
  assert.throws(()=>inspectPrdChangeProposal(before,fresh,['1.guide'],config),/prd_draft_triad_missing|prd_change/);
});

// dogfood 2026-12-01：需求阶段漏写版本行时宿主照收，到任务阶段才报 prd_change_version_history_missing，前两阶段已无法回退，只能取消会话重来。
test('change requirements and design phases reject a changed document without a new version row on the spot', {timeout:25000},async t=>{
  const dir=fixture(t);let omit=null;
  const respond=message=>{const value=changeResponse(message);
    const target=omit==='change_requirements'?'requirements.md':'design.md';
    if(message.kind==='prd_generate'&&omit===message.payload.phase)for(const doc of value.features[0].documents)
      if(doc.path===target)doc.content=doc.content.replace('\n| 2026-09-08 | v2 | change |','');
    return value;};
  const c=await client(t,dir,respond);
  assert.equal((await c.request('start',{text:'Add example'})).result.stage,'change_requirements');
  // 拒收后按现有 V1 恢复：丢弃被拒的那份答复（discard），同一阶段重新索要，不必取消会话。
  const rejectedThenRetried=async(text,next)=>{const before=c.stderr().length;
    assert.equal((await c.request('advance',{text})).error?.code,'host_request_failed');
    assert.match(c.stderr().slice(before),/prd_change_version_history_missing/);
    const blocked=(await c.request('status')).result;
    assert.equal(blocked.stage,`change_${text.toLowerCase()}`,'rejected phase does not advance');
    const call=blocked.recovery?.calls?.at(-1)??(await c.request('advance',{text})).result.recovery.calls.at(-1);omit=null;
    const again=await c.request('resume',{resolution:{callId:call.callId,requestDigest:call.requestDigest,discard:true,evidence:'reply lacked version row'}});
    assert.equal(again.result?.stage,next,JSON.stringify(again).slice(0,400)+c.stderr().slice(-400));};
  omit='change_requirements';await rejectedThenRetried('Requirements','change_design');
  omit='change_design';await rejectedThenRetried('Design','change_tasks');
  await c.close();
});
// 审查 r1：代码围栏里的示例行、重复已有行都不算新增版本行。
test('version history ignores fenced example rows and duplicated old rows',async()=>{
  const {inspectPrdChangeVersionHistory}=await import('../runtime/js/cm-prd/change.mjs');
  const old='## 需求版本\n| 日期 | 版本 | 说明 |\n| 2026-09-08 | v1 | original |\n\nBody\n';
  const before={files:{'1.guide/requirements.md':old}};
  const check=content=>()=>inspectPrdChangeVersionHistory(before,[{directory:'1.guide',documents:[{path:'requirements.md',content}]}]);
  assert.throws(check(`${old}Changed\n\`\`\`\n| 示例 | v2 | 非版本表 |\n\`\`\`\n`),/prd_change_version_history_missing/);
  assert.throws(check(`${old}Changed\n| 2026-09-08 | v1 | original |\n`),/prd_change_version_history_missing/);
  assert.doesNotThrow(check(old.replace('| original |','| original |\n| 2026-12-01 | v2 | change |')+'Changed\n'));
  assert.doesNotThrow(check(old),'unchanged document needs no new row');
  // 审查 r2：四反引号里的三反引号不提前结束围栏；三反引号里的 ~~~ 也不结束它。
  assert.throws(check(`${old}Changed\n\`\`\`\`\n\`\`\`\n| 示例 | v2 | 非版本表 |\n\`\`\`\n\`\`\`\`\n`),/prd_change_version_history_missing/);
  assert.doesNotThrow(check(`${old}Changed\n\`\`\`\n~~~\n\`\`\`\n| 2026-12-01 | v2 | change |\n`));
  // 审查 r3：块内「三反引号加 ~」混合字符行不关闭围栏。
  assert.throws(check(`${old}Changed\n\`\`\`\n\`\`\`~\n| 示例 | v2 | 非版本表 |\n\`\`\`\n`),/prd_change_version_history_missing/);
});
// dogfood 2026-12-01（问题 5、19）：请求多带或少带字段时，错误输出要说清是哪个字段，不能只有 invalid_input。
test('a request with an extra or missing field names the field in the diagnostic', {timeout:25000},async t=>{
  const dir=fixture(t);const c=await client(t,dir,changeResponse);
  // stderr is a separate pipe: wait for the diagnostic line instead of racing the stdout reply.
  // Wait for the whole diagnostic line (up to its newline), so a later chunk cannot hide part of it.
  const seen=async pattern=>{const line=new RegExp(pattern.source+'[^\\n]*\\n');
    for(let i=0;i<100&&!line.test(c.stderr());i++)await new Promise(r=>setTimeout(r,20));return c.stderr();};
  const extra=await c.request('cancel',{reason:'leftover-value'});
  assert.equal(extra.error?.code,'host_request_failed');
  assert.match(await seen(/多余字段：reason/),/"code":"invalid_input"/);
  const missing=await c.request('decision',{approved:true,allowUserCaseChanges:false});
  assert.equal(missing.error?.code,'host_request_failed');assert.match(await seen(/缺少字段：proposalDigest/),/缺少字段：proposalDigest/);
  // Review r1: an unknown key may be misplaced secret text, so only its count is reported; values never appear.
  await c.request('cancel',{'sk-secret-token-AAAA':'v'});
  const text=await seen(/另有 1 个非本宿主字段/);
  assert.match(text,/另有 1 个非本宿主字段/);assert.doesNotMatch(text,/sk-secret|leftover-value/);
  await c.close();
});
