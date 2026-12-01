// One machine-readable verdict per cm-ai driver exit, so the session knows
// whether it may end its turn. Presentation only: it reads the host's native
// state and pendingAction, never grants permission, and never changes history.
// Conservative by design: anything not listed below is "需要你".
export const NEXT_STEP_PREFIX='[drive] 下一步：';
export const NEXT_STEP_VERDICTS=Object.freeze(['继续','等待','需要你','完成']);

// Blocks the host itself reports as resumable by the session's own repair
// (pendingAction resume), with no user decision and no scope change.
const SESSION_REPAIRS=new Set(['develop_checks_not_passed','developer_result_invalid','verification_precheck_failed',
  'check_output_out_of_scope','develop_empty_changes','develop_unchanged_after_review','develop_requirement_missing',
  'develop_answer_invalid','bootstrap_verification_failed','check_answer_missing','check_answer_invalid']);

const line=(verdict,text)=>`${NEXT_STEP_PREFIX}${verdict}｜${text}`;
const keepGoing=text=>line('继续',`${text}。这是本运行已授权范围内的会话工作，不要结束本轮。`);
const askUser=text=>line('需要你',`${text}。向用户说明并等待回答，不要自行恢复。`);
const codeOf=result=>typeof result?.code==='string'&&/^[a-z0-9_]{1,80}$/.test(result.code)?result.code:'unknown';

export function cmAiNextStep(row,{surface='single',protocol='legacy'}={}){
  if(row?.error?.code==='host_busy')return line('等待','上一步仍在执行；按原 requestId 等它的结果，不重复派发');
  if(row?.error)return askUser(`宿主拒绝了本次请求（${codeOf(row.error)}）`);
  const result=row?.result;
  if(!result||typeof result!=='object')return askUser('驾驶员没有拿到宿主结果');
  if(surface==='batch'){
    if(result.state==='run_done')return line('完成','本批次已收尾；向用户汇报结果');
    return askUser(`批次停在 ${codeOf(result)}，按上面的恢复指引处理`);
  }
  if(result.workflow!=='cm-ai')return askUser('结果不是 cm-ai 运行结果');
  // run_done is the documented session boundary (runtime/model-efficiency.md):
  // defer to its verdict instead of chaining the next task in this session.
  if(result.state==='run_done')
    return line('完成','本任务已收尾；按上面的「会话边界」结论汇报并停下（想连跑多个任务时用批次入口，任务之间不停）');
  if(result.state==='changes_requested'&&result.code==='revision_answer_required')
    return protocol==='v2'
      ?keepGoing('首轮审查要求修改；读取 r1 findings、修订代码、写 answers/develop-a2.json，再以 resume 运行 advance')
      :askUser('首轮审查要求修改；旧协议运行的第 2 轮按原入口授权');
  if(result.state==='blocked'&&result.pendingAction==='resume'&&SESSION_REPAIRS.has(result.code))
    return keepGoing(`本轮交付被 ${result.code} 拦下；按上面的恢复指引修好后以 resume 运行 advance`);
  return askUser(`运行停在 ${typeof result.state==='string'?result.state:'unknown'}/${codeOf(result)}`);
}
