import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {preparePrdReview} from '../runtime/js/cm-prd/review-preparation.mjs';
import {publishPrdReview} from '../runtime/js/cm-prd/review-publication.mjs';
import {recordPrdHostDisposition,createPrdDispositionOwner} from '../runtime/js/cm-prd/review-disposition.mjs';
import {createPrdCorrectionOwner,inspectPrdCorrectionRecovery,resumePrdCorrection,previewPrdCorrectionProposal,assertPrdCorrectionRefused} from '../runtime/js/cm-prd/review-correction.mjs';
import {createPrdSummaryOwner,publishPrdAwaitingReview} from '../runtime/js/cm-prd/summary.mjs';
import {claimPrdReview} from './cm-prd-review-gate.mjs';
import {recordPrdTaskScopes} from '../runtime/js/cm-prd/task-scope-record.mjs';
const sha=content=>createHash('sha256').update(content).digest('hex');
const SCOPED_TASKS='- [ ] T-001: Guide\n  - 范围: `README.md`';
function fixture(t,{stage='design',finding=false,blocked=false,twoFindings=false,testCases=false,scoped=false,tasks=null,rules=null,design=null}={}){
  const specs=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-disposition-')));
  t.after(()=>fs.rmSync(specs,{recursive:true,force:true}));fs.mkdirSync(path.join(specs,'.reviews'));
  const feature='1.guide',documents=[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.'},
    {path:'design.md',content:design??'## 方案摘要\nDocumentation'}, {path:'tasks.md',content:tasks??(scoped?SCOPED_TASKS:'- [ ] T-001: Guide')}];
  if(testCases)documents.push({path:'test-cases.json',content:JSON.stringify({schemaVersion:'1.0',feature:'guide',cases:[{id:'TC-001',origin:'user',kind:'logic',blocking:true,acIds:['AC-001'],taskIds:['T-001'],title:'Check guide',preconditions:[],steps:['Read'],expected:['Explained'],cleanup:[]}]})});
  const prepared=preparePrdReview({specs,stage,feature,draft:{draftDigest:'a'.repeat(64),features:[{name:'guide',directory:feature,documents}]}});
  claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest});
  const findings=finding?[{id:'R1',severity:'P2',path:'1.guide/design.md',message:'Clarify design',evidence:'Synthetic'}]:[];
  if(twoFindings)findings.push({...findings[0],id:'R2',message:'Clarify another decision'});
  publishPrdReview({specs,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author',
    response:{reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-09-08T00:00:00.000Z',
      result:{verdict:blocked?'blocked':finding?'changes_requested':'approved',packageDigest:prepared.packageDigest,
        examinedPaths:(stage==='design'?documents.slice(0,2):documents.slice(0,3)).map(item=>`${feature}/${item.path}`).sort(),findings,summary:'Synthetic review'}}});
  const args={specs,stage,feature,packageDigest:prepared.packageDigest,decisions:[],
    artifacts:documents.map(item=>({path:`${feature}/${item.path}`,sha256:sha(item.content)})),writeEnabled:true};
  const save=()=>{fs.mkdirSync(path.join(specs,feature));for(const item of documents)fs.writeFileSync(path.join(specs,feature,item.path),item.content,{mode:0o600});
    // The draft save records that these tasks carry scopes (and the saving operation's rule).
    if(scoped||rules!==null)recordPrdTaskScopes(specs,[{directory:feature,name:'guide',documents}],{},rules===null?{}:{selfCheckRules:rules});};
  return {args,save,receipt:prepared.paths.receipt};
}
test('no-findings requires saved original artifacts and records only original receipt',t=>{
  const {args,save,receipt}=fixture(t);assert.throws(()=>recordPrdHostDisposition(args),/not_saved/);
  save();const out=recordPrdHostDisposition(args);assert.equal(out.gate.disposition,'no_findings');
  assert.equal(out.completionAuthorized,false);assert.equal(fs.existsSync(path.join(args.specs,'.cm-specs-status')),false);
  const before=fs.readFileSync(receipt);assert.equal(recordPrdHostDisposition(args).outcome,'already_recorded');
  assert.deepEqual(fs.readFileSync(receipt),before);
});
test('applied design maps exact finding and changed artifact to the original r1',t=>{
  const {args,save}=fixture(t,{finding:true});save();
  args.decisions=[{id:'R1',status:'applied',evidence:['Clarified original ambiguity'],changedPaths:['1.guide/design.md']}];
  assert.throws(()=>recordPrdHostDisposition(args),/unaccounted_change/);
  const content='## 方案摘要\nClarified documentation';fs.writeFileSync(path.join(args.specs,'1.guide/design.md'),content);
  args.artifacts.find(item=>item.path==='1.guide/design.md').sha256=sha(content);
  assert.equal(recordPrdHostDisposition(args).gate.disposition,'applied');
});
test('escalated findings remain visible for human decision; blocked and missing coverage cannot record',t=>{
  const {args,save}=fixture(t,{finding:true});save();assert.throws(()=>recordPrdHostDisposition(args),/coverage/);
  args.decisions=[{id:'R1',status:'escalated',evidence:['Requires human decision'],changedPaths:[]}];
  const result=recordPrdHostDisposition(args);assert.equal(result.unresolvedFindings.length,1);
  assert.equal(result.next,'include_unresolved_in_human_summary');
  const blocked=fixture(t,{blocked:true});blocked.save();assert.throws(()=>recordPrdHostDisposition(blocked.args),/review_blocked/);
});
test('write enable and original package identity are required',t=>{
  const {args,save,receipt}=fixture(t);save();
  assert.throws(()=>recordPrdHostDisposition({...args,writeEnabled:false}),/not_enabled/);
  assert.throws(()=>recordPrdHostDisposition({...args,packageDigest:'b'.repeat(64)}),/package_changed/);
  assert.equal(fs.existsSync(receipt),false);
});

test('split no-findings binds all artifacts; applied split waits for the original self-check',t=>{
  const clean=fixture(t,{stage:'split'});clean.save();
  assert.equal(recordPrdHostDisposition(clean.args).gate.disposition,'no_findings');
  assert.equal(JSON.parse(fs.readFileSync(clean.receipt)).artifacts.length,3);
  const {args,save,receipt}=fixture(t,{stage:'split',finding:true});save();
  const content='## 方案摘要\nCorrected design';fs.writeFileSync(path.join(args.specs,'1.guide/design.md'),content);
  args.artifacts.find(item=>item.path==='1.guide/design.md').sha256=sha(content);
  args.decisions=[{id:'R1',status:'applied',evidence:['Synthetic correction'],changedPaths:['1.guide/design.md']}];
  assert.throws(()=>recordPrdHostDisposition(args),/split_self_check_required/);
  assert.equal(fs.existsSync(receipt),false);
});

test('aggregate receipt cannot authenticate swapped per-finding dispositions',t=>{
  const {args,save,receipt}=fixture(t,{finding:true,twoFindings:true});save();
  const content='## 方案摘要\nCorrected documentation';fs.writeFileSync(path.join(args.specs,'1.guide/design.md'),content);
  args.artifacts.find(item=>item.path==='1.guide/design.md').sha256=sha(content);
  args.decisions=[{id:'R1',status:'applied',evidence:['Corrected'],changedPaths:['1.guide/design.md']},
    {id:'R2',status:'escalated',evidence:['Human decision'],changedPaths:[]}];
  assert.equal(recordPrdHostDisposition(args).unresolvedFindings[0].id,'R2');
  const before=fs.readFileSync(receipt);
  args.decisions[0].id='R2';args.decisions[1].id='R1';
  const result=recordPrdHostDisposition(args);
  assert.equal(result.status,'disposition_details_need_verification');
  assert.equal(result.unresolvedFindings,undefined);assert.equal(result.decisions,undefined);
  assert.deepEqual(fs.readFileSync(receipt),before);
});

for(const mode of ['passed','failed','drift','cancelled'])test(`split correction owner: ${mode}`,async t=>{
  const {args,save,receipt}=fixture(t,{stage:'split',finding:true});save();
  const content='## 方案摘要\nCorrected documentation';fs.writeFileSync(path.join(args.specs,'1.guide/design.md'),content);
  args.artifacts.find(item=>item.path==='1.guide/design.md').sha256=sha(content);
  args.decisions=[{id:'R1',status:'applied',evidence:['Synthetic correction'],changedPaths:['1.guide/design.md']}];
  let calls=0;const controller=new AbortController();
  const owner=createPrdDispositionOwner({checkContext:async({draft})=>{
    calls++;
    if(mode==='drift')fs.appendFileSync(path.join(args.specs,'1.guide/tasks.md'),'\nConcurrent edit');
    if(mode==='cancelled')controller.abort();
    return {draftDigest:draft.draftDigest,features:[{directory:'1.guide',checks:draft.mechanicalSelfCheck.pending
      .map(id=>({id,status:mode==='failed'?'failed':'passed',evidence:['Synthetic context check']}))}]};
  }});
  if(['drift','cancelled'].includes(mode))await assert.rejects(owner(args,controller.signal),/not_saved|cancelled/);
  else{
    const result=await owner(args,controller.signal);
    assert.equal(result.status,'disposition_recorded');
    assert.equal(result.gate.disposition,mode==='passed'?'applied':'self_check_failed');
    assert.equal(result.completionAuthorized,false);
  }
  assert.equal(calls,1);assert.equal(fs.existsSync(receipt),['passed','failed'].includes(mode));
  if(mode==='failed')assert.equal((await owner(args,controller.signal)).gate.disposition,'self_check_failed');
  assert.equal(calls,1);
  if(mode!=='drift'){
    // Reconstruct crash after durable result but before the original receipt.
    if(['passed','failed'].includes(mode))fs.unlinkSync(receipt);
    const moduleUrl=new URL('../runtime/js/cm-prd/review-disposition.mjs',import.meta.url).href;
    const fresh=spawnSync(process.execPath,['--input-type=module','-e',
      `import {createPrdDispositionOwner} from ${JSON.stringify(moduleUrl)}; const owner=createPrdDispositionOwner({checkContext:async()=>{throw Error('must_not_redispatch')}}); process.stdout.write(JSON.stringify(await owner(${JSON.stringify(args)},new AbortController().signal)));`],
      {encoding:'utf8',timeout:5000});
    assert.equal(fresh.status,0,fresh.stderr);
    assert.equal(JSON.parse(fresh.stdout).status,['passed','failed'].includes(mode)?'disposition_recorded':'disposition_self_check_unknown');
  }
});

test('invalid UTF-8 cannot become replacement text in correction self-check',async t=>{
  const {args,save,receipt}=fixture(t,{stage:'split',finding:true});save();
  const bytes=Buffer.from([0xff,0xfe]);fs.writeFileSync(path.join(args.specs,'1.guide/design.md'),bytes);
  args.artifacts.find(item=>item.path==='1.guide/design.md').sha256=sha(bytes);
  args.decisions=[{id:'R1',status:'applied',evidence:['Claimed correction'],changedPaths:['1.guide/design.md']}];
  let calls=0;const owner=createPrdDispositionOwner({checkContext:async()=>{calls++;}});
  await assert.rejects(owner(args,new AbortController().signal),/encoded data was not valid/);
  assert.equal(calls,0);assert.equal(fs.existsSync(receipt),false);
});

for(const mode of ['saved','partial','drift','outside','completed-task','cancelled'])test(`host correction applies original findings: ${mode}`,async t=>{
  const {args,save,receipt}=fixture(t,{stage:'split',finding:true});save();
  const controller=new AbortController();let calls=0;
  const owner=createPrdCorrectionOwner({correct:async({documents})=>{
    calls++;if(mode==='drift')fs.appendFileSync(path.join(args.specs,'1.guide/tasks.md'),'\nUser edit');
    if(mode==='cancelled')controller.abort();
    const output=documents.map(item=>({path:item.path,content:item.content+(item.path.endsWith('design.md')?'\nClarified':'')}));
    if(mode==='partial')output.find(item=>item.path.endsWith('tasks.md')).content+='\nClarified task detail';
    if(mode==='outside')output[0].path='../outside.md';
    if(mode==='completed-task')output.find(item=>item.path.endsWith('tasks.md')).content='- [x] T-001: Guide';
    return {documents:output,decisions:[{id:'R1',status:'applied',evidence:['Clarified'],
      changedPaths:['1.guide/design.md',...(['completed-task','partial'].includes(mode)?['1.guide/tasks.md']:[])]}]};
  }});
  const run=()=>owner({specs:args.specs,stage:'split',feature:'1.guide',writeEnabled:true},controller.signal);
  if(!['saved','partial'].includes(mode))await assert.rejects(run);
  else{
    const result=await run();assert.equal(result.status,'correction_saved');assert.equal(result.completionAuthorized,false);
    assert.match(fs.readFileSync(path.join(args.specs,'1.guide/design.md'),'utf8'),/Clarified/);
    const archive=fs.readFileSync(path.join(args.specs,result.archive),'utf8');assert.match(archive,/"before"/);assert.match(archive,/"decisions"/);
    assert.equal((await run()).status,'correction_recovery_required');assert.equal(calls,1);
    const input={specs:args.specs,stage:'split',feature:'1.guide'};
    assert.equal(inspectPrdCorrectionRecovery(input).states.every(item=>item.status==='matches_correction'),true);
    const original=JSON.parse(archive.match(/\n```json\n([^\n]+)\n```/)[1]);
    const design=original.before.find(item=>item.path==='1.guide/design.md');
    // Reconstruct a crash prefix: archive durable, original design not replaced.
    fs.writeFileSync(path.join(args.specs,design.path),design.content);
    assert.equal(inspectPrdCorrectionRecovery(input).states.some(item=>item.status==='needs_correction'),true);
    assert.throws(()=>resumePrdCorrection({...input,writeEnabled:false},new AbortController().signal),/not_enabled/);
    const moduleUrl=new URL('../runtime/js/cm-prd/review-correction.mjs',import.meta.url).href;
    const fresh=spawnSync(process.execPath,['--input-type=module','-e',
      `import {resumePrdCorrection} from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(resumePrdCorrection(${JSON.stringify({...input,writeEnabled:true})},new AbortController().signal)));`],
      {encoding:'utf8',timeout:5000});
    assert.equal(fresh.status,0,fresh.stderr);assert.equal(JSON.parse(fresh.stdout).status,'correction_saved');
    assert.equal(calls,1);assert.match(fs.readFileSync(path.join(args.specs,design.path),'utf8'),/Clarified/);
    fs.appendFileSync(path.join(args.specs,design.path),'\nUser edit');
    // V6: inspection lists the conflicting file for a person; resuming refuses and writes nothing.
    const conflict=inspectPrdCorrectionRecovery(input),row=conflict.states.find(item=>item.path===design.path);
    assert.equal(conflict.status,'correction_recovery_conflict');assert.equal(row.status,'conflict');assert.ok(row.currentSha256&&row.correctedSha256);
    const edited=fs.readFileSync(path.join(args.specs,design.path),'utf8');
    assert.throws(()=>resumePrdCorrection({...input,writeEnabled:true},new AbortController().signal),/prd_correction_recovery_conflict/);
    assert.equal(fs.readFileSync(path.join(args.specs,design.path),'utf8'),edited);
  }
  assert.equal(fs.existsSync(receipt),false);
});

for(const mode of ['ready','design-required','missing-review','drift'])test(`human summary and awaiting-review boundary: ${mode}`,async t=>{
  const {args,save}=fixture(t,{stage:'split'});save();
  if(mode!=='missing-review')recordPrdHostDisposition(args);
  const owner=createPrdSummaryOwner({summarize:async({evidenceDigest})=>{
    if(mode==='drift')fs.appendFileSync(path.join(args.specs,'1.guide/tasks.md'),'\nUser change');
    return {evidenceDigest,deliveryForm:'Documentation',estimatedTime:'Unknown',openQuestions:'None in fixture',risks:'Synthetic',
      contextScope:'Targeted',platformReadiness:'Not applicable',uiBaseline:'None',designRisk:[{feature:'1.guide',
        signals:{greenfieldAdr:false,architectureOrDataFlow:mode==='design-required',newRuntimeDependencyOrToolchain:false,
          publicContractDataOrSecurity:false,fiveOrMoreFunctions:false},evidence:['Synthetic fixture']}]};
  }});
  if(mode==='drift'){await assert.rejects(owner(args.specs,new AbortController().signal));return;}
  const summary=await owner(args.specs,new AbortController().signal);
  assert.equal(summary.readyForAwaitingReview,mode==='ready');
  const publish=()=>publishPrdAwaitingReview({specs:args.specs,summary,writeEnabled:true});
  if(mode!=='ready')assert.throws(publish,/not_ready/);
  else{
    assert.equal(summary.totals.tasks,1);assert.equal(summary.checklist.every(item=>!item.checked),true);
    assert.throws(()=>publishPrdAwaitingReview({specs:args.specs,summary,writeEnabled:false}),/not_enabled/);
    assert.equal(publish().status,'awaiting_review');
    const status=JSON.parse(fs.readFileSync(path.join(args.specs,'.cm-specs-status')));
    assert.equal(status.status,'awaiting_review');assert.equal(status.specFiles.length,3);
    assert.throws(publish,/inputs_changed/);
  }
});

// A draft saved with scopes keeps them through the split correction; one saved
// before the rule (no record) is checked exactly as before.
for(const recorded of [true,false])test(`correction cannot drop a recorded task scope (record ${recorded})`,async t=>{
  const {args,save}=fixture(t,{stage:'split',finding:true,scoped:true});
  save();if(!recorded)fs.unlinkSync(path.join(args.specs,'.reviews/prd-guide-task-scope.json'));
  const owner=createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(doc=>({path:doc.path,content:doc.path.endsWith('/tasks.md')?'- [ ] T-001: Guide':doc.content+(doc.path.endsWith('/design.md')?'\nClarified':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Clarified'],changedPaths:['1.guide/design.md','1.guide/tasks.md']}]})});
  const run=owner({specs:args.specs,stage:'split',feature:'1.guide',writeEnabled:true},new AbortController().signal);
  if(recorded){await assert.rejects(run,/prd_correction_mechanics_failed/);
    assert.equal(fs.readFileSync(path.join(args.specs,'1.guide/tasks.md'),'utf8'),SCOPED_TASKS);}
  else assert.equal((await run).status,'correction_saved');
});

// dogfood 2026-12-01 问题 7: the driver pre-check runs the same inspection read-only, and a refused
// answer is provably refused only while no archive exists; a passing answer is never re-asked.
// 规则 10 保存的规格：修正稿的必验合同说不清时，预检按任务列出改法，仍不带修正稿原文。
test('问题7: a refused correction lists the contract fix by task without the proposal text',t=>{
  const {args,save}=fixture(t,{stage:'split',finding:true,scoped:true,rules:10});save();
  const documents=args.artifacts.map(item=>({path:item.path,content:item.path.endsWith('/tasks.md')
    ?'- [ ] T-001: Guide（AC-001）\n  - 范围: `README.md`\n  - 必跑检查: `sh a.sh`\n  - 造数用 `node b.mjs`，Secret walk note'
    :fs.readFileSync(path.join(args.specs,item.path),'utf8')+(item.path.endsWith('/design.md')?'\nClarified':'')}));
  const proposal={decisions:[{id:'R1',status:'applied',evidence:['Clarified'],changedPaths:['1.guide/design.md','1.guide/tasks.md']}],documents};
  const refused=previewPrdCorrectionProposal({specs:args.specs,stage:'split',feature:'1.guide',proposal});
  assert.equal(refused.reason,'prd_correction_mechanics_failed');
  const [contract]=refused.failedChecks;
  assert.deepEqual([contract.code,contract.field],['acceptance_contract_unresolved','1.guide/tasks.md']);
  assert.match(contract.problems.join('\n'),/^T-001 .+。改法：/m);
  assert.doesNotMatch(JSON.stringify(refused),/Secret walk note|原文/);
});
test('问题7: 修正预检与 prd_correct 同一检查；被拒证明只在存档未写且答复仍不过时成立',t=>{
  const {args,save}=fixture(t,{stage:'split',finding:true,scoped:true});save();
  const proposal=dropScope=>({decisions:[{id:'R1',status:'applied',evidence:['Clarified'],
    changedPaths:['1.guide/design.md',...(dropScope?['1.guide/tasks.md']:[])]}],
  documents:args.artifacts.map(item=>{const content=fs.readFileSync(path.join(args.specs,item.path),'utf8');
    return {path:item.path,content:item.path.endsWith('/design.md')?content+'\nSecret clarified text':dropScope&&item.path.endsWith('/tasks.md')?'- [ ] T-001: Guide':content};})});
  const input={specs:args.specs,stage:'split',feature:'1.guide'};
  const refused=previewPrdCorrectionProposal({...input,proposal:proposal(true)});
  assert.deepEqual(refused,{status:'refused',reason:'prd_correction_mechanics_failed',
    failedChecks:[{feature:'1.guide',code:'task_scope_missing',field:'1.guide/tasks.md'}]});
  assert.doesNotMatch(JSON.stringify(refused),/Secret clarified text/);
  assert.deepEqual(previewPrdCorrectionProposal({...input,proposal:proposal(false)}),{status:'passed'});
  assert.equal(assertPrdCorrectionRefused({...input,proposal:proposal(true)}),'prd_correction_mechanics_failed');
  assert.throws(()=>assertPrdCorrectionRefused({...input,proposal:proposal(false)}),{code:'prd_correction_recovery_required'});
  fs.writeFileSync(path.join(args.specs,'.reviews/prd-guide-split-correction.md'),'archive',{mode:0o600});
  assert.throws(()=>assertPrdCorrectionRefused({...input,proposal:proposal(true)}),{code:'prd_correction_recovery_required'});
});

// Review r1 A2: only an actual mechanical refusal of the proposal qualifies; a check that could not
// run (damaged task-scope record) or another refusal path never lets an answer be discarded.
test('问题7 r1-A2: 检查自身出错（任务范围记录损坏）或非机械拒收不算被拒，不准作废',t=>{
  const {args,save}=fixture(t,{stage:'split',finding:true,scoped:true});save();
  const documents=args.artifacts.map(item=>({path:item.path,content:item.path.endsWith('/tasks.md')?'- [ ] T-001: Guide'
    :fs.readFileSync(path.join(args.specs,item.path),'utf8')+(item.path.endsWith('/design.md')?'\nClarified':'')}));
  const proposal={decisions:[{id:'R1',status:'applied',evidence:['Clarified'],changedPaths:['1.guide/design.md','1.guide/tasks.md']}],documents};
  const input={specs:args.specs,stage:'split',feature:'1.guide'};
  // Not the mechanics: an incomplete decision list is refused on another path.
  assert.throws(()=>assertPrdCorrectionRefused({...input,proposal:{...proposal,decisions:[]}}),{code:'prd_correction_recovery_required'});
  const record=path.join(args.specs,'.reviews/prd-guide-task-scope.json');
  fs.chmodSync(record,0o600);fs.writeFileSync(record,'{"damaged":true}',{mode:0o600});
  assert.throws(()=>assertPrdCorrectionRefused({...input,proposal}),{code:'prd_correction_recovery_required'});
});

// F2: a saved correction whose single check fails must still reach the human.
async function failedCorrectionFixture(t,{mechanical=false,scopeDropped=false}={}){
  const f=fixture(t,{stage:'split',finding:true,scoped:scopeDropped});f.save();let calls=0;
  const correction=await createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(doc=>({path:doc.path,content:doc.content+(doc.path.endsWith('/design.md')?'\nCorrection':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Saved original correction'],changedPaths:['1.guide/design.md']}]
  })})({...f.args},new AbortController().signal);
  Object.assign(f.args,structuredClone({decisions:correction.decisions,artifacts:correction.artifacts}));
  if(mechanical){const file='1.guide/tasks.md',content='- [ ] T-001: Guide\n- [ ] T-002: Other [depends: T-999]';
    // Direct disposition also supports saved manual corrections.
    fs.writeFileSync(path.join(f.args.specs,file),content.replace('- [ ] T-001','- [x] T-001'));
    f.args.artifacts.find(a=>a.path===file).sha256=sha(fs.readFileSync(path.join(f.args.specs,file)));
    f.args.decisions[0].changedPaths.push(file);
  }
  if(scopeDropped){const file='1.guide/tasks.md';
    // A saved manual correction that drops the task's scope.
    fs.writeFileSync(path.join(f.args.specs,file),'- [ ] T-001: Guide');
    f.args.artifacts.find(a=>a.path===file).sha256=sha(fs.readFileSync(path.join(f.args.specs,file)));
    f.args.decisions[0].changedPaths.push(file);
  }
  const owner=createPrdDispositionOwner({checkContext:async({draft})=>{calls++;return {draftDigest:draft.draftDigest,
    features:[{directory:'1.guide',checks:draft.mechanicalSelfCheck.pending.map((id,i)=>({id,status:i===0?'failed':'passed',evidence:['Cannot prove original correction']}))}]};}});
  return {...f,owner,calls:()=>calls};
}
const humanSummary=()=>createPrdSummaryOwner({summarize:async({evidenceDigest})=>({evidenceDigest,
  deliveryForm:'Documentation',estimatedTime:'Unknown',openQuestions:'Human decision',risks:'None claimed by host',
  contextScope:'Fixture',platformReadiness:'N/A',uiBaseline:'None',designRisk:[{feature:'1.guide',
    signals:{greenfieldAdr:false,architectureOrDataFlow:false,newRuntimeDependencyOrToolchain:false,publicContractDataOrSecurity:false,fiveOrMoreFunctions:false},evidence:['Fixture']} ]})});

// The summary re-checks the saved files with the same record: a scope missing from
// a feature whose save recorded scopes blocks the human summary.
for(const recorded of [true,false])test(`summary holds a recorded feature to its task scopes (record ${recorded})`,async t=>{
  const clean=fixture(t,{stage:'split'});clean.save();
  if(recorded)fs.writeFileSync(path.join(clean.args.specs,'.reviews/prd-guide-task-scope.json'),
    JSON.stringify({version:1,enforced:true,exempt:[]})+'\n',{mode:0o600});
  assert.equal(recordPrdHostDisposition(clean.args).gate.disposition,'no_findings');
  const summary=await humanSummary()(clean.args.specs);
  assert.deepEqual(summary.blockers,recorded?['mechanical_self_check_failed']:[]);
  if(recorded)assert.deepEqual(summary.mechanicalSelfCheck.findings.map(item=>item.code),['task_scope_missing']);
});

// R1-03: a draft saved under rule 4 keeps its session-task checks through the
// split correction, the disposition's check and the summary; a draft saved under
// rule 3 (or before any record) keeps reading `开发: 会话` as prose.
const SESSION_TASKS=['- [ ] T-001: Guide','  - 范围: `README.md`','- [ ] T-002: Walk','  - 范围: `docs/qa.md`','  - 开发: 会话'].join('\n');
const SESSION_MARKS={kept:SESSION_TASKS,
  'not-final':SESSION_TASKS.replace('\n  - 开发: 会话','').replace('`README.md`','`README.md`\n  - 开发: 会话'),
  multiple:SESSION_TASKS.replace('`README.md`','`README.md`\n  - 开发: 会话')};
for(const rules of [4,3,null])for(const [mode,tasks] of Object.entries(SESSION_MARKS))
  test(`correction keeps the session-task rule its save recorded (rules ${rules}, ${mode})`,async t=>{
    const {args,save}=fixture(t,{stage:'split',finding:true,tasks:SESSION_TASKS,rules});save();
    const owner=createPrdCorrectionOwner({correct:async({documents})=>({
      documents:documents.map(doc=>({path:doc.path,content:doc.path.endsWith('/tasks.md')?tasks:doc.content+(doc.path.endsWith('/design.md')?'\nClarified':'')})),
      decisions:[{id:'R1',status:'applied',evidence:['Clarified'],changedPaths:['1.guide/design.md',...(mode==='kept'?[]:['1.guide/tasks.md'])]}]})});
    const run=owner({specs:args.specs,stage:'split',feature:'1.guide',writeEnabled:true},new AbortController().signal);
    if(rules===4&&mode!=='kept'){await assert.rejects(run,/prd_correction_mechanics_failed/);
      assert.equal(fs.readFileSync(path.join(args.specs,'1.guide/tasks.md'),'utf8'),SESSION_TASKS);}
    else{assert.equal((await run).status,'correction_saved');
      assert.equal(fs.readFileSync(path.join(args.specs,'1.guide/tasks.md'),'utf8'),tasks);}
  });
for(const rules of [4,3])test(`disposition and summary re-check under the rule the save recorded (rules ${rules})`,async t=>{
  const f=fixture(t,{stage:'split',finding:true,tasks:SESSION_TASKS,rules});f.save();
  const correction=await createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(doc=>({path:doc.path,content:doc.content+(doc.path.endsWith('/design.md')?'\nCorrection':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Saved original correction'],changedPaths:['1.guide/design.md']}]
  })})({...f.args},new AbortController().signal);
  Object.assign(f.args,structuredClone({decisions:correction.decisions,artifacts:correction.artifacts}));
  // A saved manual correction that moves the session mark off the final task.
  const file='1.guide/tasks.md';fs.writeFileSync(path.join(f.args.specs,file),SESSION_MARKS['not-final']);
  f.args.artifacts.find(a=>a.path===file).sha256=sha(fs.readFileSync(path.join(f.args.specs,file)));
  f.args.decisions[0].changedPaths.push(file);
  let calls=0;
  const owner=createPrdDispositionOwner({checkContext:async({draft})=>{calls++;return {draftDigest:draft.draftDigest,
    features:[{directory:'1.guide',checks:draft.mechanicalSelfCheck.pending.map(id=>({id,status:'passed',evidence:['Fixture']}))}]};}});
  const result=await owner(f.args,new AbortController().signal);
  // The check input keeps the policy it ran under, as it keeps taskScopes.
  assert.deepEqual(JSON.parse(fs.readFileSync(f.receipt)).correction_check?.input.draft.sessionTasks,rules===4?['1.guide']:undefined);
  const summary=await humanSummary()(f.args.specs);
  if(rules===4){
    assert.equal(result.gate.disposition,'self_check_failed');assert.equal(calls,0);
    assert.deepEqual(result.mechanicalSelfCheck.findings.map(item=>item.code),['session_task_not_final']);
    // The failed check reaches the human as such, verified under the rule it ran under.
    assert.equal(summary.riskCard[0].status,'awaiting_human_ruling');
    assert.match(summary.details.risks,/session_task_not_final/);
  }else{
    assert.equal(result.gate.disposition,'applied');assert.equal(calls,1);
    assert.deepEqual(summary.blockers,[]);assert.doesNotMatch(JSON.stringify(summary),/session_task/);
  }
});
for(const rules of [4,3])test(`summary holds a rule-4 save to its session-task checks (rules ${rules})`,async t=>{
  const clean=fixture(t,{stage:'split',tasks:SESSION_MARKS.multiple,rules});clean.save();
  assert.equal(recordPrdHostDisposition(clean.args).gate.disposition,'no_findings');
  const summary=await humanSummary()(clean.args.specs);
  assert.deepEqual(summary.blockers,rules===4?['mechanical_self_check_failed']:[]);
  assert.deepEqual(summary.mechanicalSelfCheck.findings.map(item=>item.code),rules===4?['session_task_multiple']:[]);
});

// 防回归（审查 r1 B1）：规则 8 保存的规格经手工修正删掉会话任务的必跑检查时，处置回执绑定所选的复查选项，
// 失败检查才能按同一选项复验、写成回执交人裁决（之前报 prd_failed_check_binding）。
test('rule-8 failed correction binds its re-check options so the failed receipt verifies and reaches the human',async t=>{
  const tasks=`${SESSION_TASKS}\n  - 必跑检查: \`sh scripts/check-walk.sh\``;
  const f=fixture(t,{stage:'split',finding:true,tasks,rules:8});f.save();
  const correction=await createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(doc=>({path:doc.path,content:doc.content+(doc.path.endsWith('/design.md')?'\nCorrection':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Saved original correction'],changedPaths:['1.guide/design.md']}]
  })})({...f.args},new AbortController().signal);
  Object.assign(f.args,structuredClone({decisions:correction.decisions,artifacts:correction.artifacts}));
  const file='1.guide/tasks.md';fs.writeFileSync(path.join(f.args.specs,file),SESSION_TASKS);
  f.args.artifacts.find(a=>a.path===file).sha256=sha(fs.readFileSync(path.join(f.args.specs,file)));
  f.args.decisions[0].changedPaths.push(file);
  const owner=createPrdDispositionOwner({checkContext:async()=>{throw Error('must_not_dispatch');}});
  const result=await owner(f.args,new AbortController().signal);
  assert.equal(result.gate.disposition,'self_check_failed');
  assert.deepEqual(result.mechanicalSelfCheck.findings.map(item=>item.code),['session_task_evidence_missing']);
  const input=JSON.parse(fs.readFileSync(f.receipt)).correction_check.input.draft;
  assert.deepEqual([input.sessionEvidence,input.inapplicableAcceptance,input.sessionEvidenceExempt],[['1.guide'],['1.guide'],undefined]);
  const summary=await humanSummary()(f.args.specs);
  assert.equal(summary.riskCard[0].status,'awaiting_human_ruling');
  assert.match(summary.details.risks,/session_task_evidence_missing/);
  // A receipt whose bound options were dropped no longer verifies as the check that ran.
  const receipt=JSON.parse(fs.readFileSync(f.receipt));delete receipt.correction_check.input.draft.sessionEvidence;
  const {inspectPrdFailedCorrection}=await import('../runtime/js/cm-prd/failed-correction.mjs');
  assert.throws(()=>inspectPrdFailedCorrection({specs:f.args.specs,receipt}),/prd_failed_check_binding/);
});
// 规则 9、10 保存的规格，修正时写回 cm-ai 会停下的写法：合同检查照样拦，失败回执带着同一选项复验、交人裁决。
for(const rules of [9,10])test(`a rule-${rules} failed correction binds the contract check and its receipt verifies`,async t=>{
  const tasks=rules===9?`${SESSION_TASKS.replace('T-002: Walk','T-002: Walk（AC-001）')}\n  - 必跑检查: \`sh scripts/check-walk.sh\``
    :'- [ ] T-001: Guide（AC-001）\n  - 范围: `README.md`\n  - 必跑检查: `sh scripts/check-walk.sh`';
  const f=fixture(t,{stage:'split',finding:true,tasks,rules});f.save();
  const correction=await createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(doc=>({path:doc.path,content:doc.content+(doc.path.endsWith('/design.md')?'\nCorrection':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Saved original correction'],changedPaths:['1.guide/design.md']}]
  })})({...f.args},new AbortController().signal);
  Object.assign(f.args,structuredClone({decisions:correction.decisions,artifacts:correction.artifacts}));
  const file='1.guide/tasks.md';fs.writeFileSync(path.join(f.args.specs,file),`${tasks}\n  - 造数用 \`node scripts/seed.mjs\`，再核对`);
  f.args.artifacts.find(a=>a.path===file).sha256=sha(fs.readFileSync(path.join(f.args.specs,file)));
  f.args.decisions[0].changedPaths.push(file);
  const result=await createPrdDispositionOwner({checkContext:async()=>{throw Error('must_not_dispatch');}})(f.args,new AbortController().signal);
  assert.equal(result.gate.disposition,'self_check_failed');
  assert.deepEqual(result.mechanicalSelfCheck.findings.map(item=>item.code),['acceptance_contract_unresolved']);
  const bound=JSON.parse(fs.readFileSync(f.receipt)).correction_check.input.draft;
  assert.deepEqual(bound.contracts,{'1.guide':{grammar:rules===9?3:2,exempt:{}}});
  const summary=await humanSummary()(f.args.specs);
  assert.equal(summary.riskCard[0].status,'awaiting_human_ruling');
  assert.match(summary.details.risks,/acceptance_contract_unresolved/);
  const receipt=JSON.parse(fs.readFileSync(f.receipt));delete receipt.correction_check.input.draft.contracts;
  const {inspectPrdFailedCorrection}=await import('../runtime/js/cm-prd/failed-correction.mjs');
  assert.throws(()=>inspectPrdFailedCorrection({specs:f.args.specs,receipt}),/prd_failed_check_binding|prd_check_inputs_changed/);
});
// 防回归（审查 r2 阻断 1、r3 阻断 1）：规则 5、6、7 保存的规格，修正检查输入与旧版逐字节相同（不加新字段），
// 失败回执在「NOT_APPLICABLE 未覆盖 AC + 格式错误任务行 + 无范围任务」时也能复验，交人裁决而不是报 prd_failed_check_binding。
for(const rules of [5,6,7])test(`a rule-${rules} failed disposition keeps the old check input and its receipt still verifies`,async t=>{
  // Without a 必跑检查 (rules 5, 6), so a later rule-8 record would judge these files differently.
  const tasks=rules===7?`${SESSION_TASKS}\n  - 必跑检查: \`sh scripts/check-walk.sh\``:rules===6?`${SCOPED_TASKS}\n  - 开发: 会话`:SESSION_TASKS;
  const f=fixture(t,{stage:'split',finding:true,tasks,rules,testCases:true});f.save();
  const correction=await createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(doc=>({path:doc.path,content:doc.content+(doc.path.endsWith('/design.md')?'\nCorrection':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Saved original correction'],changedPaths:['1.guide/design.md']}]
  })})({...f.args},new AbortController().signal);
  Object.assign(f.args,structuredClone({decisions:correction.decisions,artifacts:correction.artifacts}));
  for(const [file,content] of [['1.guide/tasks.md',`${tasks}\n- [q] T-008: Invalid marker\n- [ ] T-009: Unscoped`],
    ['1.guide/requirements.md','## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.\n- [ ] [AC-002] NOT_APPLICABLE: 本期不做']]){
    fs.writeFileSync(path.join(f.args.specs,file),content);
    f.args.artifacts.find(a=>a.path===file).sha256=sha(fs.readFileSync(path.join(f.args.specs,file)));
    f.args.decisions[0].changedPaths.push(file);
  }
  const owner=createPrdDispositionOwner({checkContext:async()=>{throw Error('must_not_dispatch');}});
  const result=await owner(f.args,new AbortController().signal);
  assert.equal(result.gate.disposition,'self_check_failed');
  assert.ok(!result.mechanicalSelfCheck.findings.some(item=>item.code==='acceptance_test_coverage_missing'),'the exemption applied');
  const input=JSON.parse(fs.readFileSync(f.receipt)).correction_check.input.draft;
  for(const key of ['inapplicableAcceptance','sessionEvidence','sessionEvidenceExempt'])assert.equal(input[key],undefined,key);
  const summary=await humanSummary()(f.args.specs);
  assert.equal(summary.riskCard[0].status,'awaiting_human_ruling');
  // 审查 r2 第 2 项：之后的保存把范围记录改写成规则 8，旧回执仍按自己的输入复验。
  const {inspectPrdFailedCorrection}=await import('../runtime/js/cm-prd/failed-correction.mjs');
  const record=path.join(f.args.specs,'.reviews/prd-guide-task-scope.json');
  fs.writeFileSync(record,JSON.stringify({...JSON.parse(fs.readFileSync(record,'utf8')),selfCheckRules:8})+'\n',{mode:0o600});
  assert.equal(inspectPrdFailedCorrection({specs:f.args.specs,receipt:JSON.parse(fs.readFileSync(f.receipt))}).status,'failed');
});
// Evidence recorded before the scope policy joined the check input (no taskScopes)
// still verifies, without options or under the record on disk.
test('F2 legacy failed-check evidence without taskScopes still verifies',async t=>{
  const {digest}=await import('../runtime/js/cm-ai/effect-contract.mjs');
  const {inspectPrdFailedCorrection}=await import('../runtime/js/cm-prd/failed-correction.mjs');
  const f=await failedCorrectionFixture(t,{scopeDropped:true});await f.owner(f.args,new AbortController().signal);
  const reviews=path.join(f.args.specs,'.reviews'),rewrite=(name,value)=>fs.writeFileSync(path.join(reviews,name),JSON.stringify(value)+'\n',{mode:0o600});
  const receipt=JSON.parse(fs.readFileSync(f.receipt)),input=receipt.correction_check.input;
  assert.ok(input.draft.taskScopes);delete input.draft.taskScopes;
  const start={...JSON.parse(fs.readFileSync(path.join(reviews,'prd-guide-split-correction-check-start.json'))),inputDigest:digest(input)};
  const result={...JSON.parse(fs.readFileSync(path.join(reviews,'prd-guide-split-correction-check-result.json'))),startDigest:digest(start)};
  rewrite('prd-guide-split-correction-check-start.json',start);rewrite('prd-guide-split-correction-check-result.json',result);
  receipt.correction_check.resultDigest=digest(result);
  assert.equal(inspectPrdFailedCorrection({specs:f.args.specs,receipt}).status,'failed');
  // The legacy path still binds the exact report: a changed finding is refused.
  const forged=structuredClone(receipt);forged.correction_check.input.draft.mechanicalSelfCheck.findings[0].reason.tasks=['T-009'];
  assert.throws(()=>inspectPrdFailedCorrection({specs:f.args.specs,receipt:forged}),/prd_failed_check_binding|prd_check_inputs_changed/);
});

for(const mode of [false,true,'scope'])test(`F2 failed correction reaches human and revision (mechanical ${mode})`,async t=>{
  const mechanical=mode!==false;
  const f=await failedCorrectionFixture(t,{mechanical:mode===true,scopeDropped:mode==='scope'}),signal=new AbortController().signal;
  const result=await f.owner(f.args,signal);
  assert.equal(result.status,'disposition_recorded');assert.equal(result.gate.disposition,'self_check_failed');
  assert.equal(result.next,'prepare_human_summary_with_failed_checks');assert.equal(result.completionAuthorized,false);
  const files=fs.readdirSync(path.join(f.args.specs,'.reviews')).filter(n=>!n.endsWith('disposition.json'));
  const before=files.map(n=>fs.readFileSync(path.join(f.args.specs,'.reviews',n)));
  const receipt=fs.readFileSync(f.receipt),value=JSON.parse(receipt);
  assert.deepEqual(value.correction_check.input.decisions,f.args.decisions);
  // A later save may rewrite the scope record; the failed check keeps the policy it ran under.
  const record=path.join(f.args.specs,'.reviews/prd-guide-task-scope.json'),recordBytes=mode==='scope'?fs.readFileSync(record):null;
  if(mode==='scope')fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:['T-001']})+'\n',{mode:0o600});
  const summary=await humanSummary()(f.args.specs);
  assert.equal(summary.readyForAwaitingReview,true);assert.deepEqual(summary.blockers,[]);
  assert.equal(summary.features[0].reviews.split.correctionSelfCheck.status,'failed');
  assert.equal(summary.riskCard[0].disposition,'self_check_failed');
  assert.equal(summary.riskCard[0].status,'awaiting_human_ruling');
  assert.ok(summary.riskCard[0].failedChecks.length>0);
  assert.match(summary.details.risks,/自检失败.*待人工裁决/);
  assert.match(summary.details.risks,mode==='scope'?/task_scope_missing/:mechanical?/new_task_not_pending/:/Cannot prove original correction/);
  assert.equal(publishPrdAwaitingReview({specs:f.args.specs,summary,writeEnabled:true}).status,'awaiting_review');
  if(mode==='scope')fs.writeFileSync(record,recordBytes,{mode:0o600});
  const {assertPrdReviewsSettled}=await import('../runtime/js/cm-prd/change.mjs');
  assert.doesNotThrow(()=>assertPrdReviewsSettled(f.args.specs,['1.guide'],{requireSplit:true}));
  assert.equal((await f.owner(f.args,signal)).gate.disposition,'self_check_failed');
  assert.deepEqual(fs.readFileSync(f.receipt),receipt);assert.equal(f.calls(),mechanical?0:1);
  files.forEach((n,i)=>assert.deepEqual(fs.readFileSync(path.join(f.args.specs,'.reviews',n)),before[i]));
  // Crash after check, before receipt: new process recovers without a second check.
  fs.unlinkSync(f.receipt);
  const recovered=await createPrdDispositionOwner({checkContext:async()=>{throw Error('must_not_retry');}})(f.args,signal);
  assert.equal(recovered.gate.disposition,'self_check_failed');
});

test('F2 gate rejects failed disposition without a recorded failure and at design stage',async t=>{
  const {recordPrdReview,inspectPrdReview}=await import('./cm-prd-review-gate.mjs');
  const f=await failedCorrectionFixture(t);
  const args={stage:'split',feature:'guide',evidence:f.receipt.replace('-disposition.json','-r1.md'),receipt:f.receipt,
    disposition:'self_check_failed',finding_count:1,unresolved_count:1,artifact:f.args.artifacts.map(a=>path.join(f.args.specs,a.path))};
  assert.throws(()=>recordPrdReview(args),/prd_failed_check_evidence_required/);
  await f.owner(f.args,new AbortController().signal);
  const value=JSON.parse(fs.readFileSync(f.receipt));
  const resultPath=path.join(f.args.specs,'.reviews/prd-guide-split-correction-check-result.json');
  const bytes=fs.readFileSync(resultPath);fs.unlinkSync(resultPath);
  assert.throws(()=>inspectPrdReview(args),/prd_failed_check_evidence_required/);fs.writeFileSync(resultPath,bytes,{mode:0o600});
  const d=fixture(t,{finding:true});d.save();
  const designArgs={...args,stage:'design',receipt:d.receipt,evidence:d.receipt.replace('-disposition.json','-r1.md'),
    artifact:[path.join(d.args.specs,'1.guide/design.md')],correction_check:value.correction_check};
  assert.throws(()=>recordPrdReview(designArgs),/prd_failed_check_split_only/);
  const forged={...value,stage:'design',evidence:path.basename(designArgs.evidence),evidence_sha256:sha(fs.readFileSync(designArgs.evidence)),
    artifacts:[d.args.artifacts.find(a=>a.path.endsWith('/design.md'))]};
  fs.writeFileSync(d.receipt,JSON.stringify(forged)+'\n');
  assert.throws(()=>inspectPrdReview(designArgs),/prd_failed_check_split_only/);
});

test('F2 recorded passed check cannot authorize the failed outcome; result and decision drift rejected',async t=>{
  const {digest}=await import('../runtime/js/cm-ai/effect-contract.mjs');
  const {inspectPrdReview}=await import('./cm-prd-review-gate.mjs');
  const f=await failedCorrectionFixture(t);await f.owner(f.args,new AbortController().signal);
  const args={stage:'split',feature:'guide',receipt:f.receipt,evidence:f.receipt.replace('-disposition.json','-r1.md')};
  const receipt=fs.readFileSync(f.receipt),resultPath=path.join(f.args.specs,'.reviews/prd-guide-split-correction-check-result.json');
  const original=fs.readFileSync(resultPath),result=JSON.parse(original);
  for(const check of result.result.features[0].checks)check.status='passed';
  fs.writeFileSync(resultPath,JSON.stringify(result)+'\n');
  assert.throws(()=>inspectPrdReview(args),/prd_failed_check_result_changed/);
  const value=JSON.parse(receipt);value.correction_check.resultDigest=digest(result);
  fs.writeFileSync(f.receipt,JSON.stringify(value)+'\n');
  assert.throws(()=>inspectPrdReview(args),/prd_failed_check_not_failed/);
  fs.writeFileSync(resultPath,original);fs.writeFileSync(f.receipt,receipt);
  const changed=structuredClone(f.args);changed.decisions[0].evidence=['A different decision'];
  await assert.rejects(f.owner(changed,new AbortController().signal),/prd_disposition_existing_conflict/);
  assert.deepEqual(fs.readFileSync(f.receipt),receipt);
  const summary=await humanSummary()(f.args.specs);
  fs.writeFileSync(resultPath,JSON.stringify(result)+'\n');
  assert.throws(()=>publishPrdAwaitingReview({specs:f.args.specs,summary,writeEnabled:true}),/prd_failed_check_result_changed/);
});

test('F2 revision snapshot preserves failed check bytes and blocks later history drift',async t=>{
  const {inspectPrdChangeSnapshot,assertPrdReviewsSettled}=await import('../runtime/js/cm-prd/change.mjs');
  const f=await failedCorrectionFixture(t);await f.owner(f.args,new AbortController().signal);
  const before=inspectPrdChangeSnapshot(f.args.specs),prefix='.reviews/prd-guide-split-correction-check';
  for(const suffix of ['-start.json','-result.json'])assert.equal(before.reviews[prefix+suffix],sha(fs.readFileSync(path.join(f.args.specs,prefix+suffix))));
  // Model the existing controlled revision archive: old receipts remain historical.
  const revisionDigest='b'.repeat(64);
  fs.writeFileSync(path.join(f.args.specs,`.reviews/prd-change-${revisionDigest}.json`),JSON.stringify({before,proposal:{proposalDigest:revisionDigest}}));
  fs.writeFileSync(path.join(f.args.specs,'.cm-specs-status'),JSON.stringify({revisionDigest}));
  fs.appendFileSync(path.join(f.args.specs,'1.guide/design.md'),'\nControlled successor');
  assert.doesNotThrow(()=>assertPrdReviewsSettled(f.args.specs,['1.guide'],{requireSplit:true}));
  fs.appendFileSync(path.join(f.args.specs,prefix+'-result.json'),' ');
  assert.throws(()=>assertPrdReviewsSettled(f.args.specs,['1.guide'],{requireSplit:true}),/prd_change_review_changed/);
});

for(const content of ['{invalid','{"cases":null}'])test(`F2 malformed saved test contract reaches human: ${content}`,async t=>{
  const f=fixture(t,{stage:'split',finding:true,testCases:true});f.save();
  const file='1.guide/test-cases.json';fs.writeFileSync(path.join(f.args.specs,file),content);
  f.args.artifacts.find(a=>a.path===file).sha256=sha(content);
  f.args.decisions=[{id:'R1',status:'applied',evidence:['Manual saved correction'],changedPaths:[file]}];
  const result=await createPrdDispositionOwner({checkContext:async()=>{throw Error('mechanics already failed');}})(f.args,new AbortController().signal);
  assert.equal(result.gate.disposition,'self_check_failed');
  const summary=await humanSummary()(f.args.specs);
  assert.equal(summary.readyForAwaitingReview,true);
  assert.equal(summary.features[0].cases.status,'invalid');assert.equal(summary.features[0].cases.total,null);
  assert.match(summary.details.risks,/test_cases_invalid/);
  assert.equal(publishPrdAwaitingReview({specs:f.args.specs,summary,writeEnabled:true}).status,'awaiting_review');
});
// 回归（2026-12-08 ideas-pond 实跑）：拆分修正存档同时装原稿与提案，各自不超 256 KiB，
// 合计却超过 256 KiB；旧版写存档报 limit_exceeded，已记录的答复又不能作废，运行卡死。
test('split correction archive may exceed 256 KiB when originals and proposal each fit',async t=>{
  const design='## 方案摘要\n'+'Documentation line for the archive size regression.\n'.repeat(2800);
  const {args,save}=fixture(t,{stage:'split',finding:true,design,testCases:true});save();
  const owner=createPrdCorrectionOwner({correct:async({documents})=>({
    documents:documents.map(item=>({path:item.path,content:item.content+(item.path.endsWith('design.md')?'\nClarified':'')})),
    decisions:[{id:'R1',status:'applied',evidence:['Clarified'],changedPaths:['1.guide/design.md']}]})});
  const result=await owner({specs:args.specs,stage:'split',feature:'1.guide',writeEnabled:true},new AbortController().signal);
  assert.equal(result.status,'correction_saved');
  const archive=fs.statSync(path.join(args.specs,result.archive)).size;
  assert.ok(archive>256*1024&&archive<=1024*1024,`archive ${archive} bytes`);
  // The archive must read back: recovery inspection parses it with the same limit.
  const states=inspectPrdCorrectionRecovery({specs:args.specs,stage:'split',feature:'1.guide'}).states;
  assert.equal(states.length,4);assert.equal(states.every(item=>item.status==='matches_correction'),true);
  // The larger archive cap must not admit an archived proposal that the live answer path refuses (review C1).
  const file=path.join(args.specs,result.archive),bytes=fs.readFileSync(file,'utf8');
  const head=bytes.slice(0,bytes.indexOf('```json\n')+8),value=JSON.parse(bytes.slice(head.length,bytes.lastIndexOf('\n```\n')));
  value.proposal.documents.find(item=>item.path.endsWith('design.md')).content+='x'.repeat(130*1024);
  fs.rmSync(file);fs.writeFileSync(file,head+JSON.stringify(value)+'\n```\n',{mode:0o600});
  assert.ok(fs.statSync(file).size<=1024*1024);
  assert.throws(()=>inspectPrdCorrectionRecovery({specs:args.specs,stage:'split',feature:'1.guide'}),/limit_exceeded/);
});
test('writeImmutableWorkflowFile keeps 256 KiB default and refuses caps above the 1 MiB read limit',async t=>{
  const {writeImmutableWorkflowFile}=await import('../runtime/js/cm-ai/review-evidence-file.mjs');
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-workflow-file-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const over=Buffer.alloc(256*1024+1,97);
  assert.throws(()=>writeImmutableWorkflowFile({reviewsDir:dir,name:'a.md',bytes:over}),/limit_exceeded/);
  assert.equal(writeImmutableWorkflowFile({reviewsDir:dir,name:'b.md',bytes:over,maxBytes:1024*1024}).outcome!==undefined,true);
  assert.throws(()=>writeImmutableWorkflowFile({reviewsDir:dir,name:'c.md',bytes:over,maxBytes:1024*1024+1}),/unsupported_limit/);
  assert.throws(()=>writeImmutableWorkflowFile({reviewsDir:dir,name:'d.md',bytes:Buffer.alloc(1024*1024+1,97),maxBytes:1024*1024}),/limit_exceeded/);
});
