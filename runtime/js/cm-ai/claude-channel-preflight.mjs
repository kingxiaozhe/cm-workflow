// CM_CLAUDE_PREFLIGHT=channel (user report 2026-12: managed Claude Code hooks reject any custom
// ANTHROPIC_BASE_URL, so the loopback sink never receives a request and review cannot start).
// Weaker evidence than the sink, accepted only on explicit opt-in (maintainer approved 2026-12-08):
// the CLI's own init report plus one real answer, produced by the exact review argv and environment.
// It does not see the tool definitions sent to the model; the receipt says so via `evidence`.
// No sandbox, no forwarding, no grant. The receipt keeps no prompt, answer, stderr or credential.
import {spawn} from 'node:child_process';
import {VERIFICATION_TOOLS} from '../cm-fix/review-verification-contract.mjs';
import {claudeReviewArgs,claudeReviewEnvironment} from './worker-claude.mjs';
import {createClaudeModelMarkerDetector} from './claude-tool-preview.mjs';
import {ownedProcessCleanup} from './owned-process-cleanup.mjs';

export const CHANNEL_TIMEOUT_MS=120_000;
const PROBE_PROMPT='Connectivity diagnostic CM-PROBE-002. Do not call any tool except the structured output. '
  +'Return the smallest valid result for an empty change with no findings.';
const OUTPUT_LIMIT=1_000_000;

function initMatches(init,{model,verification}){
  const tools=Array.isArray(init.tools)?init.tools:null;
  const servers=Array.isArray(init.mcp_servers)?init.mcp_servers:null;
  const expectedTools=verification?[...VERIFICATION_TOOLS,'StructuredOutput']:['StructuredOutput'];
  const checks={
    model_matches:init.model===model,
    tools_allowed:tools!==null&&tools.length===expectedTools.length
      &&expectedTools.every(name=>tools.includes(name)),
    mcp_allowed:servers!==null&&(verification
      ?servers.length===1&&servers[0]?.name==='cm_review'&&servers[0]?.status==='connected'
      :servers.length===0),
  };
  return {ok:Object.values(checks).every(Boolean),checks,
    tool_names:(tools??[]).map(name=>typeof name==='string'?name.slice(0,80):'invalid').slice(0,16)};
}

export async function previewClaudeChannel({cwd,model,effort,cli,fingerprint,spawnProcess=spawn,verification,
  verificationTransport,reviewAccounting,timeoutMs=CHANNEL_TIMEOUT_MS,killProcess=(pid,signal)=>process.kill(pid,signal)}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw Error('invalid_timeout');
  const args=claudeReviewArgs(model,effort,verification,verificationTransport,reviewAccounting);
  let initCount=0,initReport=null,sessionId=null,realAnswer=false,syntheticAnswer=false,successResult=false;
  let modelMarker=null,spawnFailed=false,timedOut=false,earlyStop=null,cleanupFailed=false,exitCode=null,exitSignal=null;
  await new Promise(resolve=>{
    let child;
    try{child=spawnProcess(cli,args,{cwd:verificationTransport?.cwd??cwd,env:claudeReviewEnvironment(),
      stdio:['pipe','pipe','pipe'],detached:true});}
    catch{spawnFailed=true;resolve();return;}
    let settled=false,buffer='',bytes=0;
    const killGroup=()=>{try{killProcess(-child.pid,'SIGKILL');}catch{}};
    const stop=reason=>{earlyStop??=reason;killGroup();};
    const timer=setTimeout(()=>{timedOut=true;killGroup();},timeoutMs);
    const accept=line=>{
      if(!line.trim())return;
      let message;
      try{message=JSON.parse(line);}catch{return;}
      if(message?.type==='system'&&message.subtype==='init'){
        initCount++;
        if(initCount>1){stop('multiple_init');return;}
        sessionId=typeof message.session_id==='string'?message.session_id:null;
        initReport=initMatches(message,{model,verification});
        if(!initReport.ok)stop('init_mismatch');
        return;
      }
      if(initCount!==1)return;
      if(message?.type==='assistant'&&message.session_id===sessionId){
        if(message.message?.model==='<synthetic>')syntheticAnswer=true;
        else if(typeof message.message?.model==='string')realAnswer=true;
      }
      if(message?.type==='result'&&message.session_id===sessionId)
        successResult=message.subtype==='success'&&message.is_error===false;
    };
    const detector=createClaudeModelMarkerDetector(value=>{modelMarker=value;});
    child.stderr?.on('data',detector.accept);
    child.stderr?.once('end',detector.finish);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data',chunk=>{
      if(earlyStop!==null)return;
      bytes+=Buffer.byteLength(chunk,'utf8');
      if(bytes>OUTPUT_LIMIT){stop('no_successful_answer');return;}
      buffer+=chunk;
      let index;
      while((index=buffer.indexOf('\n'))!==-1&&earlyStop===null){accept(buffer.slice(0,index));buffer=buffer.slice(index+1);}
    });
    const finish=async()=>{
      if(settled)return;settled=true;clearTimeout(timer);
      // Leader exit does not end its descendants; clear the owned group before reporting.
      if(!spawnFailed)try{await ownedProcessCleanup(child,{killProcess})();}catch{cleanupFailed=true;}
      resolve();
    };
    child.once('error',()=>{if(!settled){if(child.pid===undefined)spawnFailed=true;finish();}});
    child.once('close',(code,signal)=>{
      if(buffer.trim()&&earlyStop===null)accept(buffer);
      exitCode=code;exitSignal=signal;detector.finish();finish();
    });
    child.stdin?.on('error',()=>{});
    try{child.stdin?.end(PROBE_PROMPT);}catch{}
  });
  const failure=spawnFailed?'spawn_failed'
    :timedOut?'timed_out'
    :modelMarker!==null?'model_unrecognized'
    :earlyStop==='multiple_init'||initCount>1?'multiple_init'
    :initCount===0?'stopped_before_init'
    :earlyStop==='init_mismatch'||!initReport.ok?'init_mismatch'
    :earlyStop!==null||!successResult||syntheticAnswer||!realAnswer?'no_successful_answer'
    :exitCode!==0||exitSignal!==null?'nonzero_exit'
    :cleanupFailed?'process_cleanup_unknown'
    :null;
  return {model,...(effort===undefined?{}:{effort}),disabledSkills:[],preflight:{provider:'claude',prompt_transport:'stdin',
    config_fingerprint:fingerprint,passed:failure===null,failure_reason:failure,
    isolation:'approved-channel',evidence:'cli-init-self-report',cli_started:initCount>0,init_events:initCount,
    init_checks:initReport?.checks??null,init_tool_names:initReport?.tool_names??null,
    real_answer:realAnswer&&!syntheticAnswer,result_success:successResult,
    ...(modelMarker?{model_recognized:false,reported_model:modelMarker.reported_model}:{}),
    exit_code:exitCode,exit_signal:exitSignal,timed_out:timedOut,timeout_ms:timeoutMs}};
}
