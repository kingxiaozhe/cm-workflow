// Read-only UI projection of the existing owner. Never an execution decision,
// permission grant, current-source test result, or a second task-state store.
const flow=[
  ['reproduce','复现问题','advance'],['diagnose','定位原因','advance'],
  ['cause_review_required','原因审查','cause_review'],['test_author_required','准备回归用例','author_tests'],
  ['red_test_required','确认修复前失败','red_test'],['baseline_required','记录存量测试','baseline'],
  ['repair_required','修复代码','repair'],['regression_required','验证修复','regression'],
  ['handoff_required','复盘经验','retrospective'],['learning_writeback_required','写回已核验教训','learning_writeback'],
  ['handoff_ready','整理交接证据','handoff'],['final_review_required','独立审查','final_review'],
  ['final_review_evidence_required','保存审查证据','publish_review'],['completion_gate_required','核对完成条件','check_n5'],
  ['post_review_regression_required','审后回归','post_review_regression'],['closeout_required','走查与收尾','walkthrough'],
];

export function fixProgress(status,config={},authorization={}){
  const revision=Boolean(status.revision),stage=status.stage;
  const currentStage=revision?stage.replace(/^revision_/,''):stage;
  const selected=key=>revision?status[`revision${key[0].toUpperCase()}${key.slice(1)}`]:status[key];
  const completed=[];
  if(!revision&&status.reproduction?.status==='reproduced')completed.push('问题已复现');
  if(!revision&&status.diagnosis?.status==='diagnosed')completed.push('原因已定位');
  if(!revision&&status.redTest?.status==='red_confirmed')completed.push('修复前失败已确认');
  if(!revision&&status.baseline?.status==='recorded')completed.push('存量测试基线已记录');
  if(selected('repair')?.outcome==='repaired')completed.push('代码修复已记录');
  if(selected('regression')?.status==='passed')completed.push('修后回归已通过');
  if(['no_new_lesson','lesson_candidate','writeback_pending'].includes(selected('retrospective')?.content?.status))completed.push('经验复盘已记录');
  if(selected('handoff')?.status==='ready_for_review')completed.push('交接证据已生成');
  const review=selected('finalReview');
  if(review?.observationStatus==='completed')completed.push(review.review?.verdict==='approved'?'独立审查已批准':'独立审查已有结论');
  if(selected('postReviewRegression')?.status==='passed'||revision&&status.revisionPostRegression?.status==='passed')completed.push('审后回归已通过');
  if(selected('walkthrough')?.status==='passed')completed.push('走查已通过');
  const done=stage==='completed'&&status.completionEligible===true;
  const result={completed,current:done?'任务已完成':'需核对当前阶段',remaining:null,
    blocker:null,nextAction:null,requiresUser:false,finished:done,
    evidenceScope:'recorded_history_not_fresh_execution',remainingScope:'current_path_not_future_revisions'};
  if(done){result.remaining=[];return result;}
  if(stage==='rediagnosis_required')return {...result,current:'根因审查要求重新诊断',blocker:stage,
    nextAction:'原 run 使用 rediagnose（--allow-rediagnosis、reason）；处理原 findings 后重新独立审查，保留 cause-r1。',requiresUser:true};
  if(stage==='rediagnosis_review_limit_reached'){
    const prior=status.priorDefectReviews;
    if(!prior)return {...result,current:'第二次根因审查仍未通过',blocker:stage,
      nextAction:'保留两次审查和诊断；交用户判断，不继续重派或重建身份。',requiresUser:true};
    return {...result,current:`同一缺陷第 ${prior.runs+1} 次运行，累计 ${prior.causeReviews+2} 次根因审查仍未通过`,blocker:stage,
      nextAction:(prior.runs>=2?'建议先收敛再重开：缩小修复范围、把需要人工操作的验收拆成独立任务，或转 cm-prd 改设计。':'保留两次审查和诊断，交用户判断。')
        +`若用户仍决定换方案重开，新运行请填写 continues: {runId: ${JSON.stringify(status.identity.runId)}}。`,requiresUser:true};
  }
  if(stage==='escalated')return {...result,current:'已升级立项，修复未完成',remaining:[],nextAction:null};
  if(stage==='cancelled')return {...result,current:'任务已取消',blocker:'cancelled',nextAction:'保留历史，不自动恢复。',requiresUser:true};
  // 以前这里只落到最后的通用提示，会话看不出原运行内有更正入口，只能取消重建。
  if(stage==='walkthrough_configuration_mismatch'){
    const covered=[...new Set((config.walkthrough?.flows??[]).flatMap(flow=>flow.modules??[]))],named=status.diagnosis?.affectedModules??[];
    const missing=named.filter(module=>!covered.includes(module)),extra=covered.filter(module=>!named.includes(module));
    return {...result,current:'诊断模块与走查声明对不上',blocker:stage,requiresUser:true,
      nextAction:status.walkthroughModuleCorrection||status.diagnosisModuleCorrection
        ?'本运行的模块更正已经用过一次，原 run 内不再有更正入口：核对诊断后取消本运行，用改好的走查配置新建运行。'
        :missing.length&&!extra.length
        ?`诊断点名的模块 ${missing.join('、')} 不在走查声明里：首次诊断刚完成时，原 run 可用 prepare_walkthrough_module_correction（--allow-walkthrough-module-correction）把它们补进一个已有走查流程，不必取消重建；先跑只读预览确认资格，步骤见 references/walkthrough-module-correction.md。`
        :extra.length&&!missing.length
          ?`走查声明的模块 ${extra.join('、')} 没有出现在诊断里：首次诊断刚完成时，原 run 可用 prepare_diagnosis_module_correction（--allow-diagnosis-module-correction）把诊断模块补齐到走查声明，不必取消重建；先跑只读预览确认资格，步骤见 references/js-host.md。`
          :'诊断模块与走查声明互有出入，原 run 内没有更正入口：核对诊断后取消本运行，用改好的走查配置新建运行。'};
  }
  if(status.executionActive===true)return {...result,current:'当前操作正在执行',nextAction:'等待当前操作结果，不重发或申请续审。'};
  if(status.diagnosis?.status==='design_change'){
    const actions={cause_review_required:['原因审查','cause_review'],test_author_required:['准备失败测试','author_tests'],design_change_required:['确认设计缺陷的失败测试','red_test'],
      escalation_required:['保存升级档案并退出','finish']};
    if(actions[stage]){
      const [current,nextAction]=actions[stage];
      return {...result,current,nextAction,remaining:[current,...(stage==='cause_review_required'&&config.testAuthor?['准备失败测试']:[]),
        ...(['cause_review_required','test_author_required'].includes(stage)&&config.redTest?['确认设计缺陷的失败测试']:[]),
        ...(stage!=='escalation_required'?['保存升级档案并退出']:[])]};
    }
  }
  const invocation=status.finalReviewInvocation;
  if(stage==='unknown'&&status.pending==='rediagnosis')return {...result,current:'重新诊断已登记但还没有有效结论',blocker:'rediagnosis_answer_required',
    nextAction:'原 run 再次使用 rediagnose（--allow-rediagnosis、reason）提交合法诊断答案；沿用已登记的这一次重新诊断，不另占次数，之后进入第二轮根因审查。',requiresUser:true};
  if(stage==='unknown'){
    const finalPending=!revision&&invocation&&(!review||review.observationStatus==='unknown');
    const recoveryLimit=finalPending&&!invocation.providerThreadId&&(status.finalReviewRecoveryCount??0)>=2;
    if(recoveryLimit)return {...result,current:'首轮最终审查无线程恢复已用满',blocker:'fix_review_recovery_limit',
      nextAction:'首轮最终审查的 worker 连续没有打开审查线程，无线程恢复已用满 2 次，不再续审。先查清审查 CLI 为何起不来（登录、额度、网络或本机环境）；原运行记录保留，修好后发 cancel 结束本运行，用新的 runId 重新发起修复。',
      requiresUser:true};
    // External-model and execution-policy runs (status carries reviewReconciliation), when
    // the unknown result is a review's: name only the operation the owner would accept,
    // or say that there is none. An interrupted local step keeps the general hint below.
    const unfinished=value=>Boolean(value)&&value.observationStatus!=='completed';
    const reviewUnknown=finalPending||['cause_review','final_review','revision_final_review'].includes(status.pending)
      ||unfinished(status.causeReview)||unfinished(status.revisionFinalReview)||Boolean(status.reviewReconciliation?.available)
      ||Boolean(status.reviewAbandonable)||status.reviewAbandonBudgetExhausted===true||status.finalReviewRecoverable===true;
    if(status.reviewReconciliation&&reviewUnknown){
      const strictNext=status.reviewReconciliation.available
        ?'原调用的终态与本地清理收据已保存：用 reconcile_review（原 invocationId）接纳，不派发模型。'
        :status.finalReviewRecoverable?'审查进程已经退出（不是超时）、没有最终消息、也没有可对账的回执：先用审查的同一环境手工跑一次审查 CLI 确认能正常回答，核对当前审查包并取得本次一次续审授权（recover_final_review），再恢复原任务。'
        :status.reviewAbandonable?'审查进程已经退出（不是超时）、没有最终消息、也没有可对账的回执：先用审查的同一环境手工跑一次审查 CLI 确认能正常回答，再用 abandon_review（--allow-abandon-review，原因审查每轮、第二轮最终审查各最多两次）留痕放弃这次调用，然后重新审查。'
        :status.reviewAbandonBudgetExhausted?'fix_review_abandon_budget_exhausted: 本轮审查已无结论放弃重派 2 次，不再重派；当前没有可执行的恢复操作，交维护者处理，并附上 runId、本次 status 输出和运行存档里这次审查的 registered／started／result 记录。'
        :'宿主不能证明原审查调用已停止（超时结束、没有观测到进程关闭、清理结果不明、已收到最终消息或在途中断），也没有可对账的回执；当前没有可执行的恢复操作。交维护者处理，并附上 runId、本次 status 输出和运行存档里这次审查的 registered／started／result 记录；不要删存档、换 runId 或重派。';
      return {...result,current:finalPending?'独立审查结果未确认':'操作结果未确认',blocker:'result_unconfirmed',
        nextAction:strictNext+(status.reviewStderrTail?'审查 CLI 的报错输出末尾（已截断、脱敏）见 status 的 reviewStderrTail。':''),requiresUser:true,
        ...(finalPending&&status.finalReviewRecoverable?{recovery:{invocationId:invocation.invocationId,packageDigest:invocation.packageDigest,
          completedRecoveryPreparations:status.finalReviewRecoveryCount??0,
          needsFreshInvocationBinding:(status.finalReviewRecoveryCount??0)>0,
          knownThread:Boolean(invocation.providerThreadId),authorizationGranted:false}}:{})};
    }
    return {...result,current:finalPending?'独立审查结果未确认':'操作结果未确认',blocker:'result_unconfirmed',
      remaining:finalPending?['取得有效独立审查结果','保存审查证据','核对完成条件','审后回归',...(config.walkthrough?['走查']:[]),'完成收尾']:null,
      nextAction:finalPending&&(invocation.providerThreadId||(status.finalReviewRecoveryCount??0)<2)
        ?'先确认原调用已停止；核对当前审查包并取得本次一次续审授权（recover_final_review），再恢复原任务。'
        :status.reviewAbandonable?'审查没有结论：先确认原审查进程已停止，再用 abandon_review（--allow-abandon-review，原因审查每轮、第二轮最终审查各最多两次）放弃这次调用，然后重新审查。'
        :status.reviewAbandonBudgetExhausted?'fix_review_abandon_budget_exhausted: 本轮审查已无结论放弃重派 2 次，不再重派；查清审查进程为何一直没有结论后，用新的 cm-fix 运行重做。'
        :'核对原操作与实际结果；不要重跑已完成步骤或推定成功。',requiresUser:true,
      ...(finalPending?{recovery:{invocationId:invocation.invocationId,packageDigest:invocation.packageDigest,
        completedRecoveryPreparations:status.finalReviewRecoveryCount??0,
        needsFreshInvocationBinding:(status.finalReviewRecoveryCount??0)>0,
        knownThread:Boolean(invocation.providerThreadId),authorizationGranted:false}}:{})};
  }
  if(revision&&['revision_test_author_required','revision_test_check_required','revision_prepared'].includes(stage))
    return {...result,current:stage==='revision_test_author_required'?'补充审查要求的测试':stage==='revision_test_check_required'?'记录覆盖补充实跑结果':'准备第二轮修复',
      nextAction:stage==='revision_test_author_required'?'author_tests':stage==='revision_test_check_required'?'revision_test_check':'repair'};
  const steps=flow.filter(([key])=>(key!=='cause_review_required'||config.causeReview||status.causeReview)
    &&(key!=='test_author_required'||config.testAuthor)
    &&(key!=='learning_writeback_required'||['learning_writeback_required','learning_writeback_blocked'].includes(currentStage)));
  const index=steps.findIndex(([key])=>key===currentStage);
  if(index>=0){
    const [,label,operation]=steps[index];
    return {...result,current:label,remaining:[...steps.slice(index).map(([,name])=>name),'完成收尾'],
      nextAction:currentStage==='closeout_required'&&(!config.walkthrough||selected('walkthrough')?.status==='passed')?'finish':operation,
      requiresUser:currentStage==='final_review_required'&&authorization.finalReviewAllowed!==true,
      ...(currentStage==='final_review_required'?{notice:'按现有启动权限执行；恢复派发仍需本次绑定授权。'}:{})};
  }
  // Before the first review a refuted test or repair is rewritten in this run. Restoring files first
  // would turn the stage into an evidence failure, so the order is part of the instruction.
  if(status.rewrite){
    const {target,used,limit}=status.rewrite,testing=target==='test_author';
    const notRun=stage==='red_test_blocked',rerun=status.blockedRerun;
    // Point elsewhere only where that other way is still open and would help.
    const cause=notRun?`测试没跑成（${status.redTest?.observation?.evidence??'原因未记录'}）；环境原因先处理好，并确认上次的测试进程已经结束。`
      :testing?'如果是测试命令或测试框架配置的问题，重写测试没有用：先看红灯输出'
        +(status.commandCorrectionAvailable?'，Jest 找不到配置文件时改用 prepare_command_correction，它只能在重写之前用。':'。')
      :rerun&&rerun.used<rerun.limit?'如果是环境原因，改用 rerun_blocked_step（--allow-rerun-blocked-step）重跑回归。':'';
    return {...result,current:notRun?'红灯测试没跑成':testing?'红灯测试没有按预期失败':'修复后回归没有通过',blocker:stage,requiresUser:true,
      nextAction:used<limit
        ?`原 run 用 rewrite_step（--allow-rewrite-step、单行 reason）重写${testing?'测试':'修复'}；已用 ${used}/${limit} 次，失败结果保留为历史。顺序：先发 rewrite_step，在这之前不要改动或还原任何文件；再更新答案文件；受保护模式或上次多改了文件时，这时才还原。${cause}`
        :`重写${testing?'测试':'修复'}已用满 ${limit} 次；保留历史，交用户判断。${cause}`};
  }
  // V10: a legitimate blocked verdict of a local step can be rerun with a reason.
  if(status.blockedRerun)return {...result,current:'步骤给出合法的阻断结论',blocker:stage,
    nextAction:status.blockedRerun.used<status.blockedRerun.limit
      ?`先处理阻断原因（环境、证据或答复），再在原 run 用 rerun_blocked_step（--allow-rerun-blocked-step、单行 reason）重跑 ${status.blockedRerun.pending}；已用 ${status.blockedRerun.used}/${status.blockedRerun.limit} 次，阻断结果保留为历史。`
      :`本步骤带理由重跑已用满 ${status.blockedRerun.limit} 次；保留历史，交用户判断。`,requiresUser:true};
  return {...result,current:'当前流程受阻或需人工判断',blocker:stage,
    nextAction:'按现有阶段要求处理阻断；历史记录不代表当前条件已通过。',requiresUser:true};
}
