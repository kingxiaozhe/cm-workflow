import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {prdStandingEligibility,recordPrdStandingEligibility,PRD_STANDING_CHECKS,PRD_STANDING_ELIGIBILITY_FILE} from '../runtime/js/cm-prd/standing-eligibility.mjs';
import {prdDesignRiskSignals} from '../runtime/js/cm-prd/design-risk.mjs';
import {claimPrdReview} from './cm-prd-review-gate.mjs';
import {preparePrdReview} from '../runtime/js/cm-prd/review-preparation.mjs';
import {publishPrdReview} from '../runtime/js/cm-prd/review-publication.mjs';
import {recordPrdHostDisposition} from '../runtime/js/cm-prd/review-disposition.mjs';
import {inspectPrdSummaryEvidence,createPrdSummaryOwner,publishPrdAwaitingReview} from '../runtime/js/cm-prd/summary.mjs';
import {approveCmAiSpecs} from '../runtime/js/cm-ai/cm-ai-admission.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';

// Approvals write a round ledger under CM_WORKFLOW_HOME; never the tester's real home.
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-standing-initial-home-'));
process.env.CM_WORKFLOW_HOME=isolatedHome;
process.on('exit',()=>fs.rmSync(isolatedHome,{recursive:true,force:true}));
const entry=fileURLToPath(new URL('./cm-ai-admission.mjs',import.meta.url));
const sha=content=>createHash('sha256').update(content).digest('hex');
const quiet=Object.fromEntries(prdDesignRiskSignals.map(key=>[key,false]));

function cleanSummary(){
  return {status:'human_summary_prepared',blockers:[],mechanicalSelfCheck:{status:'mechanical_subset_passed',findings:[]},
    features:[{directory:'1.login',reviews:{design:{gate:{outcome:'dispatch_once'}},split:{gate:{outcome:'completed'}}}}],
    details:{openQuestions:'无',risks:'None.',designRisk:[{feature:'1.login',signals:{...quiet},evidence:['x']}]},
    summaryDigest:'a'.repeat(64)};
}

test('every guard alone makes the summary ineligible; all satisfied is eligible',()=>{
  assert.deepEqual(prdStandingEligibility(cleanSummary()),{eligible:true,reasons:[]});
  for(const text of ['无','无。',' 无 ','none','NONE','None.','无！'])
    assert.equal(prdStandingEligibility({...cleanSummary(),details:{...cleanSummary().details,openQuestions:text}}).eligible,true,text);
  const flips={
    blockers:s=>{s.blockers=['x'];},
    blockersShape:s=>{delete s.blockers;},
    riskCard:s=>{s.riskCard=[{feature:'1.login'}];},
    mechanical:s=>{s.mechanicalSelfCheck.status='failed';},
    mechanicalMissing:s=>{delete s.mechanicalSelfCheck;},
    selfCheckRevision:s=>{s.features[0].selfCheckRevision={reason:'r',round:1,changedFiles:[]};},
    narrowUserDecision:s=>{s.features[0].narrowUserDecision={round:2};},
    narrowUserDecisionProblem:s=>{s.features[0].narrowUserDecisionProblem='narrow_user_decision_binding_mismatch';},
    correctionSelfCheck:s=>{s.features[0].reviews.split.correctionSelfCheck={failedChecks:[]};},
    featuresEmpty:s=>{s.features=[];},
    designRiskMissing:s=>{delete s.details.designRisk;},
    designRiskSignalMissing:s=>{delete s.details.designRisk[0].signals.greenfieldAdr;},
    pendingConfirmation:s=>{s.decisionCard={pendingConfirmation:1};},
    pendingConfirmationShape:s=>{s.decisionCard={};},
    openQuestions:s=>{s.details.openQuestions='无，但支付方式待定';},
    openQuestionsMissing:s=>{delete s.details.openQuestions;},
    risks:s=>{s.details.risks='Synthetic';},
    risksShape:s=>{s.details.risks=['无'];},
    predecessor:s=>{s.predecessor={sessionId:'prd-x',reason:'r'};},
  };
  for(const key of prdDesignRiskSignals)flips[`signal:${key}`]=s=>{s.details.designRisk[0].signals[key]=true;};
  for(const [name,flip] of Object.entries(flips)){
    const summary=cleanSummary();flip(summary);const verdict=prdStandingEligibility(summary);
    assert.equal(verdict.eligible,false,name);assert(verdict.reasons.length>=1,name);
    assert(verdict.reasons.every(reason=>typeof reason==='string'&&/[一-鿿]/.test(reason)),name);
  }
  assert.equal(prdStandingEligibility(null).eligible,false);
  assert.equal(prdStandingEligibility({...cleanSummary(),decisionCard:{pendingConfirmation:0}}).eligible,true);
});

function publishedSpecs(t,{openQuestions='无'}={}){
  const specs=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-standing-initial-')));
  t.after(()=>fs.rmSync(specs,{recursive:true,force:true}));fs.mkdirSync(path.join(specs,'.reviews'));
  const feature='1.guide',documents=[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Read guide'},
    {path:'design.md',content:'## 方案摘要\nDocumentation'},{path:'tasks.md',content:'- [ ] T-001: Guide\n  - 范围: `README.md`'}];
  const prepared=preparePrdReview({specs,stage:'split',feature,draft:{draftDigest:'a'.repeat(64),features:[{name:'guide',directory:feature,documents}]}});
  claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest});
  publishPrdReview({specs,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author',
    response:{reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-09-08T00:00:00.000Z',
      result:{verdict:'approved',packageDigest:prepared.packageDigest,examinedPaths:documents.map(item=>`${feature}/${item.path}`).sort(),findings:[],summary:'Synthetic review'}}});
  fs.mkdirSync(path.join(specs,feature));for(const doc of documents)fs.writeFileSync(path.join(specs,feature,doc.path),doc.content,{mode:0o600});
  recordPrdHostDisposition({specs,stage:'split',feature,packageDigest:prepared.packageDigest,decisions:[],writeEnabled:true,
    artifacts:documents.map(item=>({path:`${feature}/${item.path}`,sha256:sha(item.content)}))});
  const owner=createPrdSummaryOwner({summarize:async({evidence,evidenceDigest})=>({evidenceDigest,deliveryForm:'Documentation',
    estimatedTime:'Unknown',openQuestions,risks:'无',contextScope:'Targeted',platformReadiness:'Not applicable',uiBaseline:'None',
    designRisk:evidence.features.map(item=>({feature:item.directory,signals:{...quiet},evidence:['Synthetic']}))})});
  return {specs,owner};
}
const markerPath=specs=>path.join(specs,PRD_STANDING_ELIGIBILITY_FILE);

test('publication writes the marker only for an eligible summary, clears a stale one, and the marker is not evidence',async t=>{
  const {specs,owner}=publishedSpecs(t);
  const summary=await owner(specs);assert.equal(summary.readyForAwaitingReview,true);
  const evidenceBefore=digest(inspectPrdSummaryEvidence(specs,{currentFeatures:summary.currentFeatures}));
  const published=publishPrdAwaitingReview({specs,summary,writeEnabled:true});
  assert.deepEqual(recordPrdStandingEligibility({specs,summary,published}),{eligible:true,reasons:[]});
  const marker=JSON.parse(fs.readFileSync(markerPath(specs),'utf8')),status=JSON.parse(fs.readFileSync(path.join(specs,'.cm-specs-status'),'utf8'));
  assert.equal(marker.version,1);assert.equal(marker.summaryDigest,status.summaryDigest);
  assert.equal(marker.specFilesDigest,digest(status.specFiles));assert.deepEqual(marker.checks,[...PRD_STANDING_CHECKS]);
  // The marker never enters what a summary binds: the same specs give the same evidence and summary digest.
  const withMarker=inspectPrdSummaryEvidence(specs,{currentFeatures:summary.currentFeatures});
  assert(!withMarker.evidenceFiles.some(item=>item.path===PRD_STANDING_ELIGIBILITY_FILE));
  fs.rmSync(markerPath(specs));
  const withoutMarker=digest(inspectPrdSummaryEvidence(specs,{currentFeatures:summary.currentFeatures}));
  assert.equal(digest(withMarker),withoutMarker);assert.notEqual(withoutMarker,evidenceBefore,'status bytes are evidence, as before');
  fs.writeFileSync(markerPath(specs),'{}');
  assert.equal((await owner(specs)).summaryDigest,(fs.rmSync(markerPath(specs)),await owner(specs)).summaryDigest);
  // An ineligible or unconfirmed publication removes an older marker.
  fs.writeFileSync(markerPath(specs),'{"version":1}');
  const verdict=recordPrdStandingEligibility({specs,summary:{...summary,details:{...summary.details,risks:'有风险'}},published});
  assert.equal(verdict.eligible,false);assert.match(verdict.reasons.join(''),/风险不是「无」/);assert.equal(fs.existsSync(markerPath(specs)),false);
  fs.writeFileSync(markerPath(specs),'{"version":1}');
  assert.equal(recordPrdStandingEligibility({specs,summary,published:{status:'awaiting_review_write_unknown'}}).eligible,false);
  assert.equal(fs.existsSync(markerPath(specs)),false);
  // A status that is not this summary's publication never gets a marker.
  assert.equal(recordPrdStandingEligibility({specs,summary:{...summary,summaryDigest:'f'.repeat(64)},published}).eligible,false);
  assert.equal(fs.existsSync(markerPath(specs)),false);
});

test('a summary with open questions publishes without a marker',async t=>{
  const {specs,owner}=publishedSpecs(t,{openQuestions:'支付方式待定'});
  const summary=await owner(specs),published=publishPrdAwaitingReview({specs,summary,writeEnabled:true});
  const verdict=recordPrdStandingEligibility({specs,summary,published});
  assert.equal(verdict.eligible,false);assert.match(verdict.reasons.join(''),/开放问题/);assert.equal(fs.existsSync(markerPath(specs)),false);
});

function approvalFixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-standing-initial-approve-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specs=path.join(root,'specs'),code=path.join(root,'code'),home=path.join(root,'home'),feature=path.join(specs,'1.login');
  fs.mkdirSync(feature,{recursive:true});fs.mkdirSync(path.join(specs,'.reviews'));fs.mkdirSync(code);fs.mkdirSync(home);
  fs.writeFileSync(path.join(code,'README.md'),'existing\n');
  for(const [name,text] of [['requirements.md','# Requirements\n'],['design.md','# Design\n'],['tasks.md','- [ ] T-001: implement login\n']])
    fs.writeFileSync(path.join(feature,name),text);
  const statusFile=path.join(specs,'.cm-specs-status'),summaryDigest='b'.repeat(64);
  const publish=()=>{const specFiles=buildManifest(specs);fs.writeFileSync(statusFile,JSON.stringify({status:'awaiting_review',summaryDigest,
    at:'2026-12-01T00:00:00.000Z',features:['1.login'],specFiles,testCases:[],approval:null,taskGrammar:2}));return specFiles;};
  const mark=(over={})=>{const specFiles=JSON.parse(fs.readFileSync(statusFile,'utf8')).specFiles;
    fs.writeFileSync(path.join(specs,'.reviews','prd-standing-eligibility.json'),JSON.stringify({version:1,summaryDigest,
      specFilesDigest:digest(specFiles),checks:[...PRD_STANDING_CHECKS],at:'2026-12-01T00:00:01.000Z',...over}));};
  const autonomy=()=>fs.writeFileSync(path.join(home,'autonomy.json'),JSON.stringify({version:1,mode:'until_fatal',response:'一直执行到最后',at:'2026-11-01T00:00:00.000Z'}));
  const env={...process.env,CM_WORKFLOW_HOME:home};
  const invoke=(...extra)=>spawnSync(process.execPath,[entry,'--specs-dir',specs,'--code-project',code,'--approve',...extra],{encoding:'utf8',env});
  return {specs,code,home,env,statusFile,publish,mark,autonomy,invoke};
}
const refused=(result,reason)=>{assert.equal(result.status,1,result.stderr);assert.equal(JSON.parse(result.stdout).approveRefused,reason);};

test('standing initial approval refuses unless every guard holds',t=>{
  const f=approvalFixture(t);f.publish();f.mark();const before=fs.readFileSync(f.statusFile);
  refused(f.invoke('--standing-initial'),'standing_authorization_off');
  f.autonomy();
  fs.rmSync(path.join(f.specs,'.reviews','prd-standing-eligibility.json'));
  refused(f.invoke('--standing-initial'),'standing_initial_not_eligible');
  f.mark({version:2});refused(f.invoke('--standing-initial'),'standing_initial_not_eligible');
  f.mark({summaryDigest:'c'.repeat(64)});refused(f.invoke('--standing-initial'),'standing_initial_stale');
  f.mark({specFilesDigest:'d'.repeat(64)});refused(f.invoke('--standing-initial'),'standing_initial_stale');
  // Specs edited after publication: the status manifest no longer matches the disk.
  f.mark();fs.appendFileSync(path.join(f.specs,'1.login','requirements.md'),'new rule\n');
  refused(f.invoke('--standing-initial'),'standing_initial_stale');
  assert.deepEqual(fs.readFileSync(f.statusFile),before,'nothing was written');
  for(const args of [['--approval-response','开始'],['--expect-revision-digest','e'.repeat(64)],['--standing-authorization'],['--yes']]){
    const result=f.invoke('--standing-initial',...args);assert.equal(result.status,2,args.join(' '));assert.match(result.stderr,/--standing-initial requires/);
  }
  const unapproved=spawnSync(process.execPath,[entry,'--specs-dir',f.specs,'--code-project',f.code,'--standing-initial'],{encoding:'utf8',env:f.env});
  assert.equal(unapproved.status,2);
  // The library refuses the same mixes, whoever calls it.
  for(const over of [{approvalResponse:'开始'},{expectRevisionDigest:'e'.repeat(64)},{standingAuthorization:true}])
    assert.equal(approveCmAiSpecs({specsDir:f.specs,codeProject:f.code,env:f.env,standingInitial:true,...over}).approveRefused,'standing_initial_not_applicable');
});

test('standing initial approval refuses a manifest that moves before the write',t=>{
  const f=approvalFixture(t);f.publish();f.mark();f.autonomy();
  let armed=true;
  const result=approveCmAiSpecs({specsDir:f.specs,codeProject:f.code,env:f.env,standingInitial:true,beforeApprovalWrite(){
    if(armed){armed=false;fs.appendFileSync(path.join(f.specs,'1.login','design.md'),'late edit\n');}}});
  assert.equal(armed,false);assert.equal(result.approveRefused,'revision_changed_during_approval');
  assert.equal(JSON.parse(fs.readFileSync(f.statusFile,'utf8')).status,'awaiting_review');
});

test('standing initial approval writes the approval with the standing words when every guard holds',t=>{
  const f=approvalFixture(t);f.publish();f.mark();f.autonomy();
  const log=path.join(f.specs,'运行日志.jsonl');
  fs.writeFileSync(log,JSON.stringify({schema_version:1,run_id:'prd-publish-1',at:'2026-12-01T00:00:00+00:00',workflow:'cm-prd',
    event:'spec_lifecycle',phase:'awaiting_review',runtime:'claude',project:'code',detail:'published'})+'\n');
  const accepted=spawnSync(process.execPath,[entry,'--specs-dir',f.specs,'--code-project',f.code,'--approve','--standing-initial'],
    {encoding:'utf8',env:{...f.env,CM_WORKFLOW_LOG_HOME:path.join(f.home,'logs')}});
  assert.equal(accepted.status,0,`stdout: ${accepted.stdout}\nstderr: ${accepted.stderr}`);
  const out=JSON.parse(accepted.stdout);assert.equal(out.approveRefused,undefined);assert.equal(out.state,'ready');
  const approved=JSON.parse(fs.readFileSync(f.statusFile,'utf8'));
  assert.equal(approved.status,'approved');assert.equal(approved.summaryDigest,'b'.repeat(64));
  assert.equal(approved.approval.response,'常设授权（2026-11-01T00:00:00.000Z）：一直执行到最后（新规格首次批准，守卫已满足）');
  assert.notEqual(approved.approval.response,'开始');
  const rows=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.event==='spec_approval');
  assert.equal(rows.length,1);assert.equal(rows[0].phase,'written');assert.equal(rows[0].approval_kind,'standing_initial');
  // Once approved, the same marker never approves again.
  const again=f.invoke('--standing-initial'),after=fs.readFileSync(f.statusFile);
  assert.equal(again.status,1);assert.equal(JSON.parse(again.stdout).approveRefused,'task_selected');
  assert.deepEqual(fs.readFileSync(f.statusFile),after);
});

test('library approval reports the standing initial kind for timing',t=>{
  const f=approvalFixture(t);f.publish();f.mark();f.autonomy();
  const result=approveCmAiSpecs({specsDir:f.specs,codeProject:f.code,env:f.env,standingInitial:true});
  assert.equal(result.approveRefused,undefined);assert.equal(result.approvalTiming.kind,'standing_initial');
  assert.equal(result.specAmend.snapshot,'written');
});
