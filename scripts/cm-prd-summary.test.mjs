import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {claimPrdReview} from './cm-prd-review-gate.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {preparePrdReview} from '../runtime/js/cm-prd/review-preparation.mjs';
import {publishPrdReview} from '../runtime/js/cm-prd/review-publication.mjs';
import {recordPrdHostDisposition,createPrdDispositionOwner} from '../runtime/js/cm-prd/review-disposition.mjs';
import {inspectPrdSummaryEvidence,createPrdSummaryOwner,publishPrdAwaitingReview} from '../runtime/js/cm-prd/summary.mjs';
import {inspectPrdChangeSnapshot,inspectPrdChangeProposal,applyPrdChange,createPrdChange} from '../runtime/js/cm-prd/change.mjs';
import {approveCmAiSpecs} from '../runtime/js/cm-ai/cm-ai-admission.mjs';
import {loadConfig} from './cm-workflow-config.mjs';
import {TASK_GRAMMAR} from '../runtime/js/spec-task-line.mjs';
import {writeSpecsStatus} from '../runtime/js/specs-status.mjs';
// Spec approvals write a round ledger under CM_WORKFLOW_HOME; keep it off the real home.
// Always, not only when unset: an exported CM_WORKFLOW_HOME may be the tester's real home
// (review 2026-11-17: these suites left 11 approval records in an externally named home).
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-approval-home-'));
process.env.CM_WORKFLOW_HOME=isolatedHome;
process.on('exit',()=>fs.rmSync(isolatedHome,{recursive:true,force:true}));
const sha=content=>createHash('sha256').update(content).digest('hex');
function fixture(t,{pendingCorrection=false,mandatory=false}={}){
  const specs=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-summary-marks-')));
  t.after(()=>fs.rmSync(specs,{recursive:true,force:true}));fs.mkdirSync(path.join(specs,'.reviews'));
  const inputs=[];
  for(const feature of ['1.guide','2.appendix']){
    const findings=pendingCorrection&&feature==='1.guide'?[{id:'R1',severity:'P2',path:`${feature}/tasks.md`,
      message:'Clarify task split',evidence:'Synthetic finding'}]:[];
    const documents=[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Read guide'},
      {path:'design.md',content:'## 方案摘要\nDocumentation'}, {path:'tasks.md',content:`- [ ] T-001: ${mandatory?'必验: ':''}Guide\n  - 范围: \`README.md\``}];
    const prepared=preparePrdReview({specs,stage:'split',feature,draft:{draftDigest:'a'.repeat(64),features:[{name:feature.split('.')[1],directory:feature,documents}]}});
    claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest});
    publishPrdReview({specs,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author',
      response:{reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-09-08T00:00:00.000Z',
        result:{verdict:findings.length?'changes_requested':'approved',packageDigest:prepared.packageDigest,examinedPaths:documents.map(item=>`${feature}/${item.path}`).sort(),findings,summary:'Synthetic review'}}});
    fs.mkdirSync(path.join(specs,feature));for(const doc of documents)fs.writeFileSync(path.join(specs,feature,doc.path),doc.content,{mode:0o600});
    const args={specs,stage:'split',feature,packageDigest:prepared.packageDigest,decisions:[],writeEnabled:true,
      artifacts:documents.map(item=>({path:`${feature}/${item.path}`,sha256:sha(item.content)}))};
    if(!findings.length)recordPrdHostDisposition(args);inputs.push(args);
  }
  const mark=()=>{for(const name of ['requirements.md','tasks.md']){
    const file=path.join(specs,'1.guide',name);fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('[ ]','[x]'));
  }};
  return {specs,mark,inputs};
}
test('summary includes completed historical feature and exact new feature with runtime metadata',async t=>{
  const {specs,mark}=fixture(t,{mandatory:true}),before=inspectPrdSummaryEvidence(specs);mark();
  const evidence=inspectPrdSummaryEvidence(specs);
  assert.equal(evidence.features.length,2);assert.deepEqual(evidence.specFiles,before.specFiles);
  assert.equal(evidence.features[0].reviews.split.gate.runtimeMarksNormalized,true);
  assert.equal(evidence.features[0].reviews.split.gate.outcome,'completed');
  assert.equal(evidence.features[1].reviews.split.gate.runtimeMarksNormalized,undefined);
  assert.equal(evidence.features[1].reviews.split.gate.outcome,'completed');
  assert.notDeepEqual(evidence.evidenceFiles,before.evidenceFiles,'publication still binds raw source bytes');
  const owner=createPrdSummaryOwner({summarize:async({evidence,evidenceDigest})=>({evidenceDigest,
    deliveryForm:'Documentation',estimatedTime:'Unknown',openQuestions:'None in fixture',risks:'Synthetic',
    contextScope:'Targeted',platformReadiness:'Not applicable',uiBaseline:'None',designRisk:evidence.features.map(item=>({feature:item.directory,
      signals:{greenfieldAdr:false,architectureOrDataFlow:false,newRuntimeDependencyOrToolchain:false,publicContractDataOrSecurity:false,fiveOrMoreFunctions:false},
      evidence:['Synthetic documentation fixture']}))})});
  const summary=await owner(specs,new AbortController().signal);
  assert.equal(summary.status,'human_summary_prepared');
  assert.equal(summary.acceptancePreview.status,'needs_clarification');
  assert.equal(summary.acceptancePreview.approvalAuthorized,false);
  assert.equal(summary.acceptancePreview.executionAuthorized,false);
  assert(summary.acceptancePreview.features[0].tasks[0].issues.some(issue=>issue.message.includes('no explicit task/case mapping')));
  assert.equal(summary.readyForAwaitingReview,false);
  assert.deepEqual(summary.blockers,['mechanical_self_check_failed']);
  assert.deepEqual(summary.mechanicalSelfCheck.findings,[{feature:'1.guide',code:'new_task_not_pending'}]);
  assert.equal(summary.features[0].reviews.split.gate.runtimeMarksNormalized,true);
  fs.appendFileSync(path.join(specs,'2.appendix/tasks.md'),'\nUser edit');
  assert.throws(()=>inspectPrdSummaryEvidence(specs),/changed after disposition/);
});
test('current draft disposition still requires original raw artifacts, even for completion marks',t=>{
  const {specs,inputs}=fixture(t),file=path.join(specs,'2.appendix/tasks.md');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('[ ]','[x]'));
  assert.throws(()=>recordPrdHostDisposition(inputs[1]),/prd_disposition_artifacts_not_saved/);
});
test('summary publication refuses runtime mark changes after its exact input snapshot',async t=>{
  const {specs,mark}=fixture(t);
  const evidence=inspectPrdSummaryEvidence(specs);mark();
  // A stale publication remains invalid even when the old receipt can now be read.
  assert.throws(()=>publishPrdAwaitingReview({specs,writeEnabled:true,summary:{status:'human_summary_prepared',
    readyForAwaitingReview:true,blockers:[],evidenceDigest:digest(evidence)}}),/prd_summary_inputs_changed/);
});

function summaryOwner(){
  return createPrdSummaryOwner({summarize:async({evidence,evidenceDigest})=>({evidenceDigest,
    deliveryForm:'Documentation',estimatedTime:'Unknown',openQuestions:'None in fixture',risks:'Synthetic',
    contextScope:'Targeted',platformReadiness:'Not applicable',uiBaseline:'None',
    designRisk:evidence.features.filter(item=>!item.historical).map(item=>({feature:item.directory,
      signals:{greenfieldAdr:false,architectureOrDataFlow:false,newRuntimeDependencyOrToolchain:false,
        publicContractDataOrSecurity:false,fiveOrMoreFunctions:false},evidence:['Synthetic documentation fixture']}))})});
}
test('change digest survives later summary publication, recovery, approval, and another change',async t=>{
  const {specs}=fixture(t),directory='3.notes',selected=[directory];
  fs.mkdirSync(path.join(specs,directory));
  const original=[
    {path:'requirements.md',content:'## 需求版本\n| 日期 | 版本 | 说明 |\n| --- | --- | --- |\n| 2026-09-08 | v1 | original |\n## 功能需求\n1. [F-003] Notes\n- [ ] [AC-003] Read notes\n'},
    {path:'design.md',content:'## 设计版本\n| 日期 | 版本 | 说明 |\n| --- | --- | --- |\n| 2026-09-08 | v1 | original |\n## 方案摘要\nNotes\n'},
    {path:'tasks.md',content:'## 任务版本\n| 日期 | 版本 | 说明 |\n| --- | --- | --- |\n| 2026-09-08 | v1 | original |\n- [ ] T-003: Notes\n  - 范围: `README.md`\n'}];
  for(const doc of original)fs.writeFileSync(path.join(specs,directory,doc.path),doc.content);
  const revise=(docs,version)=>docs.map(doc=>({path:doc.path,content:doc.content+
    `\n| 2026-09-08 | v${version} | change |\n`+(doc.path==='tasks.md'?`- [ ] T-00${version+2}: [NEW] Extend notes\n  - 范围: \`README.md\`\n`:'More notes\n')}));
  const config=loadConfig({projectRoot:specs});
  const before=inspectPrdChangeSnapshot(specs),proposal=inspectPrdChangeProposal(before,{status:'draft',summary:'Extend notes',removed:[],
    features:[{directory,documents:revise(original,2),testCasesReason:'no_observable_behavior'}]},selected,config);
  assert.equal(applyPrdChange({specs,before,proposal,selected}).status,'awaiting_review');
  const summary=await summaryOwner()(specs,{currentFeatures:['2.appendix']});
  assert.equal(summary.readyForAwaitingReview,true,JSON.stringify(summary.blockers));
  assert.equal(publishPrdAwaitingReview({specs,summary,writeEnabled:true}).status,'awaiting_review');
  const published=fs.readFileSync(path.join(specs,'.cm-specs-status'));
  assert.equal(JSON.parse(published).revisionDigest,proposal.proposalDigest);
  assert.equal(publishPrdAwaitingReview({specs,summary,writeEnabled:true,recover:true}).status,'awaiting_review');
  assert.deepEqual(fs.readFileSync(path.join(specs,'.cm-specs-status')),published);
  const approval=approveCmAiSpecs({specsDir:specs,codeProject:specs,approvalResponse:'开始'});
  assert.equal(approval.projectResults[0].state,'ready',JSON.stringify(approval));
  assert.equal(JSON.parse(fs.readFileSync(path.join(specs,'.cm-specs-status'))).revisionDigest,proposal.proposalDigest);
  const nextBefore=inspectPrdChangeSnapshot(specs),nextProposal=inspectPrdChangeProposal(nextBefore,{status:'draft',summary:'Extend notes again',removed:[],
    features:[{directory,documents:revise(revise(original,2),3),testCasesReason:'no_observable_behavior'}]},selected,config);
  assert.equal(JSON.parse(fs.readFileSync(path.join(specs,'.cm-specs-status'))).taskGrammar,2,'approval binds the shared grammar');
  assert.equal(applyPrdChange({specs,before:nextBefore,proposal:nextProposal,selected}).status,'awaiting_review');
  // The last approval's grammar travels through cm-prd change and publication.
  const status=()=>JSON.parse(fs.readFileSync(path.join(specs,'.cm-specs-status')));
  assert.equal(status().taskGrammar,2);
  const nextSummary=await summaryOwner()(specs,{currentFeatures:['2.appendix']});
  assert.equal(publishPrdAwaitingReview({specs,summary:nextSummary,writeEnabled:true}).status,'awaiting_review');
  assert.equal(status().status,'awaiting_review');assert.equal(status().taskGrammar,2);
});
function legacy(specs){
  const prefix=path.join(specs,'.reviews/prd-guide-split');
  for(const suffix of ['-disposition.json','-dispatch.json'])fs.unlinkSync(prefix+suffix);
  const file=prefix+'-r1.md';fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace(/\n```json\n[^\n]+\n```\n$/,''));
}
const currentScope={currentFeatures:['2.appendix']};
test('legacy completed history registers notes; current summary publishes the full manifest and recovers',async t=>{
  const {specs,mark}=fixture(t);mark();legacy(specs);
  const evidence=inspectPrdSummaryEvidence(specs,currentScope);
  assert.deepEqual(evidence.features.map(f=>f.historical),[true,false]);
  assert.equal(evidence.documents.length,2);assert.equal(evidence.specFiles.length,6);
  assert.equal(evidence.features[0].reviews.split.archive,'legacy_format');
  assert.equal(evidence.features[0].reviews.split.gate.outcome,'resume_disposition');
  assert.deepEqual(evidence.mechanical.features.map(f=>f.directory),['2.appendix']);
  const summary=await summaryOwner()(specs,currentScope);
  assert.equal(summary.status,'human_summary_prepared');assert.equal(summary.readyForAwaitingReview,true);
  assert.deepEqual(summary.blockers,[]);assert.deepEqual(summary.currentFeatures,['2.appendix']);
  assert.match(summary.notes.join('\n'),/历史 feature 1.guide.*旧版归档.*无处置回执.*已登记未重审/);
  assert.equal(summary.historicalSummary,'历史 feature：1 个已登记，1 个含旧版归档说明');
  assert.equal(summary.totals.tasks,1);
  const result=publishPrdAwaitingReview({specs,summary,writeEnabled:true});
  assert.equal(result.status,'awaiting_review');
  const status=JSON.parse(fs.readFileSync(path.join(specs,'.cm-specs-status'),'utf8'));
  assert.deepEqual(status.features,['1.guide','2.appendix']);assert.deepEqual(status.specFiles,evidence.specFiles);
  // First publication: no earlier approval to reinterpret, so it carries the shared grammar.
  assert.equal(status.taskGrammar,2);
  assert.equal(publishPrdAwaitingReview({specs,summary,writeEnabled:true,recover:true}).status,'awaiting_review');
});
// Design 3.7: a first publication writes the grammar its session bound; an earlier
// status keeps its own grammar, and grammar 1 (no field) stays without one.
test('first publication writes the session-bound grammar; an earlier legacy status keeps none',async t=>{
  const {specs,mark}=fixture(t);mark();legacy(specs);
  const summary=await summaryOwner()(specs,currentScope),file=path.join(specs,'.cm-specs-status');
  for(const taskGrammar of [1,TASK_GRAMMAR+1,'2'])
    assert.throws(()=>publishPrdAwaitingReview({specs,summary,writeEnabled:true,taskGrammar}),/prd_task_grammar_invalid/);
  assert.equal(fs.existsSync(file),false);
  assert.equal(publishPrdAwaitingReview({specs,summary,writeEnabled:true,taskGrammar:TASK_GRAMMAR}).status,'awaiting_review');
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).taskGrammar,TASK_GRAMMAR);
  // While TASK_GRAMMAR is 2 the value alone cannot tell a binding from a literal.
  assert.match(fs.readFileSync(new URL('../runtime/js/cm-prd/summary.mjs',import.meta.url),'utf8'),/prior\.kind==='missing'\?\{taskGrammar\}:/);
  const status=JSON.parse(fs.readFileSync(file,'utf8'));delete status.taskGrammar;
  writeSpecsStatus(specs,{...status,status:'approved',approval:{response:'开始',at:status.at}});
  const next=await summaryOwner()(specs,currentScope);
  assert.equal(publishPrdAwaitingReview({specs,summary:next,writeEnabled:true,taskGrammar:TASK_GRAMMAR}).status,'awaiting_review');
  const published=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(published.status,'awaiting_review');assert.equal(Object.hasOwn(published,'taskGrammar'),false);
});
test('current missing disposition remains a blocker',async t=>{
  const {specs}=fixture(t);fs.unlinkSync(path.join(specs,'.reviews/prd-appendix-split-disposition.json'));
  const summary=await summaryOwner()(specs,currentScope);
  assert.equal(summary.readyForAwaitingReview,false);
  assert.deepEqual(summary.blockers,['2.appendix: split_review_disposition_required']);
});
test('current completed task still fails new draft mechanics',async t=>{
  const {specs}=fixture(t),file=path.join(specs,'2.appendix/tasks.md');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('[ ]','[x]'));
  const summary=await summaryOwner()(specs,currentScope);
  assert.equal(summary.readyForAwaitingReview,false);
  assert.deepEqual(summary.mechanicalSelfCheck.findings,[{feature:'2.appendix',code:'new_task_not_pending'}]);
});
test('unscoped calls and current legacy archives retain strict failure',t=>{
  const {specs,mark}=fixture(t);mark();legacy(specs);
  assert.throws(()=>inspectPrdSummaryEvidence(specs),/prd_review_archive_unavailable/);
  assert.throws(()=>inspectPrdSummaryEvidence(specs,{currentFeatures:undefined}),/prd_review_archive_unavailable/);
  assert.throws(()=>inspectPrdSummaryEvidence(specs,{currentFeatures:['1.guide']}),/prd_review_archive_unavailable/);
});
test('historical receipt coverage is a note; current coverage remains strict',async t=>{
  const {specs}=fixture(t),file=path.join(specs,'.reviews/prd-guide-split-disposition.json');
  const receipt=JSON.parse(fs.readFileSync(file,'utf8'));receipt.artifacts.pop();fs.writeFileSync(file,JSON.stringify(receipt));
  const summary=await summaryOwner()(specs,currentScope);
  assert.equal(summary.readyForAwaitingReview,true);assert.match(summary.notes.join('\n'),/prd_summary_receipt_coverage/);
  assert.equal(summary.features[0].reviews.split.archive,'unavailable');
  assert.throws(()=>inspectPrdSummaryEvidence(specs,{currentFeatures:['1.guide']}),/prd_summary_receipt_coverage/);
});
test('historical readable review missing receipt is registered without blocking',async t=>{
  const {specs}=fixture(t);fs.unlinkSync(path.join(specs,'.reviews/prd-guide-split-disposition.json'));
  const summary=await summaryOwner()(specs,currentScope);
  assert.equal(summary.readyForAwaitingReview,true);assert.equal(summary.features[0].reviews.split.archive,'receipt_missing');
});
test('scoped publication still rejects historical changes after preparation',async t=>{
  const {specs}=fixture(t);legacy(specs);const summary=await summaryOwner()(specs,currentScope);
  fs.appendFileSync(path.join(specs,'1.guide/design.md'),'\nHistorical edit');
  assert.throws(()=>publishPrdAwaitingReview({specs,summary,writeEnabled:true}),/prd_summary_inputs_changed/);
});
test('explicit unknown, empty and duplicate scopes fail closed',t=>{
  const {specs}=fixture(t);
  for(const currentFeatures of [[],['3.missing'],['2.appendix','2.appendix'],null,'2.appendix'])
    assert.throws(()=>inspectPrdSummaryEvidence(specs,{currentFeatures}),/prd_summary_scope_unknown/);
});


for(const extra of ['none','same-feature','other-feature'])test(`failed-check mechanical coverage: ${extra}`,async t=>{
  const {specs,inputs}=fixture(t,{pendingCorrection:true}),args=inputs[0];
  const taskFile=path.join(specs,'1.guide/tasks.md');
  const corrected=Array.from({length:16},(_,i)=>`- [ ] T-${String(i+1).padStart(3,'0')}: Guide step ${i+1}`).join('\n');
  fs.writeFileSync(taskFile,corrected);
  args.artifacts.find(item=>item.path==='1.guide/tasks.md').sha256=sha(corrected);
  args.decisions=[{id:'R1',status:'applied',evidence:['Saved synthetic split correction'],changedPaths:['1.guide/tasks.md']}];
  const disposed=await createPrdDispositionOwner({checkContext:async()=>{assert.fail('mechanical failure must not dispatch a context check');}})(args,new AbortController().signal);
  assert.equal(disposed.gate.disposition,'self_check_failed');
  const recorded=[{feature:'1.guide',code:'task_limit_exceeded'}];
  assert.deepEqual(disposed.mechanicalSelfCheck.findings,recorded);
  const prefix=path.join(specs,'.reviews/prd-guide-split');
  const evidenceFiles=['-disposition.json','-correction-check-start.json','-correction-check-result.json'].map(suffix=>prefix+suffix);
  const before=evidenceFiles.map(file=>fs.readFileSync(file));
  const extraFeature=extra==='same-feature'?'1.guide':'2.appendix';
  if(extra!=='none'){
    // Runtime checkbox normalization keeps the original receipt valid, while
    // the summary's current-draft mechanics must detect this additional failure.
    const file=path.join(specs,extraFeature,'tasks.md');
    fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('[ ]','[x]'));
  }
  const summary=await summaryOwner()(specs);
  assert.equal(summary.features.every(feature=>feature.reviews.split.gate.outcome==='completed'),true);
  assert.equal(summary.features[1].reviews.split.gate.disposition,'no_findings');
  assert.equal(summary.mechanicalSelfCheck.status,'failed');
  assert.deepEqual(summary.mechanicalSelfCheck.findings,[...recorded,
    ...(extra==='none'?[]:[{feature:extraFeature,code:'new_task_not_pending'}])]);
  assert.deepEqual(summary.riskCard,[{feature:'1.guide',disposition:'self_check_failed',status:'awaiting_human_ruling',failedChecks:recorded}]);
  assert.match(summary.details.risks,/自检失败.*待人工裁决.*task_limit_exceeded/);
  if(extra!=='none')assert.equal(summary.features.find(feature=>feature.directory===extraFeature).reviews.split.gate.runtimeMarksNormalized,true);
  assert.deepEqual(summary.blockers,extra==='none'?[]:['mechanical_self_check_failed']);
  assert.equal(summary.readyForAwaitingReview,extra==='none');
  const publish=()=>publishPrdAwaitingReview({specs,summary,writeEnabled:true});
  if(extra==='none')assert.equal(publish().status,'awaiting_review');
  else{
    assert.throws(publish,/^Error: prd_summary_not_ready$/);
    assert.equal(fs.existsSync(path.join(specs,'.cm-specs-status')),false);
  }
  evidenceFiles.forEach((file,i)=>assert.deepEqual(fs.readFileSync(file),before[i]));
});

// 2026-10-12 AI潮 dogfood：历史 feature 的拆分回执之后，需求经 --change 正常修改过；新建 feature 的
// prepare_summary 在历史回执闸门处直接抛出 prd_review_artifact_changed，整批无法发布。
test('historical receipt artifact changed by a later revision is a note; current and unscoped drift stay strict',async t=>{
  const {specs}=fixture(t);
  fs.appendFileSync(path.join(specs,'1.guide/requirements.md'),'\n- [ ] [AC-002] Later approved change');
  const evidence=inspectPrdSummaryEvidence(specs,currentScope);
  const split=evidence.features[0].reviews.split;
  assert.equal(evidence.features[0].historical,true);
  assert.equal(split.gate.outcome,'unavailable');assert.equal(split.archive,'unavailable');
  assert.match(split.reason,/^prd_review_artifact_changed$/);
  assert.equal(evidence.features[1].reviews.split.gate.outcome,'completed');
  const summary=await summaryOwner()(specs,currentScope);
  assert.equal(summary.readyForAwaitingReview,true);assert.deepEqual(summary.blockers,[]);
  assert.match(summary.notes.join('\n'),/历史 feature 1\.guide：split 审查归档不可用，已登记未重审（prd_review_artifact_changed）/);
  assert.doesNotMatch(summary.notes.join('\n'),/无处置回执|prd_summary_receipt_missing/);
  assert.equal(publishPrdAwaitingReview({specs,summary,writeEnabled:true}).status,'awaiting_review');
  const status=JSON.parse(fs.readFileSync(path.join(specs,'.cm-specs-status'),'utf8'));
  assert.deepEqual(status.features,['1.guide','2.appendix']);assert.deepEqual(status.specFiles,evidence.specFiles);
  assert.throws(()=>inspectPrdSummaryEvidence(specs),{code:'prd_review_artifact_changed'});
  assert.throws(()=>inspectPrdSummaryEvidence(specs,{currentFeatures:['1.guide']}),{code:'prd_review_artifact_changed'});
  fs.appendFileSync(path.join(specs,'2.appendix/design.md'),'\nUnreviewed current edit');
  assert.throws(()=>inspectPrdSummaryEvidence(specs,currentScope),{code:'prd_review_artifact_changed'});
});
test('historical gate failure still rejects publication when history changes after preparation',async t=>{
  const {specs}=fixture(t);
  fs.appendFileSync(path.join(specs,'1.guide/requirements.md'),'\nLater approved change');
  const summary=await summaryOwner()(specs,currentScope);assert.equal(summary.readyForAwaitingReview,true);
  fs.appendFileSync(path.join(specs,'1.guide/requirements.md'),'\nAnother edit after preparation');
  assert.throws(()=>publishPrdAwaitingReview({specs,summary,writeEnabled:true}),/prd_summary_inputs_changed/);
});

test('R1 G5 change preview inventory includes unchanged features outside proposal scope',t=>{
  const {specs}=fixture(t),admission={specs,project:specs,feature:'1.guide',cases:null,skillDir:path.resolve('skills/cm-prd')};
  const options={admission,runtime:'codex',call:()=>assert.fail('status is read-only')};
  const original=createPrdChange(options),state=structuredClone(original.checkpoint());
  state.stage='change_confirmation';state.proposal={proposalDigest:'a'.repeat(64),removed:[],features:[{directory:'1.guide',
    documents:['requirements.md','design.md','tasks.md'].map(name=>({path:name,content:fs.readFileSync(path.join(specs,'1.guide',name),'utf8')}))}]};
  const value=createPrdChange({...options,restored:state}).status();
  assert.deepEqual(value.acceptancePreview.featureInventory,['1.guide','2.appendix']);
  assert.deepEqual(value.acceptancePreview.scope.features,['1.guide']);
});
// 回归（2026-12-08 Wue 实跑）：项目已有 14 个 feature、规格合计 1.03 MB，摘要证据把历史 feature
// 的全文也装进去，超过 1 MiB 报 limit_exceeded，prepare_summary 无法进行。
test('historical feature text stays out of summary evidence but its bytes stay bound',t=>{
  const {specs}=fixture(t);
  for(const [name,size] of [['design.md',700*1024],['requirements.md',500*1024]]){
    const file=path.join(specs,'1.guide',name);fs.appendFileSync(file,'\n'+'历史内容行。\n'.repeat(Math.floor(size/19)));
  }
  const evidence=inspectPrdSummaryEvidence(specs,currentScope);
  const historical=evidence.documents.find(item=>item.directory==='1.guide');
  assert.deepEqual(historical.documents,[]);
  assert.ok(evidence.documents.find(item=>item.directory==='2.appendix').documents.length>0);
  assert.ok(evidence.evidenceFiles.some(item=>item.path==='1.guide/design.md'));
  const before=digest(evidence);
  // Evidence that fits keeps the original shape (historical text included), so in-flight
  // summaries prepared before the change still match (review 审查-1).
  const small=fixture(t);
  assert.ok(inspectPrdSummaryEvidence(small.specs,currentScope).documents.find(item=>item.directory==='1.guide').documents.length>0);
  fs.appendFileSync(path.join(specs,'1.guide/tasks.md'),'\n- [ ] T-002: Later edit');
  assert.notEqual(digest(inspectPrdSummaryEvidence(specs,currentScope)),before);
});
