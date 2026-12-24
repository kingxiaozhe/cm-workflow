import {createProviderUsageCapture} from './provider-usage.mjs';
// Read-only Claude process: edits are text proposals consumed by the protected host.
import {signalOwnedGroup} from './process-group-exit.mjs';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {claudeBaseArgs,claudeEnvironment} from './worker-claude.mjs';
import {CLAUDE_TURN_NOTICES,reportClaudeDevIntentNotice,reportClaudeRateLimitNotice} from './claude-review-stream.mjs';
import {validateProtectedEdit} from './symlink-material.mjs';
import {need,text,validCallTimeout,json,shape} from './effect-contract.mjs';
import {claudeDeveloperSchemaPath} from './review-accounting-schema.mjs';

export function claudeDeveloperArgs(model,effort,{allowSymlinks=false,reviewAccounting}={}){
  const args=claudeBaseArgs(model,effort),index=args.indexOf('--tools');
  args[index+1]='Read,Grep,Glob';
  const schema=JSON.parse(readFileSync(claudeDeveloperSchemaPath(reviewAccounting),'utf8'));
  delete schema.$schema;delete schema.$id;
  if(allowSymlinks){
    const regular=schema.properties.edits.items;
    const {path,beforeSha256}=regular.properties;
    schema.properties.edits.items={anyOf:[regular,{type:'object',additionalProperties:false,
      required:['path','beforeSha256','symlink'],properties:{path,beforeSha256,symlink:{type:'string',minLength:1,maxLength:1024}}}]};
  }
  return [...args,'--allowedTools','Read,Grep,Glob','--json-schema',JSON.stringify(schema)];
}

export function validateClaudeProposal(raw,{allowSymlinks=false,reviewAccounting}={}){
  const result=json(raw,64*1024); // Existing 64 KiB transport contract.
  need(result&&['succeeded','failed'].includes(result.status),'invalid_result');
  if(result.status==='failed'){
    shape(result,['status','code']);need(typeof result.code==='string'&&result.code.length>0,'invalid_result');return result;
  }
  shape(result,['status','value','edits']);
  const value=result.value,nullable=v=>v===null||typeof v==='string';
  need(value&&typeof value==='object','invalid_result');
  shape(value,['outcome',...['application','retrospective','reason','requirements',
    ...(reviewAccounting===1?['reviewResponses']:[])].filter(key=>Object.hasOwn(value,key))]);
  need(['implemented','blocked'].includes(value.outcome),'invalid_result');
  // The per-requirement report is validated where the host splits it off (requirement-evidence.mjs).
  if(Object.hasOwn(value,'requirements'))need(value.requirements===null||Array.isArray(value.requirements)&&value.requirements.length<=64,'invalid_result');
  if(Object.hasOwn(value,'reason'))need(nullable(value.reason),'invalid_result');
  if(Object.hasOwn(value,'application')){
    shape(value.application,['status','note']);
    need(['applied','no_relevant_lesson'].includes(value.application.status)&&nullable(value.application.note),'invalid_result');
  }
  if(Object.hasOwn(value,'retrospective')){
    const retrospective=value.retrospective;
    shape(retrospective,['status','candidates','reason']);
    need(['no_new_lesson','lesson_candidate','writeback_pending'].includes(retrospective.status)
      &&nullable(retrospective.reason)&&Array.isArray(retrospective.candidates)&&retrospective.candidates.length<=3,'invalid_result');
    for(const candidate of retrospective.candidates){
      shape(candidate,['classification','trigger','action','evidence']);
      need(['structured','memory_only'].includes(candidate.classification)&&typeof candidate.trigger==='string'
        &&typeof candidate.action==='string'&&Array.isArray(candidate.evidence)
        &&candidate.evidence.every(item=>typeof item==='string'),'invalid_result');
    }
  }
  need(Array.isArray(result.edits)&&result.edits.length<=64,'protected_edit_invalid');
  for(const edit of result.edits){
    if(allowSymlinks&&Object.hasOwn(edit,'symlink')){
      validateProtectedEdit(edit,true);
      need(typeof edit.path==='string'&&edit.path.length>0,'protected_edit_invalid');
      continue;
    }
    shape(edit,['path','beforeSha256','content']);
    need(typeof edit.path==='string'&&edit.path.length>0
      &&(edit.beforeSha256===null||(typeof edit.beforeSha256==='string'&&/^[a-f0-9]{64}$/.test(edit.beforeSha256))),'protected_edit_invalid');
    need(edit.content===null||(typeof edit.content==='string'
      &&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(edit.content)
      &&Buffer.from(edit.content,'utf8').toString('utf8')===edit.content),'protected_edit_invalid');
  }
  return result;
}

// Error classes of Claude CLI 2.1.x API failures (as the reviewer stream maps them,
// claude-review-stream.mjs). A provider developer that hits one ends with the class
// as its code; the provider text is never kept. The terminal status is unchanged.
const DEVELOPER_API_ERROR_CLASSES=Object.freeze({authentication_failed:'developer_auth_failed',
  billing_error:'developer_billing_error',rate_limit:'developer_rate_limited',
  server_error:'developer_server_error',model_not_found:'developer_model_not_found'});
// hook_started/hook_response come from managed SessionStart hooks, before or after init
// (2026-12 user report: missing_init on every run). Counted notices; hook output is dropped.
const STARTUP_NOTICES=new Set(['dev_intent','ui_invalidate','hook_started','hook_response']);
function startupNotice(subtype,onNotice){
  if(subtype==='dev_intent')return reportClaudeDevIntentNotice(onNotice);
  if(typeof onNotice!=='function')return;
  try{onNotice({kind:'claude_system_notice',subtype});}catch{}
}
function createClaudeDeveloperStream(onNotice,onUsageTerminal,proposalOptions){
  let session=null,initialized=false,done=false,value,assistant=false,noticeCount=0,thinkingCount=0;
  const tools=new Set();
  return {
    accept(event){
      need(event&&typeof event==='object'&&!Array.isArray(event)&&!done,'invalid_event');
      need(typeof event.session_id==='string'&&event.session_id.trim()&&event.session_id.length<=128,'invalid_session');
      if(session!==null)need(event.session_id===session,'session_mismatch');
      if(!initialized){
        // CLI 2.1.289 emits ui_invalidate before init, as the review stream
        // already accepts. A notice never initializes the turn.
        if(event.type==='system'&&STARTUP_NOTICES.has(event.subtype)){
          need(noticeCount<32,'unexpected_event');noticeCount++;
          session=event.session_id;startupNotice(event.subtype,onNotice);return;
        }
        need(event.type==='system'&&event.subtype==='init','missing_init');
        session=event.session_id;initialized=true;return;
      }
      if(event.type==='rate_limit_event'){
        need(noticeCount<32,'unexpected_event');noticeCount++;
        reportClaudeRateLimitNotice(event.rate_limit_info,onNotice);return;
      }
      if(event.type==='system'){
        if(STARTUP_NOTICES.has(event.subtype)||CLAUDE_TURN_NOTICES.includes(event.subtype)){
          need(noticeCount<32,'unexpected_event');noticeCount++;
          startupNotice(event.subtype,onNotice);return;
        }
        // Long developer turns emit one usage heartbeat per thinking step; same cap as the
        // reviewer stream (claude-review-stream.mjs), with the 4 MB output limit behind it.
        need(event.subtype==='thinking_tokens'&&thinkingCount<4096,'unexpected_event');thinkingCount++;return;
      }
      if(event.type==='assistant'){
        // CLI 2.1.x reports an API failure as a synthetic assistant message carrying the
        // error class, before any tool call; the is_error result follows.
        if(typeof event.error==='string'&&event.parent_tool_use_id===null&&event.message?.role==='assistant'&&tools.size===0)
          need(false,Object.hasOwn(DEVELOPER_API_ERROR_CLASSES,event.error)?DEVELOPER_API_ERROR_CLASSES[event.error]:'developer_api_error');
        need(event.parent_tool_use_id===null&&event.error==null&&event.message?.role==='assistant','unexpected_assistant');
        need(Array.isArray(event.message.content)&&event.message.content.length>0,'invalid_event');
        let substantive=false;
        for(const block of event.message.content){
          if(['thinking','redacted_thinking'].includes(block?.type))continue;
          substantive=true;
          if(block.type==='text'){need(typeof block.text==='string','invalid_event');continue;}
          need(block.type==='tool_use'&&['Read','Grep','Glob','StructuredOutput'].includes(block.name)
            &&typeof block.id==='string'&&!tools.has(block.id),'unexpected_tool_or_content');tools.add(block.id);
        }
        if(substantive)assistant=true;return;
      }
      if(event.type==='user'){
        // CLI-authored reminder (see claude-review-stream.mjs): a notice, never content.
        if(event.isSynthetic===true){
          const c=event.message?.content;
          need(event.parent_tool_use_id===null&&event.message?.role==='user'&&Array.isArray(c)&&c.length===1
            &&c[0]?.type==='text'&&typeof c[0].text==='string'&&Buffer.byteLength(c[0].text,'utf8')<=1024&&tools.size===0,'unexpected_tool_or_content');
          need(noticeCount<32,'unexpected_event');noticeCount++;
          try{onNotice?.({kind:'claude_system_notice',subtype:'synthetic_user'});}catch{}
          return;
        }
        need(event.message?.role==='user'&&Array.isArray(event.message.content),'invalid_event');
        for(const block of event.message.content){need(block.type==='tool_result'&&tools.has(block.tool_use_id),'unexpected_tool_or_content');tools.delete(block.tool_use_id);}
        return;
      }
      need(event.type==='result','unexpected_event');
      if(event.is_error===true&&['error_during_execution','error_max_turns','error_max_budget_usd','error_max_structured_output_retries'].includes(event.subtype)){
        if(Number.isInteger(event.num_turns)&&event.num_turns>=0&&event.num_turns<=20)onUsageTerminal?.(event.usage);
        need(false,'provider_failed');
      }
      need(event.subtype==='success'&&event.is_error===false,'provider_failed');
      need(assistant&&tools.size===0&&Number.isInteger(event.num_turns)&&event.num_turns>=1,'unexpected_result');
      onUsageTerminal?.(event.usage);
      let proposal=event.structured_output;
      if(!Object.hasOwn(event,'structured_output')){
        try{proposal=JSON.parse(event.result);}catch{need(false,'invalid_output_json');}
      }
      value=validateClaudeProposal(proposal,proposalOptions);done=true;
    },
    finish(){need(done,'incomplete_result');return {...value,providerThread:session};},
  };
}

export function claudeDeveloperWorker({cwd,model,effort,cli='claude',timeoutMs=1800000,spawnProcess=spawn,onNotice=null,onUsage=null,onUsageClaim=null,allowSymlinks=false,reviewAccounting}) {
  validCallTimeout(timeoutMs);
  const proposalOptions={allowSymlinks,reviewAccounting};
  const args=claudeDeveloperArgs(model,effort,proposalOptions);
  let used=false;
  return async (request,{signal})=>{
    text(request.prompt);need(Buffer.byteLength(request.prompt)<=11*1024*1024,'limit_exceeded');
    if(signal.aborted)return {status:'cancelled',code:'cancelled_before_dispatch'};
    // Windows requires a job-object/process-tree owner before enabling coding.
    if(process.platform==='win32')return {status:'unavailable',code:'process_tree_unsupported'};
    if(used)return {status:'unavailable',code:'worker_dispatch_limit'};
    used=true;
    const usage=createProviderUsageCapture('claude',onUsage);
    try{onUsageClaim?.();}catch{}
    return new Promise(resolve=>{
      let child;
      try{child=spawnProcess(cli,args,{cwd,env:claudeEnvironment(),stdio:['pipe','pipe','pipe'],shell:false,detached:true});}
      catch{usage.complete();resolve({status:'unavailable',code:'spawn_failed'});return;}
      let buffer='',bytes=0;
      const stream=createClaudeDeveloperStream(onNotice,value=>usage.terminal(value),proposalOptions);
      let failure=null,closed=false,timer,cleanup;
      // signalOwnedGroup (process-group-exit.mjs): an exited, not yet reaped leader
      // (EPERM on macOS) is a stop only once its exit is observed and a re-probe
      // answers ESRCH; anything unproven is a cleanup failure, as before.
      const signalGroup=async signalName=>{
        if(!Number.isInteger(child.pid)||child.pid<=0)return false;
        try{return await signalOwnedGroup(child,signalName)==='sent';}
        catch{failure??='process_cleanup_failed';return false;}
      };
      const cleanGroup=()=>cleanup??=(async()=>{
        if(!await signalGroup('SIGTERM'))return;
        // Keep escalation alive even when the leader closes its own pipes first.
        await new Promise(done=>setTimeout(done,1000));await signalGroup('SIGKILL');
      })();
      const stop=code=>{
        failure??=code;
        if(closed)return;
        cleanGroup();
      };
      const abort=()=>stop('cancelled');
      signal.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>stop('timeout'),timeoutMs);
      if(signal.aborted)abort();
      const accept=line=>{
        if(!line.trim()||failure)return;
        try{stream.accept(JSON.parse(line));}catch(error){stop(error.code??'invalid_event');}
      };
      child.stderr.resume();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        if(failure||closed)return;
        bytes+=Buffer.byteLength(chunk);if(bytes>4*1024*1024){stop('output_limit');return;}
        buffer+=chunk;let index;
        while((index=buffer.indexOf('\n'))!==-1){accept(buffer.slice(0,index));buffer=buffer.slice(index+1);}
      });
      child.stdout.on('error',()=>stop('output_read_failed'));
      child.stderr.on('error',()=>stop('output_read_failed'));
      child.stdin.on('error',()=>stop('prompt_write_failed'));
      child.once('error',()=>{failure??='spawn_failed';});
      // Background commands must not outlive a normally exiting coding leader.
      child.once('exit',()=>{cleanGroup();});
      child.once('close',async(code,exitSignal)=>{
        closed=true;clearTimeout(timer);signal.removeEventListener('abort',abort);
        await cleanGroup();
        if(buffer.trim())accept(buffer);
        usage.complete();
        if(failure||code!==0||exitSignal){
          resolve({status:['spawn_failed','provider_failed'].includes(failure)?'unavailable':'unknown',code:failure??'incomplete_result'});return;
        }
        try{resolve(stream.finish());}
        catch{resolve({status:'unknown',code:'invalid_output_json'});}
      });
      try{child.stdin.end(request.prompt);}catch{stop('prompt_write_failed');}
    });
  };
}
