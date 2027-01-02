// Rewriting the test or the repair in the same run before any review.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openFixExecution,fixRewriteTarget,MAX_FIX_REWRITES} from '../runtime/js/cm-fix/execution.mjs';
import {openExecutionStore} from '../runtime/js/cm-ai/execution-store.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {startFixRun} from '../runtime/js/cm-fix/start.mjs';
import {createHostReviewAuthority} from '../runtime/js/cm-ai/host-review-authority.mjs';
import {fixFinalReviewConfiguration} from '../runtime/js/cm-fix/final-review.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {fixHandoffEvidence,fixDefectHandoffEvidence} from '../runtime/js/cm-fix/handoff.mjs';
import {verifyFixRedEvidence} from '../runtime/js/cm-fix/red-test.mjs';
import {prepareFixRepair} from '../runtime/js/cm-fix/repair.mjs';
import {prepareFixTestAuthor} from '../runtime/js/cm-fix/test-author.mjs';
import {TYPE_INTENT} from '../runtime/js/cm-fix/test-type-recovery.mjs';
import {fixProgress} from '../runtime/js/cm-fix/progress.mjs';
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';

// Never write the real ~/.cm-workflow home or its global log from this suite.
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-fix-rewrite-home-'));
const saved={CM_WORKFLOW_HOME:process.env.CM_WORKFLOW_HOME,CM_WORKFLOW_LOG_HOME:process.env.CM_WORKFLOW_LOG_HOME};
process.env.CM_WORKFLOW_HOME=path.join(isolatedHome,'home');process.env.CM_WORKFLOW_LOG_HOME=path.join(isolatedHome,'logs');
after(()=>{
  for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  fs.rmSync(isolatedHome,{recursive:true,force:true});
});

const RED="import {value} from './value.mjs';if(value!==2){console.error('BUG');process.exit(1)}\n";
const GREEN='process.exit(0);\n',WRONG="console.error('typo');process.exit(1);\n",HANG='setInterval(()=>{},1000);\n';
const ORIGINAL='export const value=1;\n',FIXED='export const value=2;\n',NOT_FIXED='export const value=3;\n',BREAKS="export const value=2;export const old='broken';\n";
const ok={authorized:true,reason:'The previous attempt was wrong'};
const PREVIEW=fileURLToPath(new URL('./cm-fix-command-correction.mjs',import.meta.url));
// tests / repairs: what each authoring or repair answer writes, in order; the last one repeats.
async function fixture(t,{tests=[RED],repairs=[FIXED],testAuthor=true,jest=false,existing=null,verdict='approved',extra={},jestError='Error: Could not find a config file based on provided values:',redArgs=[]}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fix-rewrite-'))),cwd=path.join(root,'code'),specsRoot=path.join(root,'specs');
  fs.mkdirSync(cwd);fs.mkdirSync(specsRoot);
  const write=(file,text)=>{fs.mkdirSync(path.dirname(path.join(cwd,file)),{recursive:true});fs.writeFileSync(path.join(cwd,file),text);};
  write('value.mjs',ORIGINAL);write('requirements.md','Value must be 2');write('reproduce.mjs',RED);
  write('existing.mjs',existing??"import * as all from './value.mjs';if(all.old)process.exit(1);\n");
  write('.cm-workflow.json',JSON.stringify({version:1,policies:{delivery:'diff'}}));
  let command=[process.execPath,'red.mjs'];
  if(jest){
    write('app/package.json',JSON.stringify({jest:{}}));
    // Configuration-discovery fixture only, not an actual Jest installation.
    write('app/node_modules/jest/bin/jest.js',`if(!process.argv.includes('--config')){console.error(${JSON.stringify(jestError)}+'\\ncwd: "'+process.cwd()+'"');process.exit(1)}import(process.cwd()+'/red.mjs');`);
    command=[process.execPath,'app/node_modules/jest/bin/jest.js','--rootDir','app'];
  }
  if(!testAuthor)write('red.mjs',tests[0]);
  const failure={exitCode:1,outputIncludes:'BUG'},identity={repositoryId:'fixture',runId:'rewrite-run',taskId:'T-FIX-rewrite',attempt:1};
  const configuration={hostContextId:'host',defect:'Wrong value',
    causeReview:{reviewerId:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'synthetic',contextId:'review-context',excludedThreadIds:[]},
    reproduction:{cwd,command:[process.execPath,'reproduce.mjs'],expectedFailure:failure,timeoutMs:1500},
    ...(testAuthor?{testAuthor:{requirements:['requirements.md']}}:{}),
    redTest:{cwd,testFiles:['red.mjs'],command:[...command,...redArgs],expectedFailure:failure,timeoutMs:1500},
    baseline:{cwd,testFiles:['existing.mjs'],commands:[{id:'existing',command:[process.execPath,'existing.mjs']}],timeoutMs:1500},
    repair:{scope:['value.mjs'],requirements:['requirements.md']},
    walkthrough:{timeoutMs:1500,flows:[{id:'value-flow',modules:['value'],kind:'commands',steps:['Read value'],expected:['Value is 2'],command}]},...extra};
  const learning={files:[],contextDigest:digest([]),application:{contextDigest:digest([]),status:'no_relevant_lesson',summary:'Fixture'}};
  let authored=0,repaired=0;const next=(list,index)=>list[Math.min(index,list.length-1)],packages=[];
  const bridge={async call(kind){
    if(kind==='fix_diagnose')return {status:'diagnosed',rootCause:'Wrong value',affectedPaths:['value.mjs'],affectedModules:['value'],plan:'Correct value',
      crossLayer:false,investigation:{discardedAlternatives:[],boundaryAnalysis:null}};
    if(kind==='fix_test_author'){write('red.mjs',next(tests,authored++));return {outcome:'authored'};}
    if(kind==='fix_repair'){write('value.mjs',next(repairs,repaired++));return {outcome:'repaired'};}
    assert.equal(kind,'fix_retrospective');return {status:'no_new_lesson',candidates:[],reason:null};
  }};
  const cfg=fixFinalReviewConfiguration(configuration);
  const authority=createHostReviewAuthority({hostContextId:cfg.hostContextId,reviewerId:cfg.reviewer.reviewerId,adapterId:cfg.reviewer.adapterId,decide:async()=>({status:'approved'})});
  const finalReview={authorize:authority.authorize,async run(request,{onEvent}){
    const pkg=request.payload.reviewPackage;packages.push(pkg);
    for(const event of [{event:'thread.started',provider_thread:`review-${packages.length}`},{event:'turn.started',item_type:null},{event:'item.completed',item_type:'agent_message'},
      {event:'turn.completed',item_type:null},{event:'process_closed',exit_code:0,signal:null,timed_out:false}])onEvent(event);
    return {status:'succeeded',value:{verdict,packageDigest:pkg.packageDigest,examinedPaths:reviewPaths(pkg),summary:'Synthetic',
      findings:verdict==='approved'?[]:[{id:'F1',severity:'P2',path:'value.mjs',message:'Revise value',evidence:'Fixture'}]}};
  }};
  const options={specsRoot,identity,configuration},dependencies={bridge,prepare:async()=>learning,assertReviewReady(){},finalReview};
  let owner=openFixExecution({...options,create:true},dependencies);
  t.after(()=>{owner?.close();fs.rmSync(root,{recursive:true,force:true});});
  startFixRun(options);
  const statePath=path.join(specsRoot,'.reviews/.execution',identity.runId,'state.json'),state=()=>JSON.parse(fs.readFileSync(statePath));
  const open=()=>{owner=openFixExecution({...options,create:false},dependencies);return owner;};
  const f={cwd,specsRoot,identity,configuration,learning,write,packages,authority,bytes:()=>fs.readFileSync(statePath),records:()=>state().records,
    get owner(){return owner;},reopen(){owner.close();return open();},
    restore(bytes){owner?.close();fs.writeFileSync(statePath,bytes);return open();},
    append(id,kind,payload){
      owner.close();owner=null;const {identity:run,fingerprints}=state();
      const store=openExecutionStore({specsRoot,identity:run,fingerprints,create:false});
      try{store.append({id,kind,payload,expectedRevision:store.snapshot().revision});}finally{store.close();}
      return open();
    },
    handoff:attempt=>JSON.parse(fs.readFileSync(path.join(specsRoot,'.reviews',`fix-rewrite-T-FIX-rewrite-a${attempt}-handoff.json`)))};
  await owner.advance({authorized:true});
  return f;
}
const author=async f=>{await f.owner.authorTests({authorized:true});return (await f.owner.runRedTest({authorized:true})).stage;};
const repair=async f=>{await f.owner.repair({authorized:true});return (await f.owner.runRegression({authorized:true})).stage;};
const toRepair=async f=>{assert.equal(await author(f),'baseline_required');assert.equal((await f.owner.captureBaseline({authorized:true})).stage,'repair_required');};
async function toReview(f){
  assert.equal((await f.owner.retrospect()).stage,'handoff_ready');assert.equal(f.owner.createHandoff().stage,'final_review_required');
  const pkg=f.owner.finalReviewPackage();
  await f.authority.hostDecisionProvider.decide({identity:pkg.identity,packageDigest:pkg.packageDigest},new AbortController().signal);
  assert.equal((await f.owner.reviewFinal()).stage,'final_review_evidence_required');
  return f.owner.publishReview().stage;
}
async function toCompleted(f){
  assert.equal(await toReview(f),'completion_gate_required');
  assert.equal(f.owner.checkCompletionGate().stage,'post_review_regression_required');
  assert.equal((await f.owner.runRegression({authorized:true,postReview:true})).stage,'closeout_required');
  assert.equal((await f.owner.runWalkthrough({authorized:true})).stage,'closeout_required');
  const done=await f.owner.finish({authorized:true,cooperative:true});
  assert.equal(done.stage,'completed');assert.equal(done.completionEligible,true);
}
function refused(f,code,input=ok){
  const before=f.bytes();
  assert.throws(()=>f.owner.rewriteStep(input),{code});
  assert.deepEqual(f.bytes(),before,`${code} must not write`);
}
const events=f=>fs.readFileSync(path.join(f.specsRoot,'运行日志.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.event==='rerun');
const rewriteRows=handoff=>handoff.evidence.filter(row=>row.startsWith('fix rewrite history '));

test('TC-001/TC-007 a test that failed the wrong way and a repair that did not hold are rewritten in one run, which completes',async t=>{
  const f=await fixture(t,{tests:[WRONG,RED],repairs:[NOT_FIXED,FIXED]});
  assert.equal(await author(f),'red_test_not_confirmed');
  assert.deepEqual(f.owner.status().rewrite,{target:'test_author',used:0,limit:MAX_FIX_REWRITES});
  const history=f.records(),oldOutput=f.owner.status().redTest.output,oldBytes=fs.readFileSync(path.join(f.specsRoot,oldOutput.path));
  const rewritten=f.owner.rewriteStep({...ok,reason:'Assertion printed the wrong text'});
  assert.equal(rewritten.stage,'test_author_required');assert.deepEqual(rewritten.rewrites,{test_author:1});assert.equal(rewritten.redTest,null);
  await toRepair(f);
  assert.match(f.owner.status().redTest.output.path,/-retry-1\.md$/);
  assert.equal(await repair(f),'regression_blocked');assert.equal(f.owner.status().regression.status,'defect_remaining');
  assert.equal(f.owner.rewriteStep({...ok,reason:'Wrong constant'}).stage,'repair_required');
  assert.equal(await repair(f),'handoff_required');
  assert.deepEqual(f.records().slice(0,history.length),history);
  assert.deepEqual(fs.readFileSync(path.join(f.specsRoot,oldOutput.path)),oldBytes);
  await toCompleted(f);
  const change=file=>f.packages[0].changes.find(row=>row.path===file),text=file=>Buffer.from(file.contentBase64,'base64').toString();
  assert.equal(text(change('value.mjs').before),ORIGINAL);assert.equal(text(change('value.mjs').after),FIXED);
  assert.equal(change('red.mjs').before,null);assert.equal(text(change('red.mjs').after),RED);
  assert.deepEqual(events(f).map(({phase,reason})=>[phase,reason]),[['test_author','Assertion printed the wrong text'],['repair','Wrong constant']]);
  const rows=rewriteRows(f.handoff(1));assert.equal(rows.length,1);
  const listed=JSON.parse(rows[0].slice(rows[0].indexOf('[')));
  assert.deepEqual(listed.map(({target,reason})=>[target,reason]),[['test_author','Assertion printed the wrong text'],['repair','Wrong constant']]);
  assert.deepEqual([listed[0].failure.status,listed[0].failure.exitCode,listed[0].failure.signatureMatched,listed[0].failure.output],['not_red',1,false,oldOutput]);
  assert.deepEqual(listed[1].failure,{status:'defect_remaining',redTest:'failed',baseline:[{id:'existing',status:'still_passed'}]});
  assert.equal(f.reopen().status().stage,'completed');
});

test('TC-002 a test that never exits can be rewritten',async t=>{
  const f=await fixture(t,{tests:[HANG,RED]});
  assert.equal(await author(f),'red_test_blocked');
  assert.equal(f.owner.rewriteStep({...ok,reason:'The test left a timer running'}).stage,'test_author_required');
  await toRepair(f);
});

test('TC-004 a repair that breaks a passing test can be rewritten',async t=>{
  const f=await fixture(t,{repairs:[BREAKS,FIXED]});await toRepair(f);
  assert.equal(await repair(f),'regression_blocked');assert.equal(f.owner.status().regression.status,'regressed');
  assert.equal(f.owner.rewriteStep(ok).stage,'repair_required');
  assert.equal(await repair(f),'handoff_required');
});

test('TC-005 each target is rewritten at most twice',async t=>{
  const tests=await fixture(t,{tests:[GREEN]});
  const repairs=await fixture(t,{repairs:[NOT_FIXED]});await toRepair(repairs);
  for(const [f,again,target] of [[tests,author,'test_author'],[repairs,repair,'repair']]){
    for(let used=0;used<2;used++){await again(f);assert.equal(f.owner.status().rewrite.used,used);f.owner.rewriteStep(ok);}
    await again(f);
    assert.deepEqual(f.owner.status().rewrite,{target,used:2,limit:2});
    refused(f,'fix_rewrite_limit');
  }
});

test('TC-006 authorization, reason and state are checked before anything is written',async t=>{
  const f=await fixture(t,{tests:[GREEN]});await author(f);
  refused(f,'fix_rewrite_authorization_required',{reason:'x'});
  for(const reason of [undefined,'','  ','x'.repeat(1001),'two\nlines'])refused(f,'fix_rewrite_reason_required',{authorized:true,reason});

  const confirmed=await fixture(t);refused(confirmed,'fix_rewrite_unavailable');await toRepair(confirmed);refused(confirmed,'fix_rewrite_unavailable');
  const given=await fixture(t,{testAuthor:false,tests:[GREEN]});
  assert.equal((await given.owner.runRedTest({authorized:true})).stage,'red_test_not_confirmed');refused(given,'fix_rewrite_unavailable');
  const unclear=await fixture(t,{existing:'process.exit(1);\n'});await toRepair(unclear);
  assert.equal(await repair(unclear),'regression_blocked');assert.equal(unclear.owner.status().regression.status,'inconclusive');refused(unclear,'fix_rewrite_unavailable');
  const notRun=await fixture(t,{repairs:['await new Promise(()=>setInterval(()=>{},1000));export const value=2;\n']});await toRepair(notRun);
  assert.equal(await repair(notRun),'regression_blocked');assert.equal(notRun.owner.status().regression.status,'blocked');refused(notRun,'fix_rewrite_unavailable');
});

test('TC-006 visual defects, QA sub-runs, later rounds and corrected runs have no rewrite target',()=>{
  const at=(over={},configuration={})=>fixRewriteTarget({configuration:{testAuthor:{},redTest:{},...configuration},records:[],stage:'regression_blocked',revision:null,regression:{status:'regressed'},...over});
  const red={stage:'red_test_not_confirmed',regression:null};
  assert.equal(at(),'repair');assert.equal(at(red),'test_author');
  for(const over of [{},red]){
    assert.equal(at({...over,revision:{}}),null);
    assert.equal(at(over,{redTest:{kind:'visual'}}),null);
    assert.equal(at(over,{qaSource:{}}),null);
  }
  assert.equal(at({records:[{id:TYPE_INTENT}]}),null);
});

test('TC-006 a corrected Jest command and a rewritten test do not combine; neither refusal writes or strands the run',async t=>{
  const correct=f=>{
    const declaration={kind:'jest-config-path',path:'app/package.json'};
    return {authorized:true,declaration,previousInvocationStopped:true,reason:'Add the config path',expected:f.owner.inspectCommandCorrection({declaration})};
  };
  const corrected=await fixture(t,{jest:true,tests:[GREEN]});assert.equal(await author(corrected),'red_test_not_confirmed');
  assert.equal(corrected.owner.prepareCommandCorrection(correct(corrected)).stage,'red_test_required');
  assert.equal((await corrected.owner.runRedTest({authorized:true})).stage,'red_test_not_confirmed');
  refused(corrected,'fix_rewrite_unavailable');assert.equal(corrected.owner.status().stage,'red_test_not_confirmed');
  const rewritten=await fixture(t,{jest:true});await author(rewritten);const preview=correct(rewritten);rewritten.owner.rewriteStep(ok);
  assert.equal(await author(rewritten),'red_test_not_confirmed');
  const before=rewritten.bytes();
  assert.throws(()=>correct(rewritten),{code:'fix_command_correction_history'});
  assert.throws(()=>rewritten.owner.prepareCommandCorrection(preview),{code:'fix_command_correction_history'});
  assert.deepEqual(rewritten.bytes(),before);
});

test('the read-only preview command refuses a rewritten test, as the correction itself does',async t=>{
  const f=await fixture(t,{jest:true});assert.equal(await author(f),'red_test_not_confirmed');
  const {hostContextId,...configuration}=f.configuration,config=path.join(f.specsRoot,'..','config.json');
  fs.writeFileSync(config,JSON.stringify({...configuration,specsRoot:f.specsRoot,identity:f.identity}));
  const preview=()=>{const r=spawnSync(process.execPath,[PREVIEW,'--config',config,'--jest-config','app/package.json'],{encoding:'utf8',timeout:30000});return {status:r.status,...JSON.parse(r.stdout||r.stderr)};};
  const first=preview();assert.equal(first.status,0);assert.equal(first.eligible,true);
  f.owner.rewriteStep(ok);assert.equal(await author(f),'red_test_not_confirmed');
  const before=f.bytes();
  assert.deepEqual(preview(),{status:1,eligible:false,code:'fix_command_correction_history'});
  assert.deepEqual(f.bytes(),before);
});

test('guidance names the command correction only while this run would accept it',async t=>{
  const hint=f=>fixProgress(f.owner.status(),f.configuration).nextAction,names=/prepare_command_correction/;
  const accepts=f=>{
    const declaration={kind:'jest-config-path',path:'app/package.json'},before=f.bytes();
    try{f.owner.prepareCommandCorrection({authorized:true,declaration,previousInvocationStopped:true,reason:'Add the config path',expected:f.owner.inspectCommandCorrection({declaration})});return true;}
    catch{return false;}finally{f.restore(before);}
  };
  const open=await fixture(t,{jest:true});assert.equal(await author(open),'red_test_not_confirmed');
  assert.match(hint(open),names);assert.equal(accepts(open),true);
  open.owner.rewriteStep(ok);assert.equal(await author(open),'red_test_not_confirmed');
  assert.equal(open.owner.status().rewrite.used,1);assert.equal(accepts(open),false);assert.doesNotMatch(hint(open),names);
  assert.match(hint(open),/已用 1\/2 次.*重写测试没有用/);
  open.owner.rewriteStep(ok);await author(open);assert.match(hint(open),/已用满 2 次/);assert.doesNotMatch(hint(open),names);
  const closed={
    'external models':{jest:true,extra:{externalModels:{schemaVersion:1,providers:{codex:{model:'synthetic',effort:'low'}}}}},
    'execution policy':{jest:true,extra:{executionPolicy:EXECUTION_POLICY_V1}},
    'a Jest failure that is not discovery':{jest:true,jestError:'Error: Cannot find module'},
    'a red test that already names its config':{jest:true,redArgs:['--config','app/package.json'],
      tests:["console.error('Error: Could not find a config file based on provided values:\\ncwd: \"'+process.cwd()+'\"');process.exit(1);\n"]},
  };
  for(const [name,options] of Object.entries(closed)){
    const f=await fixture(t,options);assert.equal(await author(f),'red_test_not_confirmed',name);
    assert.equal(f.owner.status().rewrite.used,0,name);assert.equal(accepts(f),false,name);assert.doesNotMatch(hint(f),names,name);
  }
});

test('TC-008 a second round still lists the rewrites; a run without any keeps the original evidence',async t=>{
  const plain=await fixture(t);await toRepair(plain);assert.equal(await repair(plain),'handoff_required');await plain.owner.retrospect();plain.owner.createHandoff();
  const status=plain.owner.status(),redOutput=verifyFixRedEvidence(status.redTest,plain.configuration.redTest,plain.specsRoot);
  assert.deepEqual(plain.records().find(row=>row.id==='fix-handoff-intent').payload.evidence,[...fixHandoffEvidence({identity:plain.identity,learning:plain.learning,retrospective:status.retrospective}),
    ...fixDefectHandoffEvidence({configuration:plain.configuration,reproduction:status.reproduction,diagnosis:status.diagnosis,redTest:status.redTest,redOutput})]);
  assert(!Object.hasOwn(status,'rewrite')&&!Object.hasOwn(status,'rewrites'));

  const f=await fixture(t,{repairs:[NOT_FIXED,FIXED,`${FIXED}// revised\n`],verdict:'changes_requested'});await toRepair(f);
  await repair(f);f.owner.rewriteStep(ok);assert.equal(await repair(f),'handoff_required');
  assert.equal(await toReview(f),'final_review_changes_requested');
  assert.equal((await f.owner.prepareRevision({authorized:true})).stage,'revision_prepared');refused(f,'fix_rewrite_unavailable');
  assert.equal(await repair(f),'revision_handoff_required');assert.equal((await f.owner.retrospect()).stage,'revision_handoff_ready');
  assert.equal(f.owner.createHandoff().stage,'revision_final_review_required');
  assert.deepEqual(rewriteRows(f.handoff(2)),rewriteRows(f.handoff(1)));assert.equal(rewriteRows(f.handoff(2)).length,1);
  assert.equal(f.reopen().status().stage,'revision_final_review_required');
});

test('TC-009 a rewrite survives reopening, refuses forged records and shares retry numbers with abandons and reruns',async t=>{
  const f=await fixture(t,{repairs:[NOT_FIXED]});await toRepair(f);await repair(f);
  const clean=f.bytes();f.owner.rewriteStep(ok);
  const after=f.owner.status(),record=f.records().at(-1),payload=record.payload;
  assert.equal(record.id,'fix-rewrite-1');assert.deepEqual(f.reopen().status(),after);
  for(const [id,forged] of [['fix-rewrite-1',{...payload,failedResultDigest:'0'.repeat(64)}],['fix-rewrite-1',{...payload,writeResultDigest:'0'.repeat(64)}],
    ['fix-rewrite-1',{...payload,target:'test_author'}],['fix-rewrite-1',{...payload,reason:''}],['fix-rewrite-2',payload]]){
    f.restore(clean);assert.throws(()=>f.append(id,'result',forged),{code:'fix_history_invalid'});
  }
  f.restore(clean);f.owner.rewriteStep(ok);
  assert.throws(()=>f.append('fix-rewrite-2','result',{...payload,stage:'repair_required'}),{code:'fix_history_invalid'});

  // rewrite, blocked rerun, rewrite, then abandons up to the shared limit of eight.
  f.restore(clean);assert.equal(f.owner.rerunBlockedStep({...ok}).stage,'regression_required');
  assert.equal((await f.owner.runRegression({authorized:true})).stage,'regression_blocked');
  f.owner.rewriteStep(ok);await repair(f);f.owner.rewriteStep(ok);await f.owner.repair({authorized:true});
  const lose=()=>{const at=f.owner.status(),n=f.records().filter(row=>/^fix-regression(-retry-\d)?-intent$/.test(row.id)).length;
    f.append(`fix-regression-retry-${n}-intent`,'intent',{repairDigest:digest(at.repair),redDigest:digest(at.redTest),baselineDigest:digest(at.baseline)});};
  for(let n=0;n<5;n++){lose();assert.equal(f.owner.abandonStep({...ok}).stage,'regression_required');}
  lose();const full=f.bytes();
  assert.throws(()=>f.owner.abandonStep({...ok}),{code:'fix_abandon_limit'});assert.deepEqual(f.bytes(),full);
  assert.equal(f.reopen().status().stage,'unknown');
  assert.deepEqual(f.records().filter(row=>/^fix-regression.*-intent$/.test(row.id)).map(row=>row.id),
    ['fix-regression-intent',...[1,2,3,4,5,6,7,8].map(n=>`fix-regression-retry-${n}-intent`)]);
});

test('TC-010 rewrite first, restore afterwards: earlier edits make it unavailable',async t=>{
  const f=await fixture(t,{repairs:[NOT_FIXED,FIXED]});await toRepair(f);await repair(f);
  f.write('value.mjs',ORIGINAL);refused(f,'fix_rewrite_unavailable');
  f.write('value.mjs',NOT_FIXED);assert.equal(f.owner.rewriteStep(ok).stage,'repair_required');
  f.write('value.mjs',ORIGINAL);assert.equal(await repair(f),'handoff_required');
});

// Protected runs need the native sandbox for a whole flow, so the refusal is
// checked on the two write steps themselves with protectedMode on.
test('TC-010 protected write steps refuse residue by name and proceed once it is restored',async t=>{
  const f=await fixture(t,{tests:[GREEN,RED],repairs:[NOT_FIXED]});
  await author(f);const authorBaseline=f.records().find(row=>row.id==='fix-test-author-intent').payload;f.owner.rewriteStep(ok);
  const run=(prepare,options,pinnedBaseline,file,text)=>(async()=>prepare(options,{assertReviewReady(){},pinnedBaseline,protectedMode:true,
    bridge:{async call(){f.write(file,text);return {outcome:prepare===prepareFixRepair?'repaired':'authored'};}}}).execute({authorized:true,signal:new AbortController().signal,register(){}}))();
  const common={codeProject:f.cwd,specsRoot:f.specsRoot,identity:f.identity,defect:f.configuration.defect};
  const status=f.owner.status(),authoring={...common,testFiles:['red.mjs'],requirements:['requirements.md'],diagnosis:status.diagnosis,reproduction:status.reproduction};
  await assert.rejects(run(prepareFixTestAuthor,authoring,authorBaseline,'red.mjs',RED),error=>error.code==='fix_protected_residue'&&error.paths.includes('red.mjs'));
  fs.rmSync(path.join(f.cwd,'red.mjs'));
  assert.equal((await run(prepareFixTestAuthor,authoring,authorBaseline,'red.mjs',RED)).outcome,'authored');
  fs.rmSync(path.join(f.cwd,'red.mjs'));
  await toRepair(f);await repair(f);const repairBaseline=f.records().find(row=>row.id==='fix-repair-intent').payload.baseline;f.owner.rewriteStep(ok);
  const at=f.owner.status(),repairing={...common,...f.configuration.repair,diagnosis:at.diagnosis,redTest:f.configuration.redTest,baseline:f.configuration.baseline,redEvidence:at.redTest,beforeBaseline:at.baseline};
  await assert.rejects(run(prepareFixRepair,repairing,repairBaseline,'value.mjs',FIXED),error=>error.code==='fix_protected_residue'&&error.paths.includes('value.mjs'));
  f.write('value.mjs',ORIGINAL);
  assert.equal((await run(prepareFixRepair,repairing,repairBaseline,'value.mjs',FIXED)).outcome,'repaired');
});
