// #17 run_done needs every feature's latest QA to pass; #18 later reviewed
// deliveries of other runs must not lock an earlier run's QA recovery.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {openControlRun} from './cm-ai-run.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {createHostCheck} from '../runtime/js/cm-ai/host-check.mjs';
import {createHostQaExecutor} from '../runtime/js/cm-ai/host-qa-executor.mjs';
import {inspectCmAiAdmission} from '../runtime/js/cm-ai/cm-ai-admission.mjs';
import {captureReviewBaseline,createReviewPackage} from '../runtime/js/cm-ai/review-package.mjs';
import {explainReviewedDrift} from '../runtime/js/cm-ai/fix-code-association.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {createTaskRunner} from '../runtime/js/cm-ai/task-runner.mjs';
import {completionSummary} from '../runtime/js/cm-ai/completion-summary.mjs';
import {outstandingFeatureQa,describeOutstandingQa} from '../runtime/js/cm-ai/project-qa-gate.mjs';
import {explainExternalQaSkip} from '../runtime/js/cm-ai/qa-external-evidence.mjs';

const isolated=fs.mkdtempSync(path.join(os.tmpdir(),'cm-project-qa-gate-'));
const saved={CM_WORKFLOW_HOME:process.env.CM_WORKFLOW_HOME,CM_WORKFLOW_LOG_HOME:process.env.CM_WORKFLOW_LOG_HOME};
process.env.CM_WORKFLOW_HOME=path.join(isolated,'home');process.env.CM_WORKFLOW_LOG_HOME=path.join(isolated,'logs');
after(()=>{
  for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  fs.rmSync(isolated,{recursive:true,force:true});
});
const lesson={status:'lesson_candidate',reason:null,candidates:[{classification:'structured',
  trigger:'Later task lesson',action:'Keep fixtures small',evidence:['b.mjs']}]};
const noLesson={status:'no_new_lesson',candidates:[],reason:null};

// Two approved features: 1.work/T-002 carries one blocking browser case, 2.next/T-003 is the project's last task.
function project({mandatory=false}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(isolated,'project-')));
  const codeProject=path.join(root,'code'),specsDir=path.join(root,'specs');fs.mkdirSync(codeProject);
  for(const [feature,task] of [['1.work','T-002'],['2.next','T-003']]){
    fs.mkdirSync(path.join(specsDir,feature),{recursive:true});
    fs.writeFileSync(path.join(specsDir,feature,'design.md'),'# D\n');
    fs.writeFileSync(path.join(specsDir,feature,'requirements.md'),feature==='1.work'?'# R\n\n- AC-001: page renders\n':'# R\n');
    fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),`- [ ] ${task}: ${mandatory?'必验: ':''}fixture\n`);
  }
  fs.writeFileSync(path.join(specsDir,'1.work','test-cases.json'),JSON.stringify({schemaVersion:'1.0',feature:'work',cases:[
    {id:'TC-001',origin:'generated',kind:'browser',blocking:true,acIds:['AC-001'],taskIds:['T-002'],title:'renders',
      preconditions:['fixture'],steps:['open'],expected:['visible'],cleanup:[]}]}));
  const manifest=buildManifest(specsDir);
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work','2.next'],
    specFiles:manifest,testCases:manifest.filter(item=>item.path.endsWith('/test-cases.json'))}));
  for(const file of ['a.mjs','b.mjs'])fs.writeFileSync(path.join(codeProject,file),'old\n');
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'fixture\n');
  const state={browserUp:false,documentation:0,reviews:new Map()};
  const logHome=path.join(specsDir,'.reviews','host-log-mirror');
  const environment={kind:'web',carrier:'browser',target:'fixture',scope:'local'};
  const execution=(feature,{write,retrospective=noLesson,verdict=()=>'approved',decision=null,browser=null,createExecutor=createHostQaExecutor})=>({
    configuration:{kind:'synthetic-host-v1',hostContextId:'control',workflow:{qa:{commands:[],environment},documentationPaths:[],applicableAgentFiles:[]}},
    timeoutMs:5000,excludedContexts:['control'],
    developer:{provider:'codex',requestedModel:'fixture',contextId:'developer',run:createCodexDeveloperRun({requestedModel:'fixture',worker:async()=>{
      write();return {status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},retrospective}};}})},
    reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-one','review-two'],run:(review,{onEvent})=>{
        onEvent({event:'thread.started',provider_thread:`thread-${review.identity.runId}-${review.identity.attempt}`});
        onEvent({event:'turn.started',item_type:null});onEvent({event:'item.completed',item_type:'agent_message'});
        onEvent({event:'turn.completed',item_type:null});onEvent({event:'process_closed',exit_code:0,signal:null,timed_out:false});
        const result=verdict(review.identity);
        return {status:'succeeded',value:{verdict:result,packageDigest:review.payload.reviewPackage.packageDigest,
          examinedPaths:reviewPaths(review.payload.reviewPackage),findings:result==='approved'?[]:
            [{id:'F1',severity:'P2',path:'b.mjs',message:'Again',evidence:'Synthetic'}],summary:'Synthetic review'}};}}],
    reviewInvocation:{developerThreadId:'author-thread',excludedThreadIds:['control']},check:createHostCheck({cwd:codeProject,commands:[{id:'syntax',command:[process.execPath,'--check','a.mjs']}]}),
    verificationGate:async request=>({satisfied:true,...(request.acceptanceContract?{items:request.acceptanceContract.obligations.map(item=>({...item,
      satisfied:true,evidence:'Synthetic implementation fixture evidence; separate QA result is exercised below'}))}:{})}),
    qaLogHome:logHome,applicableAgentFiles:[],
    documentationProvider:{timeoutMs:5000,inspect:async binding=>{state.documentation++;
      return {syncId:binding.syncId,identity:binding.identity,packageDigest:binding.packageDigest,contextDigest:binding.contextDigest,
        status:'completed',reason:'Documentation checked',at:'2026-09-28T00:00:00Z'};}},
    qaDecisionProvider:{timeoutMs:1000,decide:async binding=>{assert.equal(binding.changedFiles.source,'review_package');
      assert(binding.changedFiles.paths.includes(feature==='1.work'?'a.mjs':'b.mjs'));
      return ({decisionId:`qa-${binding.identity.runId}`,identity:binding.identity,
      packageDigest:binding.packageDigest,status:'triggered',reason:'feature_complete',score:null,at:'2026-09-28T00:00:00Z',...decision});}},
    qaExecutor:createExecutor({specsDir,codeProject,feature,requirements:['requirements.md'],runtime:'codex',
      commands:[{id:'unit',command:[process.execPath,'--check','a.mjs'],caseIds:[]}],environment,timeoutMs:60000,logHome,
      browser:browser??(async browserRequest=>{
        if(!state.browserUp)return {verdict:'BLOCKED',evidence:[],environment:browserRequest.environment,cleanup:'failed'};
        const shot=path.join(specsDir,'.reviews','tc-001.txt');fs.writeFileSync(shot,'observed');
        return {verdict:'PASS',evidence:[shot],environment:browserRequest.environment,cleanup:'not_needed'};})})});
  const definition=(feature,taskId,scope)=>({version:1,specsDir,codeProject,feature,
    identity:{repositoryId:'gate-fixture',runId:`run-${taskId}`,taskId,attempt:1},scope,requirements:['requirements.md']});
  const advance=async(def,exec,mode,options)=>{
    const run=await openControlRun(def,mode,exec,options);
    try{return await run.host.handle({version:1,operation:'advance',requestId:'advance',identity:def.identity});}finally{run.close();}
  };
  const first=definition('1.work','T-002',['a.mjs']);
  const firstExecution=()=>execution('1.work',{write:()=>fs.writeFileSync(path.join(codeProject,'a.mjs'),'export const a=1;\n')});
  // Re-approve after a deliberate tasks.md change so admission stays ready.
  const reapprove=()=>{const manifest=buildManifest(specsDir);
    fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work','2.next'],
      specFiles:manifest,testCases:manifest.filter(item=>item.path.endsWith('/test-cases.json'))}));};
  return {root,codeProject,specsDir,state,execution,definition,advance,first,firstExecution,reapprove};
}
const status=p=>JSON.parse(fs.readFileSync(path.join(p.specsDir,'.cm-status.json'),'utf8'));

test('completion layers keep feature PASS separate from pending project work; later QA cannot reuse an old PASS',async()=>{
  const p=project();p.state.browserUp=true;
  const selected={...p.first,featureSelection:{version:1,feature:'1.work'}};
  const done=await p.advance(selected,p.firstExecution(),'create');
  assert.equal(done.code,'context_refreshed',JSON.stringify(done));
  assert.equal(done.completion.feature.status,'passed',JSON.stringify(done.completion));
  assert.equal(done.completion.run.status,'pending');assert.equal(done.completion.task.status,'completed');
  assert.equal(done.completion.project.status,'pending');assert.equal(done.completion.project.pendingTasks,1);
  assert.equal(done.completion.project.totalFeatures,2);assert.equal(done.completion.productAcceptance.status,'unknown');
  const journal=path.join(p.specsDir,'.reviews','.execution',p.first.identity.runId,'state.json');
  const originalJournal=fs.readFileSync(journal,'utf8'),saved=JSON.parse(originalJournal);
  const {revision,...initialOnly}=saved;initialOnly.records=saved.records.slice(0,1);
  fs.writeFileSync(journal,JSON.stringify({...initialOnly,revision:digest(initialOnly)})+'\n');
  const stale=completionSummary({specsDir:p.specsDir,feature:'1.work',result:done});
  assert.equal(stale.task.status,'unknown');assert.equal(stale.task.historicalCompleted,true);
  assert.equal(stale.task.reason,'completion_owner_changed');assert.equal(stale.feature.qa.status,'unknown');
  assert.notEqual(stale.binding.runnerRevision,done.completion.binding.runnerRevision);
  fs.writeFileSync(journal,originalJournal);
  const design=path.join(p.specsDir,'1.work','design.md'),original=fs.readFileSync(design,'utf8');
  fs.appendFileSync(design,'\nAdditional mandatory acceptance condition\n');p.reapprove();
  const drift=completionSummary({specsDir:p.specsDir,feature:'1.work',result:done});
  assert.equal(drift.feature.qa.status,'blocked');assert.equal(drift.feature.qa.reason,'qa_specification_changed');
  assert.equal(drift.task.status,'blocked');assert.equal(drift.task.historicalCompleted,true);
  fs.writeFileSync(design,original);p.reapprove();
  const log=path.join(p.specsDir,'运行日志.jsonl');
  const rows=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
  const start=rows.filter(row=>row.event==='test_run'&&row.phase==='start').at(-1);
  // Adversarial newer in-flight evidence: even an illegal new round must block,
  // never let a display fall back to the previous completed PASS.
  fs.appendFileSync(log,JSON.stringify({...start,event_id:'later-start',operation_id:'later-qa',attempt:start.attempt+1})+'\n');
  const current=completionSummary({specsDir:p.specsDir,feature:'1.work',result:done});
  assert.notEqual(current.feature.qa.status,'passed');assert.notEqual(current.feature.status,'passed');
  assert.equal(current.run.historicalFinalized,false);assert.notEqual(current.run.status,'finalized');
});

test('qaChangedFiles rejects stale_qa before completion and for a mismatched digest after completion',async()=>{
  const p=project(),identity=p.first.identity;
  const terminal=(request,result)=>({version:1,invocationId:request.invocationId,
    contextId:request.contextId,provider:request.provider,effectiveModel:'fixture',status:'succeeded',accepted:true,result});
  const runner=createTaskRunner({root:p.codeProject,identity,scope:p.first.scope,requirements:p.first.requirements,
    excludedContexts:['control'],timeoutMs:5000,
    developer:{provider:'codex',requestedModel:'fixture',contextId:'developer',run:request=>{
      fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=1;\n');
      return terminal(request,{outcome:'implemented'});}},
    reviewers:[{id:'reviewer',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-one','review-two'],run:request=>terminal(request,{verdict:'approved',
        packageDigest:request.payload.reviewPackage.packageDigest,examinedPaths:reviewPaths(request.payload.reviewPackage),
        findings:[],summary:'Synthetic review'})}],
    check:()=>[{id:'syntax',command:[process.execPath,'--check','a.mjs'],outcome:'passed',exitCode:0,evidence:'fixture'}],
    commit:()=>({outcome:'fixture_completed'})});
  const effect=kind=>({version:1,id:`${kind}-1`,identity,kind});
  const developed=await runner.executeEffect(effect('develop'));
  assert.equal(developed.state,'awaiting_review',JSON.stringify(developed));
  const reviewed=await runner.executeEffect(effect('review'));
  assert.equal(reviewed.state,'approved',JSON.stringify(reviewed));
  assert.throws(()=>runner.qaChangedFiles(reviewed.packageDigest),{code:'stale_qa'});
  const completed=await runner.executeEffect(effect('complete'));
  assert.equal(completed.state,'fixture_completed',JSON.stringify(completed));
  assert.equal(completed.packageDigest,reviewed.packageDigest);
  const wrongDigest=(completed.packageDigest[0]==='0'?'1':'0')+completed.packageDigest.slice(1);
  assert.throws(()=>runner.qaChangedFiles(wrongDigest),{code:'stale_qa'});
  assert.deepEqual(runner.qaChangedFiles(completed.packageDigest),{paths:['a.mjs'],source:'review_package'});
  assert.equal(runner.status().state,'fixture_completed');
});

test('#17 an earlier feature whose QA is BLOCKED keeps the project from run_done until it is recovered; #18 its recovery survives a later reviewed task',async()=>{
  const p=project({mandatory:true});
  const blocked=await p.advance(p.first,p.firstExecution(),'create');
  assert.equal(blocked.code,'qa_result_blocked');
  assert.equal(blocked.completion.task.status,'completed');assert.equal(blocked.completion.task.review.status,'passed');
  assert.equal(blocked.completion.feature.qa.status,'blocked');assert.equal(blocked.completion.project.pendingTasks,1);
  const admission=inspectCmAiAdmission({specsDir:p.specsDir,codeProject:p.codeProject});
  assert.equal(admission.nextTask.id,'T-003');
  assert.deepEqual(admission.warnings.filter(line=>line.includes('QA 未通过')).length,1);
  assert.match(admission.warnings.find(line=>line.includes('QA 未通过')),/1\.work.*T-002.*run-T-002.*BLOCKED/);
  // The later task appends an AGENTS.md lesson and edits the earlier task's own file.
  const last=p.definition('2.next','T-003',['a.mjs','b.mjs']);
  const lastExecution=()=>p.execution('2.next',{retrospective:lesson,write:()=>{
    fs.writeFileSync(path.join(p.codeProject,'b.mjs'),'export const b=1;\n');fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=2;\n');}});
  const refused=await p.advance(last,lastExecution(),'create');
  assert.equal(refused.code,'project_qa_not_passed',JSON.stringify(refused));
  assert.equal(refused.outcome,'blocked');assert.equal(refused.pendingAction,'none');
  assert.deepEqual(refused.outstandingQa,[{feature:'1.work',runId:'run-T-002',taskId:'T-002',attempt:1,status:'qa_blocked'}]);
  assert.match(refused.reason,/1\.work/);
  assert.equal(p.state.documentation,0,'finish refuses before the N8 documentation check');
  assert.notEqual(status(p).state,'run_done');
  // A host calling run_finalize directly is refused the same way.
  const testRunId=fs.readFileSync(path.join(p.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    .filter(row=>row.event==='test_run'&&row.run_id==='run-T-003'&&row.phase==='start').at(-1).operation_id;
  const direct=await openControlRun(last,'resume',lastExecution());
  try{
    const finalized=await direct.host.handle({version:1,operation:'run_finalize',requestId:'finalize',identity:last.identity,
      packageDigest:refused.packageDigest,testRunId});
    assert.equal(finalized.code,'project_qa_not_passed',JSON.stringify(finalized));
  }finally{direct.close();}
  assert.notEqual(status(p).state,'run_done');
  assert(fs.readFileSync(path.join(p.codeProject,'AGENTS.md'),'utf8').includes('Later task lesson'));
  // Back to the earlier run: the later, separately reviewed delivery does not lock it.
  p.state.browserUp=true;
  const recovered=await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true});
  assert.notEqual(recovered.code,'correction_review_required',JSON.stringify(recovered));
  assert.equal(recovered.code,'run_done',JSON.stringify(recovered));
  const readyRun=await openControlRun(last,'resume',lastExecution());
  try{
    const ready=await readyRun.host.handle({version:1,operation:'finish',requestId:'finish-only',identity:last.identity,
      packageDigest:refused.packageDigest,testRunId});
    assert.equal(ready.code,'documentation_synced',JSON.stringify(ready));
    assert.equal(ready.completion.run.status,'ready_to_finalize');assert.equal(ready.completion.run.historicalFinalized,false);
    assert.equal(ready.completion.project.status,'ready_to_finalize');
  }finally{readyRun.close();}
  const finished=await p.advance(last,lastExecution(),'resume');
  assert.equal(finished.code,'run_done',JSON.stringify(finished));
  assert.equal(finished.completion.project.status,'completed',JSON.stringify(finished.completion));
  assert.equal(finished.completion.run.status,'finalized');assert.equal(finished.completion.task.acceptanceProtection,'contract_v1');
  assert.equal(finished.completion.productAcceptance.status,'unknown');assert.equal(finished.completion.deployment.status,'unknown');
  assert.equal(status(p).state,'run_done');
});

// The executor as released before dropped-task cases were left out: the current
// module with that one rule neutralized, imported from a temporary copy.
async function releasedQaExecutor(){
  const source=fileURLToPath(new URL('../runtime/js/cm-ai/host-qa-executor.mjs',import.meta.url));
  const rule='const dropped=new Set(context.dropped);',text=fs.readFileSync(source,'utf8');
  assert.equal(text.split(rule).length,2,'the dropped-task rule is where this fixture expects it');
  const base=pathToFileURL(path.dirname(source)+path.sep).href;
  const released=text.replace(rule,'const dropped=new Set();')
    .replace(/'\.\.\/\.\.\/\.\.\//g,`'${new URL('../../../',base).href}`).replace(/from '\.\//g,`from '${base}`);
  const file=path.join(fs.mkdtempSync(path.join(isolated,'released-')),'host-qa-executor.mjs');fs.writeFileSync(file,released);
  return (await import(pathToFileURL(file).href)).createHostQaExecutor;
}

// 2026-10-08 aihot: 5.author-column's feature-completion QA (run author-column-T-010) asked the
// session about cases bound only to [DROPPED] tasks; they stayed BLOCKED and the project gate then
// held api-native-reading-T-008's finish. Recovery: --rerun-blocked-qa on the original run, then resume.
test('#17 an earlier BLOCKED round over dropped-task cases is recovered on its original run; the later run then finishes',async()=>{
  const p=project();
  const feature=path.join(p.specsDir,'1.work'),log=path.join(p.specsDir,'运行日志.jsonl');
  const rows=()=>fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
  const contract=JSON.parse(fs.readFileSync(path.join(feature,'test-cases.json')));
  // TC-001 is the live task's case; TC-002 (non-blocking browser) and TC-003 (blocking logic) are bound only to dropped T-001.
  contract.cases.push({...contract.cases[0],id:'TC-002',blocking:false,taskIds:['T-001']},
    {...contract.cases[0],id:'TC-003',kind:'logic',taskIds:['T-001']});
  fs.writeFileSync(path.join(feature,'test-cases.json'),JSON.stringify(contract));
  fs.writeFileSync(path.join(feature,'tasks.md'),'- [ ] ~~T-001: column work~~ `[DROPPED v2: 数据源未定，暂缓]`\n- [ ] T-002: fixture\n');
  p.reapprove();
  const asked=[];
  const firstExecution=createExecutor=>p.execution('1.work',{createExecutor,
    write:()=>fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=1;\n'),
    browser:async request=>{
      asked.push(request.case.id);
      // The feature is hidden: the session can only answer BLOCKED for the dropped task's case.
      if(request.case.id!=='TC-001')return {verdict:'BLOCKED',evidence:[],environment:request.environment,cleanup:'not_needed'};
      const shot=path.join(p.specsDir,'.reviews',`${request.case.id}-${asked.length}.txt`);fs.writeFileSync(shot,'observed');
      return {verdict:'PASS',evidence:[shot],environment:request.environment,cleanup:'not_needed'};}});
  const blocked=await p.advance(p.first,firstExecution(await releasedQaExecutor()),'create');
  assert.equal(blocked.code,'qa_result_blocked',JSON.stringify(blocked));assert.deepEqual(asked,['TC-001','TC-002']);
  const oldComplete=rows().find(row=>row.phase==='complete'&&row.run_id==='run-T-002');
  assert.deepEqual([oldComplete.result,oldComplete.case_count,oldComplete.passed,oldComplete.blocked],['BLOCKED',4,2,2]);
  // The recorded round is not reinterpreted: the project gate still reads it as BLOCKED.
  const last=p.definition('2.next','T-003',['b.mjs']);
  const lastExecution=()=>p.execution('2.next',{write:()=>fs.writeFileSync(path.join(p.codeProject,'b.mjs'),'export const b=1;\n')});
  const refused=await p.advance(last,lastExecution(),'create');
  assert.equal(refused.code,'project_qa_not_passed',JSON.stringify(refused));
  assert.deepEqual(refused.outstandingQa,[{feature:'1.work',runId:'run-T-002',taskId:'T-002',attempt:1,status:'qa_blocked'}]);
  const history=fs.readFileSync(log,'utf8'),oldReport=fs.readFileSync(oldComplete.report);
  // Its BLOCKED cases (a session BLOCKED answer, a logic case without a host) are rerun-eligible.
  const recovered=await p.advance(p.first,firstExecution(),'resume',{rerunBlockedQa:true});
  assert.equal(recovered.code,'run_done',JSON.stringify(recovered));
  assert.deepEqual(asked,['TC-001','TC-002','TC-001'],'the dropped task case is never asked again');
  assert(fs.readFileSync(log,'utf8').startsWith(history));assert.deepEqual(fs.readFileSync(oldComplete.report),oldReport);
  const superseded=rows().find(row=>row.phase==='superseded');
  assert.equal(superseded.previous_test_run_id,oldComplete.operation_id);assert.deepEqual(superseded.blocked_cases,['TC-002','TC-003']);
  const start=rows().filter(row=>row.phase==='start'&&row.run_id==='run-T-002').at(-1);
  assert.equal(start.attempt,2);assert.equal(start.previous_test_run_id,oldComplete.operation_id);
  assert.deepEqual(start.dropped_task_cases,[{id:'TC-002',taskIds:['T-001']},{id:'TC-003',taskIds:['T-001']}]);
  const complete=rows().filter(row=>row.phase==='complete'&&row.run_id==='run-T-002').at(-1);
  assert.deepEqual([complete.result,complete.case_count,complete.passed],['PASS',2,2]);
  const notApplicable=fs.readFileSync(complete.report,'utf8').split(/^## /m).find(part=>part.startsWith('not_applicable\n'));
  assert.deepEqual(JSON.parse(notApplicable.slice('not_applicable\n'.length)).map(item=>[item.id,item.verdict,item.reason]),
    [['TC-002','NOT_APPLICABLE','bound only to dropped tasks: T-001'],['TC-003','NOT_APPLICABLE','bound only to dropped tasks: T-001']]);
  const finished=await p.advance(last,lastExecution(),'resume');
  assert.equal(finished.code,'run_done',JSON.stringify(finished));assert.equal(status(p).state,'run_done');
});

test('#18 unreviewed tampering with the earlier task file still requires correction review and names the file',async()=>{
  const p=project();
  await p.advance(p.first,p.firstExecution(),'create');
  const last=p.definition('2.next','T-003',['b.mjs']);
  await p.advance(last,p.execution('2.next',{retrospective:lesson,write:()=>fs.writeFileSync(path.join(p.codeProject,'b.mjs'),'export const b=1;\n')}),'create');
  fs.appendFileSync(path.join(p.codeProject,'a.mjs'),'// unreviewed\n');
  p.state.browserUp=true;
  const locked=await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true});
  assert.equal(locked.code,'correction_review_required');assert.equal(locked.pendingAction,'none');
  assert.equal(locked.reason,'未经审查的改动：a.mjs');
});

test('#18 an unfinished later run is not a reviewed delivery',async()=>{
  const p=project();
  await p.advance(p.first,p.firstExecution(),'create');
  const last=p.definition('2.next','T-003',['b.mjs']);
  const pending=await p.advance(last,p.execution('2.next',{write:()=>fs.writeFileSync(path.join(p.codeProject,'b.mjs'),'export const b=1;\n'),
    verdict:()=>'changes_requested'}),'create');
  assert.notEqual(pending.state,'fixture_completed');
  p.state.browserUp=true;
  const locked=await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true});
  assert.equal(locked.code,'correction_review_required');assert.equal(locked.reason,'未经审查的改动：b.mjs');
});

test('#18 the root CM workflow config is editable after completion; an unreviewed extra file is not',async()=>{
  const p=project();
  await p.advance(p.first,p.firstExecution(),'create');
  // Needed for --auto-qa-fix: policies.auto_fix lives in the project config.
  fs.writeFileSync(path.join(p.codeProject,'.cm-workflow.yml'),'version: 1\npolicies:\n  auto_fix: auto\n');
  fs.writeFileSync(path.join(p.codeProject,'notes.txt'),'unreviewed\n');
  p.state.browserUp=true;
  const locked=await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true});
  assert.equal(locked.code,'correction_review_required');assert.equal(locked.reason,'未经审查的改动：notes.txt');
  fs.rmSync(path.join(p.codeProject,'notes.txt'));
  const recovered=await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true});
  assert.equal(recovered.code,'context_refreshed',JSON.stringify(recovered));
  assert.equal(status(p).state,'qa_passed');
});

test('#18 reviewed transitions apply in durable review order, whatever the discovery order, each from its reviewed before-state',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(isolated,'drift-')));
  const identity=runId=>({repositoryId:'drift',runId,taskId:`T-${runId}`,attempt:1});
  fs.writeFileSync(path.join(root,'a.mjs'),'a0\n');fs.writeFileSync(path.join(root,'b.mjs'),'b0\n');fs.writeFileSync(path.join(root,'req.md'),'r\n');
  const own=captureReviewBaseline({root,identity:identity('own'),scope:['a.mjs'],requirements:['req.md']});
  const check=[{id:'c',command:['true'],outcome:'passed',exitCode:0,evidence:'ok'}];
  fs.writeFileSync(path.join(root,'a.mjs'),'a1\n');
  const ownPackage=createReviewPackage({root,baseline:own,checks:check});
  // The parent's own approving review happened at t=10.
  const delivery=(runId,edit,reviewedAt)=>{
    const baseline=captureReviewBaseline({root,identity:identity(runId),scope:['b.mjs'],requirements:['req.md']});
    fs.writeFileSync(path.join(root,'b.mjs'),edit);
    return {runId,packages:[{pkg:createReviewPackage({root,baseline,checks:check}),reviewedAt}]};
  };
  const second=delivery('second','b1\n',20),third=delivery('third','b2\n',30);
  const composed=own.files.map(file=>file.path==='a.mjs'?ownPackage.changes[0].after:file);
  const explain=(deliveries,after=10)=>explainReviewedDrift({root,baseline:own,composed,ownScope:['a.mjs'],deliveries,after});
  explain([second,third]);explain([third,second]);
  // Without the intermediate delivery the later transition's before-state never matches.
  assert.throws(()=>explain([third]),error=>error.code==='fix_current_code_unexplained'&&error.paths.join()==='b.mjs');
  // Deliveries reviewed before the parent, or with no review time, never count.
  assert.throws(()=>explain([second,third],25),error=>error.paths.join()==='b.mjs');
  assert.throws(()=>explain([second,third],null),error=>error.paths.join()==='b.mjs');
  // A reviewed transition cannot explain content it did not produce.
  fs.writeFileSync(path.join(root,'b.mjs'),'bX\n');
  assert.throws(()=>explain([second,third]),error=>error.paths.join()==='b.mjs');
  fs.writeFileSync(path.join(root,'b.mjs'),'b2\n');
  // The CM config is tolerated only outside the run's own scope.
  fs.writeFileSync(path.join(root,'.cm-workflow.yml'),'version: 1\n');explain([second,third]);
  assert.throws(()=>explainReviewedDrift({root,baseline:own,composed,ownScope:['a.mjs','.cm-workflow.yml'],deliveries:[second,third],after:10}),
    error=>error.paths.join()==='.cm-workflow.yml');
});

test('#18 an unreviewed rollback never passes: A reviewed, later A->B and B->A, then a hand edit back to B',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(isolated,'rollback-')));
  const identity=runId=>({repositoryId:'rollback',runId,taskId:`T-${runId}`,attempt:1});
  const check=[{id:'c',command:['true'],outcome:'passed',exitCode:0,evidence:'ok'}];
  fs.writeFileSync(path.join(root,'a.mjs'),'A\n');fs.writeFileSync(path.join(root,'req.md'),'r\n');
  const change=(runId,content)=>{
    const baseline=captureReviewBaseline({root,identity:identity(runId),scope:['a.mjs'],requirements:['req.md']});
    fs.writeFileSync(path.join(root,'a.mjs'),content);
    return {baseline,pkg:createReviewPackage({root,baseline,checks:check})};
  };
  // An old task A->B reviewed at 5, the parent B->A at 10, later tasks A->B (20) and B->A (30).
  const old=change('old','B\n'),parent=change('parent','A\n'),toB=change('to-b','B\n'),toA=change('to-a','A\n');
  const composed=parent.baseline.files.map(file=>file.path==='a.mjs'?parent.pkg.changes[0].after:file);
  const deliveries=[{runId:'to-a',packages:[{pkg:toA.pkg,reviewedAt:30}]},{runId:'old',packages:[{pkg:old.pkg,reviewedAt:5}]},
    {runId:'to-b',packages:[{pkg:toB.pkg,reviewedAt:20}]}];
  const explain=(list=deliveries)=>explainReviewedDrift({root,baseline:parent.baseline,composed,ownScope:['a.mjs'],deliveries:list,after:10});
  explain();
  // The hand edit back to B: every reviewed A->B is either before the parent or already applied.
  fs.writeFileSync(path.join(root,'a.mjs'),'B\n');
  assert.throws(()=>explain(),error=>error.code==='fix_current_code_unexplained'&&error.paths.join()==='a.mjs');
  // A later dead end A->X undone by hand is an unreviewed rollback too, and it breaks every delivery after it.
  fs.writeFileSync(path.join(root,'a.mjs'),'A\n');
  const deadEnd=change('dead-end','X\n');fs.writeFileSync(path.join(root,'a.mjs'),'A\n');
  const afterIt=change('after-it','C\n');
  const withDeadEnd=[...deliveries,{runId:'dead-end',packages:[{pkg:deadEnd.pkg,reviewedAt:40}]},
    {runId:'after-it',packages:[{pkg:afterIt.pkg,reviewedAt:50}]}];
  assert.throws(()=>explain(withDeadEnd),error=>error.code==='fix_current_code_unexplained'&&error.paths.join()==='a.mjs');
  explain([...deliveries,{runId:'after-it',packages:[{pkg:afterIt.pkg,reviewedAt:50}]}]);
});

test('#18 one 13-file delivery and 13 later one-file deliveries on the same files apply in order, quickly',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(isolated,'wide-')));
  const identity=runId=>({repositoryId:'wide',runId,taskId:`T-${runId}`,attempt:1});
  const check=[{id:'c',command:['true'],outcome:'passed',exitCode:0,evidence:'ok'}];
  const names=Array.from({length:13},(_,index)=>`f${String(index).padStart(2,'0')}.mjs`);
  for(const name of [...names,'own.mjs'])fs.writeFileSync(path.join(root,name),'0\n');fs.writeFileSync(path.join(root,'req.md'),'r\n');
  const change=(runId,scope,content)=>{
    const baseline=captureReviewBaseline({root,identity:identity(runId),scope,requirements:['req.md']});
    for(const name of scope)fs.writeFileSync(path.join(root,name),content);
    return {runId,baseline,pkg:createReviewPackage({root,baseline,checks:check})};
  };
  const parent=change('parent',['own.mjs'],'1\n'),wide=change('wide',names,'1\n');
  const narrow=names.map((name,index)=>change(`n${String(index).padStart(2,'0')}`,[name],'2\n'));
  const composed=parent.baseline.files.map(file=>file.path==='own.mjs'?parent.pkg.changes[0].after:file);
  const deliveries=[...narrow.map((item,index)=>({runId:item.runId,packages:[{pkg:item.pkg,reviewedAt:30+index}]})).reverse(),
    {runId:'wide',packages:[{pkg:wide.pkg,reviewedAt:20}]}];
  const started=process.hrtime.bigint();
  explainReviewedDrift({root,baseline:parent.baseline,composed,ownScope:['own.mjs'],deliveries,after:10});
  assert.ok(Number(process.hrtime.bigint()-started)/1e6<5000);
  // One more unreviewed edit among them is still named.
  fs.writeFileSync(path.join(root,names[7]),'3\n');
  assert.throws(()=>explainReviewedDrift({root,baseline:parent.baseline,composed,ownScope:['own.mjs'],deliveries,after:10}),
    error=>error.paths.join()===names[7]);
});

test('#18 a permission-only change to the delivered file still requires correction review',{skip:process.platform==='win32'},async()=>{
  const p=project();
  await p.advance(p.first,p.firstExecution(),'create');
  fs.chmodSync(path.join(p.codeProject,'a.mjs'),0o755);
  p.state.browserUp=true;
  const locked=await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true});
  assert.equal(locked.code,'correction_review_required');assert.equal(locked.reason,'未经审查的改动：a.mjs');
  fs.chmodSync(path.join(p.codeProject,'a.mjs'),0o644);
  assert.equal((await p.advance(p.first,p.firstExecution(),'resume',{rerunBlockedQa:true})).code,'context_refreshed');
});

// Review q1: a periodic QA leaves browser cases to the feature-completion QA; a feature
// whose last task was finished outside N6 never had it, so that PASS does not close it.
test('a terminal feature whose latest PASS was a periodic QA with deferred browser cases stays outstanding',()=>{
  const specsDir=fs.mkdtempSync(path.join(isolated,'periodic-'));
  const base={schema_version:1,workflow:'cm-ai',node:'N6',feature:'1.work',repository_id:'r',run_id:'run-5',task:'T-005',
    attempt:1,package_digest:'a'.repeat(64)};
  const rows=deferred=>[{...base,event:'qa',decision_id:'qa-5',status:'triggered',reason:'five_tasks_without_qa'},
    {...base,event:'test_run',qa_decision_id:'qa-5',operation_id:'t-5',phase:'start',...(deferred?{periodic_deferred_cases:[{id:'TC-002'}]}:{})},
    {...base,event:'test_run',qa_decision_id:'qa-5',operation_id:'t-5',phase:'complete',result:'PASS'}];
  const write=deferred=>fs.writeFileSync(path.join(specsDir,'运行日志.jsonl'),rows(deferred).map(row=>JSON.stringify(row)).join('\n')+'\n');
  write(true);
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}]}).map(item=>item.status),['qa_periodic_only']);
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:2}]}),[]);
  const inspected=outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],inspect:()=>({status:'passed'})});
  assert.deepEqual(inspected.map(item=>item.status),['qa_periodic_only']);
  // Review q2: the run finalizing the project is checked too (its own evidence check
  // only asks for a PASS).
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],currentRunId:'run-5',
    inspect:()=>({status:'passed'})}).map(item=>item.status),['qa_periodic_only']);
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:1}],currentRunId:'run-5'}),[]);
  fs.rmSync(path.join(specsDir,'运行日志.jsonl'));write(false);
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}]}),[]);
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],currentRunId:'run-5'}),[]);
});

test('#17 a feature completed outside N6 has no completion QA and blocks run_done',async()=>{
  const p=project();
  // T-002 was ticked by hand: no run, no QA row for 1.work.
  const tasks=path.join(p.specsDir,'1.work','tasks.md');
  fs.writeFileSync(tasks,fs.readFileSync(tasks,'utf8').replace('- [ ] T-002','- [x] T-002'));
  const admission=inspectCmAiAdmission({specsDir:p.specsDir,codeProject:p.codeProject});
  assert.match(admission.warnings.find(line=>line.includes('QA 未通过')),/1\.work（任务已全部完成，但没有 QA 记录）/);
  const last=p.definition('2.next','T-003',['b.mjs']);
  const refused=await p.advance(last,p.execution('2.next',{write:()=>fs.writeFileSync(path.join(p.codeProject,'b.mjs'),'export const b=1;\n')}),'create');
  assert.equal(refused.code,'project_qa_not_passed',JSON.stringify(refused));
  assert.deepEqual(refused.outstandingQa,[{feature:'1.work',runId:null,taskId:null,attempt:null,status:'qa_missing'}]);
  assert.notEqual(status(p).state,'run_done');
});

test('#17 a skip is fine while tasks remain, but a terminal feature whose latest decision is a skip blocks run_done',async()=>{
  const p=project();
  const tasks=path.join(p.specsDir,'1.work','tasks.md');
  fs.writeFileSync(tasks,'- [ ] T-001: first (AC-001)\n- [ ] T-002: fixture\n');p.reapprove();
  const first=p.definition('1.work','T-001',['a.mjs']);
  const skipped=await p.advance(first,p.execution('1.work',{write:()=>fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=1;\n'),
    decision:{status:'skipped',reason:'no_fixed_trigger',score:null}}),'create');
  assert.equal(skipped.code,'context_refreshed',JSON.stringify(skipped));
  const midway=inspectCmAiAdmission({specsDir:p.specsDir,codeProject:p.codeProject});
  assert.equal(midway.nextTask.id,'T-002');assert(!midway.warnings.some(line=>line.includes('QA 未通过')),JSON.stringify(midway.warnings));
  // The feature's final task is then finished outside the workflow.
  fs.writeFileSync(tasks,fs.readFileSync(tasks,'utf8').replace('- [ ] T-002','- [x] T-002'));
  const last=p.definition('2.next','T-003',['b.mjs']);
  const refused=await p.advance(last,p.execution('2.next',{write:()=>fs.writeFileSync(path.join(p.codeProject,'b.mjs'),'export const b=1;\n')}),'create');
  assert.equal(refused.code,'project_qa_not_passed',JSON.stringify(refused));
  assert.deepEqual(refused.outstandingQa,[{feature:'1.work',runId:'run-T-001',taskId:'T-001',attempt:1,status:'qa_skipped'}]);
});

// AI潮 2026-10 batches: an iOS task check already ran the full unit and UI suites on the
// reviewed package; the QA round ran the identical command again for minutes. reuseCheck
// lets a QA command take that passed check while the code root still matches the package.
test('qaCompletionChecks returns the reviewed checks only while the code root matches the package',async()=>{
  const p=project(),identity=p.first.identity;
  const terminal=(request,result)=>({version:1,invocationId:request.invocationId,
    contextId:request.contextId,provider:request.provider,effectiveModel:'fixture',status:'succeeded',accepted:true,result});
  const checks=[{id:'syntax',command:[process.execPath,'--check','a.mjs'],outcome:'passed',exitCode:0,evidence:'fixture'}];
  const runner=createTaskRunner({root:p.codeProject,identity,scope:p.first.scope,requirements:p.first.requirements,
    excludedContexts:['control'],timeoutMs:5000,
    developer:{provider:'codex',requestedModel:'fixture',contextId:'developer',run:request=>{
      fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=1;\n');
      return terminal(request,{outcome:'implemented'});}},
    reviewers:[{id:'reviewer',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-one','review-two'],run:request=>terminal(request,{verdict:'approved',
        packageDigest:request.payload.reviewPackage.packageDigest,examinedPaths:reviewPaths(request.payload.reviewPackage),
        findings:[],summary:'Synthetic review'})}],
    check:()=>checks,commit:()=>({outcome:'fixture_completed'})});
  const effect=kind=>({version:1,id:`${kind}-1`,identity,kind});
  await runner.executeEffect(effect('develop'));
  const reviewed=await runner.executeEffect(effect('review'));
  assert.throws(()=>runner.qaCompletionChecks(reviewed.packageDigest),{code:'stale_qa'});
  const completed=await runner.executeEffect(effect('complete'));
  assert.equal(completed.state,'fixture_completed',JSON.stringify(completed));
  assert.deepEqual(runner.qaCompletionChecks(completed.packageDigest),checks);
  const wrongDigest=(completed.packageDigest[0]==='0'?'1':'0')+completed.packageDigest.slice(1);
  assert.throws(()=>runner.qaCompletionChecks(wrongDigest),{code:'stale_qa'});
  // The code root moved on after completion: the checks no longer speak for it.
  fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=3;\n');
  assert.throws(()=>runner.qaCompletionChecks(completed.packageDigest));
  assert.equal(runner.status().state,'fixture_completed');
});

test('a QA command with reuseCheck takes the identical passed task check; anything else runs and says why',async()=>{
  for(const [name,command,expected] of [
    ['reused','syntax',null],
    ['other command',null,'command_differs'],
    ['unknown check','missing','check_not_in_package']]){
    const p=project();p.state.browserUp=true;
    const qaCommand={id:'unit',command:[process.execPath,'--check',name==='other command'?'b.mjs':'a.mjs'],caseIds:[],reuseCheck:command??'syntax'};
    const createExecutor=options=>createHostQaExecutor({...options,commands:[qaCommand]});
    const done=await p.advance(p.first,p.execution('1.work',{createExecutor,
      write:()=>fs.writeFileSync(path.join(p.codeProject,'a.mjs'),'export const a=1;\n')}),'create');
    assert.notEqual(done.code,'qa_result_blocked',`${name}: ${JSON.stringify(done)}`);
    const start=fs.readFileSync(path.join(p.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
      .filter(row=>row.event==='test_run'&&row.phase==='start').at(-1);
    const report=fs.readFileSync(path.join(p.specsDir,'.reviews',`${start.operation_id}-execution.md`),'utf8');
    const row=report.split(/^## /m).slice(1).map(part=>JSON.parse(part.slice(part.indexOf('\n')+1))).find(item=>item.id==='unit');
    assert.equal(row.verdict,'PASS',name);
    if(expected===null){
      assert.equal(row.reusedCheck,'syntax');assert.equal(row.reuseUnavailable,undefined);
      assert.match(row.evidence[0],/^reused task check syntax of reviewed package [0-9a-f]{12}: /);
    }else{assert.equal(row.reusedCheck,undefined,name);assert.equal(row.reuseUnavailable,expected,name);}
  }
});

// 2026-12-07: a pipeline that leaves QA to a later stage creates its runs with policy
// qa:"external". The finished feature's skip by policy is not this gate's to hold, or the
// next feature could never reach run_done; an ordinary skip of a finished feature still is.
test('a terminal feature skipped by policy qa:"external" is not outstanding; an ordinary skip still is',()=>{
  const specsDir=fs.mkdtempSync(path.join(isolated,'external-'));
  const row=reason=>({schema_version:1,workflow:'cm-ai',node:'N6',feature:'1.work',repository_id:'r',run_id:'run-1',task:'T-001',
    attempt:1,package_digest:'a'.repeat(64),event:'qa',decision_id:'qa-1',status:'skipped',reason,score:null,at:'2026-12-07T00:00:00+00:00'});
  const write=reason=>fs.writeFileSync(path.join(specsDir,'运行日志.jsonl'),JSON.stringify(row(reason))+'\n');
  const outstanding=(verifyPolicySkip=null)=>outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],currentRunId:'another-run',
    verifyPolicySkip}).map(item=>item.status);
  const rewrite=reason=>{fs.rmSync(path.join(specsDir,'运行日志.jsonl'),{force:true});write(reason);};
  rewrite('external_qa:feature_complete');assert.deepEqual(outstanding(),[]);
  // Where run_done is gated the owner check decides: the row's own words are not enough
  // (Codex review: a row from a legacy or disabled run, or from no run, must not exempt).
  const seen=[];
  assert.deepEqual(outstanding(input=>{seen.push(input);return true;}),[]);
  assert.deepEqual(seen.map(input=>[input.specsDir,input.row.run_id,input.row.reason]),[[specsDir,'run-1','external_qa:feature_complete']]);
  // A feature-completion skip that fails the check is named as such, with the reason.
  assert.deepEqual(outstanding(()=>false),['qa_policy_skip_unverified']);
  const named=outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],currentRunId:'another-run',verifyPolicySkip:()=>'原运行 run-1 的存档读不出'});
  assert.match(describeOutstandingQa(named[0]),/1\.work（T-001 \/ run run-1：按策略 qa:"external" 的功能收尾跳过无法核实：原运行 run-1 的存档读不出）/);
  // This fixture has no run store at all, so the real owner check refuses it.
  assert.deepEqual(outstanding(explainExternalQaSkip),['qa_policy_skip_unverified']);
  assert.match(explainExternalQaSkip({specsDir,row:row('external_qa:feature_complete')}),/原运行 run-1 的存档读不出/);
  // Codex review r3: a row of another repository never exempts the caller's project.
  assert.equal(explainExternalQaSkip({specsDir,row:row('external_qa:feature_complete'),repositoryId:'another'}),'记录属于另一个仓库的运行');
  // Codex review: an earlier skip of the feature (fifth task, registered path) does not
  // stand in for the feature-completion QA of a last task that never reached N6.
  for(const reason of ['external_qa:five_tasks_without_qa','external_qa:api,five_tasks_without_qa']){
    rewrite(reason);assert.deepEqual(outstanding(),['qa_skipped'],reason);assert.deepEqual(outstanding(()=>true),['qa_skipped'],reason);
  }
  rewrite('no_fixed_trigger');assert.deepEqual(outstanding(),['qa_skipped']);
  // The bare prefix names no trigger: not a policy skip.
  rewrite('external_qa:');assert.deepEqual(outstanding(),['qa_skipped']);
  // Codex review r2: the caller's own run is held to the same rule. A mid-feature skip by
  // policy does not close a feature whose later tasks were finished outside N6, and the
  // feature-completion skip must pass the owner check; an ordinary skip of the caller's
  // own run is left to its own evidence gate, as before.
  const own=verifyPolicySkip=>outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],currentRunId:'run-1',verifyPolicySkip})
    .map(item=>[item.runId,item.status]);
  rewrite('external_qa:five_tasks_without_qa');assert.deepEqual(own(()=>true),[['run-1','qa_skipped']]);
  // The item says it is a mid-feature policy skip, so the closeout reason points at the feature's last task.
  assert.equal(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:0}],currentRunId:'another-run',verifyPolicySkip:()=>true})[0].midFeaturePolicySkip,true);
  rewrite('external_qa:feature_complete');assert.deepEqual(own(()=>true),[]);assert.deepEqual(own(()=>false),[['run-1','qa_policy_skip_unverified']]);
  rewrite('no_fixed_trigger');assert.deepEqual(own(()=>false),[]);
  // While tasks remain, any skip is fine as before.
  rewrite('external_qa:five_tasks_without_qa');
  assert.deepEqual(outstandingFeatureQa({specsDir,features:[{name:'1.work',pending:1}],verifyPolicySkip:()=>false}),[]);
});
