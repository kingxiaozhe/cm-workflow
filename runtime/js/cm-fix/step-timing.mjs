// Step timing for cm-fix, recorded by the driver after the host has closed, so a
// run's time can be split into each step's own time (tests, reviews, the host's
// work) and the gap before it (the session preparing answers, or waiting for a
// person). Observation only:
// - written after the host exited: it can never delay a host reply, heartbeat or
//   cancellation, and the host holds no lock on the run any more;
// - through the existing run-log writer as a diagnostic row, which never opens,
//   ends or re-points a run and keeps that writer's file and lock guarantees;
// - only for a run whose run_start is already in the log, so no orphan rows;
// - any failure prints one stderr line and never changes the driver's result.
import {logFixEvent} from './start.mjs';
import {eventsAt} from './log-events.mjs';
import {fixArchiveRoot} from './layout.mjs';

const TOKEN=/^[a-z0-9_]{1,80}$/;
// Pure reads record no work; timing them would only add noise.
export const FIX_UNTIMED_OPERATIONS=new Set(['status','completion_evidence','final_review_package','cause_review_package']);

// The row for one finished step, or null when there is nothing to record.
export function fixStepTimingRow({operation,sentAt,finalAt,row,answered=[]}){
  if(typeof operation!=='string'||!TOKEN.test(operation)||FIX_UNTIMED_OPERATIONS.has(operation))return null;
  if(!row||typeof row!=='object'||!Number.isSafeInteger(sentAt)||!Number.isSafeInteger(finalAt)||finalAt<sentAt)return null;
  const result=row.result&&typeof row.result==='object'?row.result:null;
  const token=value=>typeof value==='string'&&TOKEN.test(value)?value:null;
  return {operation,outcome:row.error?'error':'returned',stage_after:token(result?.stage),state_after:token(result?.state),
    started_at:new Date(sentAt).toISOString(),ended_at:new Date(finalAt).toISOString(),duration_ms:finalAt-sentAt,
    answered:(Array.isArray(answered)?answered:[]).filter(kind=>typeof kind==='string'&&TOKEN.test(kind)).slice(0,20)};
}

export function recordFixStepTiming({config,cwd,runtime,reviewRuntime,timing,write=logFixEvent,stderr=line=>process.stderr.write(line+'\n')}){
  try{
    const data=fixStepTimingRow(timing);
    const identity=config?.identity,reproduction=config?.reproduction;
    if(!data||typeof identity?.runId!=='string'||typeof reproduction?.cwd!=='string')return false;
    const bare=config.specsRoot==null,specsRoot=fixArchiveRoot(config.specsRoot??null,cwd??reproduction.cwd);
    const configuration={reproduction,...(bare?{archiveMode:'bare'}:{}),...(runtime==='claude'?{runtime}:{}),
      ...(reviewRuntime!==undefined?{reviewRuntime}:{})};
    if(!eventsAt(specsRoot,configuration).some(event=>event.run_id===identity.runId&&event.event==='run_start'))return false;
    write({specsRoot,identity,configuration,event:'step_timing',phase:'complete',detail:'cm-fix 步骤计时',
      data:{diagnostic:true,schema:1,...data}});
    return true;
  }catch{
    try{stderr('[drive] 步骤计时没有记上；修复结果不受影响');}catch{}
    return false;
  }
}
