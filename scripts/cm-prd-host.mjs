#!/usr/bin/env node
// Current conversation transport; original platform adapter owns log locking.
import fs from 'node:fs';
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';
import {readPrdInputsReplacement,replacePrdInputs,bindPrdPredecessor,readPrdPredecessor} from '../runtime/js/cm-prd/inputs-replaced.mjs';
import path from 'node:path';
import {readCmInitSource} from '../runtime/js/cm-init/draft-inspection.mjs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {inspectCmPrdAdmission} from './cm-prd-entry.mjs';
import {createCmPrdAnalysis} from '../runtime/js/cm-prd/analysis.mjs';
import {runPrdHostReview,validatePrdReviewMode} from '../runtime/js/cm-prd/review-host.mjs';
import {inspectPrdFindings} from '../runtime/js/cm-prd/review-findings.mjs';
import {createPrdDispositionOwner} from '../runtime/js/cm-prd/review-disposition.mjs';
import {savePrdDraft,savePrdDesign,savePrdPromotedDraft} from '../runtime/js/cm-prd/draft-save.mjs';
import {createPrdCorrectionOwner,assertPrdCorrectionRefused,inspectPrdCorrectionRecovery,resumePrdCorrection,prdNarrowChainStarted,inspectPrdNarrowReview,recordPrdNarrowReviewHost,recordPrdNarrowUserDecisionHost} from '../runtime/js/cm-prd/review-correction.mjs';
import {createPrdSummaryOwner,publishPrdAwaitingReview} from '../runtime/js/cm-prd/summary.mjs';
import {PRD_AI_DRAFT_POLICY,PRD_AI_DRAFT_REFUSALS,PRD_AI_DRAFT_CORRECT_INSTRUCTIONS,prdAiDraftAskedIds} from '../runtime/js/cm-prd/ai-draft.mjs';
import {currentAcceptancePreview} from '../runtime/js/cm-prd/acceptance-preview.mjs';
import {createHostToolBridge} from '../runtime/js/cm-ai/host-tool-bridge.mjs';
import {serveCmAiHost} from '../runtime/js/cm-ai/host-session.mjs';
import {tagDiagnosticReason} from '../runtime/js/cm-ai/diagnostic-reason.mjs';
import {need,shape,json,id,digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {openPrdSession,assertPrdSessionExecutor,MAX_ANSWER_DISCARDS} from '../runtime/js/cm-prd/session.mjs';
import {EXECUTOR_REASON_CODES} from '../runtime/js/executor-version.mjs';
import {createPrdChange,assertPrdReviewsSettled} from '../runtime/js/cm-prd/change.mjs';
import {publishPrdReview,inspectPrdReviewResponse} from '../runtime/js/cm-prd/review-publication.mjs';
import {abandonPrdReviewAttempt} from './cm-prd-review-gate.mjs';

// dogfood 2026-12-01（问题 5、19）：请求字段对不上时，错误输出写明多余和缺少的字段名，不只报 invalid_input。
// 只报本宿主请求里已知的字段名；其他键可能是误放的敏感文本，只报个数（审查 r1）。不回显字段值，返回结果不变。
const KNOWN_REQUEST_FIELDS=new Set(['requestId','operation','text','stage','feature','packageDigest','round','designSha256',
  'reviewer','sessionId','independent','at','verdict','summary','findings','degradedReason','decisions','artifacts',
  'summaryDigest','draftDigest','risks','reason','proposalDigest','approved','allowUserCaseChanges','mode','binding',
  'successorSpecs','successorSessionId','resolution','decision','userWords','acceptedFindingIds']);
const fieldList=keys=>{const known=keys.filter(key=>KNOWN_REQUEST_FIELDS.has(key)),unknown=keys.length-known.length;
  return [...known,...(unknown?[`另有 ${unknown} 个非本宿主字段`]:[])].join(', ');};
function requestShape(request,names){
  try{shape(request,names);}
  catch(error){
    try{
      if(request!==null&&typeof request==='object'&&!Array.isArray(request)){
        const keys=Object.keys(request),extra=keys.filter(key=>!names.includes(key)),missing=names.filter(key=>!Object.hasOwn(request,key));
        const parts=[...(extra.length?[`多余字段：${fieldList(extra)}`]:[]),...(missing.length?[`缺少字段：${fieldList(missing)}`]:[])];
        const operation=typeof request.operation==='string'&&/^[a-z_]{1,40}$/.test(request.operation)?request.operation:'该';
        if(parts.length)tagDiagnosticReason(error,`${operation} 请求${parts.join('；')}`);
      }
    }catch{/* the diagnostic never replaces the original refusal */}
    throw error;
  }
}

const sessionFailureCodes=new Set(['prd_operation_recovery_required','prd_host_result_unknown','prd_nothing_to_resume',
  'prd_recovery_binding','prd_recovery_evidence_required','prd_replay_inputs_changed','cancelled','prd_turn_not_ready',
  'prd_review_recovery_required','prd_batch_inputs_replaced','prd_inputs_changed','prd_replacement_authorization_required',
  'prd_inputs_not_changed','prd_successor_not_fresh','prd_replacement_conflict','prd_replacement_not_ready',
  'execution_policy_required','execution_policy_legacy_run','prd_response_already_canonical',
  'prd_predecessor_binding','prd_successor_inputs_changed',
  'prd_answer_discard_limit','prd_correction_recovery_required','prd_review_abandon_not_enabled','prd_review_result_publishable',
  'prd_review_abandon_unavailable','prd_review_abandon_limit','prd_review_abandon_reason_required','prd_review_abandon_binding',
  'prd_correction_recovery_conflict','prd_correction_not_enabled']);

export async function main(argv=process.argv.slice(2),{input=process.stdin,output=process.stdout,error=process.stderr}={}){
  let bridge,analysis,session,change=null,started=false,closed=false,record;
  try{
    if(argv.length===1&&argv[0]==='--help'){
      output.write('replace_inputs {requestId,operation,approved:true,reason,successorSpecs,successorSessionId} ends a changed-input batch with immutable history; read_batch/status remain available. Start the bound fresh specs root with --session SUCCESSOR_ID --predecessor ABSOLUTE_RECEIPT_PATH. No approvals transfer.\n');
      output.write('New and --change SELECTOR share this host. --session prd-ID resumes a durable local conversation; obtain runId from status. resume {requestId,operation,resolution:null|{callId,requestDigest,result,evidence}} consumes only the original host result, never re-dispatches an unknown call. decision {requestId,operation,proposalDigest,approved,allowUserCaseChanges} confirms an exact change proposal; save_draft archives and writes awaiting_review. prepare_revision {requestId,operation,reason} revises the saved current batch with original review history retained; no review counters reset.\n');
      output.write('resume also accepts resolution:{callId,requestDigest,abandon:true,evidence} with result absent: discard the entire pending operation and restore its before checkpoint, only if no call is prd_review. Explicit cancel is terminal: checkpoint cancelled and active cleared; resume cannot continue it. Session failures return {status:blocked,reason,recovery,completionAuthorized:false} (2026-09-17 dogfood: cancelled checkpoint retained active and hid recovery errors).\n');
      output.write('resume resolution:{callId,requestDigest,discard:true,evidence} discards the last RECORDED answer the host then refused (not prd_review; prd_correct only in a session created with correctionDiscard, while no correction archive exists and the recorded proposal still fails the same inspection), keeps an append-only discardedAnswers record and asks that call again under the same pending operation; at most 2 per call kind in a session. resolution:{callId,requestDigest,abandonReview:true,evidence} needs --allow-review-write and --allow-review-abandon: only for a pending final_review whose prd_review result was lost or fails publication, it releases the gate claim into prd-<feature>-<stage>-dispatch-abandoned-N.json (at most 2 per feature and stage), records abandonedReviews and restores the before checkpoint; then send final_review again for a fresh independent review. A recorded result that would publish is never abandoned.\n');
      output.write('promote_design {requestId,operation,draftDigest,reason} moves an unreviewed full draft to design while preserving draft and self-check rounds. Saved drafts require complete exact original bytes with private permissions; partial/conflicting saves, prior review and exhausted rounds are rejected. Saved task revisions archive both versions before replacement; no approval is implied.\n');
      output.write('select_design_reviews {requestId,operation,draftDigest,risks:[{feature,signals,evidence}]} at design_ready freezes host-reported Step 9.5 risks for every feature. Only high-risk features may request design review; low-risk exact saved designs continue without it. Not approval; existing attempts cannot be downgraded.\n');
      output.write('plan_design {requestId,operation,text} generates requirements/design only. design_ready permits save_design with --allow-spec-write and original design review. After original design disposition, advance generates tasks from the exact current design, then original self-check/save_draft. No approval is implied.\n');
      output.write('Optional --allow-spec-write enables save_draft and publish_summary. prepare_summary is read-only; publish_summary {requestId,operation,summaryDigest} requires the exact current prepared summary and writes awaiting_review only, then stops execution. --allow-disposition-write enables original disposition receipts. correct_findings requires both spec and review writes. None grants provider access or specification approval.\n');
      output.write('Optional --allow-review-write --host-context ACTUAL_AUTHOR_ID enables final_review {requestId,operation,stage,feature,mode:independent|self-degraded}. This permits original claim/r1 writes only; the trusted host must have actual review-channel authority. No provider authorization is implied. Interrupted attempts remain unknown and are not retried.\n');
      output.write('cm-prd-host.mjs serve --skill-dir PATH --project PATH --specs PATH --runtime codex|claude --allow-log-write [--cases PATH] [--change SELECTOR] [--session prd-ID]\nJSONL start/advance {requestId,operation,text}; status/cancel/resume. Conversations and pending requests persist privately under specs/.reviews/prd-sessions, never in global log bodies. No provider calls, approval or development.\n');return 0;
    }
    need(argv[0]==='serve'&&argv.filter(x=>x==='--allow-log-write').length===1,'invalid_arguments');
    const reviewEnabled=argv.includes('--allow-review-write');
    const dispositionEnabled=argv.includes('--allow-disposition-write');
    const specWriteEnabled=argv.includes('--allow-spec-write');
    const reviewAbandonEnabled=argv.includes('--allow-review-abandon');
    need(argv.filter(x=>x==='--allow-review-abandon').length<=1&&(!reviewAbandonEnabled||reviewEnabled),'invalid_arguments');
    need(argv.filter(x=>x==='--allow-spec-write').length<=1,'invalid_arguments');
    need(argv.filter(x=>x==='--allow-disposition-write').length<=1,'invalid_arguments');
    need(argv.filter(x=>x==='--allow-review-write').length<=1,'invalid_arguments');
    need(argv.filter(x=>x==='--execution-optimizations').length<=1,'invalid_arguments');
    const args=argv.slice(1).filter(x=>!['--execution-optimizations','--allow-log-write','--allow-review-write','--allow-disposition-write','--allow-spec-write','--allow-review-abandon'].includes(x)),options={};
    for(let i=0;i<args.length;i+=2){
      need(['--skill-dir','--project','--specs','--runtime','--cases','--host-context','--change','--session','--predecessor'].includes(args[i])
        &&!Object.hasOwn(options,args[i])&&typeof args[i+1]==='string','invalid_arguments');
      options[args[i]]=args[i+1];
    }
    const runtime=options['--runtime'];need(['codex','claude'].includes(runtime),'invalid_runtime');
    const authorContextId=options['--host-context']??null;
    if(authorContextId!==null)id(authorContextId);if(reviewEnabled)need(authorContextId!==null,'prd_review_host_context_required');
    const entry={skillDir:options['--skill-dir'],project:options['--project'],specs:options['--specs'],
      ...(options['--change']?{change:options['--change']} : {}),
      ...(options['--cases']?{cases:options['--cases']}:{})};
    const admission=inspectCmPrdAdmission(entry);
    const runId=options['--session']??`prd-${randomUUID()}`;let routeTurn=0;
    let ended=readPrdInputsReplacement(admission.specs,runId);
    need(ended||admission.status==='ready'||options['--session']&&admission.mode==='change'&&admission.reason==='feature_missing','prd_admission_blocked');
    need(fileURLToPath(import.meta.url)===path.join(admission.workflowRoot,'scripts/cm-prd-host.mjs'),'entry_path_invalid');
    // Before the predecessor link or any session directory is written.
    assertPrdSessionExecutor({specs:admission.specs,sessionId:runId});
    const predecessor=bindPrdPredecessor({entry,runtime,sessionId:runId,predecessor:options['--predecessor']});
    session=openPrdSession({specs:admission.specs,sessionId:runId,identity:{entry,runtime,...(predecessor?{predecessor}:{})},executionPolicy:argv.includes('--execution-optimizations')?EXECUTION_POLICY_V1:null,
      // Only a session created now in new mode drafts technical details itself; a stored session keeps its own.
      specDrafting:admission.mode==='new'?PRD_AI_DRAFT_POLICY:null});
    if(!ended&&admission.status!=='ready')need(session.state.checkpoint?.change?.stage==='awaiting_review'
      ||session.state.active?.request.operation==='save_draft','prd_admission_blocked');
    record=({event,phase='analysis',data={},at=null})=>{
      if(event==='decision')data={...data,analysis_turn:++routeTurn};
      const result=spawnSync('python3',[path.join(admission.workflowRoot,'scripts/cm-log-event.py'),
        '--workflow','cm-prd','--event',event,'--phase',phase,'--runtime',runtime,
        '--project-root',admission.project,'--specs-dir',admission.specs,'--run-id',runId,
        '--detail','Current conversation PRD workflow','--data-json',JSON.stringify(data),...(at?['--at',at]:[])],
      {env:process.env,encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
      need(!result.error&&result.status===0&&result.signal===null,'prd_log_failed');
      const receipt=JSON.parse(result.stdout);
      need(receipt.run_id===runId&&receipt.project_log===path.join(admission.specs,'运行日志.jsonl'),'prd_log_failed');
    };
    bridge=createHostToolBridge({responseLimit:1024*1024});
    let replaying=false,replayCallIndex=0;
    const call=(kind,payload,signal)=>{
      const original=replaying?session.state.active?.calls[replayCallIndex++]:null;
      if(original?.kind==='prd_generate'&&kind==='prd_generate'){
        need(original.requestDigest===digest({kind:original.kind,payload:original.payload}),'prd_recovery_binding');
        // Only the registered instructions survive a prompt update. All other
        // reconstructed fields still pass session.call's strict digest check.
        payload={...payload,instructions:original.payload.instructions};
      }
      return session.call(kind,payload,signal,(body,sig)=>bridge.call(kind,body,sig));
    };
    const restoreAnalysis=restored=>admission.mode==='new'?createCmPrdAnalysis({input:entry,runtime,record,restored,allowInputDrift:true,
      checkContext:(payload,signal)=>call('prd_self_check',payload,signal),
      generate:(payload,signal)=>call('prd_generate',payload,signal),
      processMaterials:(payload,signal)=>call('prd_materials',payload,signal),
      analyze:(payload,signal)=>call('prd_analyze',payload,signal),selfCheckRules:()=>session.selfCheckRules(),
      aiDraft:()=>session.aiDraftPolicy()}):null;
    const restoreChange=(restored=null,selected,reason)=>createPrdChange({admission,runtime,call,restored,
      selfCheckRules:()=>session.selfCheckRules(),...(selected?{selected,reason}:{})});
    let reviewState=null;const reviewController=new AbortController();
    let summaryState=null,publishedSummary=false;
    const summarize=createPrdSummaryOwner({summarize:(payload,signal)=>call('prd_summary',{
      ...payload,project:admission.project,analysis:analysis.status(),
      reference:path.join(admission.workflowRoot,'skills/cm-prd/SKILL.md')},signal)});
    const makeCorrect=()=>createPrdCorrectionOwner({correct:(payload,signal)=>call('prd_correct',{
      ...payload,...(session.aiDraftPolicy()?{instructions:payload.instructions+PRD_AI_DRAFT_CORRECT_INSTRUCTIONS}:{}),
      project:admission.project,specs:admission.specs,
      reference:path.join(admission.workflowRoot,'skills/cm-prd/SKILL.md')},signal)});
    let correct=makeCorrect();
    const dispose=createPrdDispositionOwner({validateCurrent:input=>{if(input.stage==='split')analysis.validateCurrent(input);},canRecoverRecorded:()=>replaying&&session.state.active.calls.some(call=>call.kind==='prd_self_check'&&Object.hasOwn(call,'result')),
      checkContext:(payload,signal)=>call('prd_self_check',{
      ...payload,project:admission.project,specs:admission.specs,
      reference:path.join(admission.workflowRoot,'skills/cm-prd/references/spec-self-check.md')},signal)});
    const restore=value=>{
      correct=makeCorrect();
      analysis=restoreAnalysis(value?.analysis??null);
      change=value?.change?restoreChange(value.change):admission.mode==='change'?restoreChange():null;
      started=value?.started??false;routeTurn=value?.routeTurn??0;reviewState=value?.reviewState??null;
      summaryState=value?.summaryState??null;publishedSummary=value?.publishedSummary??false;
    };
    const contextStartedAt=new Date().toISOString();
    const stored=session.state,cancelled=stored.checkpoint?.analysis?.stage==='cancelled'||stored.checkpoint?.change?.stage==='cancelled';
    if(!ended)restore(cancelled?stored.checkpoint:stored.active?.before??stored.checkpoint);
    const contextCompletedAt=new Date().toISOString();let contextLogged=false;
    const checkpoint=()=>({analysis:analysis?.checkpoint()??null,change:change?.checkpoint()??null,started,routeTurn,reviewState,summaryState,publishedSummary});
    // Repair older cancelled checkpoints without replaying their retained call.
    if(cancelled&&!ended){reviewController.abort();session.commit(checkpoint());}
    const status=()=>ended?{stage:'inputs_replaced',runId,replacement:ended,completionAuthorized:false}:({...change?.status()??analysis.status(),...(predecessor?{predecessor}:{}),runId,logWriteEnabled:true,reviewState,summaryState,publishedSummary,
      ...(summaryState?.acceptancePreview?{acceptancePreview:currentAcceptancePreview({specs:admission.specs,preview:summaryState.acceptancePreview})}:{}),
      recovery:session.state.active?{request:session.state.active.request,calls:session.state.active.calls.map(({callId,requestDigest,kind,result})=>
        ({callId,requestDigest,kind,status:result===undefined?'unknown':'recorded'}))}:null});
    const handle=async raw=>{
      const request=json(raw);
      need(['start','advance','plan_design','promote_design','select_design_reviews','status','cancel','final_review_package','final_review','review_findings','review_disposition','save_draft','save_design','correct_findings','prepare_summary','publish_summary','inspect_correction','resume_correction','prepare_revision','decision','narrow_review','narrow_status','narrow_user_decision'].includes(request.operation),'host_operation_invalid');
      requestShape(request,['requestId','operation',...(['start','advance','plan_design'].includes(request.operation)?['text']:
        request.operation==='narrow_user_decision'?['stage','feature','packageDigest','round','designSha256','decision','userWords','acceptedFindingIds','at']:
        request.operation==='narrow_review'?['stage','feature','packageDigest','round','designSha256','reviewer','sessionId','independent','at','verdict','summary','findings',...(Object.hasOwn(request,'degradedReason')?['degradedReason']:[])]:
        ['final_review_package','review_findings','correct_findings','inspect_correction','resume_correction','narrow_status'].includes(request.operation)?['stage','feature',...(request.operation==='review_findings'&&Object.hasOwn(request,'packageDigest')?['packageDigest','decisions','artifacts']:[])]:
          request.operation==='review_disposition'?['stage','feature','packageDigest','decisions','artifacts']:
          request.operation==='publish_summary'?['summaryDigest']:request.operation==='select_design_reviews'?['draftDigest','risks']:
          request.operation==='promote_design'?['draftDigest','reason']:request.operation==='prepare_revision'?['reason']:
          request.operation==='decision'?['proposalDigest','approved','allowUserCaseChanges']:
          request.operation==='final_review'?['stage','feature','mode']:[])]);
      if(request.operation==='status')return status();
      if(request.operation==='cancel'){analysis?.cancel();change?.cancel();reviewController.abort();return status();}
      if(request.operation==='inspect_correction')return inspectPrdCorrectionRecovery({specs:admission.specs,stage:request.stage,feature:request.feature});
      if(request.operation==='prepare_revision'){
        need(change===null&&analysis!==null&&typeof request.reason==='string'&&request.reason.trim(),'prd_revision_not_ready');
        const selected=analysis.status().draft?.features.map(feature=>feature.directory);need(selected?.length,'prd_revision_no_saved_draft');
        analysis.validateCurrent();assertPrdReviewsSettled(admission.specs,selected,{requireSplit:true});change=restoreChange(null,selected,request.reason);
        publishedSummary=false;summaryState=null;return status();
      }
      if(change!==null){
        if(request.operation==='decision')return change.confirm(request);
        if(request.operation==='save_draft'){
          const result=change.save(specWriteEnabled);
          // dogfood 2026-12-01（问题 21）：用规格状态的发布时间写这两行，审批时才能按同一秒对上并记下等待时长。
          for(const phase of ['changed','awaiting_review'])record({event:'spec_lifecycle',phase,data:{feature_count:result.features.length},at:result.at??null});
          publishedSummary=true;return result;
        }
        need(['start','advance'].includes(request.operation)&&!publishedSummary,'prd_change_operation_invalid');
        need(request.operation==='start'?!started:started,'prd_turn_not_ready');
        if(!started){record({event:'run_start'});started=true;}return change.advance(request.text,reviewController.signal);
      }
      need(!publishedSummary,'prd_human_review_required');
      if(request.operation==='promote_design')return analysis.promoteDesign({draftDigest:request.draftDigest,reason:request.reason});
      if(request.operation==='select_design_reviews')return analysis.selectDesignReviews({draftDigest:request.draftDigest,risks:request.risks});
      if(request.operation==='resume_correction')return resumePrdCorrection({specs:admission.specs,stage:request.stage,
        feature:request.feature,writeEnabled:specWriteEnabled&&reviewEnabled},reviewController.signal);
      if(request.operation==='prepare_summary'){
        analysis.validateCurrent();
        need(started,'prd_turn_not_ready');
        // The open session is bound to this run under .reviews/prd-sessions.
        // Never infer its scope from the directory inventory or another session.
        const saved=session.state.active?.before??session.state.checkpoint;
        const currentFeatures=analysis.status().draft?.features.map(feature=>feature.directory)
          ??saved?.analysis?.draft?.features.map(feature=>feature.directory)??saved?.summaryState?.currentFeatures;
        summaryState=null;
        try{
          need(Array.isArray(currentFeatures)&&currentFeatures.length>0,'prd_summary_scope_unknown');
          const progress=analysis.checkpoint();
          const aiDraft=session.aiDraftPolicy()?{analysisDecisions:progress.result?.productDecisions??[],
            asked:prdAiDraftAskedIds([...progress.messages,...progress.planning])}:null;
          summaryState=await summarize(admission.specs,{currentFeatures,taskGrammar:session.versions().taskGrammar,
            ...(aiDraft?{aiDraft}:{})},reviewController.signal);return summaryState;
        }catch(cause){
          // The shared transport redacts thrown errors. Keep this recoverable
          // scope failure visible without changing that transport contract.
          if(cause.code==='prd_summary_scope_unknown')return {status:'blocked',reason:cause.code,completionAuthorized:false};
          throw cause;
        }
      }
      if(request.operation==='publish_summary'){
        analysis.validateCurrent();
        need(summaryState!==null&&summaryState.summaryDigest===request.summaryDigest,'prd_summary_not_ready');
        need(!reviewController.signal.aborted,'cancelled');
        const result=publishPrdAwaitingReview({specs:admission.specs,summary:summaryState,writeEnabled:specWriteEnabled,recover:replaying,
          taskGrammar:session.versions().taskGrammar});
        // Even an uncertain status write must not be silently retried.
        publishedSummary=true;
        // dogfood 2026-12-01（问题 21）：用本次发布（或恢复时已核验）的状态时间，审批写入才能按同一秒对上；不再重读状态文件（审查 r1）。
        if(result.status==='awaiting_review')for(const phase of ['generated','awaiting_review'])
          record({event:'spec_lifecycle',phase,data:{feature_count:result.features.length,task_count:summaryState.totals.tasks},at:result.at??null});
        return result;
      }
      if(request.operation==='save_draft')return (analysis.checkpoint().selfCheckRevision?savePrdDraft:analysis.status().designPromotion?.saved===true?savePrdPromotedDraft:savePrdDraft)({specs:admission.specs,
        writeEnabled:specWriteEnabled,getDraft:()=>analysis.currentDraftForSave({selfCheckRevisionSave:true}),getOriginal:()=>analysis.originalPromotedDraft(),
        getSelfCheckRevision:()=>analysis.checkpoint().selfCheckRevision??null,onSelfCheckRevisionSaved:()=>analysis.acceptSelfCheckRevisionSave(),
        selfCheckRules:session.selfCheckRules()});
      if(request.operation==='save_design')return savePrdDesign({specs:admission.specs,
        writeEnabled:specWriteEnabled,getDraft:()=>analysis.currentDesignForSave()});
      if(request.operation==='narrow_user_decision'){
        need(request.stage==='design','prd_narrow_stage_invalid');need(reviewEnabled,'prd_review_not_enabled');
        const {operation:_operation,requestId:_requestId,stage:_stage,feature:_feature,packageDigest:_packageDigest,...fields}=request;
        return recordPrdNarrowUserDecisionHost({specs:admission.specs,feature:request.feature,packageDigest:request.packageDigest,input:fields,
          authorContextId,writeEnabled:reviewEnabled});
      }
      if(['narrow_review','narrow_status'].includes(request.operation)){
        need(request.stage==='design','prd_narrow_stage_invalid');
        if(request.operation==='narrow_status')return inspectPrdNarrowReview({specs:admission.specs,feature:request.feature});
        need(reviewEnabled,'prd_review_not_enabled');
        const {operation:_operation,requestId:_requestId,stage:_stage,feature:_feature,packageDigest:_packageDigest,...fields}=request;
        return recordPrdNarrowReviewHost({specs:admission.specs,feature:request.feature,packageDigest:request.packageDigest,input:fields,
          authorContextId,writeEnabled:reviewEnabled});
      }
      if(request.operation==='correct_findings'){
        if(replaying&&fs.existsSync(path.join(admission.specs,`.reviews/prd-${request.feature.replace(/^\d+\./,'')}-${request.stage}-correction.md`))
          &&!(request.stage==='design'&&prdNarrowChainStarted({specs:admission.specs,feature:request.feature})))
          return resumePrdCorrection({specs:admission.specs,stage:request.stage,feature:request.feature,writeEnabled:specWriteEnabled&&reviewEnabled},reviewController.signal);
        return correct({specs:admission.specs,stage:request.stage,feature:request.feature,writeEnabled:specWriteEnabled&&reviewEnabled},reviewController.signal);
      }
      if(request.operation==='review_findings'){
        if(request.stage==='split'){
          let pendingSplit=Object.hasOwn(request,'packageDigest')?request:null;
          const archive=`.reviews/prd-${request.feature.replace(/^\d+\./,'')}-split-correction.md`;
          if(pendingSplit===null&&readCmInitSource(admission.specs,archive)!==null)
            pendingSplit={stage:'split',feature:request.feature,...inspectPrdCorrectionRecovery({specs:admission.specs,stage:'split',feature:request.feature})};
          analysis.validateCurrent(pendingSplit);
        }
        return inspectPrdFindings({specs:admission.specs,stage:request.stage,feature:request.feature});
      }
      if(request.operation==='review_disposition')return dispose({specs:admission.specs,
        stage:request.stage,feature:request.feature,packageDigest:request.packageDigest,
        decisions:request.decisions,artifacts:request.artifacts,writeEnabled:dispositionEnabled},reviewController.signal);
      if(request.operation==='final_review_package')return analysis.prepareReview(request.stage,request.feature);
      if(request.operation==='final_review'){
        need(reviewEnabled,'prd_review_not_enabled');
        const prepared=analysis.prepareReview(request.stage,request.feature);
        reviewState={status:'reviewing',feature:request.feature,stage:request.stage};
        reviewState=await runPrdHostReview({specs:admission.specs,prepared,authorContextId,writeEnabled:reviewEnabled,
          mode:request.mode,signal:reviewController.signal,revalidate:()=>analysis.prepareReview(request.stage,request.feature),
          review:(payload,signal)=>call('prd_review',{...payload,project:admission.project,specs:admission.specs,
            reference:path.join(admission.workflowRoot,'runtime/steelman-review.md')},signal)});
        return status();
      }
      need(request.operation==='start'?!started:started,'prd_turn_not_ready');
      need(typeof request.text==='string'&&request.text.trim().length>0,'prd_input_invalid');
      if(!started){record({event:'run_start'});started=true;}
      if(request.operation==='plan_design'||analysis.status().stage==='awaiting_design_user'){
        const planned=await analysis.plan(request.text,{designOnly:true});return {...status(),planningReply:planned.planningReply};
      }
      if(analysis.status().stage==='draft_ready')return {...await analysis.verify(),runId,logWriteEnabled:true};
      if(['analysis_ready','design_ready','awaiting_planning_user','draft_self_check_failed','self_check_failed'].includes(analysis.status().stage)){
        const planned=await analysis.plan(request.text);return {...status(),planningReply:planned.planningReply};
      }
      await analysis.advance(request.text);return status();
    };
    const phaseFor=request=>{
      const stage=change?.status().stage??analysis?.status().stage;
      if(request.operation==='final_review')return request.stage==='design'?['prd-design-review','design_review']:['prd-spec-review','spec_review'];
      if(['review_disposition','correct_findings','narrow_review','narrow_user_decision'].includes(request.operation))return request.stage==='design'?['prd-design-review','design_review']:['prd-spec-review','spec_review'];
      if(['save_draft','decision'].includes(request.operation)&&change)return ['prd-spec-validation','spec_validation'];
      if(!['start','advance','plan_design'].includes(request.operation))return null;
      if(['ready','awaiting_user'].includes(stage))return ['prd-requirements','requirements_analysis'];
      if(stage==='change_requirements')return ['prd-requirements','requirements_analysis'];
      if(stage==='change_design'||request.operation==='plan_design'||stage==='awaiting_design_user')return ['prd-design','design_generation'];
      if(['draft_ready','change_check'].includes(stage))return ['prd-spec-validation','spec_validation'];
      return ['prd-task-split','task_split'];
    };
    const dispatch=async request=>{
      ended=readPrdInputsReplacement(admission.specs,runId);
      if(request.operation==='status')return status();
      if(request.operation==='repair_review_response'){
        requestShape(request,['requestId','operation','binding']);need(reviewEnabled,'prd_review_not_enabled');
        need(!ended,'prd_batch_inputs_replaced');
        return {outcome:'original_response_repaired',repair:session.repairReviewResponse(request.binding),completionAuthorized:false};
      }
      if(request.operation==='read_batch')return ended??session.state;
      if(request.operation==='replace_inputs'){
        requestShape(request,['requestId','operation','approved','reason','successorSpecs','successorSessionId']);
        ended=replacePrdInputs({session,sessionId:runId,approved:request.approved,reason:request.reason,
          successorSpecs:request.successorSpecs,successorSessionId:request.successorSessionId});
        return status();
      }
      need(!ended,'prd_batch_inputs_replaced');
      if(predecessor)need(digest(readPrdPredecessor(admission.specs))===digest(predecessor),'prd_predecessor_binding');
      if(request.operation==='cancel'){await handle(request);session.commit(checkpoint());return status();}
      if(request.operation==='inspect_correction')return handle(request);
      need(!reviewController.signal.aborted,'cancelled');
      let operation=request;
      if(request.operation==='resume'){
        requestShape(request,['requestId','operation','resolution']);
        need(!reviewController.signal.aborted&&session.state.checkpoint?.analysis?.stage!=='cancelled'
          &&session.state.checkpoint?.change?.stage!=='cancelled','cancelled');
        if(request.resolution?.discard===true){
          // dogfood 2026-12-01 问题 7: a refused original correction is re-asked only when nothing was written.
          const active=session.state.active,target=active?.calls.find(item=>item.callId===request.resolution.callId);
          let refusal=null;
          if(target?.kind==='prd_correct'&&Object.hasOwn(target,'result')&&active.request.operation==='correct_findings'){
            // Before anything is written: the re-asked correct_findings needs both permissions (review r1 A3).
            need(specWriteEnabled&&reviewEnabled,'prd_correction_not_enabled');
            refusal=assertPrdCorrectionRefused({specs:admission.specs,stage:active.request.stage,feature:active.request.feature,proposal:target.result});
          }
          const {operation:discardedOperation,kind,callId,evidence}=session.discardAnswer(request.resolution,{correctionRefused:refusal!==null});
          record({event:'decision',phase:'recovery',data:{operation:discardedOperation,kind,callId,evidence,outcome:'answer_discarded',
            ...(refusal?{refusal}:{})}});
        }else if(request.resolution?.abandonReview===true){
          need(reviewAbandonEnabled,'prd_review_abandon_not_enabled');
          const active=session.state.active,call=active?.calls.find(item=>item.callId===request.resolution.callId);
          need(active?.request.operation==='final_review'&&call?.kind==='prd_review'
            &&call.requestDigest===request.resolution.requestDigest,'prd_recovery_binding');
          // A recorded result that would publish must be published (plain resume), never re-reviewed.
          if(Object.hasOwn(call,'result')){
            let publishable=true;
            try{const response=session.reviewResponse(call),{packageDigest,...reviewPackage}=call.payload.package;
              validatePrdReviewMode(active.request.mode,response);
              inspectPrdReviewResponse({reviewPackage,packageDigest,authorContextId:call.payload.authorContextId,response});}
            catch{publishable=false;}
            need(!publishable,'prd_review_result_publishable');
          }
          const slug=active.request.feature.replace(/^\d+\./,''),prefix=path.join(admission.specs,'.reviews',`prd-${slug}-${active.request.stage}`);
          const gate=abandonPrdReviewAttempt({stage:active.request.stage,feature:slug,evidence:`${prefix}-r1.md`,
            receipt:`${prefix}-disposition.json`,call_id:call.callId,reason:request.resolution.evidence});
          const {kind,callId,evidence}=session.abandonReview(request.resolution);
          restore(session.state.checkpoint);replaying=false;reviewState=null;
          record({event:'decision',phase:'recovery',data:{operation:'final_review',kind,callId,evidence,
            outcome:'review_attempt_abandoned',abandoned:gate.abandoned}});
          session.commit(checkpoint());return status();
        }
        if(request.resolution?.abandon===true){
          const decision=session.abandon(request.resolution);
          restore(session.state.checkpoint);replaying=false;
          record({event:'decision',phase:'recovery',data:decision});return status();
        }
        if(request.resolution!==null&&request.resolution.discard!==true)session.resolve(request.resolution);
        const active=session.replay();
        replayCallIndex=0;
        need(active.calls.every(call=>Object.hasOwn(call,'result')),'prd_host_result_unknown');
        restore(active.before);operation=active.request;replaying=true;
        // Claim-first review recovery publishes the recorded ORIGINAL result through
        // the existing owner. It must not try to claim or dispatch a second review.
        if(operation.operation==='final_review'&&active.calls.length){
          need(reviewEnabled,'prd_review_not_enabled');const original=active.calls.find(call=>call.kind==='prd_review');
          const prepared=analysis.prepareReview(operation.stage,operation.feature);
          need(prepared.packageDigest===original.payload.package.packageDigest,'prd_review_inputs_changed');
          const response=session.reviewResponse(original);
          validatePrdReviewMode(operation.mode,response);
          reviewState={status:'review_recorded',...publishPrdReview({specs:admission.specs,reviewPackage:prepared.reviewPackage,
            packageDigest:prepared.packageDigest,authorContextId:original.payload.authorContextId,response})};
          session.commit(checkpoint());return status();
        }
      }else{
        // A new operation runs under the rule its session bound at creation, never the current one.
        replaying=false;session.begin(request,checkpoint(),{selfCheckRules:session.versions().selfCheckRules});}
      if(!contextLogged){
        const segment=session.segment('context_load');
        record({event:'progress',phase:'start',at:contextStartedAt,data:{operation_id:'prd-context',phase_name:'context_load',segment}});
        record({event:'progress',phase:'complete',at:contextCompletedAt,data:{operation_id:'prd-context',phase_name:'context_load',segment,outcome:'completed'}});
        contextLogged=true;
      }
      const phase=phaseFor(operation),phases=phase?[phase]:[];
      // The accepted full-draft host contract coalesces three outputs in one call.
      // Preserve that efficient contract; report overlapping spans explicitly,
      // never invent per-section clocks or sum them as exclusive elapsed time.
      if(!change&&['advance'].includes(operation.operation)&&['analysis_ready','awaiting_planning_user','draft_self_check_failed','self_check_failed'].includes(analysis.status().stage))
        phases.push(['prd-requirements','requirements_analysis'],['prd-design','design_generation']);
      const segments=phases.map(([operation_id,phase_name])=>({operation_id,phase_name,segment:session.segment(phase_name),
        ...(phases.length>1?{timing_scope:'combined_host_call'}:{})}));
      for(const data of segments)record({event:'progress',phase:'start',data});
      try{
        const result=await handle(operation);
        const pending=session.state.active.calls.some(call=>!Object.hasOwn(call,'result'))
          ||result.status?.includes('unknown')===true||result.reviewState?.status?.includes('unknown')===true
          ||result.reviewState?.gate?.outcome==='dispatch_unknown';
        if(!pending)session.commit(checkpoint());
        for(const data of segments)record({event:'progress',phase:'complete',data:{...data,
          outcome:pending?'blocked':/awaiting|question|confirmation/.test(change?.status().stage??analysis?.status().stage)?'awaiting_input':'completed'}});
        return result;
      }catch(cause){
        for(const data of segments)record({event:'progress',phase:'complete',data:{...data,outcome:'blocked'}});
        if(reviewController.signal.aborted)return status();
        if(!session.state.active.calls.some(call=>!Object.hasOwn(call,'result'))&&session.state.active.calls.length===0)
          session.commit(checkpoint());
        throw cause;
      }
    };
    const host={handle:async request=>{
      try{return await dispatch(request);}
      catch(cause){
        if(sessionFailureCodes.has(cause?.code)||PRD_AI_DRAFT_REFUSALS.includes(cause?.code))return {status:'blocked',reason:cause.code,
          recovery:status().recovery,completionAuthorized:false};
        // dogfood 2026-12-01 问题 7: say which checks refused the correction (codes and file names only) and the exit.
        if(cause?.code==='prd_correction_mechanics_failed'&&Array.isArray(cause.failedChecks)){
          const recovery=status().recovery,last=recovery?.calls.at(-1),stored=session.state;
          const spent=(stored.discardedAnswers??[]).filter(item=>item.kind==='prd_correct').length>=MAX_ANSWER_DISCARDS;
          return {status:'blocked',reason:cause.code,failedChecks:cause.failedChecks,recovery,
            ...(last?.kind==='prd_correct'&&stored.correctionDiscard!==undefined?{guidance:spent?{
              summary:`修正稿没过机械检查，宿主没有写任何规格文件；本会话作废重问 prd_correct 已达上限（${MAX_ANSWER_DISCARDS} 次）。`,
              nextStep:'不能再重问。用 cancel 结束本会话，再以新会话重走修正；或由人核对 failedChecks 后决定。',
              authorizationGranted:false}:{
              summary:'修正稿没过机械检查，宿主没有写任何规格文件。',
              nextStep:`按 failedChecks 修好修正稿，再发 resume，resolution 填 {callId:${last.callId},requestDigest:${last.requestDigest},discard:true,evidence:原因}，宿主会重问一次 prd_correct。`,
              authorizationGranted:false}}:{}),completionAuthorized:false};
        }
        throw cause;
      }
    }};
    const rawMode=input.isTTY&&typeof input.setRawMode==='function';if(rawMode)input.setRawMode(true);
    try{await serveCmAiHost({host,input,output,toolBridge:bridge,inputLimit:1024*1024});}finally{if(rawMode)input.setRawMode(false);}
    if(started&&!ended){
      const stage=change?.status().stage??analysis.status().stage;
      closed=true; // An uncertain terminal log write must not be automatically repeated.
      record({event:'run_done',data:{outcome:stage==='cancelled'?'cancelled':stage==='blocked'?'blocked':'incomplete'}});
    }
    return 0;
  }catch(cause){
    if(started&&!closed&&record)try{closed=true;record({event:'run_done',data:{outcome:'incomplete'}});}catch{}
    const code=cause?.code??'prd_host_failed';
    error.write(JSON.stringify({error:{code,...(EXECUTOR_REASON_CODES.has(code)&&typeof cause.reason==='string'?{reason:cause.reason}:{})}})+'\n');return 1;
  }finally{bridge?.close();session?.close();}
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=await main();
