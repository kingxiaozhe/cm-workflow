// Third controlled review (review-continuation-authorized): no creation switch;
// an eligible v2 single-task run on review_limit takes one explicit launch-only
// grant, one per task, original two rounds kept, and a rejected third review
// stops back on the decision card.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {openControlRun,controlLaunchTarget} from './cm-ai-run.mjs';
import {gapFixture,gapExecution,definition,identity,records} from './cm-ai-answer-gap-fixture.mjs';
import {readRunnerHistory,reviewContinuationBinding,reviewContinuationConfigured,developBudgetExhausted} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {isSupportedExecutionPlatform} from '../runtime/js/cm-ai/execution-platform.mjs';
import {createHash} from 'node:crypto';
import {readControlPolicy,CONTROL_POLICY_OPTIONAL,withDefaultReviewContinuation,launchPolicyFor,assertControlEntry} from '../runtime/js/cm-ai/control-policy.mjs';
import {packageMaterialEligible} from '../runtime/js/cm-ai/checkpoint-package-material.mjs';
import {cmAiNextStep} from '../runtime/js/cm-ai/drive-next-step.mjs';

const skip=!isSupportedExecutionPlatform();
const policy={version:2,development:'conversation',bootstrap:'disabled',qa:'run',qaFix:'disabled'};
const selected=f=>({...definition(f),taskSelection:{version:1,taskId:identity(1).taskId},featureSelection:{version:1,feature:f.feature}});
// The explicit-grant tests opt out of the new-run default (reviewContinuation:"auto").
const manualPolicy={...policy,reviewContinuation:'manual'};
const execution=(f,options)=>{const value=gapExecution(f,options);value.configuration.controlPolicy=manualPolicy;return value;};
async function session(f,mode,exec,actions,options={}){
  const run=await openControlRun(selected(f),mode,exec,options);
  try{return await actions(run.controlHost,run);}finally{run.close();}
}
let serial=0;
const send=(host,operation,attempt=1,extra={})=>host.handle({version:2,requestId:`continuation-${++serial}`,operation,identity:identity(attempt),...extra});
const history=f=>{const rows=records(f);return readRunnerHistory(rows,rows[0].payload.config,3);};
const reviews=f=>path.join(f.specsDir,'.reviews');
const evidence=(f,suffix)=>path.join(reviews(f),`work-T-002-${suffix}`);
const launchTarget=f=>controlLaunchTarget(JSON.parse(fs.readFileSync(f.store,'utf8')));
const tasksDone=f=>fs.readFileSync(path.join(f.specsDir,f.feature,'tasks.md'),'utf8').includes('[x]');
// Two real rounds, both changes_requested: the run stops on review_limit.
async function limited(t){
  const f=gapFixture(t,'review-continuation');
  await session(f,'create',execution(f,{developer:['one\n'],verdicts:['changes_requested']}),async host=>{
    const delivered=await send(host,'start');assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
    assert.equal((await send(host,'decision',1,{packageDigest:delivered.packageDigest})).state,'changes_requested');
  });
  await session(f,'resume',execution(f,{developer:['two\n'],verdicts:['changes_requested']}),async host=>{
    const delivered=await send(host,'start',2);assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
    const stopped=await send(host,'decision',2,{packageDigest:delivered.packageDigest});
    assert.equal(stopped.code,'review_limit',JSON.stringify(stopped));
  });
  return f;
}
const status=f=>session(f,'resume',execution(f,{}),host=>send(host,'status',2));
async function grant(f,options={}){
  const run=await openControlRun(selected(f),'resume',execution(f,{}),{
    expectedControl:launchTarget(f),reviewContinuationReason:'Owner disputes r2; one bounded correction and a fresh review',...options});
  run.close();
}

test('only an eligible v2 single-task run may be authorized; a legacy run refuses without a journal write',{skip},async t=>{
  const f=await limited(t),rows=records(f),config=rows[0].payload.config,h=history(f);
  assert.equal(Object.hasOwn(config,'reviewContinuation'),false,'no creation-time switch is frozen');
  assert.doesNotThrow(()=>reviewContinuationBinding(rows,h.state,config));
  for(const change of [{controlPolicy:undefined},{controlPolicy:{...config.controlPolicy,development:'provider'}},
    {parallelSelection:{version:1,group:['T-002','T-003']}},{developer:{...config.developer,requestedModel:'gpt-provider'}},
    {codeProjectPaths:[{name:'app',path:'.'}]},
    // A batch member's fixed run-ID shape (cm-ai-batch-run.mjs batchTaskRunId).
    {identity:{...config.identity,runId:`task-${'a'.repeat(48)}`}}])
    assert.throws(()=>reviewContinuationBinding(rows,h.state,{...config,...change}),{code:'review_continuation_unavailable'},JSON.stringify(change));
  for(const change of [{code:'review_blocked'},{attempt:1},{taskCommit:{}},{cancellationRequested:true}])
    assert.throws(()=>reviewContinuationBinding(rows,{...h.state,...change},config),{code:'review_continuation_unavailable'},JSON.stringify(change));
  // A legacy (non-v2) launch cannot carry the grant at all.
  await assert.rejects(openControlRun(selected(f),'resume',gapExecution(f,{}),{expectedControl:launchTarget(f),
    reviewContinuationReason:'legacy launch'}));
  assert.deepEqual(records(f),rows);assert.equal(fs.existsSync(evidence(f,'review-continuation.json')),false);
});

test('approved third review completes through the controlled correction and keeps both original rounds',{skip},async t=>{
  const f=await limited(t),before=records(f);
  assert.equal(Object.hasOwn(before[0].payload.config,'reviewContinuation'),false);
  const r1=fs.readFileSync(evidence(f,'r1.md')),r2=fs.readFileSync(evidence(f,'r2.md')),a2=fs.readFileSync(evidence(f,'a2-handoff.json'));
  const offered=await status(f);
  assert.equal(offered.reviewLimitCard.exits.find(e=>e.id==='review_continuation').available,true);
  assert.match(offered.guidance.nextStep,/--review-continuation-reason/);
  assert.equal(offered.guidance.recoveryOperation,null);assert.equal(offered.guidance.authorizationGranted,false);
  await grant(f);
  const authorized=records(f);assert.deepEqual(authorized.slice(0,before.length),before);
  assert.equal(authorized.at(-1).payload.type,'review-continuation-authorized');
  const marker=fs.readFileSync(evidence(f,'review-continuation.json'));
  assert.equal(authorized.at(-1).payload.markerSha256,createHash('sha256').update(marker).digest('hex'));
  // A crash between the journal append and the marker write: the run repairs
  // the identical marker from its journal before the correction record.
  fs.unlinkSync(evidence(f,'review-continuation.json'));
  await session(f,'resume',execution(f,{developer:['three\n'],verdicts:['approved']}),async host=>{
    const again=await send(host,'status',2);assert.equal(again.state,'changes_requested');
    const delivered=await send(host,'start',2);assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
    assert.equal((await send(host,'decision',2,{packageDigest:delivered.packageDigest})).state,'approved');
    // Crash between linking the sealed receipt and removing the gate's temp: a second
    // link. Other files' links (a gate-shaped name and a loose one) sit beside it and
    // must survive the same healing pass that removes the receipt's temp.
    const dir=fs.realpathSync(reviews(f)),orphan=path.join(dir,'.cm-gate-00000000-0000-4000-8000-000000000000');
    fs.linkSync(evidence(f,'controlled-correction-receipt.json'),orphan);
    const notes=path.join(dir,'manual-notes.md');fs.writeFileSync(notes,'notes\n');
    const loose=path.join(dir,'.cm-gate-'+'-'.repeat(36)),peer=path.join(dir,'.cm-gate-11111111-1111-4111-8111-111111111111');
    fs.linkSync(notes,loose);fs.linkSync(notes,peer);
    assert.equal(fs.lstatSync(evidence(f,'controlled-correction-receipt.json')).nlink,2);
    assert.equal((await send(host,'complete',2,{packageDigest:delivered.packageDigest})).state,'fixture_completed');
    assert.equal(fs.existsSync(orphan),false);assert.equal(fs.lstatSync(evidence(f,'controlled-correction-receipt.json')).nlink,1);
    assert(fs.existsSync(loose)&&fs.existsSync(peer),'links to other files survive');assert.equal(fs.lstatSync(notes).nlink,3);
  });
  const h=history(f);
  assert.equal(h.state.receipts.length,3);
  assert.deepEqual(h.state.receipts.map(r=>[r.identity.attempt,r.result.verdict]),[[1,'changes_requested'],[2,'changes_requested'],[2,'approved']]);
  assert.equal(h.state.attempt,2);assert(tasksDone(f));
  assert.deepEqual(records(f).filter(row=>row.payload.type==='effect-intent').map(row=>row.payload.effect.id).slice(-3),
    ['develop-2-continuation','review-2-continuation','complete-2-continuation']);
  for(const [file,bytes] of [['r1.md',r1],['r2.md',r2],['a2-handoff.json',a2]])assert(fs.readFileSync(evidence(f,file)).equals(bytes),file);
  for(const suffix of ['controlled-correction.json','controlled-correction-handoff.json','controlled-correction.md','controlled-correction-receipt.json'])
    assert(fs.existsSync(evidence(f,suffix)),suffix);
  assert.equal(JSON.parse(fs.readFileSync(evidence(f,'controlled-correction-receipt.json'),'utf8')).verdict,'approved');
  assert.equal(fs.readFileSync(path.join(f.codeProject,'a.mjs'),'utf8'),'three\n');
  assert(fs.readFileSync(evidence(f,'review-continuation.json')).equals(marker),'marker repaired byte for byte');
});

test('rejected third review stops on the decision card; no fourth round, no second grant',{skip},async t=>{
  const f=await limited(t);await grant(f);
  let rejected;
  await session(f,'resume',execution(f,{developer:['three\n'],verdicts:['changes_requested']}),async host=>{
    rejected=await send(host,'advance',2);
  });
  assert.equal(rejected.state,'blocked');assert.equal(rejected.code,'review_continuation_rejected',JSON.stringify(rejected));
  assert.equal(f.calls.developer,3);assert.equal(tasksDone(f),false);
  const card=rejected.reviewLimitCard;
  assert.deepEqual(card.rounds.map(r=>r.verdict),['changes_requested','changes_requested','changes_requested']);
  assert.equal(card.exits.find(e=>e.id==='review_continuation').available,false);
  assert.match(rejected.guidance.summary,/第三次受控审查仍未通过/);assert.doesNotMatch(rejected.guidance.nextStep,/--review-continuation/);
  assert.equal(JSON.parse(fs.readFileSync(evidence(f,'controlled-correction-receipt.json'),'utf8')).verdict,'blocked');
  // Crash before the projection was written: status reports it, advance heals it
  // from the journaled receipt and the decision card comes back.
  // Crash between linking the review and removing its temp: a second hard link.
  const orphan=path.join(reviews(f),'.cm-review-00000000-0000-4000-8000-000000000000');
  fs.linkSync(evidence(f,'controlled-correction.md'),orphan);
  const pending=await status(f);assert.equal(pending.code,'review_publication_required');
  assert.deepEqual(pending.reviewLimitCard.missing,[],'a doubly linked review is still present');
  assert.equal(pending.reviewLimitCard.rounds.length,3,'the card stays visible while publication is pending');
  await session(f,'resume',execution(f,{}),async host=>{assert.equal((await send(host,'advance',2)).code,'review_continuation_rejected');});
  assert.equal(fs.existsSync(orphan),false);assert.equal(fs.lstatSync(evidence(f,'controlled-correction.md')).nlink,1);
  const review=fs.readFileSync(evidence(f,'controlled-correction.md')),receipt=fs.readFileSync(evidence(f,'controlled-correction-receipt.json'));
  for(const suffix of ['controlled-correction.md','controlled-correction-receipt.json'])fs.unlinkSync(evidence(f,suffix));
  const missingNow=await status(f);assert.equal(missingNow.code,'review_publication_required');
  assert.deepEqual(missingNow.reviewLimitCard.missing,['第三次受控审查的审查报告文件','第三次受控审查的封存回执文件']);
  await session(f,'resume',execution(f,{}),async host=>{
    const healed=await send(host,'advance',2);assert.equal(healed.code,'review_continuation_rejected',JSON.stringify(healed));
    assert.equal(healed.reviewLimitCard.rounds.length,3);
  });
  assert(fs.readFileSync(evidence(f,'controlled-correction.md')).equals(review));
  assert(fs.readFileSync(evidence(f,'controlled-correction-receipt.json')).equals(receipt));
  const before=records(f);
  await session(f,'resume',execution(f,{}),async host=>{
    const again=await send(host,'advance',2);assert.equal(again.code,'review_continuation_rejected');
  });
  assert.equal(f.calls.developer,3,'no fourth development');
  await assert.rejects(grant(f,{expectedControl:launchTarget(f)}),{code:'review_continuation_used'});
  assert.equal(records(f).filter(row=>row.payload.type==='review-continuation-authorized').length,1);
  assert.deepEqual(records(f),before,'a refused grant writes nothing');
});

test('one per task: existing continuation or correction evidence refuses before any journal write',{skip},async t=>{
  const f=await limited(t),before=records(f);
  for(const name of ['review-continuation.json','controlled-correction.json','human-correction.json']){
    fs.writeFileSync(evidence(f,name),'{}\n');
    const card=(await status(f)).reviewLimitCard;
    assert.equal(card.exits.find(e=>e.id==='review_continuation').available,false,name);
    await assert.rejects(grant(f),{code:'review_continuation_used'});
    fs.unlinkSync(evidence(f,name));assert.deepEqual(records(f),before);
  }
  fs.mkdirSync(path.join(reviews(f),'.superseded'),{recursive:true});
  fs.writeFileSync(path.join(reviews(f),'.superseded','work-T-002-review-continuation.json.0123456789abcdef'),'{}\n');
  await assert.rejects(grant(f),{code:'review_continuation_used'});assert.deepEqual(records(f),before);
});

test('continuation correction must change the reviewed code; an unchanged delivery is never reviewed',{skip},async t=>{
  const f=await limited(t);await grant(f);
  await session(f,'resume',execution(f,{developer:['two\n','three\n'],verdicts:['approved']}),async host=>{
    // The continuation holds exactly one develop and one review slot from its
    // authorization: an unchanged correction spends its only delivery.
    const unchanged=await send(host,'start',2);
    assert.equal(unchanged.code,'develop_retry_limit',JSON.stringify(unchanged));
    assert.equal(history(f).state.cache.findLast(entry=>entry.effect.kind==='develop').result.code,'develop_unchanged_after_review');
    assert.equal(fs.existsSync(evidence(f,'controlled-correction.json')),false,'no record before a real revision');
    assert.equal(f.calls.developer,3);
  });
  // Review r1 of finding 12: the terminal reason names the continuation caps, and replay
  // without the retry-limit row still sees no delivery that could be reviewed.
  const h=history(f);assert.match(h.state.reason,/上限 6）/);
  const rows=records(f).slice(0,-1),before=readRunnerHistory(rows,rows[0].payload.config,3);
  assert.equal(developBudgetExhausted(before.state,before.developRecheckEffects,before.developmentRework,before.reviewContinuation),true);
});

test('replay refuses a forged or misplaced authorization record',{skip},async t=>{
  const f=await limited(t);await grant(f);
  const rows=records(f),config=rows[0].payload.config;
  // Reseal the chain and keep each authorization bound to its resealed predecessor,
  // so only the field under test differs from a genuine record.
  const reseal=list=>{for(let i=0;i<list.length;i++){const {digest:_d,...body}=list[i];body.previousDigest=i?list[i-1].digest:null;
    if(body.payload.type==='review-continuation-authorized')body.payload={...body.payload,fromDigest:list[i-1].digest};
    list[i]={...body,digest:digest(body)};}return list;};
  assert.equal(readRunnerHistory(reseal(structuredClone(rows)),config,3).reviewContinuation.reason.length>0,true,'reseal alone keeps a valid history');
  const forged=structuredClone(rows);forged.at(-1).payload.receiptDigests=[...forged.at(-1).payload.receiptDigests].reverse();
  assert.throws(()=>readRunnerHistory(reseal(forged),config,3),{code:'runner_history_mismatch'});
  const twice=structuredClone(rows);twice.push({...structuredClone(rows.at(-1)),seq:rows.length+1,id:`runner.${String(rows.length+1).padStart(6,'0')}`});
  twice.at(-1).payload.fromDigest=rows.at(-1).digest;
  assert.throws(()=>readRunnerHistory(reseal(twice),config,3),{code:'review_continuation_unavailable'});
});

test('the gate refuses a runner-owned correction without the run marker',{skip},async t=>{
  const g=await limited(t);
  const {prepareContinuationCorrection}=await import('../runtime/js/cm-ai/review-continuation.mjs');
  assert.throws(()=>prepareContinuationCorrection({reviewsDir:fs.realpathSync(reviews(g)),feature:'work',task:'T-002',
    projectRoot:g.codeProject,reason:'no journaled authorization'}),/continuation marker/);
  // A hand-written marker is not a run: it must carry every field and name a retained JS run.
  const prepare=()=>prepareContinuationCorrection({reviewsDir:fs.realpathSync(reviews(g)),feature:'work',task:'T-002',
    projectRoot:g.codeProject,reason:'forged marker'});
  fs.writeFileSync(evidence(g,'review-continuation.json'),JSON.stringify({protocol:'cm-ai-review-continuation',feature:'work',task:'T-002'}));
  assert.throws(prepare,/continuation marker/);
  const forged=runId=>fs.writeFileSync(evidence(g,'review-continuation.json'),JSON.stringify({version:1,protocol:'cm-ai-review-continuation',
    feature:'work',task:'T-002',repositoryId:'answer-gap',runId,fromDigest:'0'.repeat(64),at:'2026-11-29T00:00:00.000Z'}));
  forged('no-such-run');assert.throws(prepare,/retained JS run/);
  forged('..');assert.throws(prepare,/continuation marker/);
  // The real run exists, but its journal never authorized a continuation (pilot on, no grant).
  forged('answer-gap-run');assert.throws(prepare,/journal to hold this continuation authorization/);
  // A real grant whose authorization record was rewritten and the chain resealed:
  // fields match the marker, but the record no longer replays.
  const h=await limited(t);await grant(h);
  const raw=JSON.parse(fs.readFileSync(h.store,'utf8')),rows=raw.records,last=rows.at(-1);
  last.payload.receiptDigests=[...last.payload.receiptDigests].reverse();
  const {digest:_old,...body}=last;rows[rows.length-1]={...body,digest:digest(body)};
  const {revision:_rev,...state}=raw;raw.revision=digest(state);
  fs.writeFileSync(h.store,JSON.stringify(raw)+'\n');
  assert.throws(()=>prepareContinuationCorrection({reviewsDir:fs.realpathSync(reviews(h)),feature:'work',task:'T-002',
    projectRoot:h.codeProject,reason:'forged journal'}),/journal to hold this continuation authorization/);
  assert.equal(fs.existsSync(evidence(g,'controlled-correction.json')),false);
});

// dogfood 2026-12-01（问题 12）：检查失败或未改动的补正交付占掉名额后，续审仍要可用；
// 续审在原 6 次上限之外自带开发、审查各一次的名额（用户 2026-12-01 决定）。
test('a continuation carries its own develop and review slots beyond the original 6-call bound',{skip},async t=>{
  const f=gapFixture(t,'review-continuation-budget');
  await session(f,'create',execution(f,{developer:['one\n'],verdicts:['changes_requested']}),async host=>{
    const delivered=await send(host,'start');
    assert.equal((await send(host,'decision',1,{packageDigest:delivered.packageDigest})).state,'changes_requested');
  });
  // An unchanged a2 delivery spends a counted developer call before the real one.
  await session(f,'resume',execution(f,{developer:['one\n','two\n'],verdicts:['changes_requested']}),async host=>{
    assert.equal((await send(host,'start',2)).code,'develop_unchanged_after_review');
    const delivered=await send(host,'start',2);
    assert.equal((await send(host,'decision',2,{packageDigest:delivered.packageDigest})).code,'review_limit');
  });
  const card=(await status(f)).reviewLimitCard;
  assert.equal(card.exits.find(e=>e.id==='review_continuation').available,true);
  await grant(f);
  await session(f,'resume',execution(f,{developer:['three\n'],verdicts:['approved']}),async host=>{
    const delivered=await send(host,'start',2);assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
    assert.equal((await send(host,'decision',2,{packageDigest:delivered.packageDigest})).state,'approved');
    assert.equal((await send(host,'complete',2,{packageDigest:delivered.packageDigest})).state,'fixture_completed');
  });
  assert(tasksDone(f));
});

test('a correction that turns a reviewed file into an in-project symlink still reaches the third review',{skip},async t=>{
  const f=await limited(t);
  assert.equal(history(f).original.version>=2,true);
  await grant(f);
  const exec=execution(f,{developer:['unused\n'],verdicts:['approved']}),run=exec.developer.run;
  exec.developer.run=async(request,control)=>{
    const result=await run(request,control),target=path.join(f.codeProject,'a.mjs');
    fs.rmSync(target);fs.symlinkSync('requirements.md',target);return result;
  };
  await session(f,'resume',exec,async host=>{
    const delivered=await send(host,'start',2);assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
    const reviewed=await send(host,'decision',2,{packageDigest:delivered.packageDigest});
    assert.equal(reviewed.state,'approved',JSON.stringify(reviewed));
    assert.equal((await send(host,'complete',2,{packageDigest:delivered.packageDigest})).state,'fixture_completed');
  });
  assert(fs.lstatSync(path.join(f.codeProject,'a.mjs')).isSymbolicLink());assert(tasksDone(f));
});

test('commit plans above four evidence files must pin the controlled correction record, review and receipt',async()=>{
  const {planBytes}=await import('../runtime/js/cm-ai/task-commit-codec.mjs');
  const before=Buffer.from('- [ ] T-002: fixture\n'),after=Buffer.from('- [x] T-002: fixture\n');
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const plan=names=>{const body={version:1,protocol:'cm-mark-done-plan',feature:'work',taskId:'T-002',attempt:2,tasksPath:'/specs/1.work/tasks.md',
    mode:0o644,beforeBase64:before.toString('base64'),afterBase64:after.toString('base64'),beforeDigest:sha(before),afterDigest:sha(after),
    taskRevision:'a'.repeat(64),evidence:names.sort().map(name=>({path:`/specs/.reviews/${name}`,revision:'b'.repeat(64)}))};
    return {...body,planDigest:digest(body)};};
  const ordinary=['work-T-002-a1-handoff.json','work-T-002-r1.md','work-T-002-a2-handoff.json','work-T-002-r2.md'];
  assert.doesNotThrow(()=>planBytes(plan(ordinary)));
  assert.throws(()=>planBytes(plan([...ordinary,'work-T-002-extra.md'])),{code:'invalid_plan'});
  const correction=['work-T-002-controlled-correction.json','work-T-002-controlled-correction.md','work-T-002-controlled-correction-receipt.json'];
  assert.doesNotThrow(()=>planBytes(plan([...ordinary,...correction,'work-T-002-controlled-correction-handoff.json'])));
  assert.throws(()=>planBytes(plan([...ordinary,...correction.slice(0,2),'work-T-002-controlled-correction-handoff.json'])),{code:'invalid_plan'});
  // Missing an original round file is not a correction plan either.
  assert.throws(()=>planBytes(plan([...ordinary.slice(0,2),...correction])),{code:'invalid_plan'});
});

test('healing skips a temp that vanished after listing and heals every evidence file in one pass',async t=>{
  const {healAtomicTempLinks}=await import('./cm-task-gate.mjs');
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-heal-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=name=>{const p=path.join(dir,name);fs.writeFileSync(p,name);return p;};
  const temp=n=>path.join(dir,`.cm-gate-0000000${n}-0000-4000-8000-000000000000`);
  // Regression: removing the first file's temp made the second file's scan read it and throw ENOENT.
  const receipt=file('work-T-002-controlled-correction-receipt.json'),record=file('work-T-002-controlled-correction.json');
  fs.linkSync(receipt,temp(1));fs.linkSync(record,temp(2));
  assert.doesNotThrow(()=>healAtomicTempLinks(dir,[receipt,record]));
  assert.deepEqual([fs.lstatSync(receipt).nlink,fs.lstatSync(record).nlink],[1,1]);
  assert.equal(fs.existsSync(temp(1))||fs.existsSync(temp(2)),false);
  // A peer temp removed by its own writer between listing and reading is skipped.
  const handoff=file('work-T-002-controlled-correction-handoff.json');fs.linkSync(handoff,temp(9));
  const realLstat=fs.lstatSync,realList=fs.readdirSync;let removed=false;
  // Pin the listing so the vanished name is visited before the handoff's own temp.
  t.mock.method(fs,'readdirSync',(target,...rest)=>{const names=realList(target,...rest),first='.cm-gate-00000003-0000-4000-8000-000000000000';
    return names.includes(first)?[first,...names.filter(name=>name!==first)]:names;});
  t.mock.method(fs,'lstatSync',(target,...rest)=>{
    if(!removed&&String(target).endsWith('.cm-gate-00000003-0000-4000-8000-000000000000')){removed=true;
      throw Object.assign(new Error('gone'),{code:'ENOENT'});}
    return realLstat(target,...rest);});
  fs.writeFileSync(temp(3),'peer temp');
  assert.doesNotThrow(()=>healAtomicTempLinks(dir,[handoff]));
  t.mock.restoreAll();
  assert(removed,'the vanished temp was visited');assert.equal(fs.lstatSync(handoff).nlink,1);
  // Another file's gate-shaped temp listed first: only the inode comparison keeps it.
  const notes=file('manual-notes.md'),receipt2=file('work-T-003-controlled-correction-receipt.json');
  const peer=path.join(dir,'.cm-gate-11111111-1111-4111-8111-111111111111'),own=path.join(dir,'.cm-gate-22222222-2222-4222-8222-222222222222');
  fs.linkSync(notes,peer);fs.linkSync(receipt2,own);
  const realReaddir=fs.readdirSync;
  t.mock.method(fs,'readdirSync',(target,...rest)=>{const names=realReaddir(target,...rest);
    return [path.basename(peer),...names.filter(name=>name!==path.basename(peer))];});
  healAtomicTempLinks(dir,[receipt2]);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(peer),true,'a link to another file survives');assert.equal(fs.existsSync(own),false);
  assert.deepEqual([fs.lstatSync(notes).nlink,fs.lstatSync(receipt2).nlink],[2,1]);
});

// Policy reviewContinuation:"auto": the run takes the same one continuation itself
// when round 2 has no more blocking findings than round 1.
const autoPolicy={...policy,reviewContinuation:'auto'};
const autoExecution=(f,options,chosen=autoPolicy)=>{const value=gapExecution(f,options);value.configuration.controlPolicy=chosen;return value;};
const finding=(id,severity='P2')=>({id,severity,path:'a.mjs',message:`Revise ${id}`,evidence:'Fixture finding'});
const requested=(...findings)=>({verdict:'changes_requested',findings});
// Round 1 stops on changes_requested; the caller runs round 2 in its own session.
async function firstRound(t,name,first,chosen=autoPolicy){
  const f=gapFixture(t,name);
  await session(f,'create',autoExecution(f,{developer:['one\n'],verdicts:[first]},chosen),async host=>{
    const delivered=await send(host,'start');assert.equal(delivered.state,'awaiting_review',JSON.stringify(delivered));
    assert.equal((await send(host,'decision',1,{packageDigest:delivered.packageDigest})).state,'changes_requested');
  });
  return f;
}

test('policy auto: round 2 with no more blocking findings takes the continuation without a launch grant',{skip},async t=>{
  const f=await firstRound(t,'review-continuation-auto',requested(finding('F1','P1'),finding('F2')));
  let stopped;
  await session(f,'resume',autoExecution(f,{developer:['two\n'],verdicts:[requested(finding('F3'),finding('N1','P3'))]}),async host=>{
    stopped=await send(host,'advance',2);
    // This host dispatches nothing more: the correction is written from the r2 findings first.
    const held=await send(host,'start',2);
    assert.equal(held.code,'revision_answer_required',JSON.stringify(held));assert.equal(held.outcome,'awaiting');
  });
  assert.equal(stopped.state,'changes_requested',JSON.stringify(stopped));assert.equal(stopped.code,'revision_answer_required');
  assert.deepEqual(stopped.reviewContinuationAuto,{granted:true,code:null,round1Blocking:2,round2Blocking:1});
  assert.equal(stopped.reviewContinuationActive,true);assert.equal(stopped.reviewLimitCard,undefined);
  assert.equal(f.calls.developer,2,'the grant dispatched no third development');
  const rows=records(f),granted=rows.at(-1).payload;
  assert.equal(granted.type,'review-continuation-authorized');
  assert.equal(granted.reason,'policy reviewContinuation:auto; blocking findings round 1: 2, round 2: 1');
  assert.equal(granted.markerSha256,createHash('sha256').update(fs.readFileSync(evidence(f,'review-continuation.json'))).digest('hex'));
  assert.match(cmAiNextStep({result:stopped},{v2Conversation:true,operation:'advance',mode:'resume'}),
    /继续｜.*已自动授权第三次受控审查.*读取 r2 findings.*answers\/develop-a2-continuation\.json/);
  // A later launch still names the granted continuation, without the one-off auto field.
  const later=await session(f,'resume',autoExecution(f,{}),host=>send(host,'status',2));
  assert.equal(later.state,'changes_requested');assert.equal(later.reviewContinuationActive,true);assert.equal(later.reviewContinuationAuto,undefined);
  assert.match(cmAiNextStep({result:later},{v2Conversation:true,operation:'status',mode:'resume'}),/继续｜第三次受控审查已授权；.*develop-a2-continuation\.json/);
  await session(f,'resume',autoExecution(f,{developer:['three\n'],verdicts:['approved']}),async host=>{
    assert.equal((await send(host,'advance',2)).state,'fixture_completed');
  });
  const h=history(f);
  assert.deepEqual(h.state.receipts.map(r=>[r.identity.attempt,r.result.verdict]),[[1,'changes_requested'],[2,'changes_requested'],[2,'approved']]);
  assert(tasksDone(f));assert.equal(f.calls.developer,3);
});

test('policy auto: more blocking findings in round 2 keeps review_limit for a person; the launch grant still works',{skip},async t=>{
  const f=await firstRound(t,'review-continuation-auto-grow',requested(finding('F1')));
  let stopped;
  await session(f,'resume',autoExecution(f,{developer:['two\n'],verdicts:[requested(finding('F2'),finding('F3','P1'))]}),async host=>{
    stopped=await send(host,'advance',2);
  });
  assert.equal(stopped.state,'blocked');assert.equal(stopped.code,'review_limit',JSON.stringify(stopped));
  assert.deepEqual(stopped.reviewContinuationAuto,{granted:false,code:'review_findings_increased',round1Blocking:1,round2Blocking:2});
  assert.equal(stopped.reviewContinuationActive,undefined);
  assert.equal(records(f).some(row=>row.payload.type==='review-continuation-authorized'),false);
  assert.equal(fs.existsSync(evidence(f,'review-continuation.json')),false);
  assert.equal(stopped.reviewLimitCard.exits.find(e=>e.id==='review_continuation').available,true);
  assert.match(cmAiNextStep({result:stopped},{v2Conversation:true,operation:'advance',mode:'resume'}),
    /需要你｜.*第 2 轮的阻断问题（2 个）比第 1 轮（1 个）多，策略没有自动续审/);
  // Asking again changes nothing: the same refusal, no journal write.
  const before=records(f);
  await session(f,'resume',autoExecution(f,{}),async host=>{
    assert.equal((await send(host,'advance',2)).reviewContinuationAuto.code,'review_findings_increased');
  });
  assert.deepEqual(records(f),before);
  (await openControlRun(selected(f),'resume',autoExecution(f,{}),{expectedControl:launchTarget(f),
    reviewContinuationReason:'Owner accepts one more bounded correction'})).close();
  assert.equal(records(f).at(-1).payload.type,'review-continuation-authorized');
  assert.equal(records(f).at(-1).payload.reason,'Owner accepts one more bounded correction');
});

test('policy auto: a rejected third review stops on the decision card and is never granted again',{skip},async t=>{
  const f=await firstRound(t,'review-continuation-auto-rejected',requested(finding('F1')));
  await session(f,'resume',autoExecution(f,{developer:['two\n'],verdicts:[requested(finding('F2'))]}),async host=>{
    assert.equal((await send(host,'advance',2)).reviewContinuationAuto.granted,true);
  });
  let rejected;
  await session(f,'resume',autoExecution(f,{developer:['three\n'],verdicts:[requested(finding('F3'))]}),async host=>{
    rejected=await send(host,'advance',2);
    assert.equal((await send(host,'advance',2)).code,'review_continuation_rejected');
  });
  assert.equal(rejected.code,'review_continuation_rejected',JSON.stringify(rejected));
  assert.equal(rejected.reviewContinuationAuto,undefined);assert.equal(tasksDone(f),false);
  assert.equal(records(f).filter(row=>row.payload.type==='review-continuation-authorized').length,1);
  assert.equal(f.calls.developer,3);
});

test('policy manual keeps review_limit and the explicit launch grant',{skip},async t=>{
  for(const [name,chosen] of [['manual',{...policy,reviewContinuation:'manual'}]]){
    const f=await firstRound(t,`review-continuation-${name}`,requested(finding('F1')),chosen);
    let stopped;
    await session(f,'resume',autoExecution(f,{developer:['two\n'],verdicts:[requested(finding('F2'))]},chosen),async host=>{
      stopped=await send(host,'advance',2);
    });
    assert.equal(stopped.code,'review_limit',`${name}: ${JSON.stringify(stopped)}`);
    assert.equal(stopped.reviewContinuationAuto,undefined,name);
    assert.equal(records(f).some(row=>row.payload.type==='review-continuation-authorized'),false,name);
  }
});

test('reviewContinuation is an optional policy field with one shape authority',()=>{
  assert.equal(digest(readControlPolicy(policy)),digest(policy),'a policy without the field keeps its digest');
  assert.deepEqual(readControlPolicy(autoPolicy),autoPolicy);
  for(const bad of [{...policy,reviewContinuation:'always'},{...policy,reviewContinuation:true},
    {...autoPolicy,development:'provider'},{...autoPolicy,bootstrap:'write'}])
    assert.throws(()=>readControlPolicy(bad),{code:'invalid_input'},JSON.stringify(bad));
  // Every optional field readControlPolicy accepts must also keep review-package
  // archiving available (实跑教训：漏掉 verification 后审查包稍大就卡在开工前).
  const config={root:'/tmp/code',identity:{repositoryId:'repo',runId:'run-1',taskId:'T-001',attempt:1}};
  for(const [key,values] of Object.entries(CONTROL_POLICY_OPTIONAL))for(const value of values)
    assert.equal(packageMaterialEligible({...config,controlPolicy:{...policy,[key]:value}}),true,`${key}:${value}`);
  assert.equal(packageMaterialEligible({...config,controlPolicy:{...policy,unknownField:1}}),false);
});

test('policy auto: both rounds in the host that created the run still take the continuation',{skip},async t=>{
  const f=gapFixture(t,'review-continuation-auto-create');
  let stopped;
  await session(f,'create',autoExecution(f,{developer:['one\n','two\n'],verdicts:[requested(finding('F1')),requested(finding('F2'))]}),async host=>{
    stopped=await send(host,'advance');
  });
  assert.equal(stopped.state,'changes_requested',JSON.stringify(stopped));assert.equal(stopped.code,'revision_answer_required');
  assert.deepEqual(stopped.reviewContinuationAuto,{granted:true,code:null,round1Blocking:1,round2Blocking:1});
  assert.equal(f.calls.developer,2);
  await session(f,'resume',autoExecution(f,{developer:['three\n'],verdicts:['approved']}),async host=>{
    assert.equal((await send(host,'advance',2)).state,'fixture_completed');
  });
  assert(tasksDone(f));
});

// dogfood 2026-12-11（Wue）：文档建议加 auto 但会话没加，review_limit 人工重开 67 次，续审一次没被用上。
// 新建的单任务运行省略该字段时存成 auto；同一份文件恢复照常；旧运行存的是无字段，恢复后仍是 manual。
test('default: a new run whose policy omits reviewContinuation saves auto and resumes with the same file',{skip},async t=>{
  const f=await firstRound(t,'review-continuation-default',requested(finding('F1')),policy);
  assert.deepEqual(records(f)[0].payload.config.controlPolicy,{...policy,reviewContinuation:'auto'});
  let stopped;
  await session(f,'resume',autoExecution(f,{developer:['two\n'],verdicts:[requested(finding('F2'))]},policy),async host=>{
    stopped=await send(host,'advance',2);
  });
  assert.equal(stopped.state,'changes_requested',JSON.stringify(stopped));
  assert.deepEqual(stopped.reviewContinuationAuto,{granted:true,code:null,round1Blocking:1,round2Blocking:1});
  // The same file still resumes it; writing a different choice later does not.
  await session(f,'resume',autoExecution(f,{},policy),async host=>assert.equal((await send(host,'status',2)).reviewContinuationActive,true));
  await assert.rejects(openControlRun(selected(f),'resume',autoExecution(f,{},{...policy,reviewContinuation:'manual'})),{code:'fingerprint_mismatch'});
});

test('default: only a create launch of a run that could use it; resumes and old runs keep what was saved',()=>{
  const snapshot=saved=>({records:[{payload:{type:'init',config:{controlPolicy:saved}}}]});
  // Created before the default: no field saved, so the same file resumes it manual.
  assert.deepEqual(launchPolicyFor(policy,policy),policy);
  assert.equal(assertControlEntry(snapshot(policy),policy),null);
  assert.throws(()=>assertControlEntry(snapshot(policy),{...policy,reviewContinuation:'auto'}),{code:'fingerprint_mismatch'});
  // Created with the default: the file that omits it, or names auto, resumes it.
  assert.equal(assertControlEntry(snapshot(autoPolicy),policy),null);
  assert.equal(assertControlEntry(snapshot(autoPolicy),autoPolicy),null);
  assert.throws(()=>assertControlEntry(snapshot({...policy,reviewContinuation:'manual'}),policy),{code:'fingerprint_mismatch'});
  // The default never overrides a choice, and never lands where auto is refused.
  for(const chosen of [{...policy,reviewContinuation:'manual'},{...policy,development:'provider'},{...policy,bootstrap:'write'}])
    assert.deepEqual(withDefaultReviewContinuation(chosen),chosen,JSON.stringify(chosen));
  assert.deepEqual(withDefaultReviewContinuation(policy),autoPolicy);
  const config={identity:{repositoryId:'repo',runId:'run-1',taskId:'T-001',attempt:1},controlPolicy:autoPolicy,
    developer:{provider:'codex',requestedModel:'current-session',contextId:'c'}};
  assert.equal(reviewContinuationConfigured(config),true);
  for(const change of [{parallelSelection:{version:1,group:['T-001']}},{codeProjectPaths:['/a','/b']},{externalModels:{}},
    {executionPolicy:{}},{bootstrap:{}},{developer:{...config.developer,requestedModel:'gpt'}},
    {identity:{...config.identity,runId:`task-${'a'.repeat(48)}`}}])
    assert.equal(reviewContinuationConfigured({...config,...change}),false,JSON.stringify(change));
});
