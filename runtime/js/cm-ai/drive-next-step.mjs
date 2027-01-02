// One machine-readable verdict per cm-ai driver exit, so the session knows
// whether it may end its turn. Presentation only: it reads the host's native
// result and the driver's real exit code, never grants permission, and never
// changes history. Conservative by design: anything not listed below is "需要你".
import {autoAbandonReady} from './operator-guidance.mjs';
import {STOP_CODE} from '../stop-flag.mjs';
export const NEXT_STEP_PREFIX='[drive] 下一步：';
export const NEXT_STEP_VERDICTS=Object.freeze(['继续','需要你','完成']);

// Blocks the host reports as resumable (pendingAction resume) where the repair is
// the session's own code work. Only for v2 policy development:"conversation"
// outside protected modes: there the policy already authorizes every attempt.
// verification_precheck_failed is left out: under verification:"auto" it means
// "stop for a person" (js-host.md), and the driver cannot tell which mode ran.
const SESSION_REPAIRS=new Set(['develop_checks_not_passed','developer_result_invalid','check_output_out_of_scope',
  'develop_empty_changes','develop_unchanged_after_review','develop_requirement_missing','develop_answer_invalid',
  'check_answer_missing','check_answer_invalid','review_response_invalid']);

const token=value=>typeof value==='string'&&/^[a-z0-9_]{1,80}$/.test(value)?value:'unknown';
const count=value=>Number.isSafeInteger(value)&&value>=0?String(value):'unknown';
const name=value=>typeof value==='string'&&/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(value)?value:null;
const line=(verdict,text)=>`${NEXT_STEP_PREFIX}${verdict}｜${text}`;
// Second-round review findings that only name a further input variant are P3
// "Scope question:" notes (codex-review-adapter.mjs VARIANT_NOTE), and edge-case
// defects the first round left unreported are P3 "Carried over:" notes
// (review-accounting-schema.mjs CARRIED_OVER_RULE): they do not stop the run, so the
// report is where the user is asked once about them. A batch that hands over to the
// next feature lists them too, without waiting: the last batch only covers its own tasks.
const listNotes=task=>`审查报告（.reviews 下${task}的 r1/r2）里以 Carried over: 或 Scope question: 开头的 P3 问题一并列给用户`;
const reviewNotes=task=>`；${listNotes(task)}，问一次是否处理或纳入范围`;
const HANDOVER_NOTES=`；同时把${listNotes('本批次各任务')}，说明可随时回复是否处理或纳入范围，不等回答`;
const keepGoing=text=>line('继续',`${text}。这是本运行已授权范围内的会话工作，不要结束本轮。`);
// A keep-going stop whose next step is the session writing or fixing code itself:
// the driver records the hand-over time so run analysis can time that work
// (cmAiSessionWork). kind: develop | revision | continuation | repair.
const sessionWork=(kind,text)=>({line:keepGoing(text),kind});
const askUser=text=>line('需要你',`${text}。向用户说明并等待回答，不要自行恢复。`);
// A stop at qa_triggered without a QA executor (operator-guidance.mjs qa_execution): the
// same advance cannot run QA. Same wording as the notice (notify.mjs noticeAction). A
// single qa step with an executor attached (qaExecutor:"attached") keeps the plain line.
// A batch has no QA attach: its only exit is reopening the task (operator-guidance.mjs).
const noQaExecutor=(result,batch=false)=>result.state==='fixture_completed'&&result.code==='qa_triggered'&&!['attached','executed','incomplete'].includes(result.qaExecutor)
  ?(batch?'：必需 QA 已触发但本运行没挂 QA 执行器，重发 advance 不会执行 QA；批次不能补开 QA，由用户决定是否重开任务'
    :'：必需 QA 已触发但本运行没挂 QA 执行器，重发 advance 不会执行 QA；由用户决定补开 QA 还是重开任务'):'';

// row: the printed final host row (null when none was printed).
// options: surface single|batch; exitCode the driver's real exit code; operation;
// v2Conversation (v2 policy, development:"conversation", not protected); bootstrap; mode;
// neverRan (cancelled before anything was dispatched, cm-ai-run.mjs inspectRunHistory).
export function cmAiNextStep(row,options={}){
  const decided=decideNextStep(row,options);
  return typeof decided==='string'?decided:decided.line;
}
// A batch stop always goes to the person, but two member stops mean the session
// writes code next (develop-a2.json, or a fix before resume): the batch driver
// records that hand-over for run analysis. Only for conversation-mode batches.
export function cmAiBatchMemberSessionWork(row,{exitCode=0,v2Conversation=false}={}){
  const result=row?.result;
  if(exitCode!==0||!v2Conversation||!result||typeof result!=='object'||row.error
    ||['rejected','denied'].includes(result.outcome)||result.staleRetry===true||result.batchComplete===true)return null;
  if(result.state==='changes_requested'&&result.code==='revision_answer_required')return 'revision';
  if(result.state==='blocked'&&result.pendingAction==='resume'&&SESSION_REPAIRS.has(result.code))return 'repair';
  return null;
}
// The kind of code work the verdict hands back to the session, or null.
export function cmAiSessionWork(row,options={}){
  const decided=decideNextStep(row,options);
  return typeof decided==='string'?null:decided.kind;
}
function decideNextStep(row,{surface='single',exitCode=0,operation=null,v2Conversation=false,bootstrap=false,mode=null,neverRan=false}={}){
  if((row?.error?.code??row?.result?.code)===STOP_CODE)
    return line('需要你','急停开关开着，已停在上一步做完的地方。向用户说明并等待回答，不要自行解除；用户明确说可以继续后，按上面的说明解除并重发同一操作。');
  // An unknown state always exits 1, so this verdict comes before the exit-code stop.
  if([0,1].includes(exitCode)&&!row?.error&&autoAbandonReady(row?.result))
    return keepGoing(`宿主在 Claude 审查途中退出，这次审查没有结果；${surface==='batch'?'从原批次入口':'以 resume '}直接运行 advance，宿主核对进程表后自动作废并重派，做不到会停下写明原因`);
  if(exitCode!==0)return askUser(`驾驶员以退出码 ${Number.isInteger(exitCode)?exitCode:'unknown'} 结束，按上面的输出核对`);
  if(!row)return askUser('驾驶员没有拿到宿主的最终结果');
  if(row.error)return askUser(`宿主拒绝了本次请求（${token(row.error.code)}）`);
  const result=row.result;
  if(!result||typeof result!=='object')return askUser('宿主结果为空');
  const where=`${token(result.state)}/${token(result.code)}`;
  // A refused request (including a stale timed retry) dispatched nothing: never a reason to push on.
  if(['rejected','denied'].includes(result.outcome)||result.staleRetry===true)return askUser(`本次请求被拒绝，运行停在 ${where}`);
  if(surface==='batch'){
    if(result.batchComplete===true){
      const next=name(result.nextFeature);
      return next?keepGoing(`本批次的功能已全部完成；用 cm-ai-batch-plan.mjs 以新的批次 ID 为下一个功能 ${next} 生成计划，按它返回的 batch／serial／complete 结果继续${HANDOVER_NOTES}`)
        :askUser(`本批次已完成，但下一个功能名无法核对${reviewNotes('本批次各任务')}`);
    }
    if(result.state==='run_done')return line('完成',`本批次已收尾；向用户汇报结果${reviewNotes('本批次各任务')}`);
    // 2026-12-01 probe: a stop with neither reason nor guidance must not point at guidance that is not there.
    return askUser(`批次停在 ${where}${noQaExecutor(result,true)}，${result.guidance?'按上面的恢复指引处理':typeof result.reason==='string'&&result.reason?'按上面结果里的 reason 处理'
      :'结果没有给出原因或恢复指引，按 code 只读核对原批次与成员运行证据'}`);
  }
  if(result.workflow!=='cm-ai')return askUser('结果不是 cm-ai 运行结果');
  // run_done is the documented session boundary (runtime/model-efficiency.md):
  // defer to its verdict instead of chaining the next task in this session.
  if(result.state==='run_done')
    return line('完成',`本任务已收尾；按上面的「会话边界」结论汇报并停下（想连跑多个任务时用批次入口，任务之间不停）${reviewNotes('本任务')}`);
  // A single qa step with an executor attached only recorded the decision: QA runs on advance.
  const qaPending=result.state==='fixture_completed'&&result.code==='qa_triggered'&&result.qaExecutor==='attached';
  if(result.state==='fixture_completed'&&result.code==='qa_triggered'&&result.qaExecutor==='incomplete')
    return askUser('上一轮必需 QA 没有正常结束（宿主中途退出或整轮超时）；advance 会停在 qa_execution_unknown，按恢复指引确认设备空闲后重跑');
  if(result.state==='fixture_completed'&&result.code==='qa_triggered'&&result.qaExecutor==='executed')
    return (v2Conversation?keepGoing:askUser)('本轮必需 QA 已执行过；运行 advance 读取已有执行记录，按结果继续');
  if(qaPending&&v2Conversation)return keepGoing('必需 QA 已登记，本运行挂有 QA 执行器；运行 advance，由它核对执行记录并执行或读取 QA，结果以执行记录为准');
  if(qaPending)return askUser('必需 QA 已登记，本运行挂有 QA 执行器；用户同意后运行 advance，由它核对执行记录并执行或读取 QA');
  if(!v2Conversation)return askUser(`运行停在 ${where}${noQaExecutor(result)}`);
  // A finished task with a next one needs nothing from the person (js-host.md:
  // tasks do not stop in between). An unnamed next task is never guessed.
  if(result.state==='fixture_completed'&&result.code==='context_refreshed'&&result.pendingAction==='start_next_task'&&operation!=='status'){
    const feature=name(result.nextTask?.feature),id=name(result.nextTask?.id);
    if(feature&&id)return line('继续',`本任务已完成，下一个任务是 ${feature} ${id}：按 cm-ai 技能「单个任务的启动」为它建新运行接着做，准入或入口闸拦下时按其结果停下，用户只要求做到本任务的，汇报后停下；同时把${listNotes('本任务')}，说明可随时回复是否处理或纳入范围，不等回答。不要结束本轮。`);
  }
  if(operation==='status'&&mode==='create'&&result.state==='ready'&&!bootstrap)
    return sessionWork('develop','任务基线已冻结；在 scope 内直接改代码并自测，写 answers/develop.json（"edits":"disk"），把 PLAN 改为 mode:"resume" 后运行 advance');
  // Wue spec 17 waited 29 hours for consent to drop a run that had done nothing.
  if(result.state==='cancelled'&&neverRan===true)
    return line('继续','这个运行没做过开发和审查就取消了，没有丢任何工作。为重建而取消的，直接按 js-host-session-task.md 建新运行，不用问用户；用户要求停下的，汇报后停下。');
  // Third controlled review granted (by policy reviewContinuation:"auto" or by the
  // user's launch grant): the correction answers the round-2 findings in its own file.
  if(result.state==='changes_requested'&&result.reviewContinuationActive===true)
    return sessionWork('continuation',`${result.reviewContinuationAuto?.granted===true?'两轮审查都要求修改；策略 reviewContinuation:"auto" 已自动授权第三次受控审查（每任务最多一次），不用问用户'
      :'第三次受控审查已授权'}；读取 r2 findings，只改第 2 轮已审的同一批文件，写 answers/develop-a2-continuation.json（不复用 develop-a2.json），再以 resume 运行 advance`);
  if(result.state==='blocked'&&result.code==='review_limit'&&result.reviewContinuationAuto?.granted===false)
    return askUser(result.reviewContinuationAuto.code==='review_findings_increased'
      ?`运行停在 ${where}；第 2 轮的阻断问题（${count(result.reviewContinuationAuto.round2Blocking)} 个）比第 1 轮（${count(result.reviewContinuationAuto.round1Blocking)} 个）多，策略没有自动续审，按上面的决策卡处理`
      :`运行停在 ${where}；策略 reviewContinuation:"auto" 这次没有续审（${token(result.reviewContinuationAuto.code)}），按上面的决策卡处理`);
  if(result.state==='changes_requested'&&result.code==='revision_answer_required')
    return sessionWork('revision',bootstrap
      ?'首轮审查要求修改；读取 r1 findings，写 answers/init-generate-a2.json 与 answers/init-verify-a2.json，再以 resume 运行 advance'
      :'首轮审查要求修改；读取 r1 findings、修订代码、写 answers/develop-a2.json，再以 resume 运行 advance');
  if(result.state==='blocked'&&result.pendingAction==='resume'&&SESSION_REPAIRS.has(result.code))
    return sessionWork('repair',`本轮交付被 ${result.code} 拦下；按上面的恢复指引修好后以 resume 运行 advance`);
  return askUser(`运行停在 ${where}${noQaExecutor(result)}`);
}
