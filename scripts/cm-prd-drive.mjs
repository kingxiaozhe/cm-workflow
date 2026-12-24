#!/usr/bin/env node
// cm-prd 单步驾驶员。请求表从 cm-prd-host.mjs handle/dispatch 与其接线推导；
// host-session.mjs operationNames 是以下操作的传输允许集，不表示其它工作流操作属于 PRD。
// operation                         possible host_request kinds (proving route)
// start/advance (new ready)         prd_materials, prd_analyze; analysis.mjs advance -> processMaterials/analyze.
// start/advance (new analysis_ready, design_ready, awaiting_planning_user,
//   awaiting_design_user, draft_self_check_failed, self_check_failed)
//                                   prd_generate; analysis.mjs plan -> generate.
// advance (new draft_ready)         prd_self_check; analysis.mjs verify -> checkContext.
// start/advance (--change ready/awaiting_user) prd_analyze; change.mjs advance -> invoke.
// advance (--change change_requirements/change_design/change_tasks/change_check_failed)
//                                   prd_generate; change.mjs advance -> invoke.
// advance (--change change_check)   prd_self_check; change.mjs advance -> invoke.
// final_review                      prd_review; cm-prd-host.mjs final_review -> review-host.mjs.
// correct_findings                  prd_correct; cm-prd-host.mjs -> review-correction.mjs.
// review_disposition                prd_self_check only for changed split artifacts;
//                                   review-disposition.mjs performs mechanical checks itself, then checkContext.
// prepare_summary                   prd_summary; cm-prd-host.mjs -> summary.mjs.
// resume                            original pending kind only; cm-prd-host.mjs dispatch -> session.replay.
// plan_design follows the new analysis plan route; same prd_generate kind (analysis.mjs plan).
// change (driver only, --change mode): runs start/advance above one by one in child drivers, with
//   the replies built from change.json (change-edits.mjs); stops at change_confirmation.
// status/read_batch/cancel/replace_inputs/promote_design/select_design_reviews/revise_product_decision/
// final_review_package/review_findings/save_draft/save_design/publish_summary/
// inspect_correction/resume_correction/prepare_revision/decision: none; cm-prd-host.mjs handle/dispatch.
// prd_materials needs PDF/browser observation; this driver has no such runner and refuses it.
// prd_self_check evidence comes from actual PLAN.contextChecks commands, never a static evidence file.
import fs from 'node:fs';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {readPrdRepairBinding,recoverPrdResponse} from '../runtime/js/cm-prd/response-recovery.mjs';
import {inspectPrdReviewResponse} from '../runtime/js/cm-prd/review-publication.mjs';
import {prdRequestForOperation} from '../runtime/js/cm-prd/request-fields.mjs';
import {PRD_REVIEWER_SOURCES} from '../runtime/js/cm-prd/review-channels.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createHostCheck} from '../runtime/js/cm-ai/host-check.mjs';
import {inspectCmPrdAdmission,inspectCmPrdSources} from './cm-prd-entry.mjs';
import {loadConfig} from './cm-workflow-config.mjs';
import {inspectPrdDraftReply,inspectPrdDesignDraft,nextPrdFeatureIndex,prdFeatureInventory} from '../runtime/js/cm-prd/draft.mjs';
import {acceptedPrdDesignForPlanning} from '../runtime/js/cm-prd/accepted-design.mjs';
import {readPrdPredecessorReceipt} from '../runtime/js/cm-prd/inputs-replaced.mjs';
import {inspectPrdChangeSnapshot,inspectPrdChangeProposal,inspectPrdChangeVersionHistory} from '../runtime/js/cm-prd/change.mjs';
import {presentPrdChange,PRD_CHANGE_RESULT_FILE} from '../runtime/js/cm-prd/change-summary.mjs';
import {planPrdChangeReplies,prdChangeSessionConflict} from '../runtime/js/cm-prd/change-edits.mjs';
import {checkPrdDraftMechanics} from '../runtime/js/cm-prd/self-check.mjs';
import {prdSessionVersions,prdSessionHasPolicy,assertPrdSessionExecutor} from '../runtime/js/cm-prd/session.mjs';
import {EXECUTOR_REASON_CODES,executorRelease} from '../runtime/js/executor-version.mjs';
import {prdTaskScopeOptions} from '../runtime/js/cm-prd/task-scope-record.mjs';
import {inspectPrdFindings} from '../runtime/js/cm-prd/review-findings.mjs';
import {inspectPrdDispositionPlan} from '../runtime/js/cm-prd/disposition-plan.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {readCmInitSource} from '../runtime/js/cm-init/draft-inspection.mjs';
import {preparePrdReview} from '../runtime/js/cm-prd/review-preparation.mjs';
import {inspectPrdSummaryEvidence} from '../runtime/js/cm-prd/summary.mjs';
import {prdDesignRiskSignals} from '../runtime/js/cm-prd/design-risk.mjs';
import {prdProductDecisionIds,prdAiDraftPolicy,prdAiDraftAskedIds,prdAiDraftCorrectionGaps,inspectPrdAiDraftNewQuestion,inspectPrdAiDraftAnalysis,inspectPrdAiDraftSpecs,inspectPrdAiDraftSummary} from '../runtime/js/cm-prd/ai-draft.mjs';
import {reviewResultForPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {stderr,stop,readJson,loadPlanFile,requireFields,preflightAnswers,driveHost,errorLine} from '../runtime/js/cm-ai/drive-core.mjs';
import {diagnosticReason} from '../runtime/js/cm-ai/diagnostic-reason.mjs';
import {assertPrdNarrowDispositionReady,narrowCorrectionReview,previewPrdCorrectionProposal} from '../runtime/js/cm-prd/review-correction.mjs';
import {driverLiveEvidence} from '../runtime/js/cm-ai/live-evidence.mjs';

// PLAN.liveEvidence: fresh current-session evidence; see docs/live-evidence-drivers.md.
const HOST=fileURLToPath(new URL('./cm-prd-host.mjs',import.meta.url));
const SKILL=fileURLToPath(new URL('../skills/cm-prd',import.meta.url));
const KNOWN=new Set(['repair_review_response','start','advance','plan_design','promote_design','select_design_reviews','status','cancel',
  'final_review_package','final_review','review_findings','review_disposition','save_draft','save_design',
  'correct_findings','prepare_summary','publish_summary','inspect_correction','resume_correction','narrow_review','narrow_status','narrow_user_decision',
  'prepare_revision','decision','resume','read_batch','replace_inputs','change','revise_product_decision']);
const FILES={prd_analyze:'analyze.json',prd_generate:'generate.json',prd_review:'review.json',
  prd_correct:'correct.json',prd_summary:'summary.json'};
// Stages `change` can continue from; anything else is over or was never its own.
const CHANGE_STAGES=new Set(['ready','change_requirements','change_design','change_tasks','change_check','change_check_failed','change_confirmation']);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const nonempty=v=>typeof v==='string'&&v.trim().length>0;
const fail=(label,code)=>stop(2,`${label}: ${code}`);
const check=(ok,label)=>{if(!ok)fail('答案格式错误',label);};
const exact=(v,keys,label)=>check(object(v)&&Object.keys(v).every(k=>keys.includes(k)),label);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
// Which feature, rule code and line the host's change checks refused.
const changeProblem=e=>[e.code??e.message,...(e.failedChecks??[]).map(({feature,code,reason})=>
  `  ${feature} ${code}${reason?`：${[...(reason.problems??reason.tasks??[]),...(reason.expected?[reason.expected]:[])].join('\n    ')}`:''}`)].join('\n');
const sessionFile=(specs,id)=>path.join(specs,'.reviews','prd-sessions',id,'state.json');
function checkSuccessorStart(file,{session,project,specs,runtime}){
  let receipt;try{({receipt}=readPrdPredecessorReceipt(file));}catch(e){fail('predecessor 无效（需 inputs-replaced.json 的真实绝对路径）',errorLine(e));}
  const next=receipt?.successor;if(!next)stop(2,`predecessor 不是已终止批次的 inputs-replaced.json: ${file}`);
  if(session!==next.sessionId)stop(2,`带 predecessor 的 start 需要 PLAN.session=${next.sessionId}（前序记录的 successorSessionId）；新批次之后再开的会话（含 change）不要填 predecessor，宿主沿用已存关联`);
  if(specs!==next.entry.specs)stop(2,`带 predecessor 的 start 需要 PLAN.specs=${next.entry.specs}（前序记录的 successorSpecs）`);
  if(project!==next.entry.project)stop(2,`带 predecessor 的 start 需要 PLAN.project=${next.entry.project}（与前序批次一致）`);
  if(runtime!==next.runtime)stop(2,`带 predecessor 的 start 需要 PLAN.runtime=${next.runtime}（与前序批次一致）`);
}
// prd_self_check evidence is run by the driver; the commands and each judgement must be ready before launch.
function checkSelfCheckInputs({plan,project,answersRoot,draft}){
  if(!Array.isArray(plan.contextChecks)||plan.contextChecks.length===0)
    stop(2,'步骤会反问 prd_self_check，但 PLAN.contextChecks 缺少真实命令列表');
  try{createHostCheck({cwd:project,commands:plan.contextChecks});}
  catch(e){fail('PLAN.contextChecks 格式错误',e.code??e.message);}
  const judgements=plan.contextJudgements;
  if(!object(judgements))stop(2,'prd_self_check 缺少 PLAN.contextJudgements（逐项人工判断）');
  if(!draft)stop(2,'prd_self_check 缺少当前草稿');
  const missing=draft.features.flatMap(feature=>draft.mechanicalSelfCheck.pending.filter(id=>
    !['passed','failed',...(id==='brownfield_references_and_B2_B3_B5_if_applicable'?['not_applicable']:[])].includes(judgements[feature.directory]?.[id]))
    .map(id=>`${feature.directory}.${id}`));
  if(missing.length)stop(2,`PLAN.contextJudgements 缺少 ${missing.join('、')} 的合法判断`);
  if(answersRoot&&fs.existsSync(path.join(answersRoot,'self-check.json')))
    stop(2,'self-check.json 是执行证据；不能从静态答案文件应答 prd_self_check');
}
// Everything `change` will send is built and checked here, so a bad edit never creates a session.
function prepareChange({plan,base,answersRoot,admission,config,specs,state}){
  const file=path.join(answersRoot??base,'change.json'),input=readJson(file,'change.json');
  if(input===undefined)stop(2,`change 需要 change.json，文件不存在: ${file}`);
  const stored=state?.checkpoint?.change??null,again='用 cancel 结束它，再去掉 PLAN.session 重跑 change';
  if(state&&!stored)stop(2,`这个会话还没有走完第一步；${again}`);
  // Questions asked while drafting keep their stage and only set `question`.
  if(stored?.stage==='awaiting_user'||stored?.question)stop(2,'会话有问题在等用户回答，change 不能代答；先用 advance 交用户的真实回答，问题答完后可以再用 change 接着走');
  if(stored&&!CHANGE_STAGES.has(stored.stage))stop(2,`会话停在 ${stored.stage}，不能再用 change；去掉 PLAN.session 新开一次`);
  let planned;
  try{planned=planPrdChangeReplies({before:stored?.before??inspectPrdChangeSnapshot(specs),directory:admission.feature,input,config,
    rules:prdSessionVersions(state,specs).selfCheckRules,userCasesProvided:Boolean(plan.cases)});}
  catch(e){fail('change.json 不能用（没有启动宿主，也没有改任何文件）',changeProblem(e));}
  const conflict=stored&&prdChangeSessionConflict(stored,planned);
  if(conflict)stop(2,`${conflict}；${again}`);
  checkSelfCheckInputs({plan,project:admission.project,answersRoot,draft:planned.proposal});
  return {replies:planned.replies,stage:stored?.stage??null};
}
function load(){
  if(process.argv.length===3&&['--help','-h'].includes(process.argv[2])){
    process.stdout.write('用法: cm-prd-drive.mjs --plan PLAN.json <operation>\nchange 一条命令改已有规格：PLAN 填 change、request.text、contextChecks、contextJudgements，答案目录放 change.json {summary,edits:[{file,before,after}]}，走到 change_confirmation 停下，不确认也不保存。revise_product_decision 改一条产品决定：request {id,decision,userWords}。\nPLAN: project, specs, runtime, session, predecessor, change, cases, permissions, hostContext, answers, request, contextChecks。路径相对 PLAN；permissions 是顶层字符串数组（如 ["--allow-spec-write","--allow-review-write","--allow-disposition-write"]），hostContext 是与它并列的顶层字符串（真实作者上下文 ID，--allow-review-write 时必填）；session 用于继续同一批次；replace_inputs 的新批次用 start 并填 session=successorSessionId、predecessor=inputs-replaced.json。\n');process.exit(0);
  }
  const {operation,plan,base}=loadPlanFile({name:'cm-prd-drive.mjs',known:KNOWN});
  requireFields(plan,['project','specs']);
  const resolve=v=>path.resolve(base,v);
  const project=resolve(plan.project),specs=resolve(plan.specs),runtime=plan.runtime??'codex';
  if(!['codex','claude'].includes(runtime))stop(2,'runtime 只能是 codex 或 claude');
  if(plan.session!==undefined&&!/^prd-[a-zA-Z0-9-]{1,80}$/.test(plan.session))stop(2,'session 格式错误');
  const entry={skillDir:SKILL,project,specs,...(plan.change?{change:plan.change}:{}),...(plan.cases?{cases:resolve(plan.cases)}:{})};
  let admission,sources=null,config;
  try{admission=inspectCmPrdAdmission(entry);config=loadConfig({projectRoot:project});
    if(admission.mode==='new'&&admission.status==='ready')sources=inspectCmPrdSources(entry);}
  catch(e){fail('准入或配置无效',errorLine(e));}
  if(admission.status!=='ready'&&!(plan.session&&admission.mode==='change'&&admission.reason==='feature_missing'))
    fail('准入失败',admission.reason??admission.status);
  if(!Array.isArray(plan.permissions??[])||!(plan.permissions??[]).every(p=>['--execution-optimizations','--allow-spec-write','--allow-review-write','--allow-disposition-write','--allow-review-abandon'].includes(p)))
    stop(2,'permissions 必须是 PLAN 顶层的字符串数组，只能包含宿主支持的开关：--execution-optimizations、--allow-spec-write、--allow-review-write、--allow-disposition-write、--allow-review-abandon；hostContext 是 PLAN 顶层的独立字段，不放进 permissions');
  if(new Set(plan.permissions??[]).size!==(plan.permissions??[]).length)stop(2,'permissions 不可重复');
  if(plan.predecessor&&!fs.existsSync(resolve(plan.predecessor)))stop(2,`predecessor 文件不存在: ${resolve(plan.predecessor)}`);
  if(plan.permissions?.includes('--allow-review-write')&&!nonempty(plan.hostContext))stop(2,'--allow-review-write 需要 hostContext：在 PLAN 顶层填 "hostContext":"真实作者上下文 ID"（与 permissions 并列，不放进 permissions）');
  if(['save_draft','save_design','publish_summary','resume_correction','correct_findings'].includes(operation)
    &&!plan.permissions?.includes('--allow-spec-write'))stop(2,`${operation} 需要 --allow-spec-write`);
  if(['final_review','repair_review_response','narrow_review','narrow_user_decision'].includes(operation)&&!plan.permissions?.includes('--allow-review-write'))stop(2,`${operation} 需要 --allow-review-write`);
  if(operation==='review_disposition'&&!plan.permissions?.includes('--allow-disposition-write'))stop(2,'review_disposition 需要 --allow-disposition-write');
  if(['correct_findings','resume_correction'].includes(operation)&&!plan.permissions?.includes('--allow-review-write'))
    stop(2,`${operation} 需要 --allow-review-write`);
  // A replace_inputs successor starts under the session and specs its predecessor receipt names.
  const successorStart=operation==='start'&&plan.predecessor!==undefined;
  if(successorStart)checkSuccessorStart(resolve(plan.predecessor),{session:plan.session,project,specs,runtime});
  const store=plan.session?sessionFile(specs,plan.session):null;
  if(operation==='change'&&(!plan.change||plan.predecessor!==undefined))stop(2,'change 需要 PLAN.change（要改的功能），且不填 predecessor');
  if(!['start','change'].includes(operation)&&!plan.session)stop(2,`${operation} 需要 PLAN.session（现有 runId）`);
  if(store&&!fs.existsSync(store)&&!successorStart)stop(2,`恢复存档不存在: ${store}`);
  if(operation==='start'&&store&&fs.existsSync(store))stop(2,'start 必须创建新 session；继续请用 advance');
  const state=store&&fs.existsSync(store)?readJson(store,'恢复存档'):null;
  // Same read-only release check as the host, so the upgrade exit reaches the user before any write.
  try{if(plan.session)assertPrdSessionExecutor({specs,sessionId:plan.session});else executorRelease();}
  catch(error){if(EXECUTOR_REASON_CODES.has(error?.code))stop(2,`${error.code}: ${error.reason}`);}
  if(state){
    const identity=state.identity;
    if(identity?.entry?.project!==project||identity.entry.specs!==specs||identity.entry.skillDir!==SKILL
      ||identity.entry.change!==entry.change||identity.entry.cases!==entry.cases||identity.runtime!==runtime)
      stop(2,'恢复身份不匹配：project/specs/skillDir/change/cases/runtime');
    if(state.active&&!['resume','repair_review_response'].includes(operation)&&!['status','read_batch','replace_inputs','cancel'].includes(operation))
      stop(2,`待恢复操作 ${state.active.request.operation}：先用 resume`);
    if(operation==='resume'&&!state.active)stop(2,'恢复存档没有待定操作');
  }
  const request=plan.request??{};
  exact(request,['text','stage','feature','mode','packageDigest','decisions','artifacts','summaryDigest','draftDigest',
    'risks','reason','proposalDigest','approved','allowUserCaseChanges','resolution','successorSpecs','successorSessionId','binding',
    'round','designSha256','reviewer','sessionId','independent','at','verdict','summary','findings','degradedReason','decision','userWords','acceptedFindingIds','id'], 'PLAN.request');
  const needed={repair_review_response:['binding'],start:['text'],change:['text'],advance:['text'],plan_design:['text'],promote_design:['draftDigest','reason'],
    revise_product_decision:['id','decision','userWords'],
    select_design_reviews:['draftDigest','risks'],final_review_package:['stage','feature'],final_review:['stage','feature','mode'],
    review_findings:['stage','feature'],review_disposition:['stage','feature','packageDigest','decisions','artifacts'],
    correct_findings:['stage','feature'],inspect_correction:['stage','feature'],resume_correction:['stage','feature'],narrow_status:['stage','feature'],
    narrow_review:['stage','feature','packageDigest','round','designSha256','reviewer','sessionId','independent','at','verdict','summary','findings'],
    narrow_user_decision:['stage','feature','packageDigest','round','designSha256','decision','userWords','acceptedFindingIds','at'],
    publish_summary:['summaryDigest'],prepare_revision:['reason'],decision:['proposalDigest','approved','allowUserCaseChanges'],
    replace_inputs:['approved','reason','successorSpecs','successorSessionId']};
  for(const key of needed[operation]??[])if(!Object.hasOwn(request,key))stop(2,`${operation} 缺少 PLAN.request.${key}`);
  if(operation==='repair_review_response'){
    try{
      const binding=readPrdRepairBinding(request.binding);
      const call=state?.active?.calls?.find(item=>item.callId===binding.callId)
        ??state?.responseRepairs?.find(item=>item.originalCall.callId===binding.callId)?.originalCall;
      check(prdSessionHasPolicy(state)&&call?.kind==='prd_review'&&Object.hasOwn(call,'result')
        &&call.requestDigest===binding.requestDigest&&digest(call.result)===binding.resultDigest
        &&call.payload.package.packageDigest===binding.packageDigest,'prd_recovery_binding');
      const {packageDigest,...reviewPackage}=call.payload.package;
      recoverPrdResponse({original:call.result,reviewPackage,packageDigest,authorContextId:call.payload.authorContextId});
    }catch(error){fail('原响应修复预检失败',errorLine(error));}
  }
  if(['review_disposition','correct_findings'].includes(operation)){
    let review;try{review=inspectPrdFindings({specs,stage:request.stage,feature:request.feature});}
    catch(e){fail('原审查记录无效',e.code??e.message);}
    if(operation==='review_disposition')try{
      const narrow=request.stage==='design'?assertPrdNarrowDispositionReady({specs,feature:request.feature}):{used:false};
      inspectPrdDispositionPlan(review,request.decisions,request.artifacts,{alsoChanged:narrow.used?[narrow.designPath]:[]});
      if(review.packageDigest!==request.packageDigest)throw Error('packageDigest 不匹配');}
    catch(e){fail('review_disposition 内容或 scope 无效',e.code??e.message);}
  }
  if(['start','advance','plan_design','change'].includes(operation)&&!nonempty(request.text))stop(2,`${operation} 需要非空 request.text`);
  if(operation==='resume'){
    if(!Object.hasOwn(request,'resolution'))stop(2,'resume 缺少 PLAN.request.resolution（null 或绑定的回执）');
    if(request.resolution!==null){
      const v=request.resolution;exact(v,['callId','requestDigest','result','evidence','abandon','discard','abandonReview'],'resolution');
      const pending=state.active.calls.find(c=>c.callId===v.callId);
      // discard: re-ask the last recorded answer the host refused (its answer file is preflighted below).
      if(v.discard===true){
        if(!pending||pending.requestDigest!==v.requestDigest||!nonempty(v.evidence)||Object.hasOwn(v,'result')
          ||!Object.hasOwn(pending,'result')||state.active.calls.at(-1)!==pending||pending.kind==='prd_review')
          stop(2,'discard 只能作废最后一个已记录且被拒的应答（不含 prd_review；prd_correct 由宿主核对未写存档且原答复确被拒收），需要 callId/requestDigest/evidence');
        // Re-asking prd_correct runs the pending correct_findings, which needs both correction permissions.
        if(pending.kind==='prd_correct'&&!['--allow-spec-write','--allow-review-write'].every(p=>plan.permissions?.includes(p)))
          stop(2,'作废重问 prd_correct 需要 --allow-spec-write 与 --allow-review-write');
      }else if(v.abandonReview===true){
        if(!pending||pending.kind!=='prd_review'||pending.requestDigest!==v.requestDigest||!nonempty(v.evidence)||Object.hasOwn(v,'result')
          ||!plan.permissions?.includes('--allow-review-write')||!plan.permissions?.includes('--allow-review-abandon'))
          stop(2,'abandonReview 需要 prd_review 的 callId/requestDigest/evidence，以及 --allow-review-write 与 --allow-review-abandon');
      }else if(!pending||pending.requestDigest!==v.requestDigest||!nonempty(v.evidence)
        ||Object.hasOwn(pending,'result')||(v.abandon===true?Object.hasOwn(v,'result'):!Object.hasOwn(v,'result')))
        stop(2,'resume 缺少有效 callId/requestDigest/result/evidence 绑定');
      if(v.abandon===true&&state.active.calls.some(c=>c.kind==='prd_review'))stop(2,'prd_review 不可 abandon');
      // O03: a late original result for execution evidence cannot be relayed from a static file;
      // abandon the operation and send it again, so the evidence is produced afresh (live runner / contextChecks).
      if(v.abandon!==true&&['prd_materials','prd_self_check'].includes(pending.kind))
        stop(2,`resume 的 ${pending.kind} 是执行证据，不能从静态 resolution.result 应答；改用 resolution {callId,requestDigest,abandon:true,evidence} 放弃原操作，再重发同一操作（${pending.kind==='prd_materials'?'PLAN.liveEvidence 实时读取材料':'PLAN.contextChecks 重新执行检查'}）`);
    }
  }
  if(operation==='revise_product_decision'){
    const analysis=state.checkpoint?.analysis;
    if(prdAiDraftPolicy(state)===null||state.checkpoint?.change||!analysis)stop(2,'revise_product_decision 只用于新建模式的 AI 起草会话；已保存的规格走规格变更');
    const known=prdProductDecisionIds(analysis);
    if(!known.includes(request.id))stop(2,`没有编号为 ${request.id} 的产品决定；可改的编号：${known.join('、')||'无（分析还没完成，直接用 advance 回答）'}`);
  }
  if(operation==='replace_inputs'){
    if(request.approved!==true||!nonempty(request.reason)||!path.isAbsolute(request.successorSpecs)
      ||!/^prd-[a-zA-Z0-9-]{1,80}$/.test(request.successorSessionId)||request.successorSessionId===plan.session)
      stop(2,'replace_inputs 缺少 approved:true、reason、绝对 successorSpecs 或新的 successorSessionId');
    try{const successor=inspectCmPrdSources({...entry,specs:request.successorSpecs});
      if(successor.status!=='ready')throw Error(successor.reason);}
    catch(e){fail('successorSpecs 无效',e.code??e.message);}
  }
  const stage=state?.checkpoint?.change?.stage??state?.checkpoint?.analysis?.stage??'ready';
  const change=admission.mode==='change'||state?.checkpoint?.change!==null&&state?.checkpoint?.change!==undefined;
  const asks=[];
  if(['start','advance','plan_design'].includes(operation)){
    if(change){
      if(['ready','awaiting_user'].includes(stage))asks.push('prd_analyze');
      else if(stage==='change_check')asks.push('prd_self_check');
      else if(['change_requirements','change_design','change_tasks','change_check_failed'].includes(stage))asks.push('prd_generate');
    }else if(operation==='advance'&&stage==='analysis_ready'&&state.checkpoint.analysis.designPlanning)
      stop(2,'本批已进入先设计后任务的流程，设计稿要重新交：用 plan_design，不能用 advance 直接出整稿');
    else if(operation==='plan_design'||['analysis_ready','design_ready','awaiting_planning_user','awaiting_design_user','draft_self_check_failed','self_check_failed'].includes(stage))asks.push('prd_generate');
    else if(stage==='draft_ready')asks.push('prd_self_check');
    else if(['ready','awaiting_user'].includes(stage)){if(sources?.sourceInspection?.sources.some(s=>s.format!=='text')
      ||sources?.sourceInspection?.userCases?.format!=='text'&&sources?.sourceInspection?.userCases)
      asks.push('prd_materials');asks.push('prd_analyze');}
  }
  if(operation==='final_review')asks.push('prd_review');
  if(operation==='resume'&&request.resolution?.discard===true)
    asks.push(state.active.calls.find(c=>c.callId===request.resolution.callId).kind);
  if(operation==='correct_findings')asks.push('prd_correct');
  if(operation==='prepare_summary')asks.push('prd_summary');
  if(operation==='review_disposition'&&request.stage==='split'&&request.decisions.some(d=>d.status==='applied'))asks.push('prd_self_check');
  if(operation==='resume'&&request.resolution===null){
    const pending=state.active.calls.find(c=>!Object.hasOwn(c,'result'));
    if(pending)stop(2,`resume 尚缺原调用结果：${pending.kind} ${pending.callId} ${pending.requestDigest}；找到原回执就填 resolution.result，找不到且不含 prd_review 时用 abandon:true 放弃后重发原操作`);
  }
  let live;
  try{live=driverLiveEvidence(plan,{base,protectedRoots:[project,specs],allowedKinds:['prd_materials']});}
  catch(error){stop(2,error.message);}
  if(asks.includes('prd_materials')&&!live.has('prd_materials'))stop(2,'缺少真实执行 runner: prd_materials（PDF/HTML 读取或浏览器交互）；不能从静态答案文件应答');
  const answersRoot=plan.answers?resolve(plan.answers):null;
  if(answersRoot&&fs.existsSync(path.join(answersRoot,'materials.json')))
    stop(2,'materials.json 是执行证据；不能从静态答案文件应答 prd_materials');
  const answers=preflightAnswers([...new Set(asks.filter(k=>FILES[k]))],kind=>{
    const file=path.join(answersRoot??base,FILES[kind]);const value=readJson(file,kind);
    if(value===undefined)stop(2,`步骤 ${operation} 会反问 ${kind}，但答案文件不存在: ${file}`);
    // Same rule as the host: a stored session keeps its own contract; a new one in new mode drafts.
    const aiDraft=state?prdAiDraftPolicy(state)!==null:admission.mode==='new';
    // A discard re-asks under the pending operation: its stage/feature live in state.active.request,
    // never in the resume request (review r1 A1: a resolution-only resume stopped before launch).
    const asked=operation==='resume'&&request.resolution?.discard===true&&kind==='prd_correct'?state.active.request:request;
    validate(kind,value,{stage,change,sources,config,specs,state,request:asked,operation,admission,hostContext:plan.hostContext,aiDraft});return value;
  });
  if(asks.includes('prd_self_check')){
    let draft=state?.checkpoint?.change?.proposal??state?.checkpoint?.analysis?.draft;
    if(operation==='review_disposition'){
      const documents=request.artifacts.map(item=>({path:item.path.slice(request.feature.length+1),
        content:readCmInitSource(specs,item.path)?.toString('utf8')}));
      if(documents.some(doc=>!nonempty(doc.content)))stop(2,'review_disposition 缺少已保存的 artifact 内容');
      draft={draftDigest:digest(request.artifacts),features:[{directory:request.feature,
        name:request.feature.replace(/^\d+\./,''),documents}]};
      draft.mechanicalSelfCheck=checkPrdDraftMechanics(draft,prdTaskScopeOptions(specs,request.feature));
    }
    checkSelfCheckInputs({plan,project:admission.project,answersRoot,draft});
  }
  const changeRun=operation==='change'?prepareChange({plan,base,answersRoot,admission,config,specs,state}):null;
  return {operation,plan,base,project,specs,runtime,entry,admission,config,sources,state,request,asks,answers,answersRoot,live,changeRun};
}
function validate(kind,value,ctx){
  const progress=ctx.state?.checkpoint?.analysis;
  const history=[...progress?.messages??[],...progress?.planning??[]];
  // A design accepted (or about to be, at design_ready) cannot record a new answer.
  const designAccepted=kind==='prd_generate'&&(ctx.stage==='design_ready'||progress?.acceptedDesign!=null);
  const aiDraftQuestion=(label)=>{try{inspectPrdAiDraftNewQuestion(value,history,{designAccepted});}
    catch(e){fail(`${label} 不是合规的产品取舍问题（每题标产品类别，题面出现的轮次编号要有标签，题号不复用，设计通过后不再提问）`,e.code??e.message);}};
  if(kind==='prd_analyze'){
    if(value.status==='question'&&ctx.aiDraft&&!ctx.change)aiDraftQuestion('analyze.json');
    else if(value.status==='question'){exact(value,['status','question'],'analyze.json');check(nonempty(value.question),'analyze.json.question');}
    else if(value.status==='blocked'){exact(value,['status','reason'],'analyze.json');check(nonempty(value.reason),'analyze.json.reason');}
    else if(value.status==='analyzed'){
      exact(value,ctx.change?['status','summary','openQuestions']:['status','summary','sourcePaths','openQuestions',...(ctx.aiDraft?['productDecisions']:[])],'analyze.json');
      if(ctx.aiDraft&&!ctx.change)try{inspectPrdAiDraftAnalysis(value,{asked:prdAiDraftAskedIds(ctx.state?.checkpoint?.analysis?.messages??[])});}
      catch(e){fail('analyze.json.productDecisions 无效（AI 起草会话：openQuestions 须为空，已问的题都要有对应决定）',e.code??e.message);}
      check(nonempty(value.summary)&&Array.isArray(value.openQuestions)&&value.openQuestions.every(nonempty),'analyze.json');
      if(!ctx.change){const paths=[...ctx.sources.sourceInspection.sources.map(s=>s.path),
        ...(ctx.sources.sourceInspection.userCases?[ctx.sources.sourceInspection.userCases.path]:[])].sort();
        check(Array.isArray(value.sourcePaths)&&JSON.stringify([...value.sourcePaths].sort())===JSON.stringify(paths),'analyze.json.sourcePaths');}
    }else check(false,'analyze.json.status');
  }else if(kind==='prd_generate'){
    if(value.status==='question'&&ctx.aiDraft&&!ctx.change)aiDraftQuestion('generate.json');
    else if(value.status==='question'){exact(value,['status','question'],'generate.json');check(nonempty(value.question),'generate.json.question');}
    else if(value.status==='blocked'){exact(value,['status','reason'],'generate.json');check(nonempty(value.reason),'generate.json.reason');}
    else if(ctx.change){
      exact(value,['status','summary','features','removed'],'generate.json');
      if(ctx.stage==='change_tasks'||ctx.stage==='change_check_failed'){
        // Same rule the host applies: a resumed operation keeps the rule it began
        // under (none recorded = rule 1); a new operation uses the one its session bound.
        const rules=ctx.operation==='resume'?ctx.state.active?.selfCheckRules??1:prdSessionVersions(ctx.state,ctx.specs).selfCheckRules;
        try{inspectPrdChangeProposal(inspectPrdChangeSnapshot(ctx.specs),value,ctx.state.checkpoint.change.selected,ctx.config,{rules,parts:ctx.state.checkpoint.change.parts??null});}
        catch(e){fail('generate.json 不符合变更草稿或 scope',changeProblem(e));}
      }else{
        check(value.status==='documents'&&nonempty(value.summary)&&Array.isArray(value.features)&&Array.isArray(value.removed),'generate.json');
        const selected=ctx.state.checkpoint.change.selected;
        for(const f of value.features){check(selected.includes(f.directory)||!fs.existsSync(path.join(ctx.specs,f.directory)),'generate.json 越过 scope');
          check(Array.isArray(f.documents)&&f.documents.every(d=>['requirements.md','design.md'].includes(d.path)&&nonempty(d.content)),'generate.json.documents');}
        // 与宿主同一检查：改过的已有需求/设计文档须追加版本表行，发送前就拦下（dogfood 2026-12-01）。
        try{const own=ctx.stage==='change_requirements'?'requirements.md':'design.md';
          inspectPrdChangeVersionHistory(inspectPrdChangeSnapshot(ctx.specs),value.features.map(f=>({directory:f.directory,documents:f.documents.filter(d=>d.path===own)})));}
        catch(e){fail('generate.json 改过的文档缺少新版本行（保留原 `| … v1 … |` 行并追加一行 v{n}）',e.code??e.message);}
      }
    }else{
      exact(value,['status','summary','features','selfCheckRevisionReason'],'generate.json');
      const nextIndex=Number(ctx.state?.checkpoint?.analysis?.acceptedDesign?.features?.[0]?.directory?.split('.')[0]
        ??ctx.state?.checkpoint?.analysis?.draft?.features?.[0]?.directory?.split('.')[0]
        ??nextPrdFeatureIndex(prdFeatureInventory(ctx.specs)));
      let inspected;
      try{if(value.status==='design')inspected=inspectPrdDesignDraft(value,{nextIndex});
        // Same order as the host; requirements/design left out are restored from the accepted design.
        else inspected=inspectPrdDraftReply(value,acceptedPrdDesignForPlanning(ctx.specs,ctx.state?.checkpoint?.analysis),
          {nextIndex,generateCases:ctx.config.policies.generate_cases,userCasesProvided:ctx.sources.sourceInspection.userCases!==null});}
      catch(e){fail('generate.json 不符合草稿 schema',e.code??e.message);}
      const accepted=value.status==='design'?null:acceptedPrdDesignForPlanning(ctx.specs,ctx.state?.checkpoint?.analysis);
      const rewritten=accepted!=null&&accepted.features.some(feature=>feature.documents.some(doc=>
        inspected.features.find(item=>item.directory===feature.directory)?.documents.find(item=>item.path===doc.path)?.content!==doc.content));
      if(ctx.aiDraft&&(accepted==null||rewritten))try{inspectPrdAiDraftSpecs(inspected.features,progress?.result?.productDecisions??[],{asked:prdAiDraftAskedIds(history)});}
      catch(e){fail('generate.json 缺少 AI 起草的决定或技术依据（requirements.md「范围与覆盖核对」逐条写决定，design.md「## 技术决策」至少一行）',e.code??e.message);}
    }
  }else if(kind==='prd_review'){
    exact(value,['reviewer','contextId','independent','at','result','degradedReason'],'review.json');
    check(PRD_REVIEWER_SOURCES.includes(value.reviewer)&&nonempty(value.contextId)
      &&typeof value.independent==='boolean'&&Number.isFinite(Date.parse(value.at))&&object(value.result),'review.json');
    check(ctx.request.mode==='self-degraded'?value.reviewer==='self-degraded'&&value.independent===false
      &&value.contextId===ctx.hostContext&&nonempty(value.degradedReason):
      value.reviewer!=='self-degraded'&&value.independent===true&&value.contextId!==ctx.hostContext,'review.json.mode');
    exact(value.result,['verdict','packageDigest','examinedPaths','findings','summary'],'review.json.result');
    check(['approved','changes_requested','blocked'].includes(value.result.verdict)&&hash(value.result.packageDigest)
      &&Array.isArray(value.result.examinedPaths)&&Array.isArray(value.result.findings)&&nonempty(value.result.summary),'review.json.result');
    let prepared;
    try{const draft=ctx.request.stage==='design'?ctx.state?.checkpoint?.analysis?.designDraft:ctx.state?.checkpoint?.analysis?.draft;
      prepared=preparePrdReview({specs:ctx.specs,draft,stage:ctx.request.stage,feature:ctx.request.feature});}
    catch(e){fail('review.json 与当前原审查包不匹配',e.code??e.message);}
    try{inspectPrdReviewResponse({reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:ctx.hostContext,response:value});}
    catch(e){
      // Same validator as the host, run before the host starts: nothing is claimed or recorded yet,
      // so a format slip costs no review attempt. Say which field, what is expected and what was sent.
      const reason=diagnosticReason(e);
      fail('review.json 与当前原审查包不匹配',reason!==null&&typeof reason==='object'
        ?`${e.code??e.message} ${JSON.stringify(reason)}（宿主尚未启动，这次审查没有被占用；按 field/expected 改好 review.json 后重跑同一命令）`:e.code??e.message);
    }
  }else if(kind==='prd_correct'){
    exact(value,['decisions','documents'],'correct.json');
    check(Array.isArray(value.decisions)&&Array.isArray(value.documents),'correct.json');
    const review=narrowCorrectionReview({specs:ctx.specs,stage:ctx.request.stage,feature:ctx.request.feature})
      ??inspectPrdFindings({specs:ctx.specs,stage:ctx.request.stage,feature:ctx.request.feature});
    check(value.documents.length===review.reviewedArtifacts.length,'correct.json 文档清单不完整');
    for(const doc of value.documents){exact(doc,['path','content'],'correct.json.documents');
      check(review.reviewedArtifacts.some(item=>item.path===doc.path)&&nonempty(doc.content),
      `correct.json 越过 scope: ${doc.path}`);}
    const artifacts=value.documents.map(doc=>({path:doc.path,sha256:createHash('sha256').update(doc.content).digest('hex')}));
    try{inspectPrdDispositionPlan(review,value.decisions,artifacts);}
    catch(e){fail('correct.json 决定或修改范围无效',e.code??e.message);}
    // dogfood 2026-12-01 问题 7: the host's own pre-write inspection (prdTaskScopeOptions + mechanics),
    // run read-only before launch. Only rule codes and file names are reported, never content.
    let preview;try{preview=previewPrdCorrectionProposal({specs:ctx.specs,stage:ctx.request.stage,feature:ctx.request.feature,proposal:value});}
    catch(e){fail('correct.json 预检无法读取原审查',e.code??e.message);}
    if(preview.status!=='passed')stop(2,`correct.json 过不了宿主的修正检查（${preview.reason}）`
      +(preview.failedChecks?.length?`：${preview.failedChecks.map(item=>`${item.field??item.feature} ${item.code}`
        +(item.problems?.length?`\n    ${item.problems.join('\n    ')}`:'')).join('；')}`:''));
    // AI-draft: a correction keeps the decision lines and the technical-decision table. The host
    // discards a recorded prd_correct answer only after a pre-write refusal, so the driver refuses it before launch.
    // The whole current batch: decisions may be recorded in another feature; this
    // feature's corrected documents replace its saved ones.
    // Saved bytes only (a missing file is empty, never the session snapshot); the saved
    // batch is checked first so a gap elsewhere is not blamed on correct.json.
    if(ctx.aiDraft&&!ctx.change){
      const feature=ctx.request.feature,current=(progress?.draft??progress?.designDraft)?.features??[];
      const corrected=Object.fromEntries(value.documents.map(doc=>[doc.path,doc.content]));
      // One disk snapshot for both checks; a correction that repairs a saved gap passes.
      const saved=Object.fromEntries(current.flatMap(item=>['requirements.md','design.md'].map(name=>{
        const file=`${item.directory}/${name}`;return [file,readCmInitSource(ctx.specs,file)?.toString('utf8')??''];})));
      const batch=withCorrection=>current.map(item=>({directory:item.directory,documents:['requirements.md','design.md'].map(name=>{
        const file=`${item.directory}/${name}`;return {path:name,content:(withCorrection?corrected[file]:undefined)??saved[file]};})}));
      if(current.some(item=>item.directory===feature)){
        // Attributed gap by gap against the same saved snapshot.
        const {introduced,unrepaired}=prdAiDraftCorrectionGaps(batch(false),batch(true),progress?.result?.productDecisions??[],
          {asked:prdAiDraftAskedIds(history)});
        const list=items=>`${items.map(gap=>gap.key).join('、')}: ${[...new Set(items.map(gap=>gap.code))].join(', ')}`;
        // Both kinds in one report, so a second run is never needed to see the rest.
        const problems=[...(introduced.length?[`correct.json 删掉了 AI 起草的决定行或技术决策表: ${list(introduced)}`]:[]),
          ...(unrepaired.length?[`已保存的同批规格缺少 AI 起草的决定行或技术决策表，这份修正没有补上（先核对磁盘上的规格）: ${list(unrepaired)}`]:[])];
        if(problems.length)stop(2,problems.join('；'));
      }
    }
  }else if(kind==='prd_summary'){
    exact(value,['deliveryForm','estimatedTime','openQuestions','risks','contextScope','platformReadiness','uiBaseline','designRisk',
      ...(ctx.aiDraft?['productDecisions','aiDraftSummary']:[])],'summary.json');
    for(const k of ['deliveryForm','estimatedTime','openQuestions','risks','contextScope','platformReadiness','uiBaseline'])check(nonempty(value[k]),`summary.json.${k}`);
    check(Array.isArray(value.designRisk),'summary.json.designRisk');
    for(const r of value.designRisk){exact(r,['feature','signals','evidence'],'summary.json.designRisk');
      exact(r.signals,prdDesignRiskSignals,'summary.json.signals');
      check(prdDesignRiskSignals.every(s=>typeof r.signals[s]==='boolean')&&Array.isArray(r.evidence)&&r.evidence.length>0&&r.evidence.every(nonempty),'summary.json.signals');}
    try{const currentFeatures=ctx.state?.checkpoint?.analysis?.draft?.features.map(f=>f.directory);
      const evidence=inspectPrdSummaryEvidence(ctx.specs,{currentFeatures});
      const names=evidence.features.filter(f=>!f.historical).map(f=>f.directory).sort();
      check(JSON.stringify(value.designRisk.map(r=>r.feature).sort())===JSON.stringify(names),'summary.json.designRisk 范围');
      if(ctx.aiDraft)inspectPrdAiDraftSummary(value,{analysisDecisions:progress?.result?.productDecisions??[],
        asked:prdAiDraftAskedIds([...progress?.messages??[],...progress?.planning??[]]),
        documents:evidence.documents.filter(d=>names.includes(d.directory))});}
    catch(e){fail('summary.json 或摘要输入无效',e.code??e.message);}
  }
}
let loaded;
export async function runPrdContextChecks(cwd,commands){
  const results=[];
  for(const command of commands){
    const run=createHostCheck({cwd,commands:[command],onOutput:({stream,chunk})=>{
      process.stderr.write(`[drive check ${command.id} ${stream}] ${chunk}`);
    }});
    const [item]=await run({identity:{repositoryId:'prd',runId:'prd-check',taskId:'prd-check',attempt:1}},
      {signal:new AbortController().signal});
    results.push(item);if(item.outcome!=='passed')break;
  }
  return results;
}
async function answerFor(row,answers,paths,control){
  if(loaded.live.has(row.kind))return loaded.live.answer(row,control);
  const v=answers[row.kind];
  if(row.kind==='prd_materials')return null;
  if(row.kind==='prd_self_check'){
    const results=await runPrdContextChecks(loaded.admission.project,loaded.plan.contextChecks);
    const draft=row.payload.draft;const evidence=results.map(r=>`${r.id}: ${r.evidence}`);
    return {draftDigest:draft.draftDigest,features:draft.features.map(f=>({directory:f.directory,
      checks:draft.mechanicalSelfCheck.pending.map(id=>({id,status:results.every(r=>r.outcome==='passed')?
        loaded.plan.contextJudgements[f.directory][id]:'failed',evidence}))}))};
  }
  if(row.kind==='prd_review'){
    const {packageDigest,...reviewPackage}=row.payload.package;
    inspectPrdReviewResponse({reviewPackage,packageDigest,authorContextId:row.payload.authorContextId,response:v});
    return v;
  }
  if(row.kind==='prd_summary')return {...v,evidenceDigest:row.payload.evidenceDigest};
  return v??null;
}
// The PLAN of one step: never a write permission, this command stops before confirmation.
export function changeStepPlan({plan,project,specs,runtime,cases,session,answers,text}){
  return {project,specs,runtime,change:plan.change,...(cases?{cases}:{}),...(session?{session}:{}),answers,
    permissions:(plan.permissions??[]).filter(item=>item==='--execution-optimizations'),
    contextChecks:plan.contextChecks,contextJudgements:plan.contextJudgements,...(text===undefined?{}:{request:{text}})};
}
// One child driver per host step: same preflight, same host, same session record as typing each step.
async function runChange({plan,project,specs,runtime,base,answersRoot,entry,changeRun,request}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-change-')),planFile=path.join(dir,'plan.json'),reply=path.join(dir,PRD_CHANGE_RESULT_FILE);
  process.on('exit',()=>fs.rmSync(dir,{recursive:true,force:true}));
  let child=null;
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>{child?.kill(signal);process.exitCode=1;stopped=true;});
  let stopped=false,session=plan.session,stage=changeRun.stage;
  const put=(name,value)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(value),{mode:0o600});
  const step=async operation=>{
    if(['ready',null].includes(stage))put('analyze.json',changeRun.replies.prd_analyze);
    const generated=changeRun.replies[stage==='change_check_failed'?'change_tasks':stage];if(generated)put('generate.json',generated);
    put('plan.json',changeStepPlan({plan,project,specs,runtime,cases:entry.cases,session,answers:dir,...(operation==='status'?{}:{text:request.text})}));
    fs.rmSync(reply,{force:true});stderr(`change：${stage??'新会话'} → ${operation}`);
    child=spawn(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url),'--plan',planFile,operation],{stdio:['ignore','pipe','inherit']});
    let out='';child.stdout.setEncoding('utf8').on('data',chunk=>{out+=chunk;});
    const code=await new Promise(done=>{child.once('error',()=>done(1));child.once('close',value=>done(value??1));});child=null;
    let row=null;try{row=fs.existsSync(reply)?JSON.parse(fs.readFileSync(reply,'utf8')):JSON.parse(out);}catch{}
    session=row?.result?.runId??session;
    return {code,row,stage:row?.result?.stage??null};
  };
  let last;
  do{last=await step(stage===null?'start':stage==='change_confirmation'?'status':'advance');stage=last.stage;}
  while(!stopped&&last.code===0&&['change_requirements','change_design','change_tasks','change_check'].includes(stage));
  if(last.row){let shown=last.row;
    try{shown=presentPrdChange(last.row,answersRoot??base);}catch{stderr('短摘要生成失败，下面是宿主的完整回包；业务结果不受影响');}
    process.stdout.write(JSON.stringify(shown,null,2)+'\n');}
  const at=session?`PLAN.session = ${session}`:'没有拿到会话编号，重跑会新开会话';
  const stale=last.row?.result?.acceptancePreview?.status==='stale',spent=last.row?.result?.round>=2;
  if(!stopped&&last.code===0&&stage==='change_confirmation'&&!stale){
    stderr(`change 已停在确认，规格还没有改；${at}。给用户看 changedFiles 与 proposal，得到明确答复后再发 decision、save_draft`);return;}
  process.exitCode=last.code||2;
  stderr(stale?`规格或用例文件在这份提案起草后被改过，提案已失效；${at}。先 cancel，去掉 session 重跑 change`
    :stage==='change_check_failed'&&spent?`change 两次任务稿都没过自检（见 selfCheck.failed）；${at}。本会话不能再交，cancel 后去掉 session 重跑`
    :stage==='change_check_failed'?`change 没过自检（见 selfCheck.failed）；${at}。只改任务或用例就改 change.json 后同一会话重跑（共两次任务稿）；要改需求或设计就 cancel 后去掉 session 重跑`
    :`change 没走到确认，规格没有改；${at}。看上面的原因，修好后填这个 session 重跑会从停下的阶段继续`);
}
function main(){
  loaded=load();if(loaded.operation==='change')return runChange(loaded);
  const {operation,plan,project,specs,runtime,request,answers}=loaded;
  const args=['serve','--skill-dir',SKILL,'--project',project,'--specs',specs,'--runtime',runtime,'--allow-log-write',
    ...(plan.cases?['--cases',path.resolve(loaded.base,plan.cases)]:[]),...(plan.change?['--change',plan.change]:[]),
    ...(plan.session?['--session',plan.session]:[]),...(plan.predecessor?['--predecessor',path.resolve(loaded.base,plan.predecessor)]:[]),
    ...(plan.hostContext?['--host-context',plan.hostContext]:[]),...(plan.permissions??[])];
  // Send only this operation's own fields: PLAN.request may still hold an earlier step's text (cancel used to fail on it).
  driveHost({host:HOST,args,cwd:project,operation,request:prdRequestForOperation(operation,request),answers,paths:{answers:loaded.answersRoot},answerFor,
    present:row=>presentPrdChange(row,loaded.answersRoot??loaded.base)});
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))main();
