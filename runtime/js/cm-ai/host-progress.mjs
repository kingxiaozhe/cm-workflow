// Event-based operator feedback. Failure here never changes a runner verdict.
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {spawnPythonLogWriter,spawnPythonLogWriterAsync} from '../python-log-writer.mjs';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {need} from './effect-contract.mjs';
import {readStatusProjection,writeStatusProjection} from './status-projection.mjs';
import {completionLines} from './completion-summary.mjs';

const writer=fileURLToPath(new URL('../../../scripts/cm-log-event.py',import.meta.url));
const phases={developing:['N3','正在开发'],checking:['N3','正在执行检查'],
  verifying:['N3','正在核对交付要求'],review_starting:['N4','正在启动独立审查'],reviewing:['N4','正在独立审查']};
const diagnostic=()=>{try{process.stderr.write('{"diagnostic":"progress_projection_failed"}\n');}catch{}};
function logProgress({definition,identity,runtime,operationId,stage,phase,outcome}){
  const [node,detail]=phases[stage];
  const result=spawnSync('python3',[writer,'--workflow','cm-ai','--event','progress','--phase',phase,
    '--runtime',runtime,'--project-root',definition.codeProject,'--specs-dir',definition.specsDir,
    '--run-id',identity.runId,'--detail',detail+(phase==='complete'?'：调用已结束':''),'--data-json',JSON.stringify({node,
      feature:definition.feature,task:identity.taskId,attempt:identity.attempt,operation_id:operationId,
      phase_name:stage,...(outcome?{outcome}:{})})],
  {timeout:10000,maxBuffer:64*1024,env:{...process.env,
    CM_WORKFLOW_LOG_HOME:path.join(definition.specsDir,'.reviews','host-log-mirror')}});
  need(!result.error&&result.status===0&&result.signal===null,'progress_log_failed');
}
export function startHostProgress({definition,identity,runtime='codex',stage,signal}){
  need(phases[stage]&&!signal.aborted,'cancelled');
  const operationId=randomUUID();let token=null,closed=false,observedReview=false;
  const record=(phase,outcome)=>{
    try{logProgress({definition,identity,runtime,operationId,stage,phase,outcome});}catch{diagnostic();}
  };
  const project=(selected,claim)=>{
    try{
      const receipt=writeStatusProjection({specsDir:definition.specsDir,feature:definition.feature,identity,
        node:phases[selected][0],state:selected,detail:phases[selected][1],claim,expectedToken:claim?null:token});
      token=receipt.written?receipt.token:null;
    }catch{token=null;diagnostic();}
  };
  record('start');project(stage,true);
  return Object.freeze({
    operationId,
    reviewStarted(){
      if(closed||signal.aborted||observedReview)return;observedReview=true;
      if(token!==null)project('reviewing',false);
    },
    complete(outcome){
      if(closed)return;closed=true;
      record('complete',signal.aborted?'aborted':outcome);
    },
  });
}
// Completion reused the reviewed command checks instead of running them again.
// One row per reuse, so analysis can count executed vs reused check batches.
export function recordCheckReuse({definition,identity,runtime='codex',checkCount}){
  try{
    const result=spawnPythonLogWriter([writer,'--workflow','cm-ai','--event','check_reuse','--phase','reused',
      '--runtime',runtime,'--project-root',definition.codeProject,'--specs-dir',definition.specsDir,
      '--run-id',identity.runId,'--detail','完成前复用已审检查结果','--data-json',JSON.stringify({node:'N5',diagnostic:true,
        feature:definition.feature,task:identity.taskId,attempt:identity.attempt,check_count:checkCount})],
    {timeout:10000,maxBuffer:64*1024,env:{...process.env,
      CM_WORKFLOW_LOG_HOME:path.join(definition.specsDir,'.reviews','host-log-mirror')}});
    need(!result.error&&result.status===0&&result.signal===null,'progress_log_failed');
  }catch{diagnostic();}
  // Same display step a completion check would have claimed (N3 checking): QA
  // and finalization projections only replace N3/N5/N6, never the review's N4.
  try{writeStatusProjection({specsDir:definition.specsDir,feature:definition.feature,identity,node:'N5',state:'approved',
    detail:'审查已通过，复用已审检查完成',claim:true});}catch{diagnostic();}
}
// The single-task driver handed code work back to the session (drive-next-step.mjs
// cmAiSessionWork). In conversation mode the session writes the code between this
// row and the run's next host operation; run analysis pairs the two to time it.
// Diagnostic only: a failed write never changes the driver's verdict or exit code.
export const SESSION_WORK_KINDS=Object.freeze(['develop','revision','continuation','repair']);
export function recordSessionHandoff({definition,identity,runtime='codex',kind}){
  try{
    need(SESSION_WORK_KINDS.includes(kind)&&Number.isSafeInteger(identity?.attempt)&&identity.attempt>=1,'progress_log_failed');
    const result=spawnPythonLogWriter([writer,'--workflow','cm-ai','--event','session_handoff','--phase','handed_over',
      '--runtime',runtime,'--project-root',definition.codeProject,'--specs-dir',definition.specsDir,
      '--run-id',identity.runId,'--detail','交给会话写代码','--data-json',JSON.stringify({node:'N3',diagnostic:true,
        feature:definition.feature,task:identity.taskId,attempt:identity.attempt,work_kind:kind})],
    {timeout:10000,maxBuffer:64*1024,env:{...process.env,
      CM_WORKFLOW_LOG_HOME:path.join(definition.specsDir,'.reviews','host-log-mirror')}});
    need(!result.error&&result.status===0&&result.signal===null,'progress_log_failed');
  }catch{diagnostic();}
}
// A conversation-mode batch plan hands the first round of every member to the
// session: it writes all develop answers before the first advance, so that work
// is shared by the batch and ends at the first host operation of any member run.
export function recordBatchSessionHandoff({specsDir,codeProject,batchId,feature,memberRuns,runtime='unknown'}){
  try{
    need(Array.isArray(memberRuns)&&memberRuns.length>0&&memberRuns.length<=64,'progress_log_failed');
    const result=spawnPythonLogWriter([writer,'--workflow','cm-ai','--event','session_handoff','--phase','handed_over',
      '--runtime',runtime,'--project-root',codeProject,'--specs-dir',specsDir,
      '--run-id',batchId,'--detail','批次交给会话写代码','--data-json',JSON.stringify({node:'N3',diagnostic:true,
        feature,work_kind:'develop',scope:'batch',member_runs:memberRuns})],
    {timeout:10000,maxBuffer:64*1024,env:{...process.env,
      CM_WORKFLOW_LOG_HOME:path.join(specsDir,'.reviews','host-log-mirror')}});
    need(!result.error&&result.status===0&&result.signal===null,'progress_log_failed');
  }catch{diagnostic();}
}
// Enqueue observations per run, preserving check order without awaiting disk I/O
// in the check executor. Each row has a bounded lifetime including queue time.
const pendingCheckLogs=new Map();
export function recordCheckCommands({definition,identity,runtime='codex',batchId=null}){
  return event=>{
    if(event.phase!=='complete')return;
    try{
      batchId??=randomUUID();
      const {specsDir,codeProject,feature}=definition;
      const {runId,taskId,attempt}=identity;
      const key=JSON.stringify([specsDir,runId]);
      const at=new Date().toISOString(),deadline=performance.now()+10000;
      const args=[writer,'--workflow','cm-ai','--event','check_command','--phase','complete','--runtime',runtime,
        '--project-root',codeProject,'--specs-dir',specsDir,'--run-id',runId,'--at',at,'--detail','任务检查命令已结束',
        '--data-json',JSON.stringify({node:'N3',diagnostic:true,feature,task:taskId,attempt,check_id:event.id,
          outcome:event.outcome,exit_code:event.exitCode,duration_ms:event.durationMs,batch_id:batchId,
          ...(event.sameExecutionAs?{same_execution_as:event.sameExecutionAs}:{})})];
      const pending=(pendingCheckLogs.get(key)??Promise.resolve()).then(async()=>{
        const timeout=Math.ceil(deadline-performance.now());
        need(timeout>0,'progress_log_failed');
        const result=await spawnPythonLogWriterAsync(args,{timeout,maxBuffer:64*1024,env:{...process.env,
          CM_WORKFLOW_LOG_HOME:path.join(specsDir,'.reviews','host-log-mirror')}});
        if(result.stderr)diagnostic();
      }).catch(diagnostic).finally(()=>{
        if(pendingCheckLogs.get(key)===pending)pendingCheckLogs.delete(key);
      });
      pendingCheckLogs.set(key,pending);
    }catch{diagnostic();}
  };
}
export async function withHostProgress(options,run){
  const progress=startHostProgress(options);
  try{const result=await run(progress);progress.complete('returned');return result;}
  catch(error){progress.complete('failed');throw error;}
}

const states={awaiting_review:['N4','检查已结束，等待独立审查'],pending_review:['N4','独立审查等待处理'],
  changes_requested:['N4','审查要求修改'],approved:['N5','审查已通过，等待完成检查'],
  fixture_completed:['N5','开发完成检查已通过，等待 QA／收尾'],
  blocked:['N3','运行受阻'],unknown:['N3','执行结果待核对'],cancelled:['N3','运行已取消']};
export function projectHostResult({specsDir,feature,result,readCurrent}){
  if(!result?.operation||result.operation==='status'||!result.state||!result.identity)return;
  const selected=states[result.state];if(!selected)return;
  // A late control response is not the runner's current state. Derived QA and
  // documentation summaries have their own existing projections.
  try{
    // Read lazily, after eligibility, and keep display-read failures advisory.
    // Eligible results still need fresh state after an asynchronous effect.
    const current=readCurrent();
    if(current.state!==result.state||current.identity.runId!==result.identity.runId
      ||current.identity.taskId!==result.identity.taskId||current.identity.attempt!==result.identity.attempt)return;
    const previous=readStatusProjection(specsDir);
    if(previous===null)return;
    // QA and finalization must never be replaced by an earlier N3/N4 response.
    if(['N6','N7','N8'].includes(previous.node))return;
    const node=['blocked','unknown','cancelled'].includes(result.state)?previous.node:selected[0];
    writeStatusProjection({specsDir,feature,identity:result.identity,node,state:result.state,
      detail:(result.guidance?.summary??(result.state==='fixture_completed'?completionLines(result.completion)[0]:null)??selected[1])+(result.code?`（${result.code}）`:''),code:result.code,
      ...(result.state==='changes_requested'&&result.identity.attempt>1?{previousAttempt:result.identity.attempt-1}:{}),
      expectedToken:previous.progress_id??null});
  }catch{diagnostic();}
}
