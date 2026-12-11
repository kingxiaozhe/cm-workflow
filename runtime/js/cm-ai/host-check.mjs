// Runs host-configured, already-authorized project checks. Commands may execute
// project code; specsRoot opts into Codex's native sandbox for that subprocess.
// Without specsRoot this preserves the existing direct host-check behavior.
import {signalOwnedGroup} from './process-group-exit.mjs';
import {beginHostStage} from './host-stage-observer.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {types} from 'node:util';
import {StringDecoder} from 'node:string_decoder';
import {cleanEnvironment,specsPermissionArgs} from './codex-config.mjs';
import {json,shape,need,id,text,validCallTimeout,validIdentity} from './effect-contract.mjs';

export function reportHostCheckProgress(event){
  const message=event.phase==='start'?`开始检查 ${event.id}`:
    `检查结束 ${event.id}: ${event.outcome} (exit ${event.exitCode??'unavailable'})`;
  try{process.stderr.write(`[check] ${message}\n`);}catch{/* display is not a check verdict */}
}
// concurrency>1 starts up to that many declared checks at once. The returned rows
// keep the declared order and the sequential cut: they end at the first check that
// did not pass, and a later check still running then is stopped.
export function createHostCheck({cwd,commands,timeoutMs=60000,specsRoot=null,outputIncludes=null,onOutput=null,onProgress=null,reuseDeclared=false,onSpawn=null,concurrency=1}){
  need(typeof reuseDeclared==='boolean','invalid_check_config');
  need(Number.isInteger(concurrency)&&concurrency>=1&&concurrency<=8,'invalid_check_config');
  need(path.isAbsolute(cwd)&&fs.realpathSync(cwd)===cwd&&fs.statSync(cwd).isDirectory());
  validCallTimeout(timeoutMs);
  need(onOutput===null||typeof onOutput==='function');
  need(onProgress===null||typeof onProgress==='function');
  need(onSpawn===null||typeof onSpawn==='function');
  const notify=(observer,event)=>{
    try{
      const returned=observer?.(Object.freeze(event));
      if(types.isPromise(returned))Promise.prototype.then.call(returned,()=>{},()=>{});
    }catch{/* observers cannot change results or prevent cleanup */}
  };
  if(outputIncludes!==null){text(outputIncludes);need(Buffer.byteLength(outputIncludes)<=1000&&!outputIncludes.includes('\0'));}
  const signature=outputIncludes===null?null:Buffer.from(outputIncludes);
  const selected=json(commands,32*1024),ids=new Set();
  need(Array.isArray(selected)&&selected.length>0&&selected.length<=32);
  for(const [index,item] of selected.entries()){
    shape(item,['id','command',...(reuseDeclared&&Object.hasOwn(item,'sameExecutionAs')?['sameExecutionAs']:[]),...(Object.hasOwn(item,'timeoutMs')?['timeoutMs']:[])]);id(item.id);need(!ids.has(item.id));ids.add(item.id);
    if(Object.hasOwn(item,'timeoutMs'))validCallTimeout(item.timeoutMs);
    need(Array.isArray(item.command)&&item.command.length>0);
    for(const arg of item.command){text(arg);need(!arg.includes('\0'));}
    if(Object.hasOwn(item,'sameExecutionAs')){
      const previous=selected[index-1];
      need(previous&&item.sameExecutionAs===previous.id&&JSON.stringify(item.command)===JSON.stringify(previous.command)
        &&(item.timeoutMs??timeoutMs)===(previous.timeoutMs??timeoutMs),'check_reuse_binding');
    }
  }
  const row=(item,result,signatureMatched)=>({id:item.id,command:item.command,...result,...(signature?{signatureMatched}:{})});
  const reused=(item,original)=>({id:item.id,command:item.command,outcome:original.outcome,exitCode:original.exitCode,
    evidence:`same execution as ${original.id}; ${original.evidence}`.slice(0,200),...(signature?{signatureMatched:original.signatureMatched}:{})});
  // One declared command. `signal` stops it; the caller decides what a stop means.
  const runOne=async(item,signal,requestProgress,complete=null)=>{
    const limit=item.timeoutMs??timeoutMs;
    let signatureMatched=false;
    notify(requestProgress,{phase:'start',id:item.id});
    const endStage=beginHostStage('check',limit);
    const started=performance.now();
    let durationMs;
    const result=await new Promise(resolve=>{
      let child;
      try{
        const protectedArgs=specsRoot===null?null:specsPermissionArgs({cwd,specsRoot});
        child=spawn(protectedArgs===null?item.command[0]:'codex',protectedArgs===null?item.command.slice(1):
          ['sandbox','-P','cm-specs','--include-managed-config','-C',cwd,...protectedArgs,'--',...item.command],{cwd,env:cleanEnvironment(),
            shell:false,detached:true,stdio:['ignore','pipe','pipe']});
      }
      catch{resolve({outcome:'unavailable',exitCode:null,evidence:'host check: spawn_failed'});return;}
      // Observers cannot change results or prevent cleanup.
      if(onSpawn&&Number.isInteger(child.pid)&&child.pid>0)try{onSpawn(Object.freeze({id:item.id,pid:child.pid}));}catch{}
      let failure=null,cleanup,bytes=0;
      const counts=new Map();
      const collect=line=>{
        const match=line.trim().match(/^[^0-9A-Za-z]*(tests|suites|pass|passed|passing|fail|failed|failing|skipped|todo)\s*[:=]?\s*(\d+)\s*$/i);
        if(match&&counts.size<8&&!counts.has(match[1].toLowerCase()))counts.set(match[1].toLowerCase(),match[2]);
      };
      // signalOwnedGroup (process-group-exit.mjs): an exited, not yet reaped command
      // (EPERM on macOS) is stopped only once its exit is observed and a re-probe
      // answers ESRCH; anything unproven is cleanup_failed, as before.
      const kill=async name=>{
        if(!Number.isInteger(child.pid)||child.pid<=0)return false;
        try{return await signalOwnedGroup(child,name)==='sent';}
        catch{failure??='cleanup_failed';return false;}
      };
      const clean=()=>cleanup??=(async()=>{
        if(!await kill('SIGTERM'))return;
        await new Promise(done=>setTimeout(done,1000));await kill('SIGKILL');
      })();
      const stop=reason=>{failure??=reason;clean();};
      const abort=()=>stop('cancelled');
      signal.addEventListener('abort',abort,{once:true});
      const timer=setTimeout(()=>stop('timeout'),limit);
      if(signal.aborted)abort();
      for(const [streamName,stream] of [['stdout',child.stdout],['stderr',child.stderr]]){
        let tail=Buffer.alloc(0);
        const decoder=new StringDecoder('utf8');let pending='';
        stream.on('data',chunk=>{
          bytes+=chunk.length;if(bytes>4*1024*1024){stop('output_limit');return;}
          if(onOutput){
            try{
              const returned=onOutput({id:item.id,stream:streamName,chunk:Buffer.from(chunk)});
              // An async callback cannot be awaited here, so its capture is not guaranteed:
              // refuse it. Any other return value is ignored (a stray `stream.write(...)`
              // result once failed every printing check in batch runs).
              if(types.isPromise(returned)){Promise.prototype.then.call(returned,()=>{},()=>{});need(false);}
            }
            catch{stop('output_capture_failed');return;}
          }
          if(signature&&!signatureMatched){
            const joined=Buffer.concat([tail,chunk]);signatureMatched=joined.includes(signature);
            tail=joined.subarray(Math.max(0,joined.length-signature.length+1));
          }
          const lines=(pending+decoder.write(chunk)).split('\n');pending=lines.pop();
          for(const line of lines)collect(line);
        });
        stream.on('end',()=>collect(pending+decoder.end()));
        stream.on('error',()=>stop('output_read_failed'));
      }
      child.once('error',()=>{failure??='spawn_failed';});
      child.once('exit',clean);
      child.once('close',async(code,exitSignal)=>{
        clearTimeout(timer);signal.removeEventListener('abort',abort);await clean();
        // Keep evidence stable across repeated checks. Raw output can contain
        // credentials and nondeterministic timing; do not put it in review data.
        if(failure||exitSignal||!Number.isInteger(code))resolve({outcome:'unavailable',exitCode:null,
          evidence:`host check: ${failure??'signal_exit'}`});
        else{
          const prefix=`host check exited ${code}`,summary=[];
          for(const [label,count] of counts){
            const item=`${label} ${count}`;
            if(`${prefix} (${[...summary,item].join(', ')})`.length>200)break;
            summary.push(item);
          }
          resolve({outcome:code===0?'passed':'failed',exitCode:code,
            evidence:prefix+(summary.length?` (${summary.join(', ')})`:'')});
        }
      });
    }).finally(()=>{durationMs=Math.round(performance.now()-started);endStage();});
    const reported=complete?.(result)??result;
    notify(requestProgress,{phase:'complete',id:item.id,outcome:reported.outcome,exitCode:reported.exitCode,durationMs});
    return row(item,result,signatureMatched);
  };
  return async(raw,{signal,onProgress:requestProgress=onProgress})=>{
    shape(raw,['identity']);validIdentity(raw.identity);
    need(process.platform!=='win32','process_tree_unsupported');
    const results=[];
    if(concurrency===1){
      for(const item of selected){
        need(!signal.aborted,'cancelled');
        if(Object.hasOwn(item,'sameExecutionAs')){
          const original=results[results.length-1];need(original?.outcome==='passed','check_reuse_binding');
          notify(requestProgress,{phase:'complete',id:item.id,outcome:original.outcome,exitCode:original.exitCode,durationMs:0,sameExecutionAs:original.id});
          results.push(reused(item,original));continue;
        }
        const result=await runOne(item,signal,requestProgress);
        need(!signal.aborted,'cancelled');
        results.push(result);
        if(result.outcome!=='passed')break;
      }
      return json(results);
    }
    need(!signal.aborted,'cancelled');
    // Each check has its own stop. A failure at index i stops only checks after i:
    // their rows fall past the sequential cut, and checks before i must finish.
    const settled=new Array(selected.length),stops=selected.map(()=>new AbortController());
    const forward=()=>{for(const control of stops)control.abort();};
    signal.addEventListener('abort',forward,{once:true});
    let cut=selected.length,next=0;
    const cutAt=index=>{
      if(index>=cut)return;cut=index;
      for(let later=index+1;later<selected.length;later++)stops[later].abort();
    };
    const worker=async()=>{
      while(next<selected.length){
        const index=next++,item=selected[index];
        if(index>cut||signal.aborted)continue;
        if(Object.hasOwn(item,'sameExecutionAs'))continue;
        const stoppedByCut=()=>stops[index].signal.aborted&&!signal.aborted;
        const result=await runOne(item,stops[index].signal,requestProgress,
          value=>stoppedByCut()?{...value,outcome:'cancelled'}:value);
        settled[index]=result;
        if(result.outcome!=='passed')cutAt(index);
      }
    };
    try{await Promise.all(Array.from({length:Math.min(concurrency,selected.length)},worker));}
    finally{signal.removeEventListener('abort',forward);}
    need(!signal.aborted,'cancelled');
    for(const [index,item] of selected.entries()){
      if(Object.hasOwn(item,'sameExecutionAs')){
        const original=results[results.length-1];need(original?.outcome==='passed','check_reuse_binding');
        notify(requestProgress,{phase:'complete',id:item.id,outcome:original.outcome,exitCode:original.exitCode,durationMs:0,sameExecutionAs:original.id});
        results.push(reused(item,original));continue;
      }
      const result=settled[index];need(result,'check_result_missing');
      results.push(result);
      if(result.outcome!=='passed')break;
    }
    return json(results);
  };
}
