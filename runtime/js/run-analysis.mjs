// Read-only analysis of one stable authoritative specs log; never execution authority.
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readStableLogRows} from './cm-ai/log-rows.mjs';
import {readFixStepTimingFiles} from './cm-fix/step-timing.mjs';

const MAX_BYTES=32*1024*1024,MAX_ROWS=100000;
const label=value=>typeof value==='string'&&value.length>0&&value.length<=128
  &&!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
const key=parts=>JSON.stringify(parts);
const taskAttempt=row=>key([row.run_id,row.feature,row.task,row.attempt]);
const identifiedTask=row=>label(row.feature)&&label(row.task)&&Number.isSafeInteger(row.attempt)&&row.attempt>=1;
const fail=()=>{throw Object.assign(new Error('run_analysis_log_invalid'),{code:'run_analysis_log_invalid'});};
const timestamp=value=>typeof value==='string'&&/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value))?Date.parse(value):null;
const usageScript=fileURLToPath(new URL('../../scripts/cm-usage-report.py',import.meta.url));
const usageBridge=`import json,runpy,sys
from pathlib import Path
from datetime import datetime,timezone
m=runpy.run_path(sys.argv[1],run_name='cm_usage_report')
data=json.load(sys.stdin)
refs=[m['RunRef'](r,'unknown','unknown','unknown',datetime.now(timezone.utc),'','snapshot.jsonl') for r in data]
report=m['build_report'](Path('.').resolve(),refs,data)
report['source']='specs-local-stable-snapshot'
report['summary']['invalid_claims']=sum(1 for rows in data.values() for _,row in rows if row.get('event')=='model_call' and m['claim_row_error'](row) is not None)
print(json.dumps(report,separators=(',',':')))
`;
function usageReport(rows){
  const grouped=Object.create(null);
  const fields=['run_id','event_id','event','phase','call_id','workflow','runtime','stage','role','adapter','requested_model',
    'effective_model','source','purpose','outcome','usage_state','input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','reasoning_tokens','duration_ms'];
  rows.forEach((row,index)=>{
    if(!grouped[row.run_id])grouped[row.run_id]=[];
    if(!['model_call','model_usage'].includes(row.event))return;
    const minimal={};
    for(const field of fields)if(Object.hasOwn(row,field)){
      const value=row[field];
      // Invalid identities must remain invalid, rather than becoming a valid alias.
      minimal[field]=typeof value==='string'&&!label(value)||typeof value==='number'&&!Number.isSafeInteger(value)?null:value;
    }
    grouped[row.run_id].push([index+1,minimal]);
  });
  const result=spawnSync('python3',['-I','-c',usageBridge,usageScript],{input:JSON.stringify(grouped),encoding:'utf8',
    timeout:20000,maxBuffer:MAX_BYTES,windowsHide:true});
  if(result.error||result.status!==0)return {status:'unavailable',reason:'usage_reader_unavailable'};
  try{
    const report=JSON.parse(result.stdout),summary=report.summary;
    const complete=summary.observed_calls>0&&!summary.unavailable_calls&&!summary.unresolved_claims&&!summary.invalid_calls&&!summary.invalid_claims;
    return {status:complete?'observed':summary.observed_calls?'partial':'unavailable',...report};
  }catch{return {status:'unavailable',reason:'usage_reader_unavailable'};}
}
function unionDuration(intervals){
  let total=0,end=null;
  for(const [start,stop] of intervals.sort((a,b)=>a[0]-b[0])){
    total+=Math.max(0,stop-Math.max(start,end??start));end=Math.max(end??stop,stop);
  }
  return total;
}
// onStep (closeout bill only): every cm-ai host operation with its attempt, and
// interval [start,end] ms or null when it could not be paired. Rows outside that
// protocol (such as progress rows a model wrote itself) are never reported as gaps.
function timingReport(rows,returnedReviews,onStep=()=>{}){
  const groups=new Map();let unrecognized=0;
  rows.forEach((row,index)=>{
    if(row.event!=='progress'||!['start','complete'].includes(row.phase))return;
    const prd=row.workflow==='cm-prd'&&Number.isSafeInteger(row.segment)&&row.segment>=1;
    // AI host operations have unique ids and no segment; never infer PRD segment 1.
    const ai=row.workflow==='cm-ai'&&!Object.hasOwn(row,'segment')
      &&['developing','checking','verifying','review_starting','reviewing'].includes(row.phase_name)
      &&identifiedTask(row);
    if(!label(row.operation_id)||!label(row.phase_name)||!prd&&!ai){unrecognized++;return;}
    const protocol=ai?'cm-ai-host-operation':'cm-prd-segment';
    const id=key([row.run_id,row.workflow,row.operation_id,row.phase_name,protocol,
      ...(ai?[row.feature,row.task,row.attempt]:[row.segment])]);
    if(!groups.has(id))groups.set(id,{runId:row.run_id,workflow:row.workflow,stage:row.phase_name,protocol,start:[],complete:[]});
    groups.get(id)[row.phase].push({row,index});
  });
  const stages=new Map(),intervalsByRun=new Map(),reviews=[];let incomplete=0,pauses=0,paired=0,combined=0;
  for(const group of groups.values()){
    const {start,complete}=group;
    const report=interval=>{if(group.protocol==='cm-ai-host-operation')onStep({stage:group.stage,attempt:(start[0]??complete[0]).row.attempt,interval});};
    // One entry per review invocation: start = review began, complete = the reviewer's result returned.
    const review=group.protocol==='cm-ai-host-operation'&&group.stage==='review_starting'
      ?(()=>{const row=(start[0]??complete[0]).row;const item={runId:row.run_id,feature:row.feature,task:row.task,attempt:row.attempt,
        operationId:row.operation_id,order:(start[0]??complete[0]).index,durationMs:null,outcome:complete.length===1?complete[0].row.outcome??null:null,reason:null};
        reviews.push(item);return item;})():null;
    if(start.length!==1||complete.length!==1){
      incomplete++;report(null);
      if(review)review.reason=start.length>1||complete.length>1?'duplicate_events':start.length?'end_event_missing':'start_event_missing';
      continue;
    }
    const first=start[0],last=complete[0],a=timestamp(first.row.at),b=timestamp(last.row.at);
    const allowed=group.protocol==='cm-ai-host-operation'?['returned','failed','aborted']:['completed','awaiting_input','blocked'];
    if(a===null||b===null||b<a||first.index>=last.index||!allowed.includes(last.row.outcome)){
      incomplete++;report(null);if(review)review.reason='pair_invalid';continue;
    }
    report([a,b]);
    if(review)review.durationMs=b-a;
    if(review&&last.row.outcome==='returned')returnedReviews.set(last.index,a);
    paired++;if(last.row.outcome==='awaiting_input')pauses++;
    const isCombined=first.row.timing_scope==='combined_host_call'||last.row.timing_scope==='combined_host_call';
    if(isCombined)combined++;
    const id=key([group.runId,group.workflow,group.stage]);
    if(!stages.has(id))stages.set(id,{runId:group.runId,workflow:group.workflow,stage:group.stage,durationMs:0,pairedSegments:0,combinedSegments:0,outcomes:{}});
    const stage=stages.get(id);stage.durationMs+=b-a;stage.pairedSegments++;stage.combinedSegments+=Number(isCombined);
    stage.outcomes[last.row.outcome]=(stage.outcomes[last.row.outcome]??0)+1;
    if(!intervalsByRun.has(group.runId))intervalsByRun.set(group.runId,{workflow:group.workflow,intervals:[]});
    intervalsByRun.get(group.runId).intervals.push([a,b]);
  }
  const runs=[...intervalsByRun.values()],spec=runs.filter(run=>run.workflow==='cm-prd');
  reviews.sort((a,b)=>a.order-b.order);const rounds=new Map();
  const reviewItems=reviews.map(({order,...item})=>{const id=key([item.runId,item.feature,item.task]);
    rounds.set(id,(rounds.get(id)??0)+1);return {...item,round:rounds.get(id)};});
  const reviewObserved=reviewItems.filter(x=>x.durationMs!==null).length;
  return {status:paired?(incomplete||unrecognized?'partial':'observed'):'unavailable',
    pairedSegments:paired,incompleteSegments:incomplete,unrecognizedEvents:unrecognized,closedForInput:pauses,combinedSegments:combined,
    activeIntervalUnionMs:paired?runs.reduce((n,v)=>n+unionDuration(v.intervals),0):null,
    specActiveMs:spec.length?spec.reduce((n,v)=>n+unionDuration(v.intervals),0):null,specRuns:spec.length,
    waitingMs:null,waitingStatus:'unavailable',stages:[...stages.values()],
    reviews:{status:!reviewItems.length?'unavailable':reviewObserved===reviewItems.length?'observed':'partial',
      observed:reviewObserved,unavailable:reviewItems.length-reviewObserved,items:reviewItems,
      scope:'Review start to the reviewer result returning; a missing end event stays unavailable and is never estimated.'},
    scope:'Only matched progress segments; overlapping stages are not additive; gaps and unpaired time are unknown.'};
}
function repetitionReport(rows){
  const groups=new Map();let unrecognized=0;
  for(const row of rows){
    // These are recorded starts/claims, not proof that a command ran or that work was redundant.
    let kind,identity,execution;
    if(row.event==='model_call'&&row.phase==='claimed'){
      kind='model_call_claim';identity=[row.workflow,row.stage,row.role,row.adapter,row.requested_model,row.source,row.purpose];execution=row.call_id;
    }else if(row.event==='test_run'&&row.phase==='start'){
      kind='qa_invocation_start';identity=[row.workflow,row.feature,row.task];execution=row.operation_id;
    }else continue;
    if(!identity.every(label)||!label(execution)){unrecognized++;continue;}
    const id=key([row.run_id,kind,...identity]);
    if(!groups.has(id))groups.set(id,{runId:row.run_id,kind,identity,executions:new Set()});
    groups.get(id).executions.add(execution);
  }
  const repeated=[...groups.values()].filter(x=>x.executions.size>1).map(({executions,...group})=>({...group,count:executions.size,additionalOccurrences:executions.size-1}));
  return {status:groups.size?'observed':'unavailable',groups:repeated,unrecognizedEvents:unrecognized,
    commandReexecution:'unavailable',interpretation:'Repeated recorded starts/claims only; necessity, command equality and waste are not inferred.'};
}
// cm-fix step timing: rows the cm-fix driver writes after each host call has
// closed, into {specs}/.reviews/cm-fix-step-timing/{runId}.jsonl (since 2026-12-01),
// never into the run log. Per operation: the step's own time (host work: tests,
// reviews, applying answers) and the gap before it (the session preparing
// answers between driver calls, or waiting for a person).
const FIX_TOKEN=/^[a-z0-9_]{1,80}$/,FIX_RUN=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Exactly what the writer emits (toISOString), so impossible dates never pass.
const fixInstant=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  &&Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString()===value?Date.parse(value):null;
const fixToken=value=>value===null||typeof value==='string'&&FIX_TOKEN.test(value);
function validFixStep(row){
  const start=fixInstant(row.started_at),end=fixInstant(row.ended_at);
  if(row.diagnostic!==true||row.schema!==2||row.phase!=='complete'||typeof row.run_id!=='string'||!FIX_RUN.test(row.run_id)
    ||typeof row.operation!=='string'||!FIX_TOKEN.test(row.operation)||!['returned','error','failed'].includes(row.outcome)
    ||!fixToken(row.failure)||!fixToken(row.stage_after)||!fixToken(row.state_after)||start===null||end===null||end<start||row.duration_ms!==end-start
    ||!Array.isArray(row.answered)||row.answered.length>20||row.answered.some(kind=>typeof kind!=='string'||!FIX_TOKEN.test(kind)))return null;
  return {runId:row.run_id,operation:row.operation,outcome:row.outcome,start,end};
}
// One timing row as a small step, or null; used while reading, so invalid rows are never kept.
const fixStepFromRow=row=>row&&typeof row==='object'&&!Array.isArray(row)&&row.workflow==='cm-fix'&&row.event==='step_timing'?validFixStep(row):null;
// fixTiming: {steps, invalid} as read from the files (already checked), or raw {rows}.
function fixStepReport(fixTiming,runIds){
  const runs=new Map();let invalid=fixTiming?.invalid??0;const unreadable=fixTiming?.unreadable??0;
  const steps=[...(fixTiming?.steps??[])];
  for(const row of fixTiming?.rows??[]){const step=fixStepFromRow(row);if(step)steps.push(step);else invalid++;}
  for(const step of steps){
    if(!runIds.has(step.runId))continue; // timing of a run not in this analysis (or never started)
    if(!runs.has(step.runId))runs.set(step.runId,[]);runs.get(step.runId).push(step);
  }
  const operations=new Map();let stepMs=0,gapMs=0,overlaps=0;
  for(const [runId,steps] of runs){
    steps.sort((a,b)=>a.start-b.start);let previousEnd=null;
    for(const step of steps){
      const id=key([runId,step.operation]);
      if(!operations.has(id))operations.set(id,{runId,operation:step.operation,stepMs:0,gapMs:0,calls:0,errors:0});
      const entry=operations.get(id);entry.stepMs+=step.end-step.start;entry.calls++;entry.errors+=Number(step.outcome!=='returned');
      stepMs+=step.end-step.start;
      // Overlapping calls leave the gap unknown, never negative.
      if(previousEnd!==null){if(step.start>=previousEnd){entry.gapMs+=step.start-previousEnd;gapMs+=step.start-previousEnd;}else overlaps++;}
      previousEnd=Math.max(previousEnd??step.end,step.end);
    }
  }
  const flawed=invalid||overlaps||unreadable;
  return {status:runs.size?(flawed?'partial':'observed'):invalid||unreadable?'invalid':'unavailable',runs:runs.size,invalidRows:invalid,unreadableFiles:unreadable,
    overlappingCalls:overlaps,stepMs:runs.size?stepMs:null,gapMs:runs.size?gapMs:null,operations:[...operations.values()],
    scope:'Only steps run through the cm-fix driver; before the first timed step and after the last are not covered; a gap may include waiting for a person.'};
}
// Session coding time in conversation mode (recorded since 2026-12-10): the
// single-task driver writes session_handoff when it hands code work back to the
// session; the run's next cm-ai host operation (a progress start) ends that work.
// Repeated hand-overs before the same operation keep the first. A hand-over with
// no later operation stays unpaired (abandoned, still running, or the log ends).
// Batches: the batch driver writes the same row for member stops (revision, repair);
// a conversation-mode batch plan writes one batch row (scope:"batch", member_runs)
// whose first-round work ends at the first host operation of any member run.
const SESSION_KINDS=['develop','revision','continuation','repair'];
// onStep: as in timingReport, with the hand-over's work kind instead of a stage.
function sessionWorkReport(rows,onStep=()=>{}){
  const open=new Map(),batches=new Map(),kinds=Object.fromEntries(SESSION_KINDS.map(kind=>[kind,{count:0,totalMs:0}]));
  let paired=0,invalid=0,merged=0,total=0,longest=0;
  const step=(handoff,interval=null)=>onStep({kind:handoff.kind,attempt:handoff.attempt,interval});
  const reject=row=>{invalid++;step({kind:row.work_kind,attempt:row.attempt});};
  const close=(handoff,at)=>{
    if(at===null||at<handoff.at){invalid++;step(handoff);return;}
    step(handoff,[handoff.at,at]);
    const ms=at-handoff.at;paired++;total+=ms;longest=Math.max(longest,ms);
    kinds[handoff.kind].count++;kinds[handoff.kind].totalMs+=ms;
  };
  for(const row of rows){
    if(row.workflow!=='cm-ai')continue;
    if(row.event==='session_handoff'){
      const at=timestamp(row.at);
      if(row.scope==='batch'){
        if(row.phase!=='handed_over'||row.work_kind!=='develop'||!label(row.feature)||at===null||!Array.isArray(row.member_runs)
          ||!row.member_runs.length||row.member_runs.length>64||!row.member_runs.every(label)){reject(row);continue;}
        if(batches.has(row.run_id)){merged++;continue;}
        batches.set(row.run_id,{at,kind:'develop',runs:new Set(row.member_runs)});continue;
      }
      if(row.phase!=='handed_over'||!identifiedTask(row)||!SESSION_KINDS.includes(row.work_kind)||at===null){reject(row);continue;}
      const id=key([row.run_id,row.feature,row.task]);
      if(open.has(id)){merged++;continue;}
      open.set(id,{at,kind:row.work_kind,attempt:row.attempt});continue;
    }
    if(row.event!=='progress'||row.phase!=='start'||!identifiedTask(row))continue;
    const at=timestamp(row.at);
    for(const [batch,handoff] of batches)if(handoff.runs.has(row.run_id)){batches.delete(batch);close(handoff,at);}
    const id=key([row.run_id,row.feature,row.task]),handoff=open.get(id);
    if(!handoff)continue;
    open.delete(id);close(handoff,at);
  }
  const unpaired=open.size+batches.size;
  for(const handoff of [...open.values(),...batches.values()])step(handoff);
  return {status:paired?(invalid||unpaired?'partial':'observed'):invalid||unpaired?'partial':'unavailable',
    paired,unpaired,invalid,mergedHandoffs:merged,totalMs:paired?total:null,longestMs:paired?longest:null,kinds,
    scope:'From the driver handing code work to the session until that run\'s next host operation; includes any time the session waited for a person; a batch\'s first round is shared by its members and counted once; runs before 2026-12-10 are not covered.'};
}
// Process facts recorded since 2026-11-28; older logs simply have none of them.
function processReport(rows){
  const waits=[],kinds={};let approvals=0;
  const returned=new Set();let reused=0;
  const reopens={},causeRecords=new Set();let reopenRows=0;
  for(const row of rows){
    if(row.event==='spec_approval'&&row.phase==='written'){
      approvals++;if(label(row.approval_kind))kinds[row.approval_kind]=(kinds[row.approval_kind]??0)+1;
      if(Number.isSafeInteger(row.wait_ms)&&row.wait_ms>=0)waits.push(row.wait_ms);
    }else if(row.event==='progress'&&row.phase==='complete'&&row.workflow==='cm-ai'&&row.phase_name==='checking'
      &&row.outcome==='returned'&&label(row.operation_id)){
      returned.add(key([row.run_id,row.operation_id]));
    }else if(row.event==='check_reuse'&&row.phase==='reused'){
      reused++;
    }else if(row.event==='supersede'){
      reopenRows++;
    }else if(row.event==='supersede_cause'&&label(row.record_digest)&&row.causes&&typeof row.causes==='object'&&!Array.isArray(row.causes)){
      const id=key([row.run_id,row.record_digest]);if(causeRecords.has(id))continue;causeRecords.add(id);
      for(const [cause,count] of Object.entries(row.causes))
        if(label(cause)&&Number.isSafeInteger(count)&&count>0)reopens[cause]=(reopens[cause]??0)+count;
    }
  }
  waits.sort((a,b)=>a-b);
  return {
    approvals:{status:approvals?'observed':'unavailable',count:approvals,kinds,observedWaits:waits.length,
      totalWaitMs:waits.length?waits.reduce((n,v)=>n+v,0):null,medianWaitMs:waits.length?waits[Math.floor((waits.length-1)/2)]:null,
      maxWaitMs:waits.length?waits.at(-1):null},
    checks:{status:returned.size||reused?'observed':'unavailable',returnedCheckCalls:returned.size,reusedBatches:reused},
    reopens:{status:reopenRows?'observed':'unavailable',count:reopenRows,recordedCauses:causeRecords.size,causes:reopens},
  };
}
const checkId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
function validCheckCommand(row){
  if(row.workflow!=='cm-ai'||row.phase!=='complete'||row.node!=='N3'||row.diagnostic!==true
    ||!label(row.run_id)||!identifiedTask(row)||!checkId(row.check_id)||!label(row.batch_id)
    ||!Number.isSafeInteger(row.duration_ms)||row.duration_ms<0
    ||row.event_id!==undefined&&!label(row.event_id))return false;
  if(Object.hasOwn(row,'same_execution_as')&&(!checkId(row.same_execution_as)||row.same_execution_as===row.check_id
    ||row.outcome!=='passed'||row.duration_ms!==0))return false;
  return row.outcome==='unavailable'?row.exit_code===null:
    row.outcome==='passed'?row.exit_code===0:
      row.outcome==='failed'&&Number.isSafeInteger(row.exit_code)&&row.exit_code>0;
}
const checkReasons={after_develop:'开发后首轮',after_changes_requested:'审查退回后重跑',completion_recheck:'完成前复查',
  same_attempt_rerun:'同轮重跑',unknown:'原因未知'};
function checkCommandReport(rows,returnedReviews,invalid){
  const starts=new Map(),batches=new Map(),commands=new Map(),timeline=[];
  const reasons=Object.fromEntries(Object.keys(checkReasons).map(reason=>[reason,{batches:0,totalMs:0}]));
  for(const [index,row] of rows.entries()){
    if(row.workflow!=='cm-ai'||!identifiedTask(row))continue;
    const attempt=taskAttempt(row);
    if(row.event==='progress'){
      if(row.phase_name==='checking'&&row.phase==='start'&&label(row.operation_id)){
        const id=key([attempt,row.operation_id]);
        starts.set(id,starts.has(id)?null:index);
      }
      if(row.phase_name==='review_starting'&&['start','complete'].includes(row.phase))timeline.push({index,attempt});
      continue;
    }
    if(row.event!=='check_command')continue;
    const id=key([attempt,row.batch_id]);
    if(!batches.has(id))batches.set(id,{index,attempt,round:row.attempt,at:timestamp(row.at),checks:new Set(),totalMs:0});
    const batch=batches.get(id);
    if(batch.checks.has(row.check_id)){invalid++;continue;}
    batch.checks.add(row.check_id);
    batch.totalMs+=row.duration_ms;
    if(!commands.has(row.check_id))commands.set(row.check_id,{checkId:row.check_id,count:0,failed:0,totalMs:0});
    const command=commands.get(row.check_id);
    command.count++;command.failed+=Number(row.outcome==='failed');command.totalMs+=row.duration_ms;
  }
  // The existing check-start row anchors the batch to its request even if the
  // asynchronous command rows reach disk after the review has already returned.
  for(const [id,batch] of batches){
    const start=starts.get(id);
    timeline.push({index:start??batch.index,attempt:batch.attempt,batch,anchored:start!=null});
  }
  const attempts=new Map();
  for(const {index,attempt,batch,anchored} of timeline.sort((a,b)=>a.index-b.index)){
    if(!attempts.has(attempt))attempts.set(attempt,{batches:0,reviewSeen:false,reviewStartedAt:null});
    const state=attempts.get(attempt);
    if(!batch){
      state.reviewSeen=true;
      if(returnedReviews.has(index))state.reviewStartedAt=returnedReviews.get(index);
      continue;
    }
    let reason='unknown';
    if(state.reviewStartedAt!==null){
      if(anchored||batch.at===null||batch.at>state.reviewStartedAt)reason='completion_recheck';
    }else if(!state.reviewSeen){
      reason=state.batches?'same_attempt_rerun':batch.round===1?'after_develop':'after_changes_requested';
    }
    state.batches++;
    reasons[reason].batches++;
    reasons[reason].totalMs+=batch.totalMs;
  }
  const items=[...commands.values()].sort((a,b)=>b.totalMs-a.totalMs||a.checkId.localeCompare(b.checkId))
    .map(item=>({...item,averageMs:item.totalMs/item.count}));
  return {status:items.length?(invalid?'partial':'observed'):invalid?'invalid':'unavailable',invalid,items,reasons};
}
// The rows one analysis may use: valid, one per event id, of the selected run.
function selectRunRows(input,runId){
  if(!Array.isArray(input)||input.length>MAX_ROWS||runId!==null&&!label(runId))fail();
  const seen=new Map(),rows=[];let historicalRows=0,duplicates=0,invalidChecks=0;
  for(const row of input){
    if(!row||typeof row!=='object'||Array.isArray(row))fail();
    if(!label(row.run_id)){
      historicalRows++;
      if(runId===null&&row.event==='check_command')invalidChecks++;
      continue;
    }
    if(row.event==='check_command'&&!validCheckCommand(row)){
      if(runId===null||row.run_id===runId)invalidChecks++;
      continue;
    }
    if(row.event_id!==undefined){
      if(!label(row.event_id))fail();
      const id=row.event_id,encoded=JSON.stringify(row);
      if(seen.has(id)){if(seen.get(id)!==encoded)fail();if(runId===null||row.run_id===runId)duplicates++;continue;}seen.set(id,encoded);
    }
    if(runId===null||row.run_id===runId)rows.push(row);
  }
  if(runId!==null&&!rows.length&&!invalidChecks)throw Object.assign(new Error('run_analysis_run_not_found'),{code:'run_analysis_run_not_found'});
  return {rows,historicalRows,duplicates,invalidChecks};
}
export function analyzeRunRows(input,{runId=null,fixTiming=null}={}){
  const {rows,historicalRows,duplicates,invalidChecks}=selectRunRows(input,runId);
  const runs=new Set(rows.map(x=>x.run_id));
  const returnedReviews=new Map(),timing=timingReport(rows,returnedReviews),checkCommands=checkCommandReport(rows,returnedReviews,invalidChecks);
  const usage=usageReport(rows),repetitions=repetitionReport(rows),process=processReport(rows),fixSteps=fixStepReport(fixTiming,runs);
  const sessionWork=sessionWorkReport(rows);
  return {schemaVersion:1,source:'specs-local-log',readOnly:true,runs:[...runs],
    rows:rows.length,ignoredHistoricalRows:historicalRows,deduplicatedEvents:duplicates,
    usage,timing,repetitions,process,fixSteps,checkCommands,sessionWork,
    authority:'Diagnostic observations only; no acceptance, completion, deployment or permission decision.'};
}
function readRunRows(specs){
  let count=0;
  return readStableLogRows(path.join(specs,'运行日志.jsonl'),()=>{if(++count>MAX_ROWS)fail();return true;},'run_analysis_log_unavailable',{maxBytes:MAX_BYTES});
}
export function inspectRunAnalysis({specs,runId=null}){
  const rows=readRunRows(specs);
  // Timing files are separate and optional: an unsafe or changing one is counted, never fatal.
  const fixTiming=readFixStepTimingFiles(specs,runId===null?null:[runId],{toStep:fixStepFromRow,
    readRows:(file,{maxBytes,select})=>readStableLogRows(file,select,'run_analysis_timing_unavailable',{maxBytes})});
  return analyzeRunRows(rows,{runId,fixTiming});
}
// Closeout bill: three plain lines after the completion summary of one finished
// run. Timing only (never the usage report, which starts Python), read-only, and
// never an error: an unreadable log or a run without any timed step gives no lines.
const durationText=ms=>{
  const seconds=Math.round(ms/1000),minutes=Math.floor(seconds/60);
  return ms<1000?'不到 1 秒':seconds<60?`${seconds} 秒`:minutes<60?`${minutes} 分 ${seconds%60} 秒`:`${Math.floor(minutes/60)} 小时 ${minutes%60} 分`;
};
export function closeoutTimeLines({specs,runId}){
  try{
    if(!label(runId))return [];
    const {rows}=selectRunRows(readRunRows(specs),runId);
    const code={intervals:[],missing:0,session:false},rework={intervals:[],missing:0,session:false};let firstRoundTimed=false;
    // A reviewer's run, or anything done after a review sent the work back.
    const add=({stage,kind,attempt,interval})=>{
      const part=['review_starting','reviewing'].includes(stage)||['revision','continuation'].includes(kind)||attempt>1?rework:code;
      if(kind==='develop'&&interval)firstRoundTimed=true;
      if(!interval){part.missing++;return;}
      part.intervals.push(interval);if(kind)part.session=true;
    };
    const {reviews}=timingReport(rows,new Map(),add);sessionWorkReport(rows,add);
    if(!code.intervals.length&&!rework.intervals.length)return [];
    const line=(name,{intervals,missing,session},notes=[])=>{
      const shown=[...notes,...(session?['含会话停下等人的时间']:[]),...(missing?[`另有 ${missing} 步缺起止时间，未计入`]:[])];
      return `耗时｜${name}：${intervals.length?durationText(unionDuration(intervals)):'无记录'}${shown.length?`（${shown.join('；')}）`:''}`;
    };
    // The log shows only whether a review call returned, never whether it returned a
    // verdict: a worker that could not start also returns, with a failed status.
    const returned=reviews.items.filter(item=>item.outcome==='returned').length,without=reviews.items.length-returned;
    return [line('准备与读规则',{intervals:[],missing:0}),
      line('写代码与跑检查',code,code.intervals.length&&!firstRoundTimed?['如果代码是在当前会话里写的，首轮写代码的时间没有记录，未计入']:[]),
      line('审查与打回返工',rework,rework.intervals.length||without?[`审查调用返回 ${returned} 次${without?`，另有 ${without} 次没有返回`:''}`]:[])+'；QA 和收尾不在这三行内'];
  }catch{return [];}
}
export function runAnalysisLines(report){
  const lines=[`CM 运行分析：${report.runs.length} 个运行，${report.rows} 条记录（只读）`];
  const u=report.usage,s=u.summary;
  lines.push(`Token：${u.status}${s?`；已观测调用 ${s.observed_calls}，缺失 ${s.unavailable_calls}，未闭合 ${s.unresolved_claims}，无效 ${s.invalid_calls+s.invalid_claims}`:''}`);
  if(s?.observed_calls)lines.push(`已观测 Token 小计：input ${s.input_tokens}，output ${s.output_tokens}；不是缺失调用的估算。`);
  if(s&&!s.observed_calls&&!s.unavailable_calls&&!s.unresolved_claims&&!s.invalid_calls&&!s.invalid_claims)
    lines.push('Token 说明：日志里没有模型用量记录，原因未知（可能是当前会话模式不上报用量，或还没有模型调用）；不估算。');
  const t=report.timing;
  lines.push(`阶段耗时：${t.status}；完整配对 ${t.pairedSegments}，未配对/无效 ${t.incompleteSegments+t.unrecognizedEvents}`);
  if(t.activeIntervalUnionMs!==null)lines.push(`已观测活动区间并集：${t.activeIntervalUnionMs} ms；等待时长未知，重叠阶段不相加。`);
  const stageName=stage=>stage==='review_starting'?'审查（review_starting）':stage;
  for(const stage of t.stages)lines.push(`${stage.runId} / ${stageName(stage.stage)}：${stage.durationMs} ms${stage.combinedSegments?'（含共享调用区间）':''}；结束事件 ${Object.entries(stage.outcomes).map(([outcome,count])=>`${outcome}=${count}`).join(', ')}`);
  const r=t.reviews;
  lines.push(r.items.length?`审查耗时（审查调用从开始到结束，含失败或中断）：已配对 ${r.observed} 次，不可用 ${r.unavailable} 次`:'审查耗时：未记录');
  const missing={end_event_missing:'日志缺结束事件',start_event_missing:'日志缺开始事件',duplicate_events:'同一次审查有重复事件',pair_invalid:'开始与结束无法配对'};
  for(const item of r.items)lines.push(`${item.runId} / ${item.task} 第 ${item.round} 次审查：`
    +(item.durationMs!==null?`${item.durationMs} ms（结束事件 ${item.outcome}）`:`unavailable（${missing[item.reason]}，不估算）`));
  if(t.specActiveMs!==null)lines.push(`规格阶段已观测活动时长：${t.specActiveMs} ms（${t.specRuns} 个规格运行）`);
  const f=report.fixSteps;
  if(f.status!=='unavailable'){
    const min=value=>`${(value/60000).toFixed(1)} 分钟`;
    lines.push(f.runs?`cm-fix 步骤耗时：${f.status}；各调用耗时合计 ${min(f.stepMs)}，步骤之间（会话准备答案或等人）${min(f.gapMs)}`
      :`cm-fix 步骤耗时：${f.status}`);
    if(f.invalidRows||f.overlappingCalls||f.unreadableFiles)lines.push(`cm-fix 计时：无效记录 ${f.invalidRows} 条，读不了的计时文件 ${f.unreadableFiles} 个，重叠调用 ${f.overlappingCalls} 次（重叠处不计间隔，耗时合计会重复计重叠部分）`);
    for(const step of f.operations)lines.push(`${step.runId} / ${step.operation}：调用耗时 ${min(step.stepMs)}，之前 ${min(step.gapMs)}；${step.calls} 次${step.errors?`，出错或中断 ${step.errors} 次`:''}`);
    if(f.runs)lines.push('只统计经 cm-fix 驾驶员执行的步骤；第一步之前、最后一步之后不在统计内。');
  }
  const w=report.sessionWork,minutes=value=>`${(value/60000).toFixed(1)} 分钟`;
  const kindName={develop:'首轮开发',revision:'审查退回后修改',continuation:'第三次受控审查前补正',repair:'交付被拦后修复'};
  if(w.status==='unavailable')lines.push('会话写代码：未记录（2026-12-10 之前的运行不记）');
  else{
    lines.push(`会话写代码（交给会话到下一次宿主操作，含会话等人的时间）：${w.status}；已配对 ${w.paired} 次${w.paired?`，合计 ${minutes(w.totalMs)}，最长 ${minutes(w.longestMs)}`:''}；未配对 ${w.unpaired} 次，无效 ${w.invalid} 条`);
    for(const [kind,item] of Object.entries(w.kinds))if(item.count)lines.push(`${kindName[kind]}：${item.count} 次，合计 ${minutes(item.totalMs)}`);
  }
  const p=report.process;
  lines.push(p.approvals.count?`规格审批：${p.approvals.count} 次；已记录等待 ${p.approvals.observedWaits} 次，合计 ${p.approvals.totalWaitMs??'未知'} ms，中位 ${p.approvals.medianWaitMs??'未知'} ms，最长 ${p.approvals.maxWaitMs??'未知'} ms`
    :'规格审批：未记录');
  lines.push(p.checks.status==='unavailable'?'检查：未记录'
    :`检查：调用正常返回 ${p.checks.returnedCheckCalls} 次（不等于命令全部执行），完成前复用 ${p.checks.reusedBatches} 批`);
  const c=report.checkCommands;
  if(c.status==='unavailable')lines.push('检查明细：本日志没有逐条检查记录（该功能上线前的运行）');
  else{
    lines.push(`检查明细（总耗时前 5 项，无效记录 ${c.invalid} 条）`);
    for(const item of c.items.slice(0,5))lines.push(`${item.checkId}：${item.count} 次，失败 ${item.failed} 次，总计 ${item.totalMs} ms，平均 ${Math.round(item.averageMs)} ms`);
    for(const [reason,summary] of Object.entries(c.reasons))
      lines.push(`${checkReasons[reason]}：${summary.batches} 批，命令合计 ${summary.totalMs} ms`);
  }
  lines.push(p.reopens.count?`重开：${p.reopens.count} 次；记录了原因的 ${p.reopens.recordedCauses} 次${p.reopens.recordedCauses?`，旧运行结束原因 ${Object.entries(p.reopens.causes).map(([cause,count])=>`${cause}=${count}`).join(', ')}`:''}`:'重开：未记录');
  lines.push(`重复启动/调用声明组：${report.repetitions.groups.length}；未判断必要性，${
    c.items.length?'命令文本是否相同未知。':'测试命令重复执行次数未知。'}`);
  for(const group of report.repetitions.groups)lines.push(`${group.runId} / ${group.kind} / ${group.identity.join(' / ')}：${group.count} 次`);
  lines.push('分析不改变验收、检查、重试或完成门禁。');return lines;
}
