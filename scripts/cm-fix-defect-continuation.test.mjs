import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openFixExecution} from '../runtime/js/cm-fix/execution.mjs';
import {prepareFixDefectContinuation} from '../runtime/js/cm-fix/defect-continuation.mjs';
import {fixProgress} from '../runtime/js/cm-fix/progress.mjs';
import {readFixCausePackage} from '../runtime/js/cm-fix/cause-package.mjs';
import {startFixRun} from '../runtime/js/cm-fix/start.mjs';
import {createHostReviewAuthority} from '../runtime/js/cm-ai/host-review-authority.mjs';
import {buildCauseReviewPrompt,buildReducedReviewPrompt,createCauseReviewRun,VARIANT_NOTE} from '../runtime/js/cm-ai/codex-review-adapter.mjs';
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';
import {expandReviewData} from '../runtime/js/cm-ai/review-presentation.mjs';
import {digest,requestFor} from '../runtime/js/cm-ai/effect-contract.mjs';

const LIMIT='rediagnosis_review_limit_reached';
const BLOCKED='fix_prior_defect_unlinked';
const INVALID='fix_continuation_invalid';
const diagnosis={status:'diagnosed',rootCause:'Fixture original cause',plan:'Check the same input boundary',
  affectedPaths:['value.mjs'],affectedModules:['value'],crossLayer:true};
const reviewer={reviewerId:'cause-reviewer',adapterId:'codex-review-adapter',provider:'codex',
  requestedModel:'synthetic',contextId:'independent-review',excludedThreadIds:[]};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const lastFinding=(runId,round,extra='')=>({id:`F${round}`,severity:'P2',message:`Boundary remains in ${runId}, round ${round}${extra}`});
const reviewData=prompt=>JSON.parse(prompt.split('<cm-review-data-json>\n')[1]);
const request=(reviewPackage,provider)=>requestFor({invocationId:'cause-call',identity:reviewPackage.identity,
  role:'reviewer',provider,requestedModel:'synthetic',contextId:'independent-review',payload:{reviewPackage,priorReview:null}});

function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fix-defect-continuation-')));
  const code=path.join(root,'code'),specsRoot=path.join(root,'specs');
  fs.mkdirSync(code);fs.mkdirSync(specsRoot);
  fs.writeFileSync(path.join(code,'value.mjs'),'export const value=1;');
  const owners=new Set();
  t.after(()=>{for(const owner of owners)owner.close();fs.rmSync(root,{recursive:true,force:true});});
  const options=(runId,configuration={})=>({specsRoot,create:true,
    identity:{repositoryId:'fixture',runId,taskId:`T-FIX-${runId}`,attempt:1},
    configuration:{hostContextId:'fixture-host',defect:'Fixture mismatch',causeReview:reviewer,
      reproduction:{cwd:code,command:['node','-e',"process.stderr.write('BUG');process.exit(3)"],
        expectedFailure:{exitCode:3,outputIncludes:'BUG'},timeoutMs:4000},...configuration}});
  const executionPath=runId=>path.join(specsRoot,'.reviews','.execution',runId);
  const state=runId=>path.join(executionPath(runId),'state.json');
  const open=(runId,configuration={},control={})=>{
    const config=options(runId,configuration),diagnoses=[],prompts=[];
    if(control.repositoryId)config.identity.repositoryId=control.repositoryId;
    const authority=createHostReviewAuthority({hostContextId:'fixture-host',reviewerId:reviewer.reviewerId,
      adapterId:reviewer.adapterId,decide:async()=>({status:'approved'})});
    const bridge={async call(kind,payload){
      assert.equal(kind,'fix_diagnose');diagnoses.push(payload);
      return payload.reviewFeedback?{...diagnosis,rootCause:'Fixture revised cause',crossLayer:false}:diagnosis;
    }};
    const causeReview={authorize:authority.authorize,run:createCauseReviewRun(async({prompt},{onEvent})=>{
      prompts.push(prompt);
      const data=reviewData(prompt),round=data.reviewPackage.rediagnosis?2:1;
      for(const event of [{event:'thread.started',provider_thread:`thread-${runId}-${round}`},
        {event:'turn.started',item_type:null},{event:'item.completed',item_type:'agent_message'},
        {event:'turn.completed',item_type:null},{event:'process_closed',exit_code:0,signal:null,timed_out:false}])
        assert.equal(onEvent(event),true);
      return {status:'succeeded',value:{verdict:'changes_requested',packageDigest:data.reviewPackage.packageDigest,
        examinedPaths:data.examinedPaths,
        findings:[{...lastFinding(runId,round,control.extra),path:'value.mjs',evidence:'Fixture observation'}],
        summary:'Fixture independent review'}};
    },'codex')};
    const start=create=>{
      const owner=openFixExecution({...config,create},{bridge,causeReview,prepare:control.prepare});owners.add(owner);return owner;
    };
    let owner=start(control.create??true);
    return {get owner(){return owner;},diagnoses,prompts,close(){owner.close();},
      reopen(){owner.close();owner=start(false);return owner;},
      async diagnose(){assert.equal((await owner.advance({authorized:true})).stage,'cause_review_required');},
      async review(){
        const pkg=owner.causeReviewPackage();
        await authority.hostDecisionProvider.decide({identity:config.identity,packageDigest:pkg.packageDigest},new AbortController().signal);
        return owner.reviewCause();
      },
      async stop(){
        await this.diagnose();
        assert.equal((await this.review()).stage,'rediagnosis_required');
        assert.equal((await owner.rediagnose({authorized:true,reason:'Check the first finding'})).stage,'cause_review_required');
        const result=await this.review();assert.equal(result.stage,LIMIT);return result;
      }};
  };
  return {root,code,specsRoot,options,executionPath,state,open};
}

function rewriteInitial(file,change){
  const {revision,...snapshot}=JSON.parse(fs.readFileSync(file));
  assert.equal(snapshot.records.length,1);
  const [{digest:oldDigest,...record}]=snapshot.records;
  change(record.payload);
  snapshot.records=[{...record,digest:digest(record)}];
  fs.writeFileSync(file,JSON.stringify({...snapshot,revision:digest(snapshot)})+'\n');
}

test('an ordinary cm-fix keeps cause-package, review-prompt and diagnosis request bytes',async t=>{
  const f=fixture(t),run=f.open('legacy');
  await run.diagnose();
  const pkg=run.owner.causeReviewPackage();
  const input=JSON.stringify(run.diagnoses[0]).replace(JSON.stringify(f.code),'"<fixture-code>"');
  const hashes={
    causePackage:hash(JSON.stringify(pkg)),
    codexPrompt:hash(buildCauseReviewPrompt(request(pkg,'codex'),'codex')),
    diagnose:hash(input),
  };
  // Captured from the pre-change owner. The diagnosis hash normalizes only the
  // temporary project path, so field order and all other bytes stay covered.
  // The two prompt hashes were re-pinned deliberately when the shared verdict rules
  // gained the specification-boundary rule; the fallback wording below is still the
  // earlier bytes, so a cause package that only fits those is reviewed as before.
  assert.deepEqual(hashes,{
    causePackage:'54dd197363faa8a3be21e0f5e78b649d81c917cd826b9126a3d85192d9967831',
    codexPrompt:'3020b2f325524429415d783a7e8f1d8b90093e5cea75fb9de63c7825287b73e8',
    diagnose:'e19d35aeaeb70c639ede21b8f28d466ac936570c7339c9b3f226753b571313c5',
  });
  // The second-round carried-over rule (cm-ai accounting) never reaches a root-cause review.
  for(const provider of ['codex','claude'])assert.doesNotMatch(buildCauseReviewPrompt(request(pkg,provider),provider),/carried[- ]over/i);
  // The default Claude prompt now uses the lossless text presentation at every size (Wue fix-quick-add-cn-clock,
  // 2026-12-10): it is exactly the V1 presentation of the same package, and it expands back to the same data.
  const claude=buildCauseReviewPrompt(request(pkg,'claude'),'claude');
  assert.equal(claude,buildCauseReviewPrompt(request(pkg,'claude'),'claude',EXECUTION_POLICY_V1));
  assert.deepEqual(expandReviewData(JSON.parse(claude.split('<cm-review-data-json>\n')[1])).reviewPackage,pkg);
  assert.equal(hash(buildReducedReviewPrompt(request(pkg,'codex'),'codex',null,{cause:true})),
    '3458fa96e4c3faf883eedeeb421b1cc79c4d2f8b71b937b94060a6a7cc994654');
  assert.equal(buildReducedReviewPrompt(request(pkg,'claude'),'claude',null,{cause:true}),
    buildReducedReviewPrompt(request(pkg,'claude'),'claude',EXECUTION_POLICY_V1,{cause:true}));
  assert.equal(Object.hasOwn(pkg,'priorDefectReviews'),false);
  assert.equal(Object.hasOwn(run.diagnoses[0],'priorDefectReviews'),false);
});

test('a live chain carries the latest complete result from each ancestor and counts all results',async t=>{
  const f=fixture(t),first=f.open('first');
  await first.stop();first.close();
  const firstBytes=fs.readFileSync(f.state('first'));
  const second=f.open('second',{continues:{runId:'first'}});
  await second.stop();second.close();
  const third=f.open('third',{continues:{runId:'second'}});
  await third.diagnose();
  assert.equal((await third.review()).stage,'rediagnosis_required');third.close();

  const fourth=f.open('fourth',{continues:{runId:'third'}});
  await fourth.diagnose();
  const pkg=fourth.owner.causeReviewPackage(),prior=pkg.priorDefectReviews;
  assert.deepEqual(prior,{runs:3,causeReviews:5,reviews:[['third',1],['second',2],['first',2]].map(([runId,round])=>
    ({runId,round,verdict:'changes_requested',findings:[lastFinding(runId,round)]}))});
  assert.deepEqual(fourth.diagnoses[0].priorDefectReviews,prior);
  assert.deepEqual(readFixCausePackage(pkg),pkg);
  assert.equal((await fourth.review()).stage,'rediagnosis_required');
  assert.deepEqual(reviewData(fourth.prompts[0]).reviewPackage.priorDefectReviews,prior);
  for(const provider of ['codex','claude']){
    const prompt=buildCauseReviewPrompt(request(pkg,provider),provider);
    const instructions=prompt.split('<cm-review-data-json>')[0];
    assert.match(instructions,/priorDefectReviews/);
    assert.ok(!instructions.includes(VARIANT_NOTE),'the cm-ai second-round variant rule stays out of cm-fix cause review');
    // Root-cause review judges a diagnosis before any code exists: no duplicated-code rule, the other verdict rules whole.
    assert.ok(!instructions.includes('Duplicated code'),'the duplicated-code rule stays out of pre-implementation review');
    assert.match(instructions,/Specification boundaries:[^\n]*\n- approved requires zero P0, P1 and P2 findings/);
    assert.match(instructions,/same defect/i);
    assert.match(instructions,/blocking/i);
    assert.match(instructions,/resolved/i);
    assert.match(instructions,/this package/i);
    assert.deepEqual(reviewData(prompt).reviewPackage.priorDefectReviews,prior);
  }
  assert.deepEqual(fs.readFileSync(f.state('first')),firstBytes);
});

test('the first diagnosis after an observation resume also receives earlier findings',async t=>{
  const f=fixture(t),prior=f.open('earlier-run');
  await prior.diagnose();assert.equal((await prior.review()).stage,'rediagnosis_required');prior.close();
  const reproduction={...f.options('observed-run').configuration.reproduction,
    command:['node','-e',"if(require('node:fs').existsSync('trigger')){process.stderr.write('BUG');process.exit(3);}"]};
  const configuration={continues:{runId:'earlier-run'},reproduction};
  const contextDigest=digest([]);
  const run=f.open('observed-run',configuration,{prepare:async()=>({contextDigest,files:[],
    application:{contextDigest,status:'no_relevant_lesson',summary:'Fixture'}})});
  startFixRun(f.options('observed-run',configuration));
  assert.equal((await run.owner.advance({authorized:true})).stage,'observation');
  assert.equal(run.diagnoses.length,0);
  run.owner.publishDossier();assert.equal(run.owner.finish({authorized:true}).observationRunEnded,true);
  fs.writeFileSync(path.join(f.specsRoot,'evidence.txt'),'Fixture now reproduces the failure');
  fs.writeFileSync(path.join(f.code,'trigger'),'1');
  const owner=run.reopen();
  assert.equal(owner.resume({authorized:true,evidenceFiles:['evidence.txt']}).stage,'observation_resume_prepared');
  await run.diagnose();
  assert.deepEqual(run.diagnoses[0].priorDefectReviews,owner.causeReviewPackage().priorDefectReviews);
  assert.equal(run.diagnoses[0].priorDefectReviews.reviews[0].runId,'earlier-run');
});

test('live chains send at most the latest five reviews and discard whole oldest entries at 64 KiB',async t=>{
  const f=fixture(t);
  for(let n=1;n<=6;n++){
    const configuration=n===1?{}:{continues:{runId:`run-${n-1}`}};
    const run=f.open(`run-${n}`,configuration);await run.stop();run.close();
  }
  const capped=f.open('run-7',{continues:{runId:'run-6'}});
  await capped.diagnose();
  const {priorDefectReviews:latest}=capped.owner.causeReviewPackage();
  assert.equal(latest.runs,6);assert.equal(latest.causeReviews,12);
  assert.deepEqual(latest.reviews.map(({runId})=>runId),['run-6','run-5','run-4','run-3','run-2']);
  assert.equal(Object.hasOwn(latest,'omitted'),false);capped.close();

  // Chinese text makes byte length the limiting quantity. Five eligible
  // entries include two large rows plus three small ones.
  const extra='界'.repeat(12000);
  const large1=f.open('large-1',{continues:{runId:'run-6'}},{extra});
  await large1.stop();large1.close();
  const large2=f.open('large-2',{continues:{runId:'large-1'}},{extra});
  await large2.stop();large2.close();
  const next=f.open('large-3',{continues:{runId:'large-2'}});
  await next.diagnose();
  const {priorDefectReviews:trimmed}=next.owner.causeReviewPackage();
  assert.equal(trimmed.runs,8);assert.equal(trimmed.causeReviews,16);assert.equal(trimmed.omitted,4);
  assert.deepEqual(trimmed.reviews,[{runId:'large-2',round:2,verdict:'changes_requested',findings:[lastFinding('large-2',2,extra)]}]);
  assert(Buffer.byteLength(JSON.stringify(trimmed),'utf8')<=64*1024);
  assert.deepEqual(next.diagnoses[0].priorDefectReviews,trimmed);
});

test('continues rejects a missing run, a different repository, no review result and itself before writing',async t=>{
  const f=fixture(t),unreviewed=f.open('unreviewed');
  await unreviewed.diagnose();unreviewed.close();
  const foreign=f.options('foreign');foreign.identity.repositoryId='other';
  const other=openFixExecution(foreign);other.close();
  for(const [runId,parent,reason] of [
    ['missing-test','missing',/missing/],['repo-test','foreign',/repositoryId/],
    ['empty-test','unreviewed',/根因审查/],['self','self',/本运行/],
  ]){
    assert.throws(()=>f.open(runId,{continues:{runId:parent}}),{code:INVALID,message:reason});
    assert.equal(fs.existsSync(f.state(runId)),false);
  }
});

test('continuation rejects a completed source and cycles, with an inclusive 64-ancestor limit',async t=>{
  const f=fixture(t);
  const run=(runId,continues=null,stage='rediagnosis_required')=>({repositoryId:'fixture',stage,continues,causeReviews:1,
    latestReview:{runId,round:1,verdict:'changes_requested',findings:[lastFinding(runId,1)]}});
  const prepare=(head,readRun)=>prepareFixDefectContinuation({specsRoot:f.specsRoot,identity:f.options('new').identity,
    configuration:{continues:{runId:head}},readRun});
  assert.throws(()=>prepare('finished',id=>run(id,null,'completed')),{code:INVALID,message:/已完成/});
  assert.throws(()=>prepare('a',id=>run(id,id==='a'?'b':'a')),{code:INVALID,message:/成环/});
  const chain=size=>id=>{
    const n=Number(id.slice(4));return run(id,n+1<size?`run-${n+1}`:null);
  };
  const full=prepare('run-0',chain(64));
  assert.equal(full.runs,64);assert.equal(full.causeReviews,64);
  assert.throws(()=>prepare('run-0',chain(65)),{code:INVALID,message:/64/});
});

test('cause package validation rejects malformed continuation evidence with a valid package digest',async t=>{
  const f=fixture(t),prior=f.open('prior');
  await prior.stop();prior.close();
  const next=f.open('next',{continues:{runId:'prior'}});
  await next.diagnose();
  const {packageDigest:ignored,priorDefectReviews:valid,...body}=next.owner.causeReviewPackage();
  const packageWith=value=>{
    const payload={...body,priorDefectReviews:value};return {...payload,packageDigest:digest(payload)};
  };
  const [review]=valid.reviews;
  for(const bad of [null,{...valid,extra:true},{...valid,runs:0},{...valid,causeReviews:1},{...valid,omitted:0},
    {...valid,omitted:1},{...valid,reviews:[{...review,runId:'next'}]},{...valid,reviews:[{...review,round:3}]},
    {...valid,reviews:[{...review,verdict:'approved'}]},{...valid,reviews:[{...review,findings:[]}]},
    {...valid,reviews:[{...review,findings:[{...review.findings[0],path:'value.mjs'}]}]},
    {...valid,reviews:[{...review,findings:[{...review.findings[0],message:'界'.repeat(24000)}]}]},
  ])assert.throws(()=>readFixCausePackage(packageWith(bad)));
  const withRule={...valid,reviews:[{...review,findings:[{...review.findings[0],rule:'Preserve the existing input boundary'}]}]};
  assert.deepEqual(readFixCausePackage(packageWith(withRule)).priorDefectReviews,withRule);
});

test('legacy stopped runs are skipped in discovery, disallowed in independentOf and still usable for continues',async t=>{
  const f=fixture(t),legacy=f.open('legacy-stopped');
  legacy.close();
  const file=f.state('legacy-stopped');
  rewriteInitial(file,payload=>{delete payload.defectLinks;});
  legacy.reopen();await legacy.stop();legacy.close();
  const original=fs.readFileSync(file);
  const reads=[];
  prepareFixDefectContinuation({specsRoot:f.specsRoot,identity:f.options('new').identity,configuration:{},
    readRun:runId=>reads.push(runId)});
  assert.deepEqual(reads,[]);
  assert.equal(legacy.reopen().status().stage,LIMIT);legacy.close();
  f.open('unrelated').close();
  assert.throws(()=>f.open('legacy-independent',{independentOf:['legacy-stopped']}),{code:INVALID,message:/旧版运行.*无需声明/});
  const continued=f.open('legacy-continued',{continues:{runId:'legacy-stopped'}});
  await continued.diagnose();
  assert.deepEqual(continued.owner.causeReviewPackage().priorDefectReviews,{runs:1,causeReviews:2,
    reviews:[{runId:'legacy-stopped',round:2,verdict:'changes_requested',findings:[lastFinding('legacy-stopped',2)]}]});
  assert.deepEqual(fs.readFileSync(file),original);
});

test('only the numeric defect link version 1 may be persisted beside configuration',t=>{
  const f=fixture(t),run=f.open('versioned');run.close();
  const file=f.state('versioned'),snapshot=JSON.parse(fs.readFileSync(file));
  const first=snapshot.records[0];
  assert.equal(first.id,'fix-configuration');
  assert.equal(first.payload.defectLinks,1);
  assert.equal(Object.hasOwn(first.payload.configuration,'defectLinks'),false);
  assert.equal(snapshot.fingerprints.config,digest(f.options('versioned').configuration));
  assert.equal(run.reopen().status().stage,'reproduce');run.close();
  for(const value of [0,2,'1',true,null,{}]){
    rewriteInitial(file,payload=>{payload.defectLinks=value;});
    assert.throws(()=>run.reopen(),{code:'fix_history_invalid'});
  }
});

test('a stopped versioned run can be cancelled and then no longer blocks unrelated creation',async t=>{
  const f=fixture(t),stopped=f.open('stopped',{defect:'Quoted text with \\ and "}}}". '.repeat(200)});
  await stopped.stop();stopped.close();
  assert.throws(()=>f.open('unrelated'),{code:BLOCKED,message:/stopped.*continues.*independentOf.*cancel/});
  assert.equal(stopped.reopen().cancel().stage,'cancelled');stopped.close();
  assert.equal(stopped.reopen().status().stage,'cancelled');stopped.close();
  f.open('unrelated').close();
  assert.throws(()=>f.open('cancelled-independent',{independentOf:['stopped']}),{code:INVALID});
});

test('creation requires a declared relation to stopped runs, ignores unreadable neighbors and honors an existing successor',async t=>{
  const f=fixture(t),first=f.open('prior-one'),second=f.open('prior-two'),unreviewed=f.open('unreviewed');
  unreviewed.close();await first.stop();first.close();await second.stop();second.close();
  const broken=f.executionPath('broken');fs.mkdirSync(broken,{mode:0o700});
  fs.writeFileSync(path.join(broken,'state.json'),'invalid-json',{mode:0o600});
  assert.throws(()=>f.open('no-relation'),{code:BLOCKED,message:/prior-one.*prior-two.*continues.*independentOf/});
  assert.equal(fs.existsSync(f.state('no-relation')),false);
  assert.throws(()=>f.open('partial',{independentOf:['prior-one']}),{code:BLOCKED});
  for(const bad of ['missing','unreviewed','broken'])
    assert.throws(()=>f.open('bad-relation',{independentOf:['prior-one','prior-two',bad]}),{code:INVALID});
  const independent=f.open('unrelated',{independentOf:['prior-one','prior-two']});independent.close();
  assert.throws(()=>f.open('still-unlinked'),{code:BLOCKED});
  f.open('follow-one',{continues:{runId:'prior-one'}}).close();
  assert.throws(()=>f.open('only-second-remains'),error=>error.code===BLOCKED&&/prior-two/.test(error.message)&&!/prior-one/.test(error.message));
  f.open('follow-two',{continues:{runId:'prior-two'}}).close();
  f.open('later-ordinary').close();
});

test('a stopped review remains discoverable after the earlier code checkout has moved',async t=>{
  const f=fixture(t),original=f.options('old-checkout').configuration.reproduction;
  const prior=f.open('old-checkout',{redTest:{...original,testFiles:['value.mjs']},
    baseline:{cwd:f.code,testFiles:['value.mjs'],commands:[{id:'syntax',command:['node','--check','value.mjs']}],timeoutMs:4000},
    walkthrough:{timeoutMs:4000,flows:[{id:'value',modules:['value'],kind:'commands',steps:['Check syntax'],
      expected:['Syntax check passes'],command:['node','--check','value.mjs']}]},
  });
  await prior.stop();prior.close();
  const journal=fs.readFileSync(f.state('old-checkout'));
  const surviving=path.join(f.root,'new-code');
  fs.renameSync(f.code,surviving);
  const reproduction={...f.options('new-checkout').configuration.reproduction,cwd:surviving};
  assert.throws(()=>f.open('without-link',{reproduction}),{code:BLOCKED,message:/old-checkout/});
  const child=f.open('new-checkout',{reproduction,continues:{runId:'old-checkout'}});
  await child.diagnose();
  const {priorDefectReviews}=child.owner.causeReviewPackage();
  assert.deepEqual(priorDefectReviews,{runs:1,causeReviews:2,reviews:[
    {runId:'old-checkout',round:2,verdict:'changes_requested',findings:[lastFinding('old-checkout',2)]},
  ]});
  assert.deepEqual(child.diagnoses[0].priorDefectReviews,priorDefectReviews);
  assert.deepEqual(fs.readFileSync(f.state('old-checkout')),journal);
});

test('the creation guard sees stopped reviews in the shared specs root across repository identities',async t=>{
  const f=fixture(t),prior=f.open('foreign-stopped',{}, {repositoryId:'other-repository'});
  await prior.stop();prior.close();
  assert.throws(()=>f.open('missing-relation'),{code:BLOCKED,message:/foreign-stopped/});
  assert.throws(()=>f.open('cross-repository',{continues:{runId:'foreign-stopped'}}),{code:INVALID});
  f.open('acknowledged',{independentOf:['foreign-stopped']}).close();
  f.open('foreign-successor',{continues:{runId:'foreign-stopped'}},{repositoryId:'other-repository'}).close();
  f.open('ordinary').close();
});

test('standalone host accepts top-level relation fields and exposes actionable creation errors',async t=>{
  const f=fixture(t),previous=f.open('old');
  await previous.stop();previous.close();
  const script=fileURLToPath(new URL('./cm-fix-host.mjs',import.meta.url)),file=path.join(f.root,'config.json');
  const launch=(runId,relation,mode='create')=>{
    const {identity,configuration:{defect,reproduction}}=f.options(runId);
    fs.writeFileSync(file,JSON.stringify({specsRoot:f.specsRoot,identity,defect,reproduction,...relation}));
    return spawnSync(process.execPath,[script,'serve','--config',file,'--mode',mode,'--host-context','fixture-host','--allow-reproduction'],
      {cwd:f.root,input:'',encoding:'utf8',timeout:15000,env:{...process.env,
        CM_WORKFLOW_HOME:path.join(f.root,'home'),CM_WORKFLOW_LOG_HOME:path.join(f.root,'logs')}});
  };
  const denied=launch('cli-child',{});
  assert.equal(denied.status,1,denied.stderr);
  const {error}=JSON.parse(denied.stderr);assert.equal(error.code,BLOCKED);assert.match(error.reason,/old.*continues.*independentOf/);
  const independent=launch('cli-independent',{independentOf:['old']});
  assert.equal(independent.status,0,independent.stderr);
  const continued=launch('cli-child',{continues:{runId:'old'}});
  assert.equal(continued.status,0,continued.stderr);assert.match(continued.stdout,/host_ready/);
  const saved=JSON.parse(fs.readFileSync(f.state('cli-child'))).records[0].payload;
  assert.deepEqual(saved.configuration.continues,{runId:'old'});
  assert.equal(launch('cli-child',{continues:{runId:'old'}},'resume').status,0);
});

test('progress at the review limit projects the original wording and cumulative retry counts',async t=>{
  const f=fixture(t);let previous=null;
  for(let n=0;n<=3;n++){
    const runId=`progress-${n}`,run=f.open(runId,previous?{continues:{runId:previous}}:{});
    const progress=fixProgress(await run.stop());
    assert.equal(progress.blocker,LIMIT);assert.equal(progress.requiresUser,true);
    if(n===0){
      assert.equal(progress.current,'第二次根因审查仍未通过');
      assert.equal(progress.nextAction,'保留两次审查和诊断；交用户判断，不继续重派或重建身份。');
    }else{
      assert.equal(progress.current,`同一缺陷第 ${n+1} 次运行，累计 ${2*(n+1)} 次根因审查仍未通过`);
      assert.match(progress.nextAction,new RegExp(`continues.*runId.*${runId}`));
      if(n>=2){
        assert.match(progress.nextAction,/缩小修复范围/);
        assert.match(progress.nextAction,/人工.*独立任务/);
        assert.match(progress.nextAction,/cm-prd/);
      }else assert.doesNotMatch(progress.nextAction,/缩小修复范围/);
    }
    run.close();previous=runId;
  }
});

test('resume skips the unlinked guard and uses the original frozen continuation',async t=>{
  const f=fixture(t),legacy=f.open('old-existing'),stuck=f.open('stuck');legacy.close();
  await stuck.stop();stuck.close();
  assert.throws(()=>f.open('brand-new'),{code:BLOCKED});
  const oldState=fs.readFileSync(f.state('old-existing'));
  assert.equal(legacy.reopen().status().stage,'reproduce');legacy.close();
  assert.deepEqual(fs.readFileSync(f.state('old-existing')),oldState);

  const child=f.open('child',{continues:{runId:'stuck'}});await child.diagnose();
  const frozen=child.owner.causeReviewPackage();child.close();
  assert.throws(()=>f.open('child',{}, {create:false}),{code:'fingerprint_mismatch'});
  const source=f.state('stuck'),temporarilyUnavailable=source+'.held';
  fs.renameSync(source,temporarilyUnavailable);
  try{
    assert.deepEqual(child.reopen().causeReviewPackage(),frozen);
    assert.deepEqual(child.owner.status().priorDefectReviews,frozen.priorDefectReviews);
  }finally{child.close();fs.renameSync(temporarilyUnavailable,source);}
});
