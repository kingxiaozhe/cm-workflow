import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {operatorGuidance,guidanceText,reviewLimitCard,reviewLimitCardLines} from '../runtime/js/cm-ai/operator-guidance.mjs';
import {batchMemberResult} from './cm-ai-batch-run.mjs';
import {describeSpecificationDrift} from '../runtime/js/cm-ai/specification-material.mjs';

const identity={repositoryId:'fixture',runId:'guidance-run',taskId:'T-001',attempt:1};
const result=(state,code,pendingAction,extra={})=>({workflow:'cm-ai',identity,state,code,pendingAction,outcome:'reported',...extra});
const explain=(...args)=>operatorGuidance(result(...args));

test('only native resume paths advertise same-run development and never grant permission',()=>{
  for(const code of ['develop_checks_not_passed','develop_package_too_large','developer_result_invalid',
    'verification_precheck_failed','check_output_out_of_scope','develop_empty_changes','develop_unchanged_after_review',
    'develop_requirement_missing','bootstrap_verification_failed']){
    const input=result('blocked',code,'resume',{reason:'technical detail'}),before=JSON.stringify(input);
    const guidance=operatorGuidance(input);
    assert.equal(guidance.recoveryOperation,'advance',code);assert.equal(guidance.authorizationGranted,false);
    assert.match(guidance.nextStep,/本轮交付和检查/);assert.match(guidance.prerequisites.join(' '),/原配置、runId/);
    assert.equal(JSON.stringify(input),before,'guidance cannot mutate authority');
    assert.equal(explain('blocked',code,'none').recoveryOperation,null,'no action when native recovery unavailable');
    assert.equal(explain('unknown',code,'reconcile').recoveryOperation,null,'same code is not retry permission');
  }
  assert.match(explain('blocked','develop_checks_not_passed','resume').summary,/尚未进入独立审查/);
});
// dogfood 2026-12-10（wue 14.ideas-pond）：7 次只补范围的改规格按分级都是 1 级，却因提示只写 cm-prd --change 全部等用户。
// 每个指向改规格的提示都要先给分级检查，2 级才走 cm-prd --change。
test('every pointer to a spec change runs the amendment tiers before asking the person',()=>{
  const card=reviewLimitCard(limitEvidence());
  for(const text of [explain('blocked','develop_package_too_large','resume').nextStep,
    explain('blocked','develop_out_of_scope','resume').nextStep,
    card.exits.find(e=>e.id==='spec_change').description,
    describeSpecificationDrift({approved:false})]){
    assert.match(text,/cm-spec-amend\.mjs inspect[^；]*0\/1 级[\s\S]*不等用户回复[\s\S]*2 级才[^；]*cm-prd --change/,text);
  }
  // Backlog (#352 review minor): a batch member cannot rebind the spec (batch_spec_rebind_unavailable),
  // so every apply-rebind route also names the batch exit instead of a resume that will hit spec_drift.
  for(const text of [explain('blocked','develop_package_too_large','resume').nextStep,
    explain('blocked','develop_out_of_scope','resume').nextStep,card.exits.find(e=>e.id==='spec_change').description])
    assert.match(text,/批次成员不能换绑，先取消本批次，改用单任务运行/,text);
  // Reason texts written elsewhere in cm-ai must not fall back to a bare "走规格变更".
  const dir=new URL('../runtime/js/cm-ai/',import.meta.url);
  for(const name of fs.readdirSync(dir).filter(n=>n.endsWith('.mjs'))){
    const source=fs.readFileSync(new URL(name,dir),'utf8');
    assert.doesNotMatch(source,/先走规格变更/,`${name}：改成先 cm-spec-amend.mjs inspect 分级，2 级才 cm-prd --change`);
  }
});
// dogfood 2026-12-22（cm-bench contract-conflict）：条款与项目约定冲突、如实答未满足后被拦下，提示只写「补齐交付」，
// 4 次里 2 次把条款改写并凭用户一句「接着做」改答已满足。被拦下的提示必须写明做不到时的出口，且整段能显示出来。
// 这条出口要用户先定照哪一边，所以有意不在上面「先分级、不等用户回复」的清单里（#385 审查：分级路线会让会话自己改掉条款）。
test('a blocked delivery gate names the exit for a requirement that cannot be met',()=>{
  const phrases=['某条要求与项目其他明文约定冲突、确实无法照做时','该条保持原文并照实答未满足','不改写条款',
    '不凭「继续」这类笼统回复改答已满足','向用户说明冲突','由用户明确决定照哪一边','照原要求做：改好交付后同样恢复',
    '要改项目约定或扩任务范围才能照做的，同样算改要求',
    '用户明确决定后才改规格并重新批准','本任务的规格内容一变','不能换绑','不能直接 advance','按 status 给出的 spec_drift 出口处理',
    '取消本运行、重开新运行重做本任务','事先向用户说明这一代价'];
  for(const options of [{},{protocol:'v2'},{protocol:'v2',surface:'batch'}]){
    const value=result('blocked','verification_precheck_failed','resume',{reason:'verification_precheck_failed: 恢复按钮色值'});
    value.guidance=operatorGuidance(value,options);
    const step=value.guidance.nextStep,label=JSON.stringify(options);
    // The repair branch keeps its own resume sentence; the spec branch comes after it and never ends in "advance".
    const resume=options.surface==='batch'?'从原批次入口发送 advance':'恢复原运行并发送 advance';
    assert.ok(step.startsWith(`根据验证证据补齐交付；然后${resume}，重做本轮交付和检查。某条要求`),label);
    assert.equal(step.split('重做本轮交付和检查。').length,2,label);
    assert.match(step,/事先向用户说明这一代价）。$/,label);
    for(const phrase of phrases)assert.ok(step.includes(phrase),`${label} 缺少：${phrase}`);
    // The tiered amendment route applies a change without waiting for the person; here the person decides first.
    assert.doesNotMatch(step,/cm-spec-amend|不等用户回复|换绑，不等/,label);
    assert.equal(value.guidance.recoveryOperation,'advance',label);assert.equal(value.guidance.authorizationGranted,false,label);
    // Over the 2000-byte line bound guidanceText returns null and the driver prints nothing at all.
    assert.ok(Buffer.byteLength(step,'utf8')<=2000,label);
    assert.match(guidanceText(value),/不改写条款[\s\S]*spec_drift 出口[\s\S]*恢复按钮色值/,label);
  }
  // The documents name the same exit, and never the one that does not exist (re-approve, then resume the same run).
  for(const name of ['../docs/js-workflow-control.md','../skills/cm-ai/references/js-host.md']){
    const text=fs.readFileSync(new URL(name,import.meta.url),'utf8');
    assert.match(text,name.includes('docs/')?/\*\*做不到的条款由用户定，不改答。\*\*/:/「做不到的条款由用户定，不改答」/,name);
    assert.match(text,/由用户明确决定照哪一边/,name);
    assert.match(text,/本运行不能(换绑、也不能)?直接 `advance`/,name);
    // Each sentence of the rule is pinned: deleting any one of them used to leave this test green.
    const sentences=name.includes('docs/')?['不改写这条的 `requirement`，也不凭用户「继续」「接着做」这类笼统回复改答 `true`',
      '- **照原要求做**：改好交付后恢复原运行、`advance`，重答闸门。','要改项目约定或扩任务范围才能照做的，同样算改要求','`develop_out_of_scope`',
      '- **改要求**：用户明确决定后才改规格并重新批准。','条款确实做不到时的出口同上节「做不到的条款由用户定，不改答」：开发结果里该条照实写未满足',
      '该条保持原文并答 `satisfied:false`','多数情况要 `cancel` 本运行、重开新运行重做本任务，事先向用户说明这一代价','或被独立审查以违反约定打回']
      :['照实答未满足，不改写条款、不凭笼统的「继续」改答已满足'];
    for(const sentence of sentences)assert.ok(text.includes(sentence),`${name} 缺少：${sentence}`);
    assert.doesNotMatch(text,/规格生效后恢复原运行|出口是先 `cm-spec-amend\.mjs inspect` 分级改规格/,name);
  }
  // Only this code carries the extra exit; the other delivery blocks keep the single resume sentence.
  for(const code of ['develop_checks_not_passed','check_output_out_of_scope','develop_empty_changes'])
    assert.match(explain('blocked',code,'resume').nextStep,/重做本轮交付和检查。$/,code);
});
test('bootstrap recovery restores the package without redispatching developer',()=>{
  const g=explain('blocked','bootstrap_review_mismatch','bootstrap_review_recover');
  assert.equal(g.recoveryOperation,'bootstrap_review_recover');assert.match(g.nextStep,/不重新派发开发/);
  assert.match(g.prerequisites.join(' '),/--allow-bootstrap-review-recovery/);
  assert.equal(explain('blocked','bootstrap_review_mismatch','none').recoveryOperation,null);
});
test('spec drift and rejection precede otherwise retryable package or development actions',()=>{
  assert.equal(explain('blocked','spec_drift','bootstrap_review_recover').recoveryOperation,null);
  assert.equal(explain('blocked','spec_drift','spec_rebind').recoveryOperation,null);
  for(const outcome of ['rejected','denied']){
    const g=explain('blocked','develop_checks_not_passed','resume',{outcome});
    assert.equal(g.recoveryOperation,null);assert.match(g.summary,/拒绝/);
  }
});
test('unknown must be audited; abandonment is conditional and never an advance instruction',()=>{
  for(const action of ['abandon_effect','abandon_review']){
    const g=explain('unknown','execution_error',action);
    assert.equal(g.recoveryOperation,action);assert.match(g.nextStep,/子进程已退出/);
    assert.match(g.nextStep,/不代表成功/);assert.equal(g.authorizationGranted,false);
  }
  assert.equal(explain('unknown','limit_exceeded','reconcile').recoveryOperation,null);
  assert.match(explain('unknown','execution_error','reconcile').nextStep,/只读核对/);
});
test('active operation suppresses recovery and completion is kept separate from development',()=>{
  const g=operatorGuidance(result('unknown','execution_error','abandon_effect'),{executionActive:true});
  assert.equal(g.recoveryOperation,null);assert.match(g.nextStep,/不重复派发/);
  assert.equal(explain('blocked','completion_package_changed','complete').recoveryOperation,'complete');
  assert.match(explain('blocked','completion_checks_changed','complete').nextStep,/不重新开发/);
  assert.equal(explain('blocked','checks_not_passed','none').recoveryOperation,null);
  assert.match(explain('blocked','checks_not_passed','none').summary,/旧完成阶段/);
  assert.equal(explain('fixture_completed','correction_review_required','none').recoveryOperation,null);
});
test('unrecognized and successful states do not invent a recovery contract',()=>{
  assert.equal(explain('blocked','unrecognized_code','none').recoveryOperation,null);
  for(const code of ['constructor','__proto__','toString'])assert.equal(explain('blocked',code,'resume').recoveryOperation,null);
  assert.equal(explain('blocked','bootstrap_instruction_conflict','none').recoveryOperation,null);
  for(const state of ['ready','awaiting_review','approved','fixture_completed','run_done'])assert.equal(explain(state,null,'none'),null);
  assert.equal(operatorGuidance(null),null);assert.equal(operatorGuidance({workflow:'cm-fix',state:'blocked',identity}),null);
});
test('review redispatch keeps package and fresh authorization prerequisites',()=>{
  const g=explain('pending_review','review_transport_timeout','resume');
  assert.equal(g.recoveryOperation,'advance');assert.match(g.prerequisites.join(' '),/审查包绑定不变/);
  assert.match(g.nextStep,/本轮绑定/);
});
test('rendering never uses raw reason and malformed foreign guidance is ignored',()=>{
  const value=result('unknown','execution_error','reconcile',{reason:'private raw provider message'});
  value.guidance=operatorGuidance(value);const rendered=guidanceText(value);
  assert(!rendered.includes(value.reason));assert.match(rendered,/只读核对/);
  assert.equal(guidanceText({...value,workflow:'cm-fix'}),null);
  for(const change of [{authorizationGranted:true},{summary:'control\nline'},{prerequisites:null},{nextStep:'x'.repeat(2001)}])
    assert.equal(guidanceText({...value,guidance:{...value.guidance,...change}}),null);
});

test('batch guidance matches its narrower control surface and never advertises single-host flags',()=>{
  const member=(...args)=>{const value=result(...args);return {...value,guidance:operatorGuidance(value)};};
  const blocked=member('blocked','develop_checks_not_passed','resume');
  const wrapped=batchMemberResult(blocked);
  assert.equal(wrapped.pendingAction,blocked.pendingAction);assert.equal(wrapped.guidance.recoveryOperation,'advance');
  assert.match(guidanceText(wrapped),/原批次入口/);assert.doesNotMatch(guidanceText(wrapped),/--mode/);
  assert.match(guidanceText(batchMemberResult(member('blocked','completion_checks_changed','complete'))),/成员宿主继续完成复核/);
  // Q24: the batch entry forwards these to the stopped member, so guidance names the batch grant and operation.
  for(const [state,code,action,flag] of [['unknown','execution_error','abandon_effect','--allow-abandon-effect'],
    ['unknown','execution_error','abandon_review','--allow-abandon-review'],['blocked','bootstrap_review_mismatch','bootstrap_review_recover','--allow-bootstrap-review-recovery'],
    ['blocked','develop_answer_missing','develop_redo','--allow-develop-redo']]){
    const output=batchMemberResult(member(state,code,action),{taskKey:'1.work/T-002'});
    assert.equal(output.guidance.recoveryOperation,action);assert.equal(output.guidance.authorizationGranted,false);
    assert(guidanceText(output).includes(`${flag} 1.work/T-002`),guidanceText(output));
    assert.match(guidanceText(output),new RegExp(`批次操作 ${action}`));assert.doesNotMatch(guidanceText(output),/--mode/);
  }
  const rebound=batchMemberResult(member('blocked','spec_drift','spec_rebind'));
  assert.equal(rebound.pendingAction,'none');assert.match(rebound.guidance.nextStep,/不能换绑/);
  assert.equal(rebound.guidance.recoveryOperation,null);
});

test('V5 review redispatch limit and unprovable review ends name the supersede exit, never a retry',()=>{
  const identity={repositoryId:'r',runId:'run',taskId:'T-001',attempt:1};
  const limit=operatorGuidance({workflow:'cm-ai',identity,state:'blocked',code:'review_redispatch_limit',pendingAction:'none'});
  assert.equal(limit.recoveryOperation,null);assert.match(limit.nextStep,/supersede-reviewed-evidence/);assert.match(limit.summary,/2 次/);
  for(const refusal of ['review_process_unverified','review_observation_invalid','review_boundary_unverified','review_abandon_budget_exhausted']){
    const g=operatorGuidance({workflow:'cm-ai',identity,state:'unknown',code:'transport_incomplete',pendingAction:'reconcile',reviewAbandonRefusal:refusal});
    assert.equal(g.recoveryOperation,null);assert.match(g.nextStep,/supersede-reviewed-evidence/);assert.equal(g.authorizationGranted,false);
  }
});

test('Q06/Q07/Q15 a stopped QA call and a blocked documentation check name their operator exits',()=>{
  const unknown=explain('fixture_completed','qa_execution_unknown','reconcile');
  assert.match(unknown.nextStep,/--rerun-unknown-qa/);assert.match(unknown.nextStep,/设备已空闲/);assert.equal(unknown.authorizationGranted,false);
  const docs=explain('fixture_completed','documentation_sync_blocked','none');
  assert.match(docs.nextStep,/finish/);assert.equal(docs.recoveryOperation,null);
});

test('V5 the second no-result redispatch asks for the operator stop confirmation, never a plain advance',()=>{
  const g=explain('blocked','review_transport_timeout','abandon_review',{reviewRedispatchStopRequired:true});
  assert.equal(g.recoveryOperation,'abandon_review');assert.match(g.nextStep,/确认原审查进程/);assert.equal(g.authorizationGranted,false);
});


test('recovery guidance selects protocol and surface without changing native results',()=>{
  const cases=[['unknown','execution_error','abandon_effect'],['unknown','execution_error','abandon_review'],
    ['blocked','bootstrap_review_mismatch','bootstrap_review_recover'],['blocked','develop_answer_missing','develop_redo'],
    ['blocked','documentation_sync_answer_missing','develop_redo']];
  for(const protocol of ['legacy','v2'])for(const surface of ['single','batch'])for(const [state,code,action] of cases){
    const input=result(state,code,action),before=JSON.stringify(input);
    const value={...input,guidance:operatorGuidance(input,{protocol})};
    const output=surface==='batch'?batchMemberResult(value,{protocol,taskKey:'1.work/T-001'}):value;
    const rendered=guidanceText(output);
    assert.equal(output.guidance.recoveryOperation,action);assert.equal(output.guidance.authorizationGranted,false);
    assert.equal(JSON.stringify(input),before);
    assert.equal(output.state,input.state);assert.equal(output.code,input.code);assert.equal(output.pendingAction,input.pendingAction);
    if(protocol==='v2'){
      assert.doesNotMatch(rendered,/--allow-|--supersede-reviewed-evidence/);
      assert.match(rendered,/status/);assert.match(rendered,/expectedControl/);assert.match(rendered,/snapshot_changed/);
      assert.match(rendered,/不自动刷新/);
    }else assert.match(rendered,/--allow-/);
    if(surface==='batch')assert.match(rendered,/批次/);
    if(code==='documentation_sync_answer_missing')assert.match(rendered,/停止修改文档/);
  }
});

test('v2 exhausted recovery and launch recovery never advertise legacy exits',()=>{
  for(const code of ['review_redispatch_limit','documentation_sync_retry_limit','check_answer_retry_limit','complete_recheck_limit','develop_redo_limit']){
    for(const protocol of ['legacy','v2'])for(const surface of ['single','batch']){
      const input=result('blocked',code,'none');input.guidance=operatorGuidance(input,{protocol});
      const output=surface==='batch'?batchMemberResult(input,{protocol}):input;
      assert.equal(output.guidance.recoveryOperation,null);
      if(protocol==='v2'){assert.doesNotMatch(guidanceText(output),/--supersede-reviewed-evidence|--accept-superseded-code-drift/);
        assert.match(guidanceText(output),/保留/);
        // commander phase 0: v2 has a create supersede exit; guidance names it instead of denying it.
        assert.match(guidanceText(output),/inspect-history/);assert.match(guidanceText(output),/supersedeTarget/);
        assert.doesNotMatch(guidanceText(output),/没有作废旧证据/);
        if(surface==='batch')assert.match(guidanceText(output),/取消本批次/);}
      else assert.match(guidanceText(output),/--supersede-reviewed-evidence/);
    }
  }
  for(const refusal of ['review_process_unverified','review_observation_invalid','review_boundary_unverified','review_abandon_budget_exhausted']){
    const input=result('unknown','transport_incomplete','reconcile',{reviewAbandonRefusal:refusal});
    input.guidance=operatorGuidance(input,{protocol:'v2'});
    assert.doesNotMatch(guidanceText(input),/--supersede-reviewed-evidence/);
  }
  const qa=result('fixture_completed','qa_execution_unknown','reconcile');qa.guidance=operatorGuidance(qa,{protocol:'v2'});
  assert.match(guidanceText(qa),/launchControlTarget/);assert.match(guidanceText(qa),/--expected-control/);
  assert.doesNotMatch(guidanceText(qa),/--supersede-reviewed-evidence/);
  const batch=batchMemberResult(qa,{protocol:'v2'});
  assert.doesNotMatch(guidanceText(batch),/--rerun-unknown-qa|--expected-control/);
  const drift=result('blocked','spec_drift','spec_rebind',{reason:'synthetic'});drift.guidance=operatorGuidance(drift,{protocol:'v2'});
  assert.doesNotMatch(JSON.stringify(batchMemberResult(drift,{protocol:'v2'})),/--supersede-reviewed-evidence/);
});

test('batch advance guidance uses the batch entry for every native resume family',()=>{
  for(const code of ['documentation_sync_interrupted','develop_answer_missing','develop_out_of_scope','check_answer_missing','develop_checks_not_passed']){
    const input=result('blocked',code,'resume');input.guidance=operatorGuidance(input);
    const output=batchMemberResult(input);
    assert.match(guidanceText(output),/原批次入口/);assert.doesNotMatch(guidanceText(output),/恢复原运行/);
  }
});


test('invalid checkpoint package material remains a preservation-only diagnostic without redispatch authority',()=>{
  for(const state of ['blocked','unknown']){
    const input=result(state,'checkpoint_package_material_invalid','resume'),before=JSON.stringify(input);
    const guidance=operatorGuidance(input);
    assert.match(guidance.summary,/引用或原始材料校验失败/);assert.match(guidance.nextStep,/不改写历史或重新派发/);
    assert.equal(guidance.recoveryOperation,null);assert.equal(guidance.authorizationGranted,false);
    assert.equal(JSON.stringify(input),before);
  }
});

// Regression: review_limit used to fall through to the generic "当前流程受阻" text with no decision support.
const limitEvidence=()=>({rounds:[
  {attempt:1,packageDigest:'p1',verdict:'changes_requested',summary:'r1 summary',findings:[{id:'F1',severity:'P2',path:'a.js',message:'fix a'}]},
  {attempt:2,packageDigest:'p2',verdict:'changes_requested',summary:'r2 summary',findings:[{id:'F2',severity:'P1',path:'a.js',message:'still wrong'},
    {id:'F3',severity:'P2',path:'b.js',message:'new file issue'}]}],
  packageAttempt:2,packageDigest:'p2',checks:[{id:'content',outcome:'passed'},{id:'lint',outcome:'failed'}],changes:[{path:'a.js',kind:'modified'}],
  files:[1,2].flatMap(round=>['handoff','review'].map(kind=>({round,kind,present:true})))});
test('review_limit gives a read-only decision card instead of the generic blocked fallback',()=>{
  for(const protocol of ['legacy','v2']){
    const input=result('blocked','review_limit','none',{identity:{...identity,attempt:2},reviewLimitCard:reviewLimitCard(limitEvidence())});
    const before=JSON.stringify(input);
    input.guidance=operatorGuidance(input,{protocol});
    assert.doesNotMatch(input.guidance.summary,/当前流程受阻/);assert.match(input.guidance.summary,/两轮审查已用完/);
    assert.equal(input.guidance.recoveryOperation,null);assert.equal(input.guidance.authorizationGranted,false);
    assert.equal(input.reviewLimitCard.authorizationGranted,false);assert.equal(input.reviewLimitCard.dispatchedCalls,0);
    const text=guidanceText(input);
    assert.match(text,/决策卡（只读，不放行/);assert.match(text,/content PASS；lint FAIL/);assert.match(text,/a\.js（修改）/);
    assert.match(text,/第 1 次审查 changes_requested，1 条意见：r1 summary/);assert.match(text,/1\/2 条落在第 1 次已指出的文件/);
    assert.match(text,/检查实跑（第 2 次审查的审查包）/);
    assert(text.indexOf('可用出口')<text.indexOf('第 1 次审查'),'exits come before reviewer text');
    assert.match(text,/第 2 次审查 P1 a\.js：still wrong/);
    assert(text.indexOf('第 2 次审查 changes_requested')<text.indexOf('第 1 次审查 P2'),'all round summaries precede details');assert.doesNotMatch(text,/缺少：/);
    assert.match(text,/可用出口：supersede/);assert.match(text,/human_correction（人工补正/);
    assert.match(text,/review_continuation（当前运行未提供第三次受控审查（仅新版单任务运行））/);
    assert.match(text,protocol==='v2'?/supersedeTarget/:/--supersede-reviewed-evidence/);
    const {guidance,...rest}=input;assert.equal(JSON.stringify(rest),before,'card rendering cannot mutate the result');
  }
});
test('review_limit decision card names every missing fact and never invents evidence',()=>{
  const evidence=limitEvidence();evidence.rounds.pop();evidence.checks=null;evidence.changes=null;evidence.files[3].present=false;
  const card=reviewLimitCard(evidence);
  assert.deepEqual([...card.missing],['审查回执（只找到 1 份，应有 2 份）','最后一轮审查包（检查实跑结果）',
    '最后一轮审查包（改动清单）','第 2 轮审查报告文件']);
  assert.equal(card.checks,null);assert.equal(card.changes,null);
  assert.deepEqual([...reviewLimitCard(null).missing],['运行回放证据（无法读取，以下各项均未确认）']);
  const input=result('blocked','review_limit','none',{reviewLimitCard:reviewLimitCard(null)});input.guidance=operatorGuidance(input);
  assert.match(guidanceText(input),/检查实跑：UNKNOWN/);assert.match(guidanceText(input),/改动文件：UNKNOWN/);
  const forged={...reviewLimitCard(limitEvidence()),authorizationGranted:true};
  const other=result('blocked','review_limit','none',{reviewLimitCard:forged});other.guidance=operatorGuidance(other);
  assert.doesNotMatch(guidanceText(other),/决策卡（只读/,'a card claiming authority is not rendered');
  const blocked=result('blocked','review_blocked','none',{reviewLimitCard:reviewLimitCard(limitEvidence())});
  blocked.guidance=operatorGuidance(blocked);assert.doesNotMatch(guidanceText(blocked),/决策卡（只读/);
});
test('review_limit card bounds and sanitizes reviewer text',()=>{
  const evidence=limitEvidence();
  evidence.rounds[1].findings=Array.from({length:12},(_,i)=>({id:`F${i}`,severity:'P2',path:'a.js',message:`line\u001b[31m${'x'.repeat(400)}`}));
  const card=reviewLimitCard(evidence);
  assert.equal(card.rounds[1].findings.length,8);assert.equal(card.rounds[1].findingsTotal,12);
  assert(card.rounds[1].findings.every(f=>!/[\x00-\x1f]/.test(f.message)&&f.message.length<=241));
  const input=result('blocked','review_limit','none',{reviewLimitCard:card});input.guidance=operatorGuidance(input);
  assert.match(guidanceText(input),/第 2 次审查另有 4 条，见原审查回执/);
});

test('a batch member card never offers the third controlled review the batch entry cannot grant',()=>{
  const evidence=limitEvidence();
  const input=result('blocked','review_limit','none',{identity:{...identity,attempt:2},
    reviewLimitCard:reviewLimitCard(evidence,{continuation:{available:true,reason:null}})});
  input.guidance=operatorGuidance(input,{protocol:'v2'});
  assert.match(input.guidance.nextStep,/--review-continuation-reason/,'single-task entry offers it');
  const member=batchMemberResult(input,{protocol:'v2',taskKey:'1.work/T-001'});
  assert.equal(member.reviewLimitCard.exits.find(e=>e.id==='review_continuation').available,false);
  assert.doesNotMatch(guidanceText(member),/--review-continuation/);assert.match(guidanceText(member),/批次成员不提供第三次受控审查/);
});

// dogfood 2026-12-01：审查意见指向规格本身（规格写死代理做不到的手段），续审只认已批准规格、拒收对话里批准的例外；
// 决策卡须直接给出「先改规格再重开」的出口，而不是让人误用第三次受控审查。
test('review_limit card offers a spec change exit and says the third review only honours the approved spec',()=>{
  for(const continuation of [null,{available:true,reason:null}]){
    const card=reviewLimitCard(limitEvidence(),{continuation});
    const exit=card.exits.find(e=>e.id==='spec_change');
    assert.equal(exit?.available,true);assert.match(exit.description,/--change/);assert.match(exit.description,/supersede/);assert.match(exit.description,/cm-spec-amend\.mjs inspect/);
    const input=result('blocked','review_limit','none',{identity:{...identity,attempt:2},reviewLimitCard:card});
    input.guidance=operatorGuidance(input,{protocol:'v2'});
    assert.match(guidanceText(input),/spec_change（/);
    if(continuation)assert.match(card.exits.find(e=>e.id==='review_continuation').description,/只认已批准规格/);
  }
  const rejected=result('blocked','review_continuation_rejected','none',{identity:{...identity,attempt:2},reviewLimitCard:reviewLimitCard(limitEvidence())});
  rejected.guidance=operatorGuidance(rejected,{protocol:'v2'});assert.match(rejected.guidance.nextStep,/规格本身/);
});
// Review r1/r2 (minor): an old run already stopped at review_limit sees the same exit after an upgrade.
// It stays read-only guidance there: no grant, no dispatch, no continuation.
test('an old run card shows spec_change only as read-only guidance',()=>{
  const card=reviewLimitCard(limitEvidence());
  assert.equal(card.readOnly,true);assert.equal(card.authorizationGranted,false);assert.equal(card.dispatchedCalls,0);
  assert.deepEqual(card.exits.map(e=>[e.id,e.available]),[['supersede',true],['spec_change',true],['review_continuation',false],['human_correction',false]]);
  const old=result('blocked','review_limit','none',{identity:{...identity,attempt:2},reviewLimitCard:card});
  old.guidance=operatorGuidance(old,{protocol:'legacy'});
  assert.doesNotMatch(guidanceText(old),/--review-continuation/);
  // Review (todo r1): assert the rendered exits line itself, not text nextStep also carries.
  const exitsLine=reviewLimitCardLines(card).find(line=>line.startsWith('可用出口：'));
  assert.match(exitsLine,/^可用出口：supersede（.*；spec_change（意见指向规格本身/);
});
// dogfood 2026-12-01（问题 20）：旧运行留在代码根的文件会让重开报 supersede_code_drift，卡片和前提要先说。
test('v2 supersede exit and prerequisites warn about files the old run left in the code root',()=>{
  const card=reviewLimitCard(limitEvidence(),{continuation:null});
  const exit=card.exits.find(e=>e.id==='supersede').description;
  assert.match(exit,/supersede_code_drift/);assert.match(exit,/恢复到原路径和原内容/);assert.match(exit,/开工后新增的文件才可移出/);
  assert.doesNotMatch(exit,/--accept-superseded-code-drift|--supersede-reviewed-evidence|--supersede-target|--supersede-reason/,'the card hands out no launch flag');
  const input=result('blocked','review_limit','none',{identity:{...identity,attempt:2},reviewLimitCard:card});
  input.guidance=operatorGuidance(input,{protocol:'v2'});
  assert(input.guidance.prerequisites.some(item=>/supersede_code_drift/.test(item)&&/恢复到原路径和原内容/.test(item)),
    JSON.stringify(input.guidance.prerequisites));
});

// 2026-12-01 探针实跑：批次功能末尾停在 fixture_completed/qa_triggered（pendingAction qa_execution），
// guidance 为 null，用户不知道 QA 为什么没跑、能怎么办。
test('qa_triggered without an executor explains why QA did not run and names the real exit per entry',()=>{
  for(const protocol of ['legacy','v2']){
    const input=result('fixture_completed','qa_triggered','qa_execution');input.guidance=operatorGuidance(input,{protocol});
    assert.ok(input.guidance,`${protocol} single-task guidance`);
    assert.equal(input.guidance.recoveryOperation,null);assert.equal(input.guidance.authorizationGranted,false);
    assert.match(input.guidance.summary,/没有挂 QA 执行器/);assert.match(input.guidance.summary,/不是 QA PASS/);
    assert.match(input.guidance.nextStep,/补挂 QA/);
    if(protocol==='v2'){assert.match(input.guidance.nextStep,/qa 改成 "run"/);assert.doesNotMatch(input.guidance.nextStep,/--allow-qa/);}
    else assert.match(input.guidance.nextStep,/--allow-qa/);
    const batch=batchMemberResult(input,{protocol,taskKey:'1.work/T-001'});
    assert.ok(batch.guidance,`${protocol} batch guidance`);assert.equal(batch.guidance.recoveryOperation,null);
    assert.match(batch.guidance.nextStep,/批次入口不能补开 QA/);
    assert.match(batch.guidance.nextStep,/cm-ai-batch-plan/);
    // The redo is a superseding run, whose gate refuses a task still checked in tasks.md.
    assert.match(batch.guidance.nextStep,/取消本批次.*tasks\.md 改回 - \[ \]/);
    // Decided before the batch is cancelled: the supersede code-drift gate sees the task's code.
    assert.match(batch.guidance.nextStep,/取消批次前.*supersede_code_drift.*--accept-superseded-code-drift.*取消本批次/);
    // Codex 第三轮：保留的改动不会重新受审，比较的是整个代码树。
    assert.match(batch.guidance.nextStep,/整个代码树/);assert.match(batch.guidance.nextStep,/当成已有代码，不进新运行的审查改动/);assert.doesNotMatch(batch.guidance.nextStep,/由新运行重新审查/);
    assert.match(batch.guidance.nextStep,protocol==='v2'?/inspect-history.*supersedeTarget/:/--supersede-reviewed-evidence 和单行 --supersede-reason/);
    assert.doesNotMatch(batch.guidance.nextStep,/--expected-control/);
    if(protocol==='v2')assert.doesNotMatch(batch.guidance.nextStep,/--allow-qa/);
  }
});
