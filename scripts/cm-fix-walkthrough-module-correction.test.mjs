import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable,Writable} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import * as execution from '../runtime/js/cm-fix/execution.mjs';
import {openFixExecution} from '../runtime/js/cm-fix/execution.mjs';
import {createFixHost} from '../runtime/js/cm-fix/host.mjs';
import {fixProgress} from '../runtime/js/cm-fix/progress.mjs';
import {serveCmAiHost} from '../runtime/js/cm-ai/host-session.mjs';
import {digest,need} from '../runtime/js/cm-ai/effect-contract.mjs';
import {startFixRun} from '../runtime/js/cm-fix/start.mjs';
import {createHostReviewAuthority} from '../runtime/js/cm-ai/host-review-authority.mjs';
import {fixFinalReviewConfiguration} from '../runtime/js/cm-fix/final-review.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {WALKTHROUGH_MODULE_CORRECTION,applyWalkthroughModuleCorrection,readWalkthroughModuleCorrection} from '../runtime/js/cm-fix/walkthrough-module-correction.mjs';

// 实跑事故：诊断点名了 3 个模块，走查配置只写了 2 个，运行停在
// walkthrough_configuration_mismatch 且没有出口，只能取消后换新 runId 重做复现和诊断。
const OP='prepare_walkthrough_module_correction',FLAG='--allow-walkthrough-module-correction';
const DRIVER=fileURLToPath(new URL('./cm-fix-drive.mjs',import.meta.url)),HOST=fileURLToPath(new URL('./cm-fix-host.mjs',import.meta.url));
const INSPECT=fileURLToPath(new URL('./cm-fix-walkthrough-module-correction.mjs',import.meta.url));
const REASON='Add only the diagnosed modules the walkthrough omitted';

async function fixture(t,{diagnosed=['one','two'],declaredModules=['one'],secondFlow=false,closeout=false}={}){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fix-walkthrough-module-'))),cwd=path.join(root,'code'),specsRoot=path.join(root,'specs');
 fs.mkdirSync(path.join(cwd,'app/node_modules/jest/bin'),{recursive:true});fs.mkdirSync(specsRoot);
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.writeFileSync(path.join(cwd,'app/package.json'),JSON.stringify({jest:{}}));
 if(closeout)fs.writeFileSync(path.join(cwd,'.cm-workflow.json'),JSON.stringify({version:1,policies:{delivery:'diff'}}));
 fs.writeFileSync(path.join(cwd,'value.mjs'),'export const value=1;');
 fs.writeFileSync(path.join(cwd,'test.mjs'),"import {value} from './value.mjs';if(value!==2){console.error('TARGET BUG');process.exit(1)}");
 // 没带 --config 就按 Jest 的原话报找不到配置，用来同时覆盖后面的命令更正。
 const cli='app/node_modules/jest/bin/jest.js';
 fs.writeFileSync(path.join(cwd,cli),`if(!process.argv.includes('--config')){console.error('Error: Could not find a config file based on provided values:\\ncwd: "'+process.cwd()+'"');process.exit(1)}if(process.argv.includes('--baseline'))process.exit(0);import(process.cwd()+'/test.mjs');`);
 const command=[process.execPath,cli,'--rootDir','app'],flow={id:'flow',modules:declaredModules,kind:'commands',steps:['Run constant'],expected:['No error'],command};
 const options={specsRoot,identity:{repositoryId:'fixture',runId:'walkthrough-module',taskId:'T-FIX-walkthrough',attempt:1},create:true,configuration:{hostContextId:'fixture-host',defect:'Wrong constant',
  reproduction:{cwd,command:[process.execPath,'test.mjs'],expectedFailure:{exitCode:1,outputIncludes:'TARGET BUG'},timeoutMs:3000},
  redTest:{cwd,command,testFiles:['test.mjs'],expectedFailure:{exitCode:1,outputIncludes:'TARGET BUG'},timeoutMs:3000},
  baseline:{cwd,testFiles:['test.mjs'],commands:[{id:'existing',command:[...command,'--baseline']}],timeoutMs:3000},
  repair:{scope:['value.mjs'],requirements:['value.mjs']},
  walkthrough:{flows:[flow,...(secondFlow?[{...flow,id:'second'}]:[])],timeoutMs:3000}}};
 if(closeout){options.configuration.reviewRuntime='claude';options.configuration.causeReview={reviewerId:'fixture-cause',adapterId:'claude-review-adapter',provider:'claude',requestedModel:'synthetic',contextId:'fixture-cause-context',excludedThreadIds:[]};}
 const learning={files:[],contextDigest:digest([]),application:{contextDigest:digest([]),status:'no_relevant_lesson',summary:'Fixture'}};
 const diagnosis={status:'diagnosed',rootCause:'Wrong constant',affectedPaths:['value.mjs'],plan:'Set value to 2',crossLayer:false,affectedModules:diagnosed,investigation:{discardedAlternatives:[],boundaryAnalysis:null}};
 const bridge={call:async kind=>{
  if(kind==='fix_diagnose')return diagnosis;
  if(kind==='fix_retrospective')return {status:'no_new_lesson',candidates:[],reason:null};
  assert.equal(kind,'fix_repair');fs.writeFileSync(path.join(cwd,'value.mjs'),'export const value=2;');return {outcome:'repaired'};
 }};
 const capabilities={bridge,assertReviewReady(){},...(closeout?{prepare:async()=>learning}:{})};
 let owner=openFixExecution(options,capabilities);t.after(()=>owner.close());
 if(closeout)startFixRun({specsRoot,identity:options.identity,configuration:options.configuration});
 await owner.advance({authorized:true});
 const statePath=path.join(specsRoot,'.reviews/.execution/walkthrough-module/state.json');
 const reopen=(extra={})=>{owner.close();owner=openFixExecution({...options,create:false},{...capabilities,...extra});return owner;};
 return {root,cwd,specsRoot,options,diagnosis,statePath,reopen,state:()=>JSON.parse(fs.readFileSync(statePath)),bytes:()=>fs.readFileSync(statePath),
  get owner(){return owner;},declaration:{kind:'add-diagnosed-modules',flowId:'flow'}};
}
const input=(f,expected,extra={})=>({authorized:true,expected,declaration:f.declaration,previousInvocationStopped:true,reason:REASON,...extra});
const refused=(fn,code)=>assert.throws(fn,error=>{assert.equal(error.code,code);return true;});

test('walkthrough module correction: the stuck run gains only the diagnosed modules; prefix, fingerprint, original config and diagnosis stay',async t=>{
 const f=await fixture(t);assert.equal(f.owner.status().stage,'walkthrough_configuration_mismatch');
 const before=f.state(),raw=f.bytes(),expected=f.owner.inspectWalkthroughModuleCorrection({declaration:f.declaration});
 assert.deepEqual(f.bytes(),raw,'preview writes nothing');
 assert.deepEqual(expected.addedModules,['two']);assert.deepEqual(expected.declaration,f.declaration);
 assert.equal(expected.configurationDigest,digest(before.records[0].payload.configuration));assert.equal(expected.historyDigest,digest(before.records));
 assert.equal(expected.walkthroughDigest,digest(f.options.configuration.walkthrough));assert.equal(expected.diagnosisDigest,digest(f.diagnosis));
 f.owner.close();
 assert.deepEqual(execution.inspectFixWalkthroughModuleCorrection({specsRoot:f.specsRoot,identity:{repositoryId:'fixture',runId:'walkthrough-module'},declaration:f.declaration}),expected);
 assert.deepEqual(f.bytes(),raw,'read-only API writes nothing');f.reopen();
 refused(()=>f.owner.prepareWalkthroughModuleCorrection(input(f,expected,{authorized:false})),'fix_walkthrough_module_correction_authorization_required');
 const status=f.owner.prepareWalkthroughModuleCorrection(input(f,expected)),after=f.state();
 assert.equal(status.stage,'red_test_required');
 assert.equal(after.records.length,before.records.length+1);assert.deepEqual(after.records.slice(0,before.records.length),before.records);
 assert.deepEqual(after.fingerprints,before.fingerprints);
 assert.equal(after.records.at(-1).id,WALKTHROUGH_MODULE_CORRECTION);assert.equal(after.records.at(-1).kind,'result');
 assert.deepEqual(after.records[0].payload.configuration.walkthrough.flows[0].modules,['one'],'the stored configuration is never rewritten');
 assert.deepEqual(status.diagnosis,f.diagnosis);assert.equal(status.originalDiagnosis,undefined);
 assert.deepEqual(status.walkthroughModuleCorrection,{target:expected,reason:REASON,previousInvocationStopped:true});
 const corrected=applyWalkthroughModuleCorrection(f.options.configuration,status.walkthroughModuleCorrection).walkthrough;
 assert.deepEqual(corrected.flows[0].modules,['one','two']);
 assert.deepEqual({...corrected.flows[0],modules:['one']},f.options.configuration.walkthrough.flows[0],'only the modules of the named flow change');
 // An identical immediate retry is idempotent, also after reopening; anything else is refused.
 const prepared=f.bytes();assert.equal(f.owner.prepareWalkthroughModuleCorrection(input(f,expected)).stage,'red_test_required');assert.deepEqual(f.bytes(),prepared);
 assert.equal(f.reopen().status().stage,'red_test_required');
 assert.equal(f.owner.prepareWalkthroughModuleCorrection(input(f,expected)).stage,'red_test_required');assert.deepEqual(f.bytes(),prepared);
 refused(()=>f.owner.prepareWalkthroughModuleCorrection(input(f,expected,{reason:'Another authorization'})),'fix_walkthrough_module_correction_stale');
 refused(()=>f.owner.inspectWalkthroughModuleCorrection({declaration:f.declaration}),'fix_walkthrough_module_correction_unavailable');
 // The other correction is closed too: one disagreement is settled once, in one direction.
 refused(()=>f.owner.inspectDiagnosisModuleCorrection(),'fix_diagnosis_module_correction_unavailable');
 assert.equal((await f.owner.runRedTest({authorized:true})).stage,'red_test_not_confirmed');
 refused(()=>f.owner.prepareWalkthroughModuleCorrection(input(f,expected)),'fix_walkthrough_module_correction_unavailable');
});

test('walkthrough module correction: every refusal leaves the run untouched',async t=>{
 const f=await fixture(t,{secondFlow:true}),raw=f.bytes(),expected=f.owner.inspectWalkthroughModuleCorrection({declaration:f.declaration});
 for(const declaration of [undefined,null,{kind:'add-diagnosed-modules'},{kind:'replace',flowId:'flow'},{kind:'add-diagnosed-modules',flowId:'absent'},
  {kind:'add-diagnosed-modules',flowId:'flow',modules:['three']},{kind:'add-diagnosed-modules',flowId:'../flow'}])
  assert.throws(()=>f.owner.inspectWalkthroughModuleCorrection({declaration}),JSON.stringify(declaration));
 refused(()=>f.owner.inspectWalkthroughModuleCorrection({declaration:{kind:'add-diagnosed-modules',flowId:'absent'}}),'fix_walkthrough_module_correction_declaration');
 for(const [extra,code] of [[{previousInvocationStopped:false},'fix_walkthrough_module_correction_confirmation'],[{reason:''},'fix_walkthrough_module_correction_confirmation'],
  [{reason:'two\nlines'},'fix_walkthrough_module_correction_confirmation'],[{reason:'x'.repeat(1001)},'fix_walkthrough_module_correction_confirmation'],
  [{expected:{...expected,addedModules:['two','three']}},'fix_walkthrough_module_correction_stale'],
  [{expected:{...expected,configurationDigest:'0'.repeat(64)}},'fix_walkthrough_module_correction_stale'],
  // The preview for one flow does not authorize adding to another.
  [{declaration:{kind:'add-diagnosed-modules',flowId:'second'}},'fix_walkthrough_module_correction_stale']])
  refused(()=>f.owner.prepareWalkthroughModuleCorrection(input(f,expected,extra)),code);
 assert.deepEqual(f.bytes(),raw);
 // The named flow alone takes the modules; the other flow keeps its own declaration.
 const status=f.owner.prepareWalkthroughModuleCorrection(input(f,expected));
 assert.deepEqual(applyWalkthroughModuleCorrection(f.options.configuration,status.walkthroughModuleCorrection).walkthrough.flows.map(flow=>flow.modules),[['one','two'],['one']]);
});

test('walkthrough module correction: only a walkthrough that is a strict subset of the diagnosis qualifies',async t=>{
 // 走查多写了模块：这是另一个方向，由已有的诊断模块更正处理；用过之后本入口同样关闭。
 const wider=await fixture(t,{diagnosed:['one'],declaredModules:['one','two']});assert.equal(wider.owner.status().stage,'walkthrough_configuration_mismatch');
 refused(()=>wider.owner.inspectWalkthroughModuleCorrection({declaration:wider.declaration}),'fix_walkthrough_module_correction_unavailable');
 const target=wider.owner.inspectDiagnosisModuleCorrection();
 wider.owner.prepareDiagnosisModuleCorrection({authorized:true,expected:target,previousInvocationStopped:true,reason:REASON});
 refused(()=>wider.owner.inspectWalkthroughModuleCorrection({declaration:wider.declaration}),'fix_walkthrough_module_correction_unavailable');
 wider.owner.close();
 // 两边各有对方没有的模块：原运行内没有更正入口。
 const mixed=await fixture(t,{diagnosed:['one','three'],declaredModules:['one','two']});assert.equal(mixed.owner.status().stage,'walkthrough_configuration_mismatch');
 refused(()=>mixed.owner.inspectWalkthroughModuleCorrection({declaration:mixed.declaration}),'fix_walkthrough_module_correction_unavailable');
 refused(()=>mixed.owner.inspectDiagnosisModuleCorrection(),'fix_diagnosis_module_correction_unavailable');
 mixed.owner.close();
 // 走查模块更少、但其中有诊断没点名的：补完仍对不上，还会白白用掉唯一一次机会，必须拒绝。
 const fewer=await fixture(t,{diagnosed:['one','three','four'],declaredModules:['one','two']});assert.equal(fewer.owner.status().stage,'walkthrough_configuration_mismatch');
 refused(()=>fewer.owner.inspectWalkthroughModuleCorrection({declaration:fewer.declaration}),'fix_walkthrough_module_correction_unavailable');
 fewer.owner.close();
 // 对得上的运行不在这个阶段，无从更正。
 const aligned=await fixture(t,{diagnosed:['one']});assert.equal(aligned.owner.status().stage,'red_test_required');
 refused(()=>aligned.owner.inspectWalkthroughModuleCorrection({declaration:aligned.declaration}),'fix_walkthrough_module_correction_unavailable');
});

test('walkthrough module correction: a stored record is re-derived from the prefix, never trusted',async t=>{
 const f=await fixture(t),records=f.state().records,expected=f.owner.inspectWalkthroughModuleCorrection({declaration:f.declaration});
 const context={configuration:f.options.configuration,identity:f.options.identity,records};
 const payload={target:expected,reason:REASON,previousInvocationStopped:true};
 assert.deepEqual(readWalkthroughModuleCorrection(payload,context),payload);
 for(const forged of [{...expected,addedModules:['two','smuggled']},{...expected,declaration:{kind:'add-diagnosed-modules',flowId:'other'}},
  {...expected,correctedWalkthroughDigest:'0'.repeat(64)},{...expected,historyDigest:'0'.repeat(64)},{...expected,extra:true}])
  assert.throws(()=>readWalkthroughModuleCorrection({...payload,target:forged},context),JSON.stringify(forged));
 assert.throws(()=>readWalkthroughModuleCorrection({...payload,target:null},context));
 refused(()=>applyWalkthroughModuleCorrection(f.options.configuration,{...payload,target:{...expected,addedModules:['smuggled']}}),'fix_walkthrough_module_correction_binding');
 refused(()=>applyWalkthroughModuleCorrection({...f.options.configuration,walkthrough:{...f.options.configuration.walkthrough,timeoutMs:9}},payload),'fix_walkthrough_module_correction_binding');
});

test('walkthrough module correction: the status says which correction fits the disagreement',async t=>{
 const next=async options=>{const f=await fixture(t,options),progress=fixProgress(f.owner.status(),f.options.configuration);f.owner.close();
  assert.equal(progress.blocker,'walkthrough_configuration_mismatch');assert.equal(progress.requiresUser,true);return progress.nextAction;};
 const missing=await next({diagnosed:['one','two','three']});
 assert.match(missing,/two、three/);assert.match(missing,/prepare_walkthrough_module_correction/);assert.match(missing,/--allow-walkthrough-module-correction/);assert.doesNotMatch(missing,/prepare_diagnosis_module_correction/);
 const extra=await next({diagnosed:['one'],declaredModules:['one','two']});
 assert.match(extra,/two/);assert.match(extra,/prepare_diagnosis_module_correction/);assert.doesNotMatch(extra,/prepare_walkthrough_module_correction/);
 const mixed=await next({diagnosed:['one','three'],declaredModules:['one','two']});
 assert.match(mixed,/没有更正入口/);assert.doesNotMatch(mixed,/prepare_/);
 // 两种模块更正一个运行只能用一次：用过之后再对不上，提示不能再指向已经关闭的入口。
 const f=await fixture(t,{diagnosed:['one','two','three']}),status=f.owner.status();f.owner.close();
 for(const used of ['walkthroughModuleCorrection','diagnosisModuleCorrection']){
  const spent=fixProgress({...status,[used]:{}},f.options.configuration).nextAction;
  assert.match(spent,/已经用过/);assert.doesNotMatch(spent,/prepare_/);
 }
});

function output(){let value='';return {stream:new Writable({write(c,e,cb){value+=c;cb();}}),get value(){return value;}};}
test('walkthrough module correction: stdio routes only the authorized host operation',async()=>{
 for(const allowed of [false,true]){
  let calls=0;const expected={owned:'sentinel'},declaration={kind:'add-diagnosed-modules',flowId:'flow'};
  const owner={prepareWalkthroughModuleCorrection(request){calls++;need(request.authorized===true,'fix_walkthrough_module_correction_authorization_required');
   assert.deepEqual(request,{authorized:true,expected,declaration,previousInvocationStopped:true,reason:'Owned authority'});return {sentinel:'routed'};}};
  const host=createFixHost({owner,config:{},permissions:allowed?[FLAG]:[]}),out=output(),err=output();
  await serveCmAiHost({host,input:Readable.from([JSON.stringify({requestId:'route',operation:OP,expected,walkthroughModuleCorrection:declaration,previousInvocationStopped:true,reason:'Owned authority'})+'\n']),output:out.stream,errorOutput:err.stream});
  const reply=out.value.trim().split('\n').map(JSON.parse).find(row=>row.requestId==='route');
  assert(reply,'stdio rejected the registered operation before routing');assert.equal(calls,1);
  if(allowed)assert.deepEqual(reply.result,{sentinel:'routed'});else{assert(reply.error);assert.match(err.value,/fix_walkthrough_module_correction_authorization_required/);}
 }
});

test('walkthrough module correction: real inspector, driver and host prepare it once without running any check',async t=>{
 const f=await fixture(t),before=f.state(),raw=f.bytes();f.owner.close();
 const config=path.join(f.root,'config.json'),plan=path.join(f.root,'plan.json');
 const {hostContextId,...configuration}=f.options.configuration;
 fs.writeFileSync(config,JSON.stringify({...configuration,specsRoot:f.specsRoot,identity:f.options.identity}));
 const cli=args=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:30000,env:{...process.env,CM_NOTIFY_DISABLED:'1',CM_WORKFLOW_HOME:path.join(f.root,'home'),CM_WORKFLOW_LOG_HOME:path.join(f.root,'logs')}});
 const absent=cli([INSPECT,'--config',config,'--flow','absent']);assert.notEqual(absent.status,0);assert.match(absent.stderr,/fix_walkthrough_module_correction_declaration/);
 const preview=cli([INSPECT,'--config',config,'--flow','flow']);assert.equal(preview.status,0,preview.stdout+preview.stderr);
 const {eligible,expected,walkthroughModuleCorrection}=JSON.parse(preview.stdout);
 assert.equal(eligible,true);assert.deepEqual(walkthroughModuleCorrection,f.declaration);assert.deepEqual(expected.addedModules,['two']);assert.deepEqual(f.bytes(),raw);
 const base={config,cwd:f.cwd,mode:'resume',hostContext:hostContextId,runtime:'codex',expected,walkthroughModuleCorrection,previousInvocationStopped:true,reason:REASON};
 const drive=(permissions,extra={})=>{fs.writeFileSync(plan,JSON.stringify({...base,permissions,...extra}));return cli([DRIVER,'--plan',plan,OP]);};
 for(const [permissions,extra] of [[[],{}],[[FLAG],{mode:'create'}],[[FLAG],{previousInvocationStopped:false}],[[FLAG],{walkthroughModuleCorrection:undefined}],[[FLAG],{reason:'two\nlines'}]]){
  const rejected=drive(permissions,extra);assert.notEqual(rejected.status,0,JSON.stringify([permissions,extra]));assert.deepEqual(f.bytes(),raw);
 }
 const direct=cli([HOST,'serve','--config',config,'--mode','create','--host-context',hostContextId,'--allow-reproduction',FLAG]);
 assert.notEqual(direct.status,0);assert.deepEqual(f.bytes(),raw);
 const prepared=drive([FLAG]);assert.equal(prepared.status,0,prepared.stdout+prepared.stderr);assert.match(prepared.stdout,/red_test_required/);
 const after=f.state();assert.equal(after.records.length,before.records.length+1);assert.deepEqual(after.records.slice(0,before.records.length),before.records);
 assert.deepEqual(after.fingerprints,before.fingerprints);assert.equal(after.records.at(-1).id,WALKTHROUGH_MODULE_CORRECTION);
 const used=cli([INSPECT,'--config',config,'--flow','flow']);assert.notEqual(used.status,0);assert.match(used.stderr,/fix_walkthrough_module_correction_unavailable/);
 assert.equal(f.reopen().status().stage,'red_test_required');
});

test('walkthrough module correction: the corrected run takes a later command correction and completes review, walkthrough and finish',async t=>{
 const f=await fixture(t,{closeout:true}),before=f.state(),expected=f.owner.inspectWalkthroughModuleCorrection({declaration:f.declaration});
 assert.equal(f.owner.prepareWalkthroughModuleCorrection(input(f,expected)).stage,'red_test_required');
 assert.equal((await f.owner.runRedTest({authorized:true})).stage,'red_test_not_confirmed');
 // The command correction is previewed against, and replayed on, the corrected walkthrough.
 const jest={kind:'jest-config-path',path:'app/package.json'},commandTarget=f.owner.inspectCommandCorrection({declaration:jest});
 assert.notEqual(commandTarget.configurationDigest,digest(f.options.configuration));assert.equal(commandTarget.commands.length,3);
 assert.equal(f.owner.prepareCommandCorrection({authorized:true,expected:commandTarget,declaration:jest,previousInvocationStopped:true,reason:'Explicit Jest discovery correction'}).stage,'red_test_required');
 assert.equal((await f.reopen().runRedTest({authorized:true})).stage,'baseline_required');
 assert.equal((await f.owner.captureBaseline({authorized:true})).stage,'repair_required');
 assert.equal((await f.owner.repair({authorized:true})).stage,'regression_required');
 assert.equal((await f.owner.runRegression({authorized:true})).stage,'handoff_required');
 assert.equal((await f.owner.retrospect()).stage,'handoff_ready');
 assert.equal(f.owner.createHandoff().stage,'final_review_required');
 const pkg=f.owner.finalReviewPackage();assert(pkg.checks.every(check=>check.outcome==='passed'));
 const settings=fixFinalReviewConfiguration(f.options.configuration),authority=createHostReviewAuthority({hostContextId:settings.hostContextId,reviewerId:settings.reviewer.reviewerId,adapterId:settings.reviewer.adapterId,decide:async()=>({status:'approved'})});
 await authority.hostDecisionProvider.decide({identity:pkg.identity,packageDigest:pkg.packageDigest},new AbortController().signal);
 let calls=0;
 f.reopen({finalReview:{authorize:authority.authorize,run:async(request,{onEvent})=>{
  calls++;for(const event of [{event:'thread.started',provider_thread:'synthetic-walkthrough-module-reviewer'},{event:'turn.started',item_type:null},{event:'item.completed',item_type:'agent_message'},{event:'turn.completed',item_type:null},{event:'process_closed',exit_code:0,signal:null,timed_out:false}])assert.equal(onEvent(event),true);
  return {status:'succeeded',value:{verdict:'approved',packageDigest:request.payload.reviewPackage.packageDigest,examinedPaths:reviewPaths(request.payload.reviewPackage),findings:[],summary:'Synthetic fixture only; no provider call'}};
 }}});
 assert.equal((await f.owner.reviewFinal()).stage,'final_review_evidence_required');assert.equal(calls,1);
 assert.equal(f.owner.publishReview().stage,'completion_gate_required');
 assert.equal(f.owner.checkCompletionGate().stage,'post_review_regression_required');
 assert.equal((await f.owner.runRegression({authorized:true,postReview:true})).stage,'closeout_required');
 assert.equal((await f.reopen().runWalkthrough({authorized:true})).stage,'closeout_required');
 assert.equal(f.owner.status().walkthrough.status,'passed');
 assert.equal(f.owner.status().walkthrough.rows[0].observation.command.at(-1),'app/package.json');
 // The walkthrough was bound to the corrected declaration, with the corrected command on top.
 const corrected=applyWalkthroughModuleCorrection(f.options.configuration,f.owner.status().walkthroughModuleCorrection).walkthrough;
 const ran={...corrected,flows:corrected.flows.map(flow=>({...flow,command:[...flow.command,'--config','app/package.json']}))};
 assert.equal(f.state().records.find(row=>row.id==='fix-walkthrough-intent').payload.configurationDigest,digest(ran));
 const archived=f.owner.publishDossier(),dossier=fs.readFileSync(path.isAbsolute(archived.dossier.path)?archived.dossier.path:path.join(f.specsRoot,archived.dossier.path),'utf8');
 assert.match(dossier,/走查模块补正（原配置保持不变）/,'the closeout dossier records why the walked modules differ from the stored configuration');assert(dossier.includes(REASON));
 const finished=f.owner.finish({authorized:true});assert.equal(finished.stage,'completed');assert.equal(finished.completionEligible,true);
 assert.equal(f.reopen().status().stage,'completed');assert.equal(f.owner.completionEvidence().identity.runId,f.options.identity.runId);
 assert.deepEqual(f.state().records.slice(0,before.records.length),before.records);assert.deepEqual(f.state().fingerprints,before.fingerprints);
 assert.equal(calls,1);
});
