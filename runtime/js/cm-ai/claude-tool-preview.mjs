// Synthetic request capture only. No forwarding, review package, grant or task mutation.
import fs from 'node:fs';
import {VERIFICATION_TOOLS} from '../cm-fix/review-verification-contract.mjs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {gunzipSync,zstdDecompressSync} from 'node:zlib';
import {claudeWorker,claudeReviewFingerprint} from './worker-claude.mjs';
import {previewClaudeChannel,CHANNEL_TIMEOUT_MS} from './claude-channel-preflight.mjs';

const UNRECOGNIZED_MODEL_MARKER='[claude-code:unrecognized_model]';
export function createClaudeModelMarkerDetector(onMarker) {
  let matched=0,found=false,reported=false,jsonTail='';
  const report=()=>{
    if(reported||!found)return;
    reported=true;
    let model=null;
    try {
      const value=JSON.parse(jsonTail.trim());
      if(typeof value?.model==='string'&&/^[a-zA-Z0-9._-]+$/.test(value.model))model=value.model;
    }catch{}
    onMarker({reported_model:model});
    jsonTail='';
  };
  return {
    accept(chunk){
      for(const char of String(chunk)){
        if(reported)break;
        if(found){
          if(char==='\n'||char==='\r'){report();continue;}
          if(jsonTail.length<512)jsonTail+=char;
          else report();
        }else if(char===UNRECOGNIZED_MODEL_MARKER[matched]){
          matched++;
          if(matched===UNRECOGNIZED_MODEL_MARKER.length)found=true;
        }else matched=char===UNRECOGNIZED_MODEL_MARKER[0]?1:0;
      }
    },
    finish:report,
  };
}

export function claudeProbeSandbox(temp,port,writeRoot=null) {
  if(!path.isAbsolute(temp)||!Number.isInteger(port)||port<1||port>65535)throw Error('invalid_probe');
  return `(version 1)(allow default)(deny network*)
    (allow network-outbound (remote ip "localhost:${port}"))
    (deny file-write*)(allow file-write* (subpath ${JSON.stringify(temp)}) (literal "/dev/null") ${writeRoot?`(subpath ${JSON.stringify(writeRoot)})`:""})`;
}

// CM_CLAUDE_PREFLIGHT: unset, empty or `sink` keeps the loopback sink; `channel` is the explicit,
// weaker opt-in for machines whose managed settings block a custom ANTHROPIC_BASE_URL.
export function claudePreflightMode(value=process.env.CM_CLAUDE_PREFLIGHT){
  if(value===undefined||value===''||value==='sink')return 'sink';
  if(value==='channel')return 'channel';
  throw Object.assign(Error('invalid_claude_preflight_mode'),{code:'invalid_claude_preflight_mode'});
}

export async function previewClaudeTools({cwd,model,effort,cli='claude',spawnProcess=spawn,verification=null,verificationTransport=null,reviewAccounting,
  preflightMode=process.env.CM_CLAUDE_PREFLIGHT,channelTimeoutMs=CHANNEL_TIMEOUT_MS}) {
  if(claudePreflightMode(preflightMode)==='channel'){
    cwd=fs.realpathSync(cwd);
    if(!fs.statSync(cwd).isDirectory())throw Error('invalid_code_project');
    const fingerprint=claudeReviewFingerprint({cwd,model,effort,cli,verification,reviewAccounting});
    return previewClaudeChannel({cwd,model,effort,cli,fingerprint,spawnProcess,verification,verificationTransport,
      reviewAccounting,timeoutMs:channelTimeoutMs});
  }
  if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec')) {
    throw Object.assign(Error('unsupported_probe_isolation'),{code:'unsupported_probe_isolation'});
  }
  cwd=fs.realpathSync(cwd);
  if(!fs.statSync(cwd).isDirectory())throw Error('invalid_code_project');
  const fingerprint=claudeReviewFingerprint({cwd,model,effort,cli,verification,reviewAccounting});
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-claude-probe-')));
  const observations=[];
  const controller=new AbortController();let stoppedByProbe=false,modelMarker=null,cliStarted=false;
  const server=http.createServer((request,response)=>{
    const index=observations.length;
    if(index<8)observations.push({valid:false});else observations[0]={valid:false};
    let chunks=[],size=0;
    request.on('error',()=>{});
    request.on('data',chunk=>{
      size+=chunk.length;
      if(size>1_000_000){chunks=[];request.destroy();return;}
      chunks.push(chunk);
    });
    request.on('end',()=>{
      const encoding=request.headers['content-encoding']??'identity';
      let endpoint;
      try{endpoint=new URL(request.url,'http://127.0.0.1').pathname;}
      catch{
        response.writeHead(400,{'Content-Type':'application/json'});response.end('{}');return;
      }
      // Installed CLI probes this endpoint before sending its messages request.
      // A single empty GET/HEAD may receive a fixed health response, never a model answer.
      if(['GET','HEAD'].includes(request.method)&&endpoint==='/api/hello'&&size===0
        &&!observations.some(item=>item.startup===true)){
        if(index<8)observations[index]={valid:false,startup:true};
        response.writeHead(200,{'Content-Type':'application/json'});response.end('{}');return;
      }
      let safe={valid:false,checks:{json:false,encoding_supported:['identity','gzip','zstd'].includes(encoding),
        post:request.method==='POST',messages_endpoint:endpoint==='/v1/messages',
        models_endpoint:endpoint==='/v1/models',hello_endpoint:endpoint==='/api/hello',root_endpoint:endpoint==='/',
        body_present:size>0}};
      try {
        let body=Buffer.concat(chunks);
        if(encoding==='gzip')body=gunzipSync(body,{maxOutputLength:1_000_000});
        else if(encoding==='zstd')body=zstdDecompressSync(body,{maxOutputLength:1_000_000});
        else if(encoding!=='identity')throw Error('unsupported_encoding');
        const data=JSON.parse(body.toString('utf8'));
        const tools=data.tools??[];
        const checks={json:true,post:request.method==='POST',
          messages_endpoint:new URL(request.url,'http://127.0.0.1').pathname==='/v1/messages',
          model_matches:data.model===model,messages_array:Array.isArray(data.messages),
          tools_allowed:Array.isArray(tools)&&(verification
            ?VERIFICATION_TOOLS.every(name=>tools.some(t=>t.name===name))&&tools.every(t=>t.name==='StructuredOutput'||VERIFICATION_TOOLS.includes(t.name))
            :tools.length===0||(tools.length===1&&tools[0]?.name==='StructuredOutput')),
          synthetic_auth:request.headers['x-api-key']==='cm-synthetic-local-probe'};
        safe={valid:Object.values(checks).every(Boolean),checks:{...checks,...(verification?{tool_names:tools.map(t=>typeof t?.name==='string'?t.name.slice(0,80):'invalid').slice(0,16)}:{})}};
      }catch{}
      // Never retain raw request bodies, auth headers, local context or diagnostics.
      if(index<8)observations[index]=safe;
      // A server error, not a 400: Claude CLI 2.1.353 answers a 400 by resending the request with
      // fewer beta features, three more times (four requests in all) before the probe's stop lands,
      // which exceeds the two allowed below. With retries off (claudeEnvironment) a 500 is not sent again.
      response.writeHead(500,{'Content-Type':'application/json'});
      response.end(JSON.stringify({type:'error',error:{type:'api_error',message:'CM_LOCAL_PROBE_STOP'}}));
      // Stop after the first valid request; a CLI retry may already be in flight.
      if(safe.valid){stoppedByProbe=true;controller.abort();}
    });
  });
  server.requestTimeout=5000;server.headersTimeout=5000;
  let result,closeEvidence=null,closed=false;
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port;
    const preflight={passed:true,provider:'claude',prompt_transport:'stdin',config_fingerprint:fingerprint};
    // Internal diagnostic bootstrap: same worker lifecycle, forced sink and synthetic prompt only.
    // This object is never returned as a passing receipt without examining the captured request.
    const worker=claudeWorker({cwd,model,effort,cli,preflight:reviewAccounting===1?{review_accounting_v1:preflight}:preflight,
      timeoutMs:15000,verification,verificationTransport,reviewAccounting,
      spawnProcess:(command,args,options)=>{
        const child=spawnProcess('/usr/bin/sandbox-exec',
          ['-p',claudeProbeSandbox(temp,port,verificationTransport?.cwd?path.dirname(verificationTransport.cwd):null),command,...args],{...options,env:{...options.env,
          ANTHROPIC_API_KEY:'cm-synthetic-local-probe',ANTHROPIC_BASE_URL:`http://127.0.0.1:${port}`,
          CLAUDE_CONFIG_DIR:temp,CLAUDE_CODE_TMPDIR:temp,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',TMPDIR:temp}});
        const detector=createClaudeModelMarkerDetector(value=>{modelMarker=value;});
        child.stderr.on('data',detector.accept);
        child.stderr.once('end',detector.finish);
        return child;
      }});
    result=await worker({prompt:'Return JSON for synthetic diagnostic task CM-PROBE-001.'},
      {signal:controller.signal,onEvent:event=>{
        if(event.event==='process_closed')closeEvidence=event;
        // The CLI's init event: it started, so a missing message request is not a launch failure.
        if(event.event==='thread.started')cliStarted=true;
      }});
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(()=>resolve()));closed=true;
    fs.rmSync(temp,{recursive:true,force:true});
  }
  const messages=observations.filter(item=>item.startup!==true);
  return {model,...(effort===undefined?{}:{effort}),disabledSkills:[],preflight:{provider:'claude',prompt_transport:'stdin',
    config_fingerprint:fingerprint,passed:modelMarker===null&&messages.length>=1&&messages.length<=2&&messages.every(message=>message.valid)
      &&stoppedByProbe&&result?.status==='cancelled'&&closeEvidence!==null&&!closeEvidence.timed_out,
    local_requests:observations.length,message_requests:messages.length,message_requests_expected:'1-2',
    listener_closed:closed,isolation:'macos-loopback-sandbox',cli_started:cliStarted,
    process_code:result?.code??'unknown',stopped_by_probe:stoppedByProbe,exit_code:closeEvidence?.exit_code??null,
    request_checks:[...observations.map(item=>item.startup?{startup:true}:item.checks??{complete:false}),
      ...(modelMarker?[{model_recognized:false,...modelMarker}]:[])]}};
}
