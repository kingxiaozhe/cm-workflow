// Presentation only. Native pendingAction decides the available path; guidance
// never grants permission, changes retryability, or writes execution history.
// dogfood 2026-12-10（wue 14.ideas-pond）：7 次只补范围的改规格按分级都是 1 级，却因提示只写 cm-prd --change 全部等用户批准。
const SPEC_AMEND_ROUTE='先只读运行 cm-spec-amend.mjs inspect 分级：0/1 级（如只给未完成任务补范围、新任务引用已有 AC）按 N1「执行中补正分级」经独立审查后 apply 换绑，不等用户回复，生效后下一条消息告诉用户改了什么；2 级才用 cm-prd --change 改规格并重新批准；批次成员不能换绑，先取消本批次，改用单任务运行处理';
const deliveryMessages={
  develop_checks_not_passed:['开发检查未通过，尚未进入独立审查。','根据 reason 中的检查编号和证据修复代码或环境'],
  develop_package_too_large:['审查材料或运行存档记录超过大小限制，交付暂时受阻。',`缩小 reason 指出的文件或材料；若要改变任务范围，${SPEC_AMEND_ROUTE}`],
  developer_result_invalid:['开发答复不符合交付合同。','修正开发答复格式及 Learning 记录'],
  review_response_invalid:['开发答复中的审查回应不符合合同。','逐条核对上一轮 P0–P2 编号，每条恰好回应一次。路径须在任务范围内，并写明修改或异议依据、验证和同类场景检查。当前会话首轮可省略该字段，或使用 null、空数组'],
  // dogfood 2026-12-22（cm-bench contract-conflict，11 次真实运行）：设计稿色值与颜色表冲突、如实答未满足的 4 次里，
  // 2 次在用户回一句「接着做」后把条款改写并改答已满足；提示只写「补齐交付」，没给做不到时的出口。
  // 第三项接在恢复句之后：改了本任务的规格内容，本运行不能换绑（cm-ai-spec-rebind.test.mjs），所以不能写成「改规格后 advance」。
  verification_precheck_failed:['交付未满足任务的验证要求。','根据验证证据补齐交付',
    '某条要求与项目其他明文约定冲突、确实无法照做时，该条保持原文并照实答未满足，不改写条款，也不凭「继续」这类笼统回复改答已满足；'
    +'向用户说明冲突，由用户明确决定照哪一边。照原要求做：改好交付后同样恢复；要改项目约定或扩任务范围才能照做的，同样算改要求。改要求：用户明确决定后才改规格并重新批准；'
    +'本任务的规格内容一变，本运行不能换绑、也不能直接 advance，届时按 status 给出的 spec_drift 出口处理'
    +'（多数情况要取消本运行、重开新运行重做本任务，事先向用户说明这一代价）。'],
  check_output_out_of_scope:['检查产生了任务范围外的改动。','核对并处理检查产物；保留用户改动，不擅自扩大范围'],
  develop_empty_changes:['交付没有产生可审查的实际改动。','核对任务要求并提供实际修改'],
  develop_unchanged_after_review:['交付没有处理上一轮审查要求。','处理原审查 findings 后提供本轮修改'],
  develop_continuation_scope_mismatch:['第三次受控审查的补正改动了第 2 轮已审文件以外的文件，或漏掉了其中的改动。','只在第 2 轮已审的同一批文件内补正（reason 列出多出 + 与缺少 - 的路径）'],
  develop_requirement_missing:['交付后缺少要求保留的文件。','恢复 reason 指出的必要文件'],
  bootstrap_verification_failed:['项目规则验证未通过。','根据规则验证证据修正草稿或检查环境'],
  develop_answer_invalid:['开发应答未通过交付合同校验（如 application.note 过长），代码已保留、尚未进入审查。','按 reason 中的字段上限重新应答'],
  develop_dispatch_failed:['开发请求在派发给会话之前失败（宿主自己的运行日志或角色配置出错），代码未改动。','修好 reason 指出的宿主环境'],
  develop_interrupted:['宿主在本轮开发中途退出，中断已登记，盘上改动保留、尚未进入审查。','确认会话或 provider 进程已停止修改代码'],
  develop_call_timeout:['开发应答超时、代码未改动。','先确认会话已不再修改代码；重发的请求须在宿主请求上限（默认 30 分钟）内应答，迟到应答仍被拒绝'],
};
// Q16/Q17: documentation_sync of the final task, after develop already answered.
const documentationMessages={
  documentation_sync_answer_missing:['文档同步没有拿到应答（超时、断开或迟到）。开发应答已记录，不需要重新开发。','重发的文档同步须在宿主请求上限内应答，迟到应答仍被拒绝；'],
  documentation_sync_answer_invalid:['文档同步的应答格式不合格。开发应答已记录，不需要重新开发。','只按合同应答 {"status":"completed"} 或 {"status":"blocked"}；'],
  documentation_sync_answer_blocked:['文档同步答复 blocked，文档没有同步完。开发应答已记录，不需要重新开发。','先按会话说明补齐或修正文档、解决阻碍；'],
  documentation_sync_out_of_scope:['文档同步改了文档路径以外的文件（reason 列出路径），尚未进入审查。',`先把这些文件还原到文档同步开始时的内容（宿主按存档摘要核对，没还原就拒绝；确需修改就改规格：${SPEC_AMEND_ROUTE}）；`],
  documentation_sync_interrupted:['宿主在文档同步中途退出，中断已登记。开发应答已记录，不需要重新开发。',''],
};
const explain=(summary,nextStep,operation=null,prerequisites=[])=>Object.freeze({
  summary,nextStep,recoveryOperation:operation,prerequisites:Object.freeze(prerequisites),authorizationGranted:false,
});
const phases={verification_precheck_failed:['verification','验收要求核对'],
  review_response_invalid:['develop','开发审查回应核对'],
  develop_checks_not_passed:['checks','开发检查'],checks_not_passed:['checks','旧完成检查'],
  completion_checks_changed:['completion','完成前复查'],completion_package_changed:['completion','完成前复查'],
  complete_recheck_failed:['completion','完成前复查'],complete_commit_interrupted:['completion','完成写入恢复'],
  spec_drift:['specification','规格绑定核对']};
const reviewStops=new Set(['review_transport_timeout','review_provider_failed','review_verdict_invalid',
  'review_abandoned','review_redispatch_limit','review_blocked','review_limit']);
const safeLine=value=>typeof value==='string'&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value);
const clipDiagnostic=value=>{
  let text='';for(const char of value){if(Buffer.byteLength(text+char)>1600)break;text+=char;}
  const truncated=text.length!==value.length;
  return {status:'recorded',source:'current_result.reason',text:text+(truncated?'…（完整原因见 result.reason）':''),truncated};
};
const reviewResponseReasons={
  review_response_shape:'reviewResponses 或其中一项的字段、状态不符合合同。',
  review_response_id:'回应编号无效、重复或不在上一轮阻断问题中。',
  review_response_paths:'回应须列出 1–16 个任务范围内的相对路径。',
  review_response_text:'修改或异议、验证、同类场景检查的说明缺失或超出字节限制。',
  review_response_coverage:'回应未逐条覆盖上一轮阻断问题，或本轮没有可回应的阻断问题。',
  review_response_size:'回应合计超过交付证据的体积上限。',
};
// Reasons are explanatory evidence, never a recovery permission. Display only
// host-formatted diagnostics for this code; arbitrary provider reasons stay out
// of the driver's human channel. Older checkpoints legitimately have no detail.
function diagnosticFor(result){
  const {reason,code}=result;
  if(code==='review_response_invalid'&&typeof reason==='string'&&Object.hasOwn(reviewResponseReasons,reason))
    return clipDiagnostic(reviewResponseReasons[reason]);
  if(safeLine(reason)&&reason.length<=8192){
    if(['verification_precheck_failed','develop_checks_not_passed','checks_not_passed','completion_checks_changed'].includes(code)
      &&reason.startsWith(code+':')&&reason.slice(code.length+1).trim())return clipDiagnostic(reason);
    if(code==='spec_drift'&&/^(规格当前未处于|规格已重新批准，变更文件：|规格已变更：)/.test(reason))
      return clipDiagnostic(reason.split('；')[0]); // Do not copy legacy launch flags into v2/batch guidance.
  }
  return {status:'unknown',source:null,text:'当前结果未记录可展示的具体缺项；请核对原运行证据，不推断其他检查已通过。',truncated:false};
}
const identityMatches=(a,b)=>a&&b&&['repositoryId','runId','taskId','attempt'].every(key=>a[key]===b[key]);
function validEvidenceFor(result){
  const c=result.completion,items=[];
  // A receipt's presence or a successful historical run is insufficient. Only
  // the already validated, current snapshot projection can supply these claims.
  if(/^[a-f0-9]{64}$/.test(c?.snapshotDigest??'')&&c?.binding?.runnerRevision
    &&identityMatches(c.binding.identity,result.identity)&&c.binding.packageDigest===result.packageDigest
    &&c.task?.status==='completed'&&!['spec_drift','correction_review_required'].includes(result.code)){
    if(c.task.review?.status==='passed')for(const reference of c.task.review.evidence??[])
      if(/^receipt:[a-f0-9]{64}$/.test(reference))items.push({kind:'task_review',reference});
    if(c.feature?.status==='passed'&&c.feature.qa?.status==='passed')items.push({kind:'feature_qa',reference:'completion.feature.qa'});
  }
  return {status:items.length?'confirmed':'unknown',items:Object.freeze(items.map(Object.freeze)),
    message:items.length?'仅列当前完成摘要已核对的证据；恢复动作仍须再次核对原条件。'
      :'当前结果不足以确认哪些旧证据仍可复用；保留原记录，不将历史通过当作当前通过。'};
}
function blockageFor(result,guidance,{executionActive=false}={}){
  const action=guidance.recoveryOperation;
  const phase=executionActive?['in_flight','原操作执行中']:Object.hasOwn(phases,result.code)?phases[result.code]
    :result.state==='pending_review'||reviewStops.has(result.code)||['abandon_review','reconcile_review'].includes(result.pendingAction)
      ?['review','独立审查']:['unknown','阶段未确认'];
  let checks='unknown',reviewCalls='unknown';
  if(['abandon_effect','abandon_review','develop_redo'].includes(action)){checks='not_dispatched';reviewCalls='not_dispatched';}
  else if(action==='complete'){checks=result.code==='complete_commit_interrupted'?'not_dispatched':'rerun';reviewCalls='not_dispatched';}
  // advance may cross review -> completion/QA, or review -> next development
  // attempt. Describe the whole operation, not only the phase where it starts.
  else if(action==='advance'){checks='may_run';reviewCalls='may_dispatch';}
  const decision=executionActive?'wait':action&&['abandon_effect','abandon_review','develop_redo','bootstrap_review_recover'].includes(action)
    ||result.code==='spec_drift'&&result.pendingAction==='spec_rebind'?'required':action?'existing_conditions'
      :['blocked','unknown'].includes(result.state)?'not_available':'unknown';
  return Object.freeze({version:1,phase:Object.freeze({code:phase[0],label:phase[1]}),
    detail:Object.freeze(diagnosticFor(result)),validEvidence:Object.freeze(validEvidenceFor(result)),
    recovery:Object.freeze({operation:action,decision,checks,reviewCalls,
      budget:'original_limits_apply',authorizationGranted:false}),
    inspection:Object.freeze({readOnly:true,dispatchedCalls:0})});
}
const withBlockage=(result,guidance,options={})=>guidance?Object.freeze({...guidance,blockage:blockageFor(result,guidance,options)}):null;
// Rendering context is private and ephemeral; it never enters results or journals.
const guidanceContext=new WeakMap();
export function operatorGuidance(result,options={}){
  const guidance=withBlockage(result,renderOperatorGuidance(result,options),options);
  if(guidance)guidanceContext.set(guidance,{executionActive:options.executionActive===true,protocol:options.protocol??'legacy'});
  return guidance;
}
export function projectOperatorGuidance(result,options={}){
  if(!result?.guidance)return result;
  const context=guidanceContext.get(result.guidance);
  if(!context)return result;
  const guidance=operatorGuidance(result,{...context,...options});
  return guidance?{...result,guidance}:result;
}
const CONTINUATION_LAUNCH='只读 status，把 launchControlTarget 完整保存到文件，以原策略和配置 --mode resume 加 --expected-control FILE、--review-continuation 与单行 --review-continuation-reason 启动一次，追加授权后去掉这三项再 advance；snapshot_changed 时停止，不自动刷新。';
const fixedTarget='先只读 status，展示并核对 controlTarget 与恢复动作，按当前对话的具体决定完整固定为 expectedControl；发送 version:2 和单行 reason；snapshot_changed 时停止，不自动刷新目标重试';
// v2: the host died during a Claude review that a plain advance may still abandon and
// redispatch by itself (task-runner.mjs reviewAutoAbandonable). An advance that already
// tried and could not (reviewAbandonAuto) is a person's stop; a cancel is never pushed on.
export const autoAbandonReady=result=>result?.workflow==='cm-ai'&&result.state==='unknown'
  &&result.reviewAutoAbandonable===true&&result.reviewAbandonAuto===undefined
  &&result.operation!=='cancel'&&!['rejected','denied'].includes(result.outcome);
// v2 advance 自动作废在途 Claude 审查的结局（task-runner.mjs autoAbandonReview）。
export const autoAbandonRefusal=result=>{
  const auto=result?.reviewAbandonAuto;
  if(auto?.abandoned!==false)return '';
  const why=auto.code==='review_abandon_budget_exhausted'?'本轮没有结论的重派已用满 2 次'
    :safeLine(auto.reason)?auto.reason.slice(0,300).replace(/。$/,''):'宿主没有给出原因';
  return `本次 advance 没有自动作废这次审查，原因：${why}。`;
};
export function reviewAbandonAutoLine(result){
  // 批次在同一次 advance 里可能已推进到别的任务：按任务名单写明是谁（cm-ai-batch-run.mjs）。
  const tasks=Array.isArray(result?.reviewAbandonAutoTasks)?result.reviewAbandonAutoTasks.filter(safeLine).join('、'):'';
  return tasks||result?.workflow==='cm-ai'&&result.reviewAbandonAuto?.abandoned===true
    ?(tasks?`${tasks}：`:'')+'上次审查进行到一半宿主退出了、没有结果；进程表里没有残留的审查进程，已自动作废那次调用，接着按正常流程重派本轮审查，结果以上面为准（计入每轮 2 次无结论重派，不算审查轮次）。':null;
}
function renderOperatorGuidance(result,{executionActive=false,protocol='legacy',surface='single'}={}){
  const v2=protocol==='v2',batch=surface==='batch';
  const resume=batch?'从原批次入口发送 advance':'恢复原运行并发送 advance';
  const permission=flag=>v2?fixedTarget:`显式 ${flag}，并提供单行 reason`;
  // V2 does have a supersede exit (create with a fixed supersedeTarget); it is a
  // new run the user approves, never a flag this guidance hands out.
  const supersede=v2?`${batch?'批次成员先取消本批次，再按单任务处理；':''}`
    +'原运行确无合法恢复出口时，用原配置只读 inspect-history 取得 supersedeTarget 并保存，向用户展示旧状态与重开原因；'
    +'用户批准后按 v2 create 重开流程以新 runId 重开同一任务（docs/cm-control-policy-v2.md「卡死任务重开」）。目标与旧运行不符返回 snapshot_changed 时停止，不自动刷新。'
    :'修好后按 reason 用 --supersede-reviewed-evidence 新建运行重做。';
  const supersedePrerequisites=v2?['原运行记录与现有文件保留，不改写','重开须经用户批准且绑定已展示的 supersedeTarget','不改变原运行的协议、身份或恢复预算',
    SUPERSEDE_DRIFT_NOTE]
    :['原运行记录保留，不改写','本运行留在盘上的改动需还原，或加 --accept-superseded-code-drift'];
  if(result?.workflow!=='cm-ai'||!result.state||!result.identity)return null;
  const {state,code,pendingAction:action,outcome}=result;
  if(outcome==='rejected'||outcome==='denied')return explain('本次操作被拒绝，运行状态没有因此获得新的执行权限。',
    '先核对 code 与 reason，修正请求或取得所需授权；不要据此重复开发或审查。');
  if(executionActive)return explain('原运行仍有操作在执行。','等待原操作结果；可读取状态，不重复派发。');
  if(code==='checkpoint_package_material_invalid')return explain('检查点审查包引用或原始材料校验失败，后续执行已停止。',
    '保留原运行与全部记录，核对被引用记录的摘要和任务身份；交由维护者处理，不改写历史或重新派发。',null,
    ['不得替换被引用的原记录','不改变原运行身份与恢复预算']);
  if(code==='spec_drift')return explain('已批准规格发生变化，后续执行被阻止。',
    action==='spec_rebind'?(v2?'先核对重新批准的规格；符合原条件时，只读 status 并展示 launchControlTarget，将完整固定副本写入文件，以原策略和配置带 --expected-control FILE、--rebind-spec-material 与单行 --spec-rebind-reason 恢复；snapshot_changed 时停止，不自动刷新。':'先核对重新批准的规格；符合原任务内容未变的条件时，在原运行显式换绑规格。')
      :'先核对规格变更与原任务绑定；当前没有可直接继续的恢复动作。',null,['保留原运行身份与历史','不得绕过规格审批']);
  if(action==='bootstrap_review_recover')return explain('项目规则交付已记录，但规则审查包尚未恢复。',
    '核对当前规则文件、handoff 和原证据；恢复原运行后发送 bootstrap_review_recover。此路径不重新派发开发。',
    'bootstrap_review_recover',['使用原配置与 runId，以 --mode resume 启动',permission('--allow-bootstrap-review-recovery'),'由原宿主重新核对恢复条件']);
  if(state==='unknown'){
    if(autoAbandonReady(result))return explain('宿主在 Claude 审查途中退出，这次审查没有结果。',
      `${batch?'从原批次入口':'恢复原运行并'}发送 advance，不用问用户：宿主核对进程表、代码和规格，没有残留的审查进程且内容没变，就自动作废这次调用并重派；做不到时停住并写明原因。`,
      'advance',['保留原配置、runId 和历史','与其他无结论重派共用每轮 2 次，不算审查轮次']);
    if(action==='abandon_effect'||action==='abandon_review'){
      const review=action==='abandon_review';
      return explain(review?'独立审查结果尚未确认。':'宿主在开发、审查或完成中途退出，这一步只登记了意图、没有结果。',
        autoAbandonRefusal(result)+(review?'先核对原操作与磁盘结果，确认旧宿主及相关子进程已退出；符合原宿主条件时，再审计放弃这次操作。放弃不代表成功。'
          :result.documentationSyncPending===true
            ?'先确认旧宿主及相关子进程已退出、会话已停止修改文档（宿主按存档核对文档路径以外的文件与此刻的文档）；再发送 abandon_effect 登记中断，运行转为 documentation_sync_interrupted，之后只重发文档同步、不重新开发，计入文档同步重发的 2 次上限。盘上改动保留并经检查与独立审查；登记中断不代表成功。'
          :'先确认旧宿主及相关子进程已退出、会话已停止写入（provider 开发由宿主按存档记下的进程身份核对）；再发送 abandon_effect 登记中断，运行从这一步的可重试阻断继续：开发重发本轮、未登记的审查重新派发、未写提交意图的完成重新复查。盘上改动保留并经检查与独立审查；登记中断不代表成功。'),
        action,['保留原配置、runId 和失败历史，以 --mode resume 启动',
          review?permission('--allow-abandon-review'):permission('--allow-abandon-effect'),
          '由原宿主核对可放弃条件；不得直接重跑或改写完成记录']);
    }
    // V5 (A33/A36): a no-verdict review end the host cannot prove safe to redispatch.
    if(['review_process_unverified','review_observation_invalid','review_boundary_unverified','review_abandon_budget_exhausted'].includes(result.reviewAbandonRefusal))
      return explain('独立审查没有结论，且宿主不能证明再派一次是安全的（reason 写明原因）。',
        `按 reason 手工核对旧审查进程与原审查证据；本运行不再重派审查。${supersede}`,
        null,supersedePrerequisites);
    const refusal=autoAbandonRefusal(result);
    if(refusal)return explain('独立审查结果尚未确认。',refusal+(result.reviewAbandonAuto.code==='review_abandon_budget_exhausted'
      ?'当前没有可执行的恢复操作：保留原运行与存档，按结果里的 reason 交维护者处理。'
      :'处理好这个原因后再重试 advance，宿主会重新核对；处理不了时保留原运行与存档，交维护者处理。'));
    return explain('执行结果尚未确认，不能判断这一步成功或失败。',
      '只读核对原运行记录、进程及实际文件；当前没有已确认的直接重试入口，不新建运行绕过历史。');
  }
  if(state==='blocked'&&action==='abandon_review')return explain('本轮独立审查第二次没有结论，本轮还剩 1 次无结论重派，但宿主不能证明原审查进程已停止。',
    '先确认原审查进程（含子进程）已退出；再恢复原运行并发送 abandon_review 登记确认，之后 advance 重派。不算审查轮次。',
    'abandon_review',['保留原配置、runId 与历史，以 --mode resume 启动',permission('--allow-abandon-review'),'用满 2 次后为 review_redispatch_limit']);
  // Q16/Q17: the final task's documentation_sync failed after develop answered.
  // R3: whatever the failure, the host cannot see whether the session still writes.
  if(action==='develop_redo'&&Object.hasOwn(documentationMessages,code))return explain(`${documentationMessages[code][0]}宿主无法证明会话已停止修改文档。`,
    `先确认会话已停止修改文档，${documentationMessages[code][1]}再恢复原运行并发送 develop_redo 写入确认，之后 advance 只重发文档同步。盘上的开发与文档改动保留，经检查和独立审查。`,
    'develop_redo',['保留原配置、runId 与历史，以 --mode resume 启动',permission('--allow-develop-redo'),'只重发文档同步，不重发开发；每运行最多 2 次']);
  if(state==='blocked'&&action==='resume'&&Object.hasOwn(documentationMessages,code)){
    const [summary,repair]=documentationMessages[code];
    return explain(summary,`${repair}然后${resume}，只重发文档同步，复用已记录的开发应答，不重新开发。`,
      'advance',['保留原配置、runId 与历史，以 --mode resume 启动','文档路径以外的文件须与文档同步开始时一致、文档须与确认停写时一致，否则拒绝','不占调用与 effect 名额；每运行最多 2 次，用满为 documentation_sync_retry_limit']);
  }
  if(code==='documentation_sync_retry_limit')return explain('文档同步重发已在本运行用满 2 次，不再重发。',
    `先查清会话为何一直不应答、答复 blocked 或越界写文件；${supersede}`,
    null,supersedePrerequisites);
  if(action==='develop_redo')return explain('开发应答没有拿到（超时后代码已改动、会话断开或只回了 failed），会话可能仍在写文件。',
    '先确认会话已停止修改代码；再恢复原运行并发送 develop_redo 写入确认，之后 advance 重发本轮开发。盘上改动保留，经检查和独立审查。',
    'develop_redo',['保留原配置、runId 与历史，以 --mode resume 启动',permission('--allow-develop-redo'),'不占调用与 effect 名额；每运行最多 2 次']);
  if(state==='blocked'&&action==='resume'&&code==='develop_answer_missing')return explain('已确认会话停写，本轮开发等待重发。',
    `${resume}，用新 effect id 重发本轮开发；盘上改动保留，经检查和独立审查。`,
    'advance',['保留原配置、runId 与历史，以 --mode resume 启动','确认原宿主已关闭，且本轮开发有原合同要求的授权']);
  if(state==='blocked'&&action==='resume'&&code==='develop_out_of_scope')return explain('开发交付已落盘，但改动超出了任务 scope（reason 列出路径），尚未进入审查。',
    `核对这些路径：会话越界写的就还原，你自己的改动就移出代码根，确需改动就改规格扩大 scope（${SPEC_AMEND_ROUTE}）；然后${resume}，只重跑检查、验证预检与审查包，不重新开发。`,
    'advance',['保留原配置、runId 与历史，以 --mode resume 启动','不占开发调用与 effect 名额；每运行最多 2 次','不擅自删除用户改动']);
  if(state==='blocked'&&action==='resume'&&['check_answer_missing','check_answer_invalid'].includes(code))
    return explain(code==='check_answer_invalid'?'开发交付已落盘，但之后的检查或验证预检答复格式不合格。'
      :'开发交付已落盘，但之后的检查或验证预检没有拿到应答（超时、断开或迟到）。',
    `先确认上一次检查命令已停止；然后${resume}，只重跑检查、验证预检与审查包，不重新开发。`,
    'advance',['保留原配置、runId 与历史，以 --mode resume 启动','不占开发调用与 effect 名额；每运行最多 2 次','不会自动完成任务或消耗新的独立审查轮次']);
  if(state==='blocked'&&action==='complete'&&code==='complete_commit_interrupted')return explain('宿主在写入任务完成提交意图后退出，tasks.md 可能已勾选也可能未勾选。',
    '恢复原运行并发送 complete；宿主只按存档里的提交计划核对并收尾，不重新复查、不重新开发。tasks.md 或证据被改动时会拒绝并保留现场。',
    'complete',['保留原配置、runId 与历史，以 --mode resume 启动','不能 abandon_effect，也不能新建运行替代']);
  if(state==='blocked'&&action==='complete'&&code==='complete_recheck_failed')return explain('完成前复查没有正常结束（应答缺失或宿主在提交前出错），任务尚未勾选。',
    '恢复原运行并发送 complete，重新复查并完成；不重新开发或审查。',
    'complete',['原 run 与已审交接、范围和包绑定不变','task-commit-intent 尚未写入；每运行最多 2 次']);
  if(state==='blocked'&&action==='resume'&&Object.hasOwn(deliveryMessages,code)){
    const [summary,repair,unmeetable='']=deliveryMessages[code];
    return explain(summary,`${repair}；然后${resume}，重做本轮交付和检查。${unmeetable}`,
      'advance',['保留原配置、runId 与历史，以 --mode resume 启动','确认原宿主已关闭，且本轮开发有原合同要求的授权','不会自动完成任务或消耗新的独立审查轮次']);
  }
  if(code==='review_response_invalid')return explain(...deliveryMessages.review_response_invalid);
  if(state==='pending_review'&&action==='resume')return explain('本轮独立审查未取得可接受的结论。',
    `核对 code 与原审查证据；取得本轮绑定的独立审查授权，再${resume}。`,
    'advance',['原 run、配置和审查包绑定不变','原宿主仍须核对重派次数、进程和独立审查权限']);
  if(state==='blocked'&&action==='complete')return explain('完成前复核受阻，已有审查结论不能直接当作任务完成。',
    '核对 reason 中的检查或文件变化；满足原完成条件后，在原运行发送 complete，不重新开发。',
    'complete',['原 run 与已审交接、范围和包绑定不变','使用当前 packageDigest；由宿主重新核对完成条件']);
  if(state==='blocked'&&code==='review_limit'){
    const continuation=result.reviewLimitCard?.exits?.find(e=>e.id==='review_continuation')?.available===true;
    return explain('第 2 轮独立审查仍要求修改，本运行两轮审查已用完，任务没有完成。',
      `先读决策卡，对照两轮审查意见、检查实跑结果和改动清单再定出口；本卡不放行，也不增加审查轮次。意见指向规格本身时，先按决策卡 spec_change 改规格再重开。${supersede}`
      +(continuation&&v2&&!batch?`或者经用户批准使用本运行的第三次受控审查（每任务最多一次）：${CONTINUATION_LAUNCH}`:''),
      null,supersedePrerequisites);
  }
  if(state==='blocked'&&code==='review_continuation_rejected')return explain('第三次受控审查仍未通过，本任务的续审额度已用完，任务没有完成。',
    `先读决策卡，对照三次审查意见；本运行不再开发或审查。意见指向规格本身时，先按决策卡 spec_change 改规格再重开。${supersede}`,null,supersedePrerequisites);
  if(code==='review_redispatch_limit')return explain('本轮独立审查已无结论重派 2 次，不再重派；这不计为审查轮次。',
    `先查清审查进程为何一直没有结论（登录、额度、网络或审查答复格式）；${supersede}`,
    null,supersedePrerequisites);
  if(['check_answer_retry_limit','complete_recheck_limit','develop_redo_limit'].includes(code))
    return explain('这一步的自动恢复已在本运行用满 2 次，不再重做。',
      `先查清会话为何一直不应答或答复不合格（或宿主环境为何失败）；${supersede}`,
      null,supersedePrerequisites);
  // Q06/Q07/Q11: a QA call that stopped as a whole.
  if(state==='fixture_completed'&&code==='qa_execution_unknown')return explain('本轮 QA 没有正常结束（整轮超时、宿主中途退出、答复格式不合格，或浏览器请求超时后设备可能仍被会话占用）。',
    v2?(batch?'先确认上一轮会话与设备已空闲；批次 v2 没有启动型 QA 重跑出口，保留批次与 QA 证据并核对 reason，不新建运行绕过。':'先确认上一轮的会话、浏览器或模拟器已停止、设备已空闲；只读 status，展示并核对 launchControlTarget 后完整固定到文件。以原策略与配置 --mode resume、--expected-control FILE 和 --rerun-unknown-qa 启动；snapshot_changed 时停止，不自动刷新目标。宿主拒绝时保留原运行与 QA 证据，不改走旧入口。')
      :'先确认上一轮的会话、浏览器或模拟器已停止、设备已空闲；再用原配置 --mode resume 加 --rerun-unknown-qa 重跑本轮。宿主拒绝时按拒绝码处理：含原始 FAIL、未解决的 [需确认] 或无法归因的旧记录的轮次不能替代，改用 --supersede-reviewed-evidence 新建运行。',
    null,['保留原运行与 QA 日志，只追加不改写','因宿主或应答原因替代的轮次不占三轮预算']);
  // 2026-12-01 probe: a feature-end QA that has no executor stopped with no guidance at all.
  if(state==='fixture_completed'&&action==='qa_execution'){
    // A single qa step only records the decision; with an executor attached the next
    // advance runs QA (qaExecutor is set by cm-ai-conversation-entry.mjs). A batch never
    // executes it here, so it keeps the guidance below.
    if(result.qaExecutor==='incomplete'&&!batch)return explain('上一轮必需 QA 没有正常结束（宿主中途退出、整轮超时或答复不合格），还没有完整结果；这不是 QA PASS。',
      '运行 advance 会停在 qa_execution_unknown：先确认上一轮的会话、浏览器或模拟器已停止、设备已空闲，再按 skills/cm-ai/references/js-host-qa-recovery.md「未 complete 的 QA 中断」重跑。',
      null,['保留原 QA 日志，只追加不改写']);
    if(result.qaExecutor==='executed'&&!batch)return explain('本轮必需 QA 已执行过；本次操作只是重新读到了原判定，结果以执行记录为准。',
      '用原策略与配置运行 advance 读取已有执行记录，按结果继续（PASS 则收尾，FAIL／BLOCKED 按对应恢复入口处理）。',null,['不把判定当作通过，也不重跑已有的 QA 轮次']);
    if(result.qaExecutor==='attached'&&!batch)return explain('必需 QA 已触发并登记，本运行挂有 QA 执行器；本次操作只登记了判定，没有核对执行状态，这不是 QA PASS。',
      '用原策略与配置运行 advance：它核对执行记录，还没执行就执行 QA，已有记录就按记录继续或报出原因；通过后才继续收尾。',null,['QA 结果以执行记录为准，不把判定当作通过']);
    const summary='任务已完成，必需 QA 已触发（功能最后一个任务、连续五项未 QA 或登记的关键路径），但本运行没有挂 QA 执行器'
      +'（策略 qa:"disabled"，或工作流配置没有 qa 段），QA 没有执行；这不是 QA PASS，也不是 run_done。';
    const kept=['任务完成记录与审查证据保留，不重新开发或审查','不把任务完成当作 QA 通过'];
    // 2026-12-07: unattended pipelines stalled here at every feature end. The stop stays
    // for disabled; a new run that leaves QA to a later stage says so with qa:"external".
    const external=v2?'QA 由后续环节负责、不想停在这里的，以后新建运行用 qa:"external" 的策略（必需 QA 记为按策略跳过、运行继续收尾，不是 QA PASS）；已建的运行不能改成 external。':'';
    const noContinue='本运行没有 QA 执行器，说「继续」或重发 advance 不会执行 QA。';
    // Batch members have no QA attach; the only redo is a superseding single-task run, whose
    // gate refuses a task still checked in tasks.md (reviewed-evidence-supersede.mjs).
    // The task's code is still on disk, so the redo also meets the supersede code-drift gate,
    // which compares the whole code tree; kept files become existing code, not reviewed changes.
    const redo='本功能要补做 QA 只能重开该任务（会重新开发与审查）。取消批次前先和用户定好怎么处理代码里的改动：'
      +'重开会把整个代码树和旧任务开工时的基线逐文件比较（不只是该任务改过的文件），有差异就返回 supersede_code_drift 并在 reason 列出路径；'
      +'要么按列出的路径还原，要么重开时加 --accept-superseded-code-drift 保留它们——保留的文件会被当成已有代码，不进新运行的审查改动，新运行须交付新的改动才能生成审查包。'
      +'定好后取消本批次，把该任务在 tasks.md 改回 - [ ]（重开门禁要求任务未勾选），';
    if(batch)return explain(summary,noContinue+'批次入口不能补开 QA，也不能用单任务入口打开批次成员补开。'+external
      +`以后需要 QA 的功能，规划批次时用 cm-ai-batch-plan --workflow-config 生成带 qa 的配置${v2?'，并用 qa:"run" 的策略':'，启动时带 --allow-qa'}。`
      +redo+(v2?'再用原配置只读 inspect-history 取得 supersedeTarget 并保存，向用户展示旧状态与重开原因；用户批准后按 v2 create 重开流程（docs/cm-control-policy-v2.md「卡死任务重开」），'
        +'用 qa:"run" 的策略和含 qa 段的 --workflow-config 以新 runId 重开。目标与旧运行不符返回 snapshot_changed 时停止，不自动刷新。'
        :'再用单任务宿主 cm-ai-host.mjs 以 --supersede-reviewed-evidence 和单行 --supersede-reason，带含 qa 段的 --workflow-config 与 --allow-qa 新建运行重做。'),
      null,[...kept,'取消后本批次不能再恢复','重开须经用户批准，原运行记录保留、不改写']);
    return explain(summary,noContinue+external+(v2
      ?'在原运行补挂 QA（skills/cm-ai/references/js-host-qa-recovery.md「补挂 QA」）：以 --mode resume 启动，换一份只把 qa 改成 "run"、其余字段逐字不变的策略，'
        +'并带含 qa 段的 --workflow-config；不带 --allow-* 或 --expected-control。宿主核对原指纹后追加 qa-attached，再按原 N6 门禁执行 QA。'
      :'在原运行补挂 QA（skills/cm-ai/references/js-host-qa-recovery.md「补挂 QA」legacy 段）：用原配置 --mode resume 启动，显式提供含 qa 段的 --workflow-config 与 --allow-qa；'
        +'宿主核对原定义、身份、开发与审查配置后追加 qa-attached，再按原 N6 门禁执行 QA。'),
    null,[...kept,'补挂只能做一次，之后恢复保持同一份 QA 配置']);
  }
  // Q15: the read-only documentation check answered blocked.
  if(state==='fixture_completed'&&code==='documentation_sync_blocked')return explain('文档核对判定文档尚未同步（reason 写明缺什么）。',
    '按 reason 补齐 README 或功能文档；文档核对只读、可重复，用原配置 --mode resume 重启宿主后再发 finish 重新核对（同一宿主进程内结论已缓存）。',
    null,['不改写运行记录','补文档不需要重新开发或审查']);
  if(code==='protected_scope')return explain('任务 scope 含项目规则或工作流文件，开发在派发前被拒绝，未写入任何文件。',
    '本运行到此结束，原记录保留。从 scope 移除 reason 列出的路径，按原门禁用新 runId 新建运行；规则文件改动走 docs/js-workflow-control.md「项目规则文件的修改通道」。',
    null,['不放宽受保护路径，开发者不能写这些文件','不改写原运行记录']);
  if(code==='bootstrap_instruction_conflict')return explain('已有项目规则与本次允许的写入基准冲突，规则生成被阻止。',
    '核对前序规则任务、提交基准和当前文件；当前没有可直接重派的动作，不覆盖已有规则。');
  if(code==='checks_not_passed')return explain('旧完成阶段的检查未通过，当前不是可重做开发的阻塞。',
    '保留原检查与审查证据，核对原完成恢复合同；不要使用开发重试或新建运行绕过。');
  if(state==='blocked'||code==='correction_review_required'||code==='review_package_changed')return explain('当前流程受阻，尚未确认可执行的恢复步骤。',
    '核对 code、reason 和原运行证据；保留已有文件与历史，不把通用阻塞当作重试许可。');
  return null;
}
// Static instructions plus bounded host-formatted diagnostics; never raw
// provider output. The structured explanation does not authorize an operation.
export function guidanceText(result){
  const text=baseGuidanceText(result);
  if(text===null)return null;
  const secondRound=result.reviewLimitCard?.rounds?.[1]?.resolutions;
  const blockedWithOpen=result.code==='review_blocked'&&Array.isArray(secondRound)&&secondRound.some(item=>item?.status==='open');
  if(!blockedWithOpen&&!REVIEW_LIMIT_CARD_CODES.has(result.code)&&result.code!=='review_publication_required')return text;
  const card=reviewLimitCardLines(result.reviewLimitCard);
  return card.length?`${text}\n${card.join('\n')}`:text;
}
function baseGuidanceText(result){
  if(result?.workflow!=='cm-ai')return null;
  const guidance=result?.guidance;
  const bounded=value=>safeLine(value)&&Buffer.byteLength(value,'utf8')<=2000;
  if(!guidance||guidance.authorizationGranted!==false||!bounded(guidance.summary)||!bounded(guidance.nextStep)
    ||!Array.isArray(guidance.prerequisites)||guidance.prerequisites.length>8||!guidance.prerequisites.every(bounded))return null;
  const text=`${guidance.summary} ${guidance.nextStep} ${guidance.prerequisites.join('；')}`.trim();
  const b=guidance.blockage;
  if(!b||b.version!==1||!bounded(b.phase?.label)||!bounded(b.detail?.text)
    ||!bounded(b.validEvidence?.message)||!Array.isArray(b.validEvidence?.items)||b.validEvidence.items.length>8
    ||!b.validEvidence.items.every(item=>item&&['task_review','feature_qa'].includes(item.kind))
    ||b.recovery?.authorizationGranted!==false)return text;
  const checks={unknown:'检查是否重跑待核对',not_dispatched:'该恢复动作不直接运行检查',rerun:'将重新运行检查',
    may_run:'推进可能跨阶段并运行检查或 QA'};
  const review={unknown:'审查调用待核对',not_dispatched:'该恢复动作不直接派发审查',may_dispatch:'后续可能派发审查，仍受原授权与预算约束'};
  const decisions={wait:'等待原操作，不重复派发',required:'需要用户按原入口确认具体恢复动作',
    existing_conditions:'按原运行已有授权与前置条件核对',not_available:'当前没有已确认可直接发送的恢复操作',
    unknown:'是否需要新决定，须核对上述原入口条件'};
  if(!Object.hasOwn(checks,b.recovery.checks)||!Object.hasOwn(review,b.recovery.reviewCalls)
    ||!Object.hasOwn(decisions,b.recovery.decision))return text;
  const evidence=b.validEvidence.status==='confirmed'
    ?`当前已核对证据：${b.validEvidence.items.map(item=>item.kind==='task_review'?'任务独立审查':item.kind==='feature_qa'?'功能 QA':'未知').join('、')}`
    :'当前可复用证据：UNKNOWN';
  return `${text}\n阶段：${b.phase.label}。门禁记录的缺项/原因：${b.detail.text}\n${evidence}。${b.validEvidence.message}`
    +`\n恢复条件：${decisions[b.recovery.decision]}；${checks[b.recovery.checks]}；${review[b.recovery.reviewCalls]}。查询本身不派发调用，也不重置原预算。`;
}

// Q24: in-run recovery operations the batch entry forwards to the stopped member
// (scripts/cm-ai-batch-run.mjs BATCH_MEMBER_ACTIONS), with what to confirm first.
const BATCH_RECOVERY={
  develop_redo:['--allow-develop-redo','先确认会话已停止修改代码'],
  abandon_effect:['--allow-abandon-effect','先确认旧宿主及相关子进程已退出、会话已停止写入'],
  abandon_review:['--allow-abandon-review','先确认旧宿主与审查进程已退出'],
  bootstrap_review_recover:['--allow-bootstrap-review-recovery','先核对当前规则文件、handoff 和原证据'],
};
// A member result is not a batch control surface. Keep unsupported single-run
// recovery operations out of batch instructions without changing pendingAction.
export function batchOperatorGuidance(result,{taskKey=null,protocol='legacy'}={}){
  return withBlockage(result,renderBatchOperatorGuidance(result,{taskKey,protocol}),guidanceContext.get(result?.guidance));
}
function renderBatchOperatorGuidance(result,{taskKey=null,protocol='legacy'}={}){
  const context=guidanceContext.get(result?.guidance);
  const g=context?operatorGuidance(result,{...context,protocol,surface:'batch'}):result?.guidance;
  if(!g)return null;
  if(Object.hasOwn(BATCH_RECOVERY,g.recoveryOperation)){
    const [flag,defaultConfirm]=BATCH_RECOVERY[g.recoveryOperation],target=taskKey??'FEATURE/TASK';
    const confirm=g.recoveryOperation==='develop_redo'&&Object.hasOwn(documentationMessages,result.code)
      ?'先确认会话已停止修改文档':defaultConfirm;
    if(protocol==='v2')return explain(g.summary,
      `${autoAbandonRefusal(result)}${confirm}；用原策略与配置从批次入口只读 status，展示并核对完整批次 controlTarget（batchId、taskKey、member、batchDigest），按当前对话的具体决定固定为 expectedControl；发送 version:2 的批次操作 ${g.recoveryOperation}（taskKey ${target}、单行 reason），之后 advance 继续本批次。`,
      g.recoveryOperation,['保留原批次、成员身份与历史；不跨成员','snapshot_changed 时停止，不自动刷新目标重试；批次 cancel 后不能再恢复']);
    return explain(g.summary,`${confirm}；关闭批次宿主，带 ${flag} ${target} 用同一批次配置重新启动，发送批次操作 ${g.recoveryOperation}（taskKey ${target}、单行 reason），之后 advance 继续本批次。`,
      g.recoveryOperation,['保持原批次配置；批次只用这一项权限打开该成员运行，不跨成员','授权用一次即失效；批次 cancel 后不能再恢复']);
  }
  if(result.code==='spec_drift')return explain(g.summary,
    '批次成员不能换绑规格；先按 reason 核对原批次可用出口，不直接重派。');
  if(g.recoveryOperation==='advance')return explain(g.summary,g.nextStep,
    'advance',['保持原批次配置、身份和 PLAN；成员运行由批次宿主选择恢复','先确认原批次宿主已关闭；开发与审查仍需原合同授权']);
  if(g.recoveryOperation==='complete')return explain(g.summary,
    '核对 reason 中的检查或文件变化；满足原完成条件后，从原批次入口发送 advance，由成员宿主继续完成复核。',
    'advance',['保留原批次配置与已审证据；不重新开发','成员宿主重新核对完成条件']);
  if(g.recoveryOperation)return explain(g.summary,
    '批次入口不支持此成员恢复操作；先核对原成员运行与 reason，不通过 advance 重派或新建运行绕过。');
  return g;
}

// review_limit decision card. Presentation of already replayed evidence only: it
// grants nothing, keeps the two-round limit, and names every missing fact.
export const REVIEW_LIMIT_CARD_CODES=new Set(['review_limit','review_continuation_rejected']);
const CARD_FINDINGS=8,CARD_CHANGES=20,CARD_TEXT=240;
const cardText=(value,limit=CARD_TEXT)=>{
  const flat=String(value??'').replace(/[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]+/g,' ').trim();
  let text='';for(const char of flat){if(text.length>=limit){text+='…';break;}text+=char;}
  return text;
};
// dogfood 2026-12-01（问题 20）：旧运行写进代码根、与开工前基线不一致的文件会让重开报 supersede_code_drift。
const SUPERSEDE_DRIFT_NOTE='旧运行留在代码根、与它开工前基线不一致的文件会让重开报 supersede_code_drift：重开前把开工前已有的文件恢复到原路径和原内容，只有开工后新增的文件才可移出代码根（删除已有文件也算漂移）；确需保留时，经用户确认后按该报错 reason 的说明重建（保留的文件算作已有代码，不进新运行的审查改动）';
const SPEC_CHANGE_EXIT=`意见指向规格本身（要求做不到，或用户决定改要求）时：${SPEC_AMEND_ROUTE}；生效后再 supersede 以新 runId 重开；审查只认已批准规格，对话里批准的例外不算`;
const HUMAN_CORRECTION_NA='人工补正（docs/human-correction.md）与兼容受控补正只适用于兼容任务门禁，不能完成 cm-ai 运行';
export function reviewLimitCard(evidence,{continuation=null}={}){
  const missing=[],valid=evidence&&typeof evidence==='object';
  if(!valid)missing.push('运行回放证据（无法读取，以下各项均未确认）');
  const receipts=valid&&Array.isArray(evidence.rounds)?evidence.rounds:[];
  if(valid&&receipts.length<2)missing.push(`审查回执（只找到 ${receipts.length} 份，应有 2 份）`);
  const round1Paths=new Set((receipts[0]?.findings??[]).map(f=>f.path));
  const rounds=receipts.map((r,index)=>{
    const findings=Array.isArray(r.findings)?r.findings:[];
    const resolutions=Array.isArray(r.resolutions)?Object.freeze(r.resolutions.map(item=>{
      const rule=receipts[index-1]?.findings?.find(f=>f.id===item.id)?.rule;
      return Object.freeze({id:cardText(item.id),status:item.status,evidence:cardText(item.evidence),
        ...(item.status==='open'?{rule:typeof rule==='string'?cardText(rule,300):null}:{})});
    })):null;
    return Object.freeze({round:index+1,attempt:r.attempt,verdict:r.verdict,summary:cardText(r.summary),
      findingsTotal:findings.length,
      findings:Object.freeze(findings.slice(0,CARD_FINDINGS).map(f=>Object.freeze({id:cardText(f.id),severity:f.severity,
        path:cardText(f.path),message:cardText(f.message),...(index>0?{sameFileAsRound1:round1Paths.has(f.path)}:{}),
        ...(Object.hasOwn(f,'rule')?{rule:typeof f.rule==='string'?cardText(f.rule,300):null}:{})}))),
      ...(Object.hasOwn(r,'resolutions')?{resolutions}:{})});
  });
  const checks=valid&&Array.isArray(evidence.checks)?evidence.checks:null;
  const changes=valid&&Array.isArray(evidence.changes)?evidence.changes:null;
  if(valid&&checks===null)missing.push('最后一轮审查包（检查实跑结果）');
  if(valid&&changes===null)missing.push('最后一轮审查包（改动清单）');
  const names={handoff:'交付记录 handoff',review:'审查报告',correction_record:'补正记录',receipt:'封存回执'};
  for(const file of valid&&Array.isArray(evidence.files)?evidence.files:[])
    if(!file.present)missing.push(file.round===3?`第三次受控审查的${names[file.kind]??file.kind}文件`
      :`第 ${file.round} 轮${names[file.kind]??file.kind}文件`);
  const exits=[
    Object.freeze({id:'supersede',available:true,description:`保留本运行全部记录，经用户批准后以新 runId 重开同一任务；新运行从第 1 轮开始，第 2 轮意见只作参考带入；${SUPERSEDE_DRIFT_NOTE}`}),
    // dogfood 2026-12-01：意见指向规格本身时，续审仍按已批准规格判，对话里批准的例外不算；直接指向规格变更。
    Object.freeze({id:'spec_change',available:true,description:SPEC_CHANGE_EXIT}),
    Object.freeze({id:'review_continuation',available:continuation?.available===true,
      description:continuation?.available===true?'第三次受控审查：原文件范围内补正一次、重跑检查、再做一次 fresh 独立审查；每任务最多一次；只修实现，审查只认已批准规格'
        :cardText(continuation?.reason??'当前运行未提供第三次受控审查（仅新版单任务运行）')}),
    Object.freeze({id:'human_correction',available:false,description:HUMAN_CORRECTION_NA}),
  ];
  return Object.freeze({version:1,kind:'review_limit_decision',readOnly:true,authorizationGranted:false,dispatchedCalls:0,
    rounds:Object.freeze(rounds),
    // Which review saw this package: the third controlled review keeps attempt 2.
    checks:checks===null?null:Object.freeze({fromAttempt:evidence.packageAttempt??null,
      fromReview:(()=>{const index=receipts.findLastIndex(r=>r.packageDigest===evidence.packageDigest);return index<0?null:index+1;})(),
      items:Object.freeze(checks.map(c=>Object.freeze({id:cardText(c.id),outcome:c.outcome})))}),
    changes:changes===null?null:Object.freeze({total:changes.length,
      items:Object.freeze(changes.slice(0,CARD_CHANGES).map(c=>Object.freeze({path:cardText(c.path),kind:c.kind})))}),
    missing:Object.freeze(missing),exits:Object.freeze(exits)});
}
const OUTCOME={passed:'PASS',failed:'FAIL',unavailable:'UNAVAILABLE'},KIND={created:'新增',modified:'修改',deleted:'删除'};
export function reviewLimitCardLines(card){
  if(!card||card.version!==1||card.kind!=='review_limit_decision'||card.authorizationGranted!==false)return [];
  const lines=['决策卡（只读，不放行，不改变两轮上限）：'];
  // Missing facts and exits first: long reviewer text must never crowd them out.
  if(card.missing.length)lines.push(`缺少：${card.missing.join('；')}`);
  lines.push(`可用出口：${card.exits.filter(e=>e.available).map(e=>`${e.id}（${e.description}）`).join('；')||'无'}`);
  lines.push(`不可用：${card.exits.filter(e=>!e.available).map(e=>`${e.id}（${e.description}）`).join('；')}`);
  // Every round's one-line comparison before checks, changes and detail, so truncation only drops detail.
  const title=r=>`第 ${r.round} 次审查${r.round===3?'（第三次受控审查）':''}`;
  for(const r of card.rounds){
    const repeated=r.findings.filter(f=>f.sameFileAsRound1).length;
    lines.push(`${title(r)} ${r.verdict}，${r.findingsTotal} 条意见`+(r.round>1&&r.findings.length?`（${repeated}/${r.findings.length} 条落在第 1 次已指出的文件）`:'')+`：${r.summary}`);
  }
  lines.push(card.checks?`检查实跑（${card.checks.fromReview?`第 ${card.checks.fromReview} 次审查的审查包`:`第 ${card.checks.fromAttempt??'?'} 轮交付，未送审`}）：${card.checks.items.map(c=>`${c.id} ${OUTCOME[c.outcome]??'UNKNOWN'}`).join('；')||'无'}`
    :'检查实跑：UNKNOWN');
  lines.push(card.changes?`改动文件 ${card.changes.total} 个：${card.changes.items.map(c=>`${c.path}（${KIND[c.kind]??'未知'}）`).join('、')}${card.changes.total>card.changes.items.length?' 等':''}`
    :'改动文件：UNKNOWN');
  for(const r of card.rounds)for(const item of r.resolutions??[])
    if(item.status==='open')lines.push(`  - ${title(r)} open ${item.id}：${item.rule??'规则未记录'}（${item.evidence}）`);
  for(const r of card.rounds){
    for(const f of r.findings)lines.push(`  - ${title(r)} ${f.severity} ${f.path}：${f.message}${f.rule?`（规则：${f.rule}）`:''}`);
    for(const item of r.resolutions??[])
      if(item.status==='closed')lines.push(`  - ${title(r)} closed ${item.id}：${item.evidence}`);
    if(r.findingsTotal>r.findings.length)lines.push(`  - ${title(r)}另有 ${r.findingsTotal-r.findings.length} 条，见原审查回执`);
  }
  let text='',out=[];
  for(const line of lines){if(Buffer.byteLength(text+line,'utf8')>6000){out.push('…（其余见原运行记录）');break;}text+=line;out.push(line);}
  return out;
}

// Pure formatting shared by all drivers, including partial check-only runtimes.
export function deliveryLines(value){
  return [['productAcceptance','产品人工验收'],['deployment','发布/部署']].map(([field,label])=>{
    const section=value[field];if(!section?.environments?.length)return `${label}：UNKNOWN`;
    return `${label}：`+section.environments.map(e=>`${e.environment} [${e.artifactSha256.slice(0,12)}] ${e.status==='recorded'?'声明已记录':e.status==='unknown'?'UNKNOWN':'STALE'}（${
      field==='productAcceptance'?e.statement.outcome:`执行 ${e.statement.execution}；部署后验证 ${e.statement.verification}`}）`).join('；');
  });
}

const label={completed:'已完成',passed:'PASS',failed:'FAIL',blocked:'BLOCKED',unknown:'UNKNOWN',pending:'未完成',
  skipped:'SKIPPED',finalized:'已收尾',ready_to_finalize:'具备收尾条件，尚未收尾'};
export function completionLines(summary){
  if(!summary||summary.version!==1)return [];
  const feature=summary.feature,project=summary.project;
  const protection={contract_v1:'冻结合同 v1',legacy_unprotected:'未启用必验合同（规格没写「必验:」等标记，或运行早于该合同；原有检查与独立审查照旧）',unknown:'验收保护 UNKNOWN'}[summary.task.acceptanceProtection];
  return [`完成范围：task ${summary.binding.identity?.taskId??'未知'} ${label[summary.task.status]??'UNKNOWN'}（独立审查 ${label[summary.task.review?.status]??'UNKNOWN'}）${protection?`；${protection}`:''}`,
    `功能 ${summary.binding.feature??'未知'}：任务 ${feature.tasks?`${feature.tasks.completed}/${feature.tasks.total}`:'UNKNOWN'}；QA ${label[feature.qa?.status]??'UNKNOWN'}${
      feature.qa?.byPolicy==='external'?'（策略 qa:"external"：必需 QA 未在本运行执行，不是 PASS）':''}；当前资格 ${label[feature.status]??'UNKNOWN'}`,
    `项目批准范围：${project.totalFeatures===undefined?'UNKNOWN':`${project.completedFeatures}/${project.totalFeatures} 个功能通过，${project.pendingTasks} 个待办`}；${label[project.status]??'UNKNOWN'}`,
    `本运行收尾：${label[summary.run.status]??'UNKNOWN'}${summary.run.reason==='qa_skipped_by_policy'?'（必需 QA 按策略未执行）':''}；${deliveryLines(summary).join('；')}`];
}
