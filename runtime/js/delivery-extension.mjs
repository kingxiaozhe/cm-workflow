// Hand-over point to an optional delivery extension a person installed on this machine
// (<CM_WORKFLOW_HOME>/extensions/delivery/main.mjs). This side only finds it, checks that
// nobody else could have put it there, and passes the request on: it pushes nothing, merges
// nothing, reads no grant and never judges the extension's answer. Without an extension the
// caller gets `absent` and goes on exactly as before.
// An extension that is there but cannot be trusted or does not start counts as not installed,
// with the reason said. Once `run` was started, whatever happened is the extension's own
// result (`ran`), never "not installed": it may already have acted.
// The check and the start are two steps; a file swapped in between by the same user is not
// caught. The boundary is other users and other-writable places, not the owner.
// Only the extension's own directory is checked. It has to carry everything it loads: a bare
// import that Node resolves from a node_modules above that directory is outside the check.
// Stopping: the machine-wide stop switch and a stop signal sent to this process are looked at
// before every start. A signal is also passed on to the part that is running. Before `run`
// either of them means nothing is delivered; during `run` the extension ends in its own way and
// this process stays to hand back its answer.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {stopFlagPath,stopRequested,stopReason,STOP_CODE} from './stop-flag.mjs';

export const DELIVERY_EXTENSION_PROTOCOL=1,DELIVERY_EXTENSION_ENTRY='main.mjs';
const MAX_FILES=5000,MAX_OUTPUT=1024*1024,DESCRIBE_TIMEOUT_MS=10000,DRAIN_IDLE_MS=200,DRAIN_MAX_MS=2000;
const STOP_SIGNALS=['SIGINT','SIGTERM','SIGHUP'];
// Same directory as STOP.flag, autonomy.json and notify.json.
export const deliveryExtensionDir=(env=process.env)=>path.join(path.dirname(stopFlagPath(env)),'extensions','delivery');

const REASONS=Object.freeze({platform_unsupported:'这个系统上核对不了文件归属和权限',unreadable:'读不了',
  not_plain:'不是普通文件或普通目录（符号链接也不行）',owner:'不属于当前用户',writable_by_others:'别的用户可以改写',
  too_many_files:`文件超过 ${MAX_FILES} 个`,entry_missing:`缺少入口文件 ${DELIVERY_EXTENSION_ENTRY}`,
  load_failed:'启动自检没有通过',protocol_mismatch:`接口版本不是 ${DELIVERY_EXTENSION_PROTOCOL}`});
const unusable=(reason,where,extra='')=>({state:'unusable',reason,detail:`交付增强包不可用，按没装处理：${where} ${REASONS[reason]}${extra}`});

// null when the path is this user's own plain file or directory that no one else can write.
function problem(stat,uid){
  if(stat.isSymbolicLink()||!(stat.isFile()||stat.isDirectory()))return 'not_plain';
  if(stat.uid!==uid)return 'owner';
  return (stat.mode&0o022)!==0?'writable_by_others':null;
}

// {state:'absent'} | {state:'unusable',reason,detail} | {state:'ok',dir,entry}. Reads only.
// A test process without its own CM home never looks at the person's installed extension
// (same rule as notify.mjs and stop-flag.mjs).
export function findDeliveryExtension({env=process.env,platform=process.platform,uid=process.getuid?.()}={}){
  if(env.NODE_TEST_CONTEXT&&!env.CM_WORKFLOW_HOME)return {state:'absent'};
  let home;
  try{home=fs.realpathSync(path.dirname(stopFlagPath(env)));}catch(error){return error.code==='ENOENT'?{state:'absent'}:unusable('unreadable',path.dirname(stopFlagPath(env)));}
  const dir=path.join(home,'extensions','delivery'),chain=[home,path.dirname(dir),dir],stats=[];
  for(const item of chain){
    // Nothing installed is the only quiet answer; anything else that is there gets checked.
    try{stats.push(fs.lstatSync(item));}catch(error){return error.code==='ENOENT'?{state:'absent'}:unusable('unreadable',item);}
  }
  if(platform==='win32'||typeof uid!=='number')return unusable('platform_unsupported',dir);
  for(const [index,item] of chain.entries()){
    const found=stats[index].isDirectory()?problem(stats[index],uid):'not_plain';
    if(found)return unusable(found,item);
  }
  // Every file the entry could load: the whole tree must be the user's own.
  const pending=[dir];let count=0,entry=false;
  while(pending.length){
    const current=pending.pop();let names;
    try{names=fs.readdirSync(current);}catch{return unusable('unreadable',current);}
    for(const name of names){
      const file=path.join(current,name);let stat;
      if(++count>MAX_FILES)return unusable('too_many_files',dir);
      try{stat=fs.lstatSync(file);}catch{return unusable('unreadable',file);}
      const found=problem(stat,uid);
      if(found)return unusable(found,file);
      if(stat.isDirectory())pending.push(file);
      else if(current===dir&&name===DELIVERY_EXTENSION_ENTRY)entry=true;
    }
  }
  return entry?{state:'ok',dir,entry:path.join(dir,DELIVERY_EXTENSION_ENTRY)}:unusable('entry_missing',dir);
}

// One child run: stdout kept up to the limit, stderr passed on (the extension's progress lines).
// It ends when the child itself has exited, not when its pipes close: a process the extension
// left behind (a credential helper, a connection it keeps open) may hold them for as long as it
// lives, and the answer must not wait for that. What the child wrote is read until the pipes
// fall quiet (DRAIN_IDLE_MS) or DRAIN_MAX_MS passed; then they are dropped.
function invoke(entry,mode,{input=null,timeoutMs=0,env,stderr,spawnChild,track}){
  return new Promise(resolve=>{
    let child;
    try{child=spawnChild(process.execPath,[entry,mode],{env:{...env,CM_DELIVERY_PROTOCOL:String(DELIVERY_EXTENSION_PROTOCOL)},stdio:['pipe','pipe','pipe']});}
    catch(error){resolve({started:false,error});return;}
    track(child);
    const chunks=[];let size=0,overflow=false,timedOut=false,done=false,ended=null,idle=null,limit=null;
    const finish=value=>{
      if(done)return;done=true;clearTimeout(timer);clearTimeout(idle);clearTimeout(limit);track(null);
      child.stdout.destroy();child.stderr.destroy();resolve(value);
    };
    const answer=()=>finish({started:true,...ended,timedOut,overflow,output:Buffer.concat(chunks)});
    const quiet=()=>{if(ended){clearTimeout(idle);idle=setTimeout(answer,DRAIN_IDLE_MS);}};
    const timer=timeoutMs>0?setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeoutMs):null;
    child.stdout.on('data',chunk=>{if(size+chunk.length>MAX_OUTPUT)overflow=true;else{size+=chunk.length;chunks.push(chunk);}quiet();});
    child.stderr.on('data',chunk=>{try{stderr.write(chunk);}catch{}quiet();});
    child.stdin.on('error',()=>{});
    child.on('error',error=>finish({started:false,error}));
    child.on('exit',(code,signal)=>{ended={code,signal};limit=setTimeout(answer,DRAIN_MAX_MS);quiet();});
    child.on('close',()=>{if(ended)answer();});
    child.stdin.end(input===null?'':input);
  });
}
function parseObject(outcome){
  if(outcome.overflow)return null;
  try{
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(outcome.output));
    return value!==null&&typeof value==='object'&&!Array.isArray(value)?value:null;
  }catch{return null;}
}

// request: plain facts for the extension ({specsDir,codeProject,...}); it is passed on as given.
// Returns {version,extension:'absent'|'unusable'|'stopped'|'interrupted'|'ran',reason,detail,name,exitCode,result}.
// - absent, unusable, stopped, interrupted: nothing of the extension's delivery was started.
//   interrupted: a stop signal (reason names it) reached this process before `run`.
// - ran: `run` was started (or may have been). reason is null and result the one JSON object
//   it printed; or reason says why its outcome is unknown: output_invalid, killed (a signal
//   ended it) or spawn_error. exitCode is its exit code, null when there is none.
export async function runDeliveryExtension(request,{env=process.env,stderr=process.stderr,spawnChild=spawn,find=findDeliveryExtension,
  describeTimeoutMs=DESCRIBE_TIMEOUT_MS,signals=process}={}){
  let running=null,signalled=null;
  const track=child=>{running=child;};
  const handlers=STOP_SIGNALS.map(name=>[name,()=>{
    signalled??=name;
    if(running&&running.exitCode===null&&running.signalCode===null){try{running.kill(name);}catch{}}
  }]);
  for(const [name,handler] of handlers)signals.on(name,handler);
  try{return await handOver(request,{env,stderr,spawnChild,find,describeTimeoutMs,track,signalled:()=>signalled});}
  finally{for(const [name,handler] of handlers)signals.off(name,handler);}
}
async function handOver(request,{env,stderr,spawnChild,find,describeTimeoutMs,track,signalled}){
  const answer=fields=>Object.freeze({version:1,extension:'absent',reason:null,detail:null,name:null,exitCode:null,result:null,...fields});
  // Asked before each start. The machine-wide stop switch is above every extension and every
  // grant; a stop signal is the same wish said to this process. Neither reads as "not installed".
  const held=()=>stopRequested(env)?answer({extension:'stopped',reason:STOP_CODE,detail:stopReason(env)})
    :signalled()?answer({extension:'interrupted',reason:signalled(),detail:`收到停止信号 ${signalled()}：交付增强包的交付没有启动，什么都没有交付`}):null;
  const before=held();if(before)return before;
  const found=find({env});
  if(found.state==='absent')return answer({});
  if(found.state!=='ok')return answer({extension:'unusable',reason:found.reason,detail:found.detail});
  // Start-up self check: loads the extension's modules and nothing else. Until this passes
  // the extension has done nothing, so a failure here still means "not installed".
  const described=await invoke(found.entry,'describe',{timeoutMs:describeTimeoutMs,env,stderr,spawnChild,track});
  // A stop that arrived meanwhile wins over whatever the check said.
  const meanwhile=held();if(meanwhile)return meanwhile;
  const description=described.started&&described.code===0&&!described.timedOut?parseObject(described):null;
  if(!description){
    const why=!described.started?`（启动失败：${described.error?.code??'unknown'}）`:described.timedOut?'（超时）'
      :described.code!==0?`（退出码 ${described.code??described.signal}）`:'（没有输出一个 JSON 对象）';
    const failed=unusable('load_failed',found.entry,why);
    return answer({extension:'unusable',reason:failed.reason,detail:failed.detail});
  }
  if(description.protocol!==DELIVERY_EXTENSION_PROTOCOL){
    const mismatch=unusable('protocol_mismatch',found.entry,`（它是 ${JSON.stringify(description.protocol)??'未声明'}）`);
    return answer({extension:'unusable',reason:mismatch.reason,detail:mismatch.detail});
  }
  const name=typeof description.name==='string'?description.name.slice(0,100):null;
  const ran=await invoke(found.entry,'run',{input:JSON.stringify({...request,version:1,protocol:DELIVERY_EXTENSION_PROTOCOL}),env,stderr,spawnChild,track});
  // Node reports a failed start and a failed signal through the same event: never read as "nothing happened".
  if(!ran.started)return answer({extension:'ran',name,reason:'spawn_error',detail:`交付增强包启动或运行出错（${ran.error?.code??'unknown'}），不知道它做到了哪一步`});
  const result=parseObject(ran);
  if(ran.code===null)return answer({extension:'ran',name,reason:'killed',result,detail:`交付增强包被信号 ${ran.signal} 中断，不知道它做到了哪一步`});
  if(!result)return answer({extension:'ran',name,exitCode:ran.code,reason:'output_invalid',detail:'交付增强包没有输出一个 JSON 对象，不知道它做到了哪一步'});
  return answer({extension:'ran',name,exitCode:ran.code,result});
}
