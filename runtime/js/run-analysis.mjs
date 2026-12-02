// Read-only analysis of one stable authoritative specs log; never execution authority.
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readStableLogRows} from './cm-ai/log-rows.mjs';
import {readFixStepTiming} from './cm-fix/step-timing.mjs';
import fs from 'node:fs';

const MAX_BYTES=32*1024*1024,MAX_ROWS=100000;
const label=value=>typeof value==='string'&&value.length>0&&value.length<=128
  &&!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
const key=parts=>JSON.stringify(parts);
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
function timingReport(rows){
  const groups=new Map();let unrecognized=0;
  rows.forEach((row,index)=>{
    if(row.event!=='progress'||!['start','complete'].includes(row.phase))return;
    const prd=row.workflow==='cm-prd'&&Number.isSafeInteger(row.segment)&&row.segment>=1;
    // AI host operations have unique ids and no segment; never infer PRD segment 1.
    const ai=row.workflow==='cm-ai'&&!Object.hasOwn(row,'segment')
      &&['developing','checking','verifying','review_starting','reviewing'].includes(row.phase_name)
      &&label(row.feature)&&label(row.task)&&Number.isSafeInteger(row.attempt)&&row.attempt>=1;
    if(!label(row.operation_id)||!label(row.phase_name)||!prd&&!ai){unrecognized++;return;}
    const protocol=ai?'cm-ai-host-operation':'cm-prd-segment';
    const id=key([row.run_id,row.workflow,row.operation_id,row.phase_name,protocol,
      ...(ai?[row.feature,row.task,row.attempt]:[row.segment])]);
    if(!groups.has(id))groups.set(id,{runId:row.run_id,workflow:row.workflow,stage:row.phase_name,protocol,start:[],complete:[]});
    groups.get(id)[row.phase].push({row,index});
  });
  const stages=new Map(),intervalsByRun=new Map();let incomplete=0,pauses=0,paired=0,combined=0;
  for(const group of groups.values()){
    const {start,complete}=group;
    if(start.length!==1||complete.length!==1){incomplete++;continue;}
    const first=start[0],last=complete[0],a=timestamp(first.row.at),b=timestamp(last.row.at);
    const allowed=group.protocol==='cm-ai-host-operation'?['returned','failed','aborted']:['completed','awaiting_input','blocked'];
    if(a===null||b===null||b<a||first.index>=last.index||!allowed.includes(last.row.outcome)){
      incomplete++;continue;
    }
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
  return {status:paired?(incomplete||unrecognized?'partial':'observed'):'unavailable',
    pairedSegments:paired,incompleteSegments:incomplete,unrecognizedEvents:unrecognized,closedForInput:pauses,combinedSegments:combined,
    activeIntervalUnionMs:paired?runs.reduce((n,v)=>n+unionDuration(v.intervals),0):null,
    specActiveMs:spec.length?spec.reduce((n,v)=>n+unionDuration(v.intervals),0):null,specRuns:spec.length,
    waitingMs:null,waitingStatus:'unavailable',stages:[...stages.values()],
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
// cm-fix step timing: the host's own per-run file (.reviews/fix-step-timing),
// recorded since 2026-12-01. Per operation: host time (the call minus waits for
// the session), session time inside the call (diagnosis/edits it answered), and
// the gap before the call (session work between calls, or waiting for a person).
const FIX_TOKEN=/^[a-z0-9_]{1,80}$/,FIX_RUN=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const fixRunId=value=>typeof value==='string'&&FIX_RUN.test(value);
// Exactly what the writer emits (toISOString), so impossible dates never pass.
const fixInstant=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  &&Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString()===value?Date.parse(value):null;
const ms=value=>Number.isSafeInteger(value)&&value>=0;
function validFixStep(row,runId){
  const start=fixInstant(row.started_at),end=fixInstant(row.ended_at);
  const waits=row.session_waits;
  if(row.schema!==1||row.run_id!==runId||typeof row.operation!=='string'||!FIX_TOKEN.test(row.operation)
    ||!['returned','failed'].includes(row.outcome)||row.stage_after!==null&&!(typeof row.stage_after==='string'&&FIX_TOKEN.test(row.stage_after))
    ||start===null||end===null||end<start||row.duration_ms!==end-start||!ms(row.session_wait_ms)||row.session_wait_ms>row.duration_ms
    ||!waits||typeof waits!=='object'||Array.isArray(waits)
    ||Object.entries(waits).some(([kind,value])=>!FIX_TOKEN.test(kind)||!ms(value))
    ||Object.values(waits).reduce((n,v)=>n+v,0)!==row.session_wait_ms)return null;
  return {operation:row.operation,outcome:row.outcome,start,end,wait:row.session_wait_ms};
}
function fixStepReport(rows,fixTiming){
  const runIds=[...new Set(rows.filter(row=>row.workflow==='cm-fix'&&fixRunId(row.run_id)).map(row=>row.run_id))];
  const operations=new Map();let invalid=0,overlaps=0,runs=0,hostMs=0,sessionMs=0,gapMs=0;
  for(const runId of runIds){
    const timing=fixTiming?.[runId];if(!timing)continue;
    invalid+=timing.invalidLines;
    const steps=[];
    for(const row of timing.rows){const step=validFixStep(row,runId);if(step)steps.push(step);else invalid++;}
    if(!steps.length)continue;runs++;
    steps.sort((a,b)=>a.start-b.start);let previousEnd=null;
    for(const step of steps){
      const id=key([runId,step.operation]);
      if(!operations.has(id))operations.set(id,{runId,operation:step.operation,hostMs:0,sessionMs:0,gapMs:0,calls:0,failed:0});
      const entry=operations.get(id),host=step.end-step.start-step.wait;
      entry.hostMs+=host;entry.sessionMs+=step.wait;entry.calls++;entry.failed+=Number(step.outcome==='failed');
      hostMs+=host;sessionMs+=step.wait;
      // Overlapping calls leave the gap unknown, never negative.
      if(previousEnd!==null){if(step.start>=previousEnd){entry.gapMs+=step.start-previousEnd;gapMs+=step.start-previousEnd;}else overlaps++;}
      previousEnd=Math.max(previousEnd??step.end,step.end);
    }
  }
  return {status:runs?(invalid||overlaps?'partial':'observed'):invalid?'invalid':'unavailable',runs,invalidRows:invalid,overlappingCalls:overlaps,
    hostMs:runs?hostMs:null,sessionInCallMs:runs?sessionMs:null,gapMs:runs?gapMs:null,operations:[...operations.values()],
    scope:'Before the first timed call and after the last one is not covered; a gap may include waiting for a person; overlapping calls are summed per call.'};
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
export function analyzeRunRows(input,{runId=null,fixTiming=null}={}){
  if(!Array.isArray(input)||input.length>MAX_ROWS||runId!==null&&!label(runId))fail();
  const seen=new Map(),rows=[];let historicalRows=0,duplicates=0;
  for(const row of input){
    if(!row||typeof row!=='object'||Array.isArray(row))fail();
    if(!label(row.run_id)){historicalRows++;continue;}
    if(row.event_id!==undefined){
      if(!label(row.event_id))fail();
      const id=row.event_id,encoded=JSON.stringify(row);
      if(seen.has(id)){if(seen.get(id)!==encoded)fail();if(runId===null||row.run_id===runId)duplicates++;continue;}seen.set(id,encoded);
    }
    if(runId===null||row.run_id===runId)rows.push(row);
  }
  if(runId!==null&&!rows.length)throw Object.assign(new Error('run_analysis_run_not_found'),{code:'run_analysis_run_not_found'});
  const usage=usageReport(rows),timing=timingReport(rows),repetitions=repetitionReport(rows),process=processReport(rows),fixSteps=fixStepReport(rows,fixTiming);
  return {schemaVersion:1,source:'specs-local-log',readOnly:true,runs:[...new Set(rows.map(x=>x.run_id))],
    rows:rows.length,ignoredHistoricalRows:historicalRows,deduplicatedEvents:duplicates,
    usage,timing,repetitions,process,fixSteps,
    authority:'Diagnostic observations only; no acceptance, completion, deployment or permission decision.'};
}
export function inspectRunAnalysis({specs,runId=null}){
  let count=0;
  const rows=readStableLogRows(path.join(specs,'运行日志.jsonl'),()=>{if(++count>MAX_ROWS)fail();return true;},'run_analysis_log_unavailable',{maxBytes:MAX_BYTES});
  const fixTiming=Object.create(null);
  for(const row of rows)if(row?.workflow==='cm-fix'&&fixRunId(row.run_id)&&(runId===null||row.run_id===runId)&&!fixTiming[row.run_id])
    fixTiming[row.run_id]=readFixStepTiming(fs.realpathSync(specs),row.run_id);
  return analyzeRunRows(rows,{runId,fixTiming});
}
export function runAnalysisLines(report){
  const lines=[`CM 运行分析：${report.runs.length} 个运行，${report.rows} 条记录（只读）`];
  const u=report.usage,s=u.summary;
  lines.push(`Token：${u.status}${s?`；已观测调用 ${s.observed_calls}，缺失 ${s.unavailable_calls}，未闭合 ${s.unresolved_claims}，无效 ${s.invalid_calls+s.invalid_claims}`:''}`);
  if(s?.observed_calls)lines.push(`已观测 Token 小计：input ${s.input_tokens}，output ${s.output_tokens}；不是缺失调用的估算。`);
  const t=report.timing;
  lines.push(`阶段耗时：${t.status}；完整配对 ${t.pairedSegments}，未配对/无效 ${t.incompleteSegments+t.unrecognizedEvents}`);
  if(t.activeIntervalUnionMs!==null)lines.push(`已观测活动区间并集：${t.activeIntervalUnionMs} ms；等待时长未知，重叠阶段不相加。`);
  for(const stage of t.stages)lines.push(`${stage.runId} / ${stage.stage}：${stage.durationMs} ms${stage.combinedSegments?'（含共享调用区间）':''}；结束事件 ${Object.entries(stage.outcomes).map(([outcome,count])=>`${outcome}=${count}`).join(', ')}`);
  if(t.specActiveMs!==null)lines.push(`规格阶段已观测活动时长：${t.specActiveMs} ms（${t.specRuns} 个规格运行）`);
  const f=report.fixSteps;
  if(f.status!=='unavailable'){
    const min=value=>`${(value/60000).toFixed(1)} 分钟`;
    lines.push(f.runs?`cm-fix 步骤耗时：${f.status}；宿主执行 ${min(f.hostMs)}，调用中等会话 ${min(f.sessionInCallMs)}，调用之间（会话自己干活或等人）${min(f.gapMs)}`
      :`cm-fix 步骤耗时：${f.status}`);
    if(f.invalidRows||f.overlappingCalls)lines.push(`cm-fix 计时：无效记录 ${f.invalidRows} 条，重叠调用 ${f.overlappingCalls} 次（重叠处不计间隔）`);
    for(const step of f.operations)lines.push(`${step.runId} / ${step.operation}：宿主 ${min(step.hostMs)}，等会话 ${min(step.sessionMs)}，调用前 ${min(step.gapMs)}；调用 ${step.calls} 次${step.failed?`，失败 ${step.failed} 次`:''}`);
    if(f.runs)lines.push('第一次计时调用之前、最后一次之后的时间不在统计内。');
  }
  const p=report.process;
  lines.push(p.approvals.count?`规格审批：${p.approvals.count} 次；已记录等待 ${p.approvals.observedWaits} 次，合计 ${p.approvals.totalWaitMs??'未知'} ms，中位 ${p.approvals.medianWaitMs??'未知'} ms，最长 ${p.approvals.maxWaitMs??'未知'} ms`
    :'规格审批：未记录');
  lines.push(p.checks.status==='unavailable'?'检查：未记录'
    :`检查：调用正常返回 ${p.checks.returnedCheckCalls} 次（不等于命令全部执行），完成前复用 ${p.checks.reusedBatches} 批`);
  lines.push(p.reopens.count?`重开：${p.reopens.count} 次；记录了原因的 ${p.reopens.recordedCauses} 次${p.reopens.recordedCauses?`，旧运行结束原因 ${Object.entries(p.reopens.causes).map(([cause,count])=>`${cause}=${count}`).join(', ')}`:''}`:'重开：未记录');
  lines.push(`重复启动/调用声明组：${report.repetitions.groups.length}；未判断必要性，测试命令重复执行次数未知。`);
  for(const group of report.repetitions.groups)lines.push(`${group.runId} / ${group.kind} / ${group.identity.join(' / ')}：${group.count} 次`);
  lines.push('分析不改变验收、检查、重试或完成门禁。');return lines;
}
