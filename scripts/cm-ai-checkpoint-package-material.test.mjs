import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {digest,JOURNAL_PAYLOAD_LIMIT,failureCode} from '../runtime/js/cm-ai/effect-contract.mjs';
import {packageMaterialEligible,packageMaterialReference,resolveCheckpointPackage,checkpointStoragePlan,checkpointPackageBudget} from '../runtime/js/cm-ai/checkpoint-package-material.mjs';

const identity={repositoryId:'capacity',runId:'capacity-fixture',taskId:'T-001',attempt:1};
const invalid={code:'checkpoint_package_material_invalid'};
const size=value=>Buffer.byteLength(JSON.stringify(value));
// 这些夹具原按 1 MiB 记录上限写死字节数；D 把它们平移到当前上限，各测试的相对含义不变
const D=JOURNAL_PAYLOAD_LIMIT-1024*1024;
// 默认包刚好越过「记录上限 − 预留」、又装得进一条记录：按上限换算（1 MiB 时即原来的 789000），上限调整后含义不变
const pkg=(bytes=JOURNAL_PAYLOAD_LIMIT-259576,who=identity)=>{const body={version:1,kind:'cm-review-package',identity:who,material:'x'.repeat(bytes)};
  return {...body,packageDigest:digest(body)};};
function append(records,payload,kind='result'){
  const body={version:1,seq:records.length+1,id:`runner.${String(records.length+1).padStart(6,'0')}`,kind,payload,
    previousDigest:records.at(-1)?.digest??null};
  return [...records,{...body,digest:digest(body)}];
}
const payload=(effectId,checkpoint,fields={})=>({version:3,protocol:'cm-task-runner',type:'effect-checkpoint',effectId,checkpoint,...fields});
function intent(records,id,kind='develop',who=identity){return append(records,{version:3,protocol:'cm-task-runner',type:'effect-intent',
  effect:{version:1,id,kind,identity:who}},'intent');}
function frame(reviewPackage,id='develop-1',kind='develop',state='awaiting_review',who=identity){return {
  state,attempt:who.attempt,reviewPackage,cache:[{effect:{version:1,id,kind,identity:who},
    result:{state,identity:who,packageDigest:reviewPackage?.packageDigest??null}}]};}
function fixture(){
  const material=pkg();let records=append([],{version:3,protocol:'cm-task-runner',type:'init',config:{identity}});
  records=intent(records,'develop-1');const checkpoint=frame(material);
  const plan=checkpointStoragePlan({records,effectId:'develop-1',checkpoint,identity,enabled:true,reserve:272125});
  return {material,records,checkpoint,plan,archived:append(records,payload('develop-1',plan.checkpoint,plan.payloadFields))};
}

test('legacy disabled and small checkpoints stay inline and input records/frame remain byte exact',()=>{
  const f=fixture(),before=JSON.stringify({records:f.records,checkpoint:f.checkpoint});
  const disabled=checkpointStoragePlan({...f,effectId:'develop-1',identity,enabled:false,reserve:272125});
  assert.deepEqual(disabled.payloadFields,{});assert.deepEqual(disabled.checkpoint,f.checkpoint);
  const small=frame(pkg(32)),plan=checkpointStoragePlan({records:f.records,effectId:'develop-1',checkpoint:small,identity,enabled:true,reserve:272125});
  assert.deepEqual(plan.payloadFields,{});assert.deepEqual(plan.checkpoint,small);
  assert.deepEqual(resolveCheckpointPackage(payload('develop-1',small),f.records,identity),small);
  assert.equal(JSON.stringify({records:f.records,checkpoint:f.checkpoint}),before);
});

test('large accepted develop checkpoint archives package and business frame in one ordinary bounded append',()=>{
  const f=fixture();assert.deepEqual(f.plan.payloadFields,{packageMaterial:true});
  assert.deepEqual(f.plan.checkpoint,f.checkpoint);
  const p=payload('develop-1',f.plan.checkpoint,f.plan.payloadFields);
  assert(size(p)>JOURNAL_PAYLOAD_LIMIT-272125&&size(p)<=JOURNAL_PAYLOAD_LIMIT);
  assert.equal(f.archived.length,f.records.length+1);
  assert.deepEqual(resolveCheckpointPackage(p,f.records,identity),f.checkpoint);
  const record=f.archived.at(-1);
  assert.deepEqual(packageMaterialReference(f.archived,f.material,identity),{
    recordId:record.id,recordDigest:record.digest,packageDigest:f.material.packageDigest});
});

test('inline develop followed by a failed review crossing the future reserve stays inline within the original record limit',()=>{
  const material=pkg(644000),developId='develop-inline';
  let records=append([],{version:3,protocol:'cm-task-runner',type:'init',config:{identity}});
  records=intent(records,developId);
  const develop=frame(material,developId),developReserve=285101;
  develop.padding='';develop.padding='d'.repeat(747564-size(payload(developId,develop)));
  const initial=checkpointStoragePlan({records,effectId:developId,checkpoint:develop,identity,enabled:true,reserve:developReserve});
  assert.deepEqual(initial.payloadFields,{});
  records=append(records,payload(developId,initial.checkpoint,initial.payloadFields));
  assert.equal(packageMaterialReference(records,material,identity),null);
  const original=JSON.stringify(records);
  for(const [effectId,kind,state] of [['review-failed','review','pending_review'],['complete-inline','complete','fixture_completed']]){
    const current=intent(records,effectId,kind),checkpoint=frame(material,effectId,kind,state),reserve=286013;
    if(kind==='review'){
      checkpoint.code='review_provider_failed';
      checkpoint.reviewInvocation={result:{outcome:'failed',reconciliationRequired:false,
        observation:{events:[{event:'process_closed',exit_code:1,timed_out:false}]},
        inspection:{kind:'cm-provider-review-failure',category:'provider',failure:'reviewer_exited'}}};
    }
    checkpoint.padding='';checkpoint.padding='r'.repeat(764046+D-size(payload(effectId,checkpoint)));
    assert(size(payload(effectId,checkpoint))>JOURNAL_PAYLOAD_LIMIT-reserve);
    assert(size(payload(effectId,checkpoint))<JOURNAL_PAYLOAD_LIMIT);
    const before=JSON.stringify(checkpoint);
    const plan=checkpointStoragePlan({records:current,effectId,checkpoint,identity,enabled:true,reserve});
    assert.deepEqual(plan.payloadFields,{},'later inline checkpoints cannot introduce a first material archive');
    assert.deepEqual(plan.checkpoint,checkpoint);
    assert.deepEqual(resolveCheckpointPackage(payload(effectId,plan.checkpoint),current,identity),checkpoint);
    assert.equal(JSON.stringify(checkpoint),before);
    const oversized=structuredClone(checkpoint);oversized.padding+='x'.repeat(JOURNAL_PAYLOAD_LIMIT);
    assert.throws(()=>checkpointStoragePlan({records:current,effectId,checkpoint:oversized,identity,enabled:true,reserve}),invalid);
  }
  assert.equal(JSON.stringify(records),original);
});

test('later review and completion references restore the exact full package and never rewrite stored evidence',()=>{
  const f=fixture(),before=JSON.stringify(f.archived);
  let records=intent(f.archived,'review-1','review');
  for(const [id,kind,state] of [['review-1','review','approved'],['complete-1','complete','fixture_completed']]){
    if(kind==='complete')records=intent(records,id,kind);
    const checkpoint=frame(f.material,id,kind,state),plan=checkpointStoragePlan({records,effectId:id,checkpoint,identity,enabled:true,reserve:272125});
    assert.equal(plan.checkpoint.reviewPackage,null);assert.equal(plan.payloadFields.packageMaterial,undefined);
    assert.equal(plan.payloadFields.packageRef.packageDigest,f.material.packageDigest);
    const p=payload(id,plan.checkpoint,plan.payloadFields);assert(size(p)<2048);
    assert.deepEqual(resolveCheckpointPackage(p,records,identity),checkpoint);
    records=append(records,p);
  }
  assert.equal(JSON.stringify(f.archived),before);
});

test('missing, forward, tampered envelope or package and wrong record bindings are refused',()=>{
  const f=fixture(),checkpoint=frame(f.material,'review-1','review','approved');
  const records=intent(f.archived,'review-1','review');
  const plan=checkpointStoragePlan({records,effectId:'review-1',checkpoint,identity,enabled:true,reserve:272125});
  const p=payload('review-1',plan.checkpoint,plan.payloadFields);
  for(const change of [ref=>{ref.recordId='runner.999999';},ref=>{ref.recordDigest='0'.repeat(64);},ref=>{ref.packageDigest='1'.repeat(64);},ref=>{ref.extra=true;}]){
    const changed=structuredClone(p);change(changed.packageRef);assert.throws(()=>resolveCheckpointPackage(changed,records,identity),invalid);
  }
  assert.throws(()=>resolveCheckpointPackage(p,f.records,identity),invalid);
  const damaged=structuredClone(records);damaged[2].payload.checkpoint.reviewPackage.material+='tampered';
  assert.throws(()=>resolveCheckpointPackage(p,damaged,identity),invalid);
  let resealed=structuredClone(f.records),bad=structuredClone(f.plan.checkpoint);bad.reviewPackage.material+='tampered';
  resealed=append(resealed,payload('develop-1',bad,{packageMaterial:true}));
  assert.throws(()=>packageMaterialReference(resealed,f.material,identity),invalid);
});

test('markers require actual develop awaiting_review, exact current identity/attempt, one flag and an inline package',()=>{
  const f=fixture(),p=payload('develop-1',f.checkpoint,{packageMaterial:true});
  for(const change of [x=>{x.packageMaterial=false;},x=>{x.packageRef={recordId:'runner.000003',recordDigest:'0'.repeat(64),packageDigest:f.material.packageDigest};},
    x=>{x.checkpoint.reviewPackage=null;},x=>{x.checkpoint.state='approved';},x=>{x.checkpoint.attempt=2;},x=>{x.effectId='not-developed';}]){
    const changed=structuredClone(p);change(changed);assert.throws(()=>resolveCheckpointPackage(changed,f.records,identity),invalid);
  }
  for(const changed of [{...identity,taskId:'T-002'},{...identity,runId:'other-run'}])
    assert.throws(()=>packageMaterialReference(f.archived,f.material,changed),invalid);
  const reviewRecords=intent(f.records,'review-1','review'),review=frame(f.material,'review-1','review','awaiting_review');
  assert.throws(()=>resolveCheckpointPackage(payload('review-1',review,{packageMaterial:true}),reviewRecords,identity),invalid);
});

test('a reference cannot replace the current package, erase other frame fields or combine an inline package',()=>{
  const f=fixture(),records=intent(f.archived,'review-1','review');
  const checkpoint=frame(f.material,'review-1','review','approved'),plan=checkpointStoragePlan({records,effectId:'review-1',checkpoint,identity,enabled:true,reserve:272125});
  const p=payload('review-1',plan.checkpoint,plan.payloadFields);
  const old=structuredClone(p);old.checkpoint.cache[0].result.packageDigest=pkg(24).packageDigest;
  assert.throws(()=>resolveCheckpointPackage(old,records,identity),invalid);
  const inline=structuredClone(p);inline.checkpoint.reviewPackage=f.material;
  assert.throws(()=>resolveCheckpointPackage(inline,records,identity),invalid);
  const restored=resolveCheckpointPackage(p,records,identity);
  assert.deepEqual({...restored,reviewPackage:null},p.checkpoint);
  assert.equal(packageMaterialReference(f.archived,pkg(32),identity),null);
  const secondIdentity={...identity,attempt:2},secondPackage=pkg(789000+D,secondIdentity);
  assert.equal(packageMaterialReference(f.archived,secondPackage,secondIdentity),null,'old r1 material must not replace r2');
  const secondRecords=intent(f.archived,'develop-2','develop',secondIdentity),secondCheckpoint=frame(secondPackage,'develop-2','develop','awaiting_review',secondIdentity);
  const second=checkpointStoragePlan({records:secondRecords,effectId:'develop-2',checkpoint:secondCheckpoint,identity:secondIdentity,enabled:true,reserve:272125});
  assert.deepEqual(second.payloadFields,{packageMaterial:true},'old r1 material must not block legal new r2 material');
});

test('r1 changes_requested keeps its archived r1 package while the result and frame advance to attempt 2',()=>{
  const f=fixture(),nextIdentity={...identity,attempt:2},records=intent(f.archived,'review-1','review');
  const checkpoint=frame(f.material,'review-1','review','changes_requested');
  checkpoint.attempt=2;checkpoint.cache[0].result.identity=nextIdentity;
  // A legal large review frame must reference, not fall back to an oversized inline package.
  checkpoint.observationPadding='r'.repeat(280000);
  assert(size(payload('review-1',checkpoint))>JOURNAL_PAYLOAD_LIMIT);
  const plan=checkpointStoragePlan({records,effectId:'review-1',checkpoint,identity:nextIdentity,enabled:true,reserve:272125});
  assert.equal(plan.checkpoint.reviewPackage,null);assert.equal(plan.payloadFields.packageRef.packageDigest,f.material.packageDigest);
  const p=payload('review-1',plan.checkpoint,plan.payloadFields);
  for(const callerIdentity of [identity,nextIdentity])assert.deepEqual(resolveCheckpointPackage(p,records,callerIdentity),checkpoint);
  assert.equal(packageMaterialReference(records,f.material,nextIdentity).packageDigest,f.material.packageDigest);
  for(const change of [x=>{x.checkpoint.cache[0].result.identity.attempt=1;},x=>{x.checkpoint.cache[0].effect.identity.taskId='T-002';}]){
    const changed=structuredClone(p);change(changed);assert.throws(()=>resolveCheckpointPackage(changed,records,identity),invalid);
  }
});

test('r2 failed develop may retain the r1 package and exact r1 archive without substituting its digest for a new r2 package',()=>{
  const f=fixture(),nextIdentity={...identity,attempt:2},records=intent(f.archived,'develop-2','develop',nextIdentity);
  const checkpoint=frame(f.material,'develop-2','develop','blocked',nextIdentity);
  checkpoint.code='develop_checks_not_passed';checkpoint.receiptPadding='p'.repeat(280000);
  const plan=checkpointStoragePlan({records,effectId:'develop-2',checkpoint,identity:nextIdentity,enabled:true,reserve:272125});
  assert.equal(plan.checkpoint.reviewPackage,null);assert.equal(plan.payloadFields.packageRef.packageDigest,f.material.packageDigest);
  const p=payload('develop-2',plan.checkpoint,plan.payloadFields);
  assert.deepEqual(resolveCheckpointPackage(p,records,nextIdentity),checkpoint);
  const replaced=structuredClone(p);replaced.checkpoint.cache[0].result.packageDigest=pkg(32,nextIdentity).packageDigest;
  assert.throws(()=>resolveCheckpointPackage(replaced,records,nextIdentity),invalid);
});

// Codex 审查实拦：资格可能在运行中途翻转（升级后 verification 运行才可存档）。第一轮包当时内联、没有存档，
// 第二轮开发失败仍保留它时，失败检查点不是合法存档来源（不在待审、包不属于本轮）：必须照旧内联落盘，
// 不能标 packageMaterial 让存储失败、把本该持久化的失败结果丢掉
test('r2 failed develop retaining an inline (unarchived) r1 package stays inline when it cannot source an archive',()=>{
  const material=pkg(700000);let records=append([],{version:3,protocol:'cm-task-runner',type:'init',config:{identity}});
  records=intent(records,'develop-1');records=append(records,payload('develop-1',frame(material)));
  const nextIdentity={...identity,attempt:2};records=intent(records,'develop-2','develop',nextIdentity);
  const checkpoint=frame(material,'develop-2','develop','blocked',nextIdentity);
  checkpoint.code='verification_precheck_failed';checkpoint.receiptPadding='p'.repeat(100000);
  const reserve=272125,inline=Math.min(JOURNAL_PAYLOAD_LIMIT,1024*1024)-reserve;
  const p0=payload('develop-2',checkpoint);
  assert(size(p0)>inline&&size(p0)<=JOURNAL_PAYLOAD_LIMIT,'fixture crosses the inline budget yet fits one record');
  for(const enabled of [false,true]){
    const plan=checkpointStoragePlan({records,effectId:'develop-2',checkpoint,identity:nextIdentity,enabled,reserve});
    assert.deepEqual(plan.payloadFields,{},String(enabled));assert.deepEqual(plan.checkpoint,checkpoint);
    assert.deepEqual(resolveCheckpointPackage(payload('develop-2',plan.checkpoint,plan.payloadFields),records,nextIdentity),checkpoint);
  }
  // 当前轮待审的开发检查点仍是合法来源：照常存档，修复不放过本该存档的大包
  const fresh=frame(pkg(700000,nextIdentity),'develop-2','develop','awaiting_review',nextIdentity);fresh.receiptPadding='p'.repeat(100000);
  assert.deepEqual(checkpointStoragePlan({records,effectId:'develop-2',checkpoint:fresh,identity:nextIdentity,enabled:true,reserve}).payloadFields,{packageMaterial:true});
});

test('the requirements excerpt is not charged to the original inline budget, and every budget caller passes it',()=>{
  const reserve=272125,inline=1024*1024-reserve,excerpt=65592;
  const base={packageBytes:700000,reserve,enabled:false};
  // The same package without its excerpt fit before; with it, it still fits.
  assert.equal(checkpointPackageBudget({...base,inlineBytes:inline}).fits,true);
  assert.equal(checkpointPackageBudget({...base,inlineBytes:inline+excerpt}).fits,false);
  assert.deepEqual(checkpointPackageBudget({...base,inlineBytes:inline+excerpt,excerptBytes:excerpt}),
    {fits:true,material:false,bytes:inline+excerpt,budget:inline+excerpt});
  assert.equal(checkpointPackageBudget({...base,inlineBytes:inline+excerpt+1,excerptBytes:excerpt}).fits,false);
  // The real record limit still applies whatever the excerpt size.
  assert.equal(checkpointPackageBudget({inlineBytes:JOURNAL_PAYLOAD_LIMIT,packageBytes:JOURNAL_PAYLOAD_LIMIT,reserve:1,enabled:false,
    excerptBytes:JOURNAL_PAYLOAD_LIMIT}).fits,false);
  for(const excerptBytes of [-1,1.5,700001])assert.throws(()=>checkpointPackageBudget({...base,inlineBytes:inline,excerptBytes}),invalid);
  const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
  for(const [file,count] of [['../runtime/js/cm-ai/task-runner.mjs',1],['./cm-ai-drive.mjs',1],['../runtime/js/cm-ai/checkpoint-package-material.mjs',2]]){
    const calls=read(file).split('checkpointPackageBudget({').slice(1).filter(call=>!call.startsWith('inlineBytes,packageBytes,reserve,enabled,referenced'));
    assert.equal(calls.length,count,file);
    for(const call of calls)assert.match(call.slice(0,400),/excerptBytes:requirementsExcerptBytes\(/,file);
  }
});

test('a package above the original record limit cannot be admitted by material storage and no reserve is changed',()=>{
  const f=fixture(),oversize=frame(pkg(JOURNAL_PAYLOAD_LIMIT));
  const measured={inlineBytes:815380,packageBytes:789175,reserve:272125};
  // Without an archive the package keeps the original 1 MiB inline budget (whole-state capacity).
  assert.deepEqual(checkpointPackageBudget({...measured,enabled:false}),{fits:false,material:false,bytes:815380,budget:776451});
  assert.deepEqual(checkpointPackageBudget({...measured,enabled:true}),{fits:true,material:true,bytes:26717,budget:776451+D});
  assert.deepEqual(checkpointPackageBudget({...measured,enabled:true,referenced:true}),{fits:true,material:false,bytes:26717,budget:776451+D});
  assert.equal(checkpointPackageBudget({...measured,inlineBytes:JOURNAL_PAYLOAD_LIMIT-1023,enabled:true}).fits,false);
  assert.equal(checkpointPackageBudget({...measured,inlineBytes:JOURNAL_PAYLOAD_LIMIT-272125+1000,packageBytes:16,enabled:true}).fits,false,'future compact frame must leave original reserve');
  assert.throws(()=>checkpointStoragePlan({records:f.records,effectId:'develop-1',checkpoint:oversize,identity,enabled:true,reserve:272125}),invalid);
  for(const reserve of [-1,JOURNAL_PAYLOAD_LIMIT,1.5])assert.throws(()=>checkpointStoragePlan({records:f.records,effectId:'develop-1',checkpoint:f.checkpoint,identity,enabled:true,reserve}),invalid);
});


// Codex review (journal limit 4 MiB): a package between the original 1 MiB budget and
// the raised record limit must be archived once, or two review rounds and completion
// repeat it past the 16 MiB whole state after the task commit.
test('a 3.6 MB package archives once and two review rounds plus completion stay within the whole state',()=>{
  const STATE=16*1024*1024,reserve=272125;
  const material1=pkg(3600000);
  assert.equal(checkpointPackageBudget({inlineBytes:size(payload('develop-1',frame(material1))),packageBytes:size(material1),reserve,enabled:false}).fits,false,
    'without an archive the package is refused before develop is accepted');
  let records=append([],{version:3,protocol:'cm-task-runner',type:'init',config:{identity}});
  const step=(effectId,kind,state,material,who)=>{
    records=intent(records,effectId,kind,who);
    const checkpoint=frame(material,effectId,kind,state,who);
    const plan=checkpointStoragePlan({records,effectId,checkpoint,identity:who,enabled:true,reserve});
    const stored=payload(effectId,plan.checkpoint,plan.payloadFields);
    assert(size(stored)<=JOURNAL_PAYLOAD_LIMIT);
    records=append(records,stored);
    assert(size(records)<STATE,`${effectId}: whole state ${size(records)} bytes`);
    return plan.payloadFields;
  };
  const second={...identity,attempt:2},material2=pkg(3600001,second);
  assert.deepEqual(step('develop-1','develop','awaiting_review',material1,identity),{packageMaterial:true});
  assert(Object.hasOwn(step('review-1','review','changes_requested',material1,identity),'packageRef'));
  assert.deepEqual(step('develop-2','develop','awaiting_review',material2,second),{packageMaterial:true});
  assert(Object.hasOwn(step('review-2','review','approved',material2,second),'packageRef'));
  assert(Object.hasOwn(step('complete-2','complete','fixture_completed',material2,second),'packageRef'));
  assert(size(records)<2*size(material1)+1024*1024,'each package is stored once');
});

test('eligibility is limited to durable v3 single-project conversation v2 without bootstrap or parallel/batch metadata',()=>{
  const config={root:'/fixture',identity,controlPolicy:{version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'}};
  assert.equal(packageMaterialEligible(config,3),true);
  assert.equal(packageMaterialEligible(config,2),false);
  for(const name of ['bootstrap','providerDevelopment','parallelSelection','parallelMember','batchWorkflowsDigest','codeProjectPaths','codeProjects'])
    assert.equal(packageMaterialEligible({...config,[name]:null}),false,name);
  for(const controlPolicy of [{...config.controlPolicy,development:'provider'},{...config.controlPolicy,bootstrap:'write'},
    {...config.controlPolicy,qaFix:'manual'},undefined])assert.equal(packageMaterialEligible({...config,controlPolicy}),false);
  for(const root of ['relative','/fixture/../fixture',null])assert.equal(packageMaterialEligible({...config,root}),false);
  // verification 是 control policy 的合法可选项（control-policy.mjs）：带上它不能让大审查包失去存档资格；
  // 存档资格只看执行方式，验证闸门与它正交。非法取值仍由 control policy 自身拒绝，这里不放宽其他未知键
  for(const verification of ['disabled','precheck','auto'])
    assert.equal(packageMaterialEligible({...config,controlPolicy:{...config.controlPolicy,verification}},3),true,verification);
  assert.equal(packageMaterialEligible({...config,controlPolicy:{...config.controlPolicy,verification:'bogus'}},3),false);
  assert.equal(packageMaterialEligible({...config,controlPolicy:{...config.controlPolicy,extra:true}},3),false);
});

test('reconciled review uses the same backward package reference and validates invocation binding',()=>{
  const f=fixture(),records=intent(f.archived,'review-1','review'),checkpoint=frame(f.material,'review-1','review','approved');
  const binding={invocationId:'review-invocation',registeredDigest:digest('registered'),startedDigest:digest('started'),
    resultDigest:digest('result'),receiptDigest:digest('receipt')};
  const plan=checkpointStoragePlan({records,effectId:'review-1',checkpoint,identity,enabled:true,reserve:272125,
    type:'review-invocation-reconciled',binding});
  const p={...payload('review-1',plan.checkpoint,plan.payloadFields),type:'review-invocation-reconciled',...binding};
  assert.deepEqual(resolveCheckpointPackage(p,records,identity),checkpoint);
  for(const change of [p=>{p.startedDigest='bad';},p=>{delete p.receiptDigest;},p=>{p.extra=true;},
    p=>{p.packageMaterial=true;},p=>{p.checkpoint.cache[0].effect.kind='complete';}]){
    const bad=structuredClone(p);change(bad);assert.throws(()=>resolveCheckpointPackage(bad,records,identity),invalid);
  }
});

// Codex review r2: a run that stored a large package inline before the fixed archive
// threshold keeps working: a reconciled review and the completion stay inline instead
// of being asked for a first archive they may not create.
test('an old inline large package survives a reconciled review and completion without a first archive',()=>{
  const material=pkg(3600000),binding={invocationId:'review-invocation',registeredDigest:digest('registered'),
    startedDigest:digest('started'),resultDigest:digest('result'),receiptDigest:digest('receipt')};
  let records=append([],{version:3,protocol:'cm-task-runner',type:'init',config:{identity}});
  records=intent(records,'develop-1');
  records=append(records,payload('develop-1',frame(material)));
  records=intent(records,'review-1','review');
  const review=frame(material,'review-1','review','approved');
  const reconciled=checkpointStoragePlan({records,effectId:'review-1',checkpoint:review,identity,enabled:true,reserve:272125,
    type:'review-invocation-reconciled',binding});
  assert.deepEqual(reconciled.payloadFields,{});assert.deepEqual(reconciled.checkpoint,review);
  const stored={...payload('review-1',reconciled.checkpoint),type:'review-invocation-reconciled',...binding};
  assert.deepEqual(resolveCheckpointPackage(stored,records,identity),review);
  records=append(records,stored);records=intent(records,'complete-1','complete');
  const done=checkpointStoragePlan({records,effectId:'complete-1',checkpoint:frame(material,'complete-1','complete','fixture_completed'),
    identity,enabled:true,reserve:272125});
  assert.deepEqual(done.payloadFields,{});
});

test('only marked develop checkpoints can source references and the dedicated failure code survives normalization',()=>{
  const f=fixture();
  const unmarked=append(f.records,payload('develop-1',f.checkpoint));
  assert.equal(packageMaterialReference(unmarked,f.material,identity),null);
  assert.equal(failureCode(Object.assign(new Error(invalid.code),invalid)),invalid.code);
  const disabled=checkpointStoragePlan({records:f.records,effectId:'develop-1',checkpoint:f.checkpoint,identity,enabled:false,reserve:272125});
  assert.equal(JSON.stringify(payload('develop-1',disabled.checkpoint,disabled.payloadFields)),JSON.stringify(payload('develop-1',f.checkpoint)),
    'ineligible storage is byte identical to the legacy payload');
});
