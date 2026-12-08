// Project-level view of every approved feature's latest N6 QA, read from the
// authoritative specs log. Read-only: it names what has not passed; it never
// reruns, repairs, supersedes or reinterprets a QA result.
import fs from 'node:fs';
import path from 'node:path';
import {scanRows} from './log-rows.mjs';
import {isExternalQaSkip,externalQaClosesFeature} from './qa-external-policy.mjs';

const LABELS={qa_failed:'最新一轮 FAIL',qa_blocked:'最新一轮 BLOCKED',qa_decision_blocked:'QA 决策阻塞',
  qa_not_run:'已触发但未执行',qa_execution_unknown:'执行结果未知',qa_pending:'旧结果已作废，待下一轮',
  qa_missing:'任务已全部完成，但没有 QA 记录',qa_skipped:'任务已全部完成，但最新 QA 决策为跳过',
  qa_periodic_only:'任务已全部完成，但最新 QA 是定期 QA，浏览器用例未执行',
  qa_policy_skip_unverified:'按策略 qa:"external" 的功能收尾跳过无法核实'};
const cache=new Map();

// One pass: the latest decision per feature, and the test_run rows bound to it.
function readFeatureQa(specsDir){
  const log=path.join(path.resolve(specsDir),'运行日志.jsonl');
  let stat;
  try{stat=fs.lstatSync(log);}catch(error){if(error.code==='ENOENT')return new Map();throw error;}
  const key=[log,stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
  if(cache.has(key))return cache.get(key);
  const decisions=new Map(),runs=[];
  scanRows(log,row=>{
    if(row?.schema_version!==1||row.workflow!=='cm-ai'||row.node!=='N6'||typeof row.feature!=='string')return;
    if(row.event==='qa')decisions.set(row.feature,row);
    else if(row.event==='test_run')runs.push(row);
  });
  const result=new Map([...decisions].map(([feature,decision])=>[feature,{decision,
    runs:runs.filter(row=>row.feature===feature&&row.run_id===decision.run_id&&row.repository_id===decision.repository_id
      &&row.task===decision.task&&row.package_digest===decision.package_digest&&row.qa_decision_id===decision.decision_id)}]));
  cache.clear();cache.set(key,result);
  return result;
}

// Row-level reading for warnings. The strict owner validator replaces it via
// `inspect` wherever a result gates run_done.
function latestRound(runs){
  const start=runs.filter(row=>row.phase==='start').at(-1);
  if(!start)return 'qa_not_run';
  const rows=runs.filter(row=>row.operation_id===start.operation_id);
  if(rows.some(row=>['superseded','abandoned'].includes(row.phase)))return 'qa_pending';
  const complete=rows.find(row=>row.phase==='complete');
  if(!complete)return 'qa_execution_unknown';
  const result=String(complete.result).toUpperCase();
  return ['PASS','PASSED'].includes(result)?null:['FAIL','FAILED'].includes(result)?'qa_failed':'qa_blocked';
}

// features: admission summaries {name,pending}. The latest QA decision of each
// feature (from any run but the caller's own) must not have failed. A skip is
// fine while tasks remain; a terminal feature (pending 0) must end in its
// feature-completion QA with a completed PASS. N6 cannot be switched off in the
// JS flow, so a terminal feature with no QA rows, or whose latest decision is a
// skip, was finished outside it and is reported rather than trusted.
// verifyPolicySkip: the strict owner check of a skip by policy qa:"external"
// (qa-external-evidence.mjs explainExternalQaSkip: true or the reason), passed wherever
// the result gates run_done; without it the row is read as written, for warnings only.
export function outstandingFeatureQa({specsDir,features,currentRunId=null,inspect=null,verifyPolicySkip=null}){
  const outstanding=[],qa=readFeatureQa(specsDir);
  // A finished feature's skip by policy: null when it closes the feature, else why not.
  // A mid-feature skip is an ordinary skip; a feature-completion skip that fails the
  // owner check says which check failed.
  const policySkip=decision=>{
    if(!externalQaClosesFeature(decision))return {status:'qa_skipped',midFeaturePolicySkip:true};
    if(verifyPolicySkip===null)return null;
    const verdict=verifyPolicySkip({specsDir,row:decision});
    return verdict===true?null:{status:'qa_policy_skip_unverified',...(typeof verdict==='string'?{problem:verdict}:{})};
  };
  for(const {name:feature,pending} of features){
    const terminal=pending===0,entry=qa.get(feature);
    if(!entry){
      if(terminal)outstanding.push({feature,runId:null,taskId:null,attempt:null,status:'qa_missing'});
      continue;
    }
    const {decision,runs}=entry;
    // A periodic round deferred browser cases to a feature-completion QA that never ran
    // (the last task finished outside N6): its PASS does not cover the feature, the
    // caller's own run included.
    const start=runs.filter(row=>row.phase==='start').at(-1);
    const periodicOnly=terminal&&decision.status==='triggered'
      &&Array.isArray(start?.periodic_deferred_cases)&&start.periodic_deferred_cases.length>0;
    if(decision.run_id===currentRunId){
      // The caller's own QA is checked by its own evidence gate, except a skip by policy
      // qa:"external" of a finished feature: it must be the feature-completion skip and
      // pass the owner check like any other run's (an earlier mid-feature skip does not
      // close a feature whose later tasks were finished outside N6).
      const own=terminal&&decision.status==='skipped'&&isExternalQaSkip(decision)?policySkip(decision):null;
      if(own)outstanding.push({feature,runId:decision.run_id,taskId:decision.task,attempt:decision.attempt,...own});
      if(periodicOnly)outstanding.push({feature,runId:decision.run_id,taskId:decision.task,attempt:decision.attempt,status:'qa_periodic_only'});
      continue;
    }
    let status;
    // A skip by policy qa:"external" is the recorded choice that this feature's QA
    // belongs to a stage outside CM: not this gate's to hold, and never a PASS (the
    // completion summary still shows it as not executed). Only the skip decided at
    // feature completion counts, and only from a run that owner check confirms.
    let problem=null,midFeature=false;
    if(decision.status==='skipped'){
      const held=terminal?(isExternalQaSkip(decision)?policySkip(decision):{status:'qa_skipped'}):null;
      status=held?.status??null;problem=held?.problem??null;midFeature=held?.midFeaturePolicySkip===true;
    }
    else if(decision.status!=='triggered')status='qa_decision_blocked';
    else if(inspect===null)status=latestRound(runs);
    else{
      try{
        const latest=inspect({specsDir,feature,packageDigest:decision.package_digest,identity:{repositoryId:decision.repository_id,
          runId:decision.run_id,taskId:decision.task,attempt:decision.attempt}});
        status=latest===null?'qa_not_run':latest.status==='passed'?null:latest.status==='failed'?'qa_failed':'qa_blocked';
      }catch(error){
        status=error?.code==='qa_result_incomplete'?'qa_execution_unknown':error?.code==='qa_result_superseded'?'qa_pending'
          :typeof error?.code==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(error.code)?error.code:'qa_result_invalid';
      }
    }
    if(status===null&&periodicOnly)status='qa_periodic_only';
    if(status!==null)outstanding.push({feature,runId:decision.run_id,taskId:decision.task,attempt:decision.attempt,status,...(problem?{problem}:{}),...(midFeature?{midFeaturePolicySkip:true}:{})});
  }
  return outstanding;
}

export function describeOutstandingQa(item){
  const label=LABELS[item.status]??item.status;
  const why=typeof item.problem==='string'?`：${item.problem}`:'';
  return item.runId===null?`${item.feature}（${label}${why}）`:`${item.feature}（${item.taskId} / run ${item.runId}：${label}${why}）`;
}
