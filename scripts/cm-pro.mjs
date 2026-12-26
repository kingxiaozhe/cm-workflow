#!/usr/bin/env node
// CM Pro account commands. Optional: without a login every cm workflow runs exactly as before.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import {isEntry} from '../runtime/js/is-entry.mjs';
import {auditPath,line,postPro,proAuthPath,readEndpoint,readProAuth,writeProAuth} from '../runtime/js/pro-client.mjs';

const usage=`usage: cm-pro.mjs login [--endpoint URL] [--no-memory-sync]
       cm-pro.mjs status | whoami | logout
       cm-pro.mjs audit [--last N]
       cm-pro.mjs config memory-sync on|off`;
const LOGIN_TIMEOUT_MS=15000;
const PROBLEMS={auth_permissions:'权限过宽或不属于当前用户',auth_unsafe:'不是普通文件（可能是链接）'};
const deviceHash=()=>createHash('sha256').update([os.hostname(),os.platform(),os.arch(),os.userInfo().username].join('\0')).digest('hex');
const version=()=>fs.readFileSync(new URL('../VERSION',import.meta.url),'utf8').trim();
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function login(args,{env,out,sleep}){
  let raw=env.CM_PRO_ENDPOINT,memorySync=true;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--no-memory-sync')memorySync=false;
    else if(args[i]==='--endpoint'&&args[i+1])raw=args[++i];
    else return null;
  }
  if(!raw){out('还没有配置云端地址：用 --endpoint https://你的域名，或设置环境变量 CM_PRO_ENDPOINT。');return 1;}
  const endpoint=readEndpoint(raw),device=deviceHash();
  const post=async(route,payload)=>{
    const {status,value}=await postPro({endpoint,route,payload,env,timeoutMs:LOGIN_TIMEOUT_MS});
    if(status!==200)throw Object.assign(new Error('cloud'),{code:`cloud_${status}`});
    return value;
  };
  const start=await post('/v1/auth/device/start',{clientVersion:version(),platform:process.platform});
  if(start.verificationUri!=='https://github.com/login/device'||!/^[A-Z0-9-]{4,16}$/.test(start.userCode))
    throw Object.assign(new Error('cloud'),{code:'response_invalid'});
  out(`在浏览器打开 ${start.verificationUri}\n输入代码：${start.userCode}\n只读取你的 GitHub 公开资料，不申请任何仓库权限。等待确认……`);
  let interval=Math.max(5,Number(start.intervalSeconds)||5);
  const deadline=Date.now()+Math.min(1800,Number(start.expiresInSeconds)||900)*1000;
  while(Date.now()<deadline){
    await sleep(interval*1000);
    const value=await post('/v1/auth/device/poll',{deviceCode:start.deviceCode,deviceHash:device,deviceLabel:`${process.platform}-${process.arch}`});
    if(value.status==='pending'){interval=Math.max(interval,Number(value.intervalSeconds)||0);continue;}
    if(value.status!=='authorized'){out(line(value.message)||`登录没有完成：${line(value.status)}`);return 1;}
    writeProAuth({version:1,endpoint,token:value.token,githubLogin:value.githubLogin,githubId:value.githubId,
      deviceHash:device,memorySync,savedAt:new Date().toISOString()},env);
    out(`已登录：${line(value.githubLogin)}`);
    out(memorySync?'经验同步已开启：上传的是按规则遮住密钥、路径和内网地址后的教训文字，不传源码；少数写法可能遮不全。关闭：cm-workflow pro config memory-sync off'
      :'经验同步已关闭。');
    out(`每次联网的内容都记在 ${auditPath(env)}`);
    return 0;
  }
  out('登录超时，没有保存任何凭证。请重新运行 login。');return 1;
}
function status({env,out}){
  if(env.CM_PRO_LOCAL_MODULE)out('本机模块模式：不联网，由 CM_PRO_LOCAL_MODULE 指向的文件应答。');
  const current=readProAuth(env);
  if(current.state==='missing'){out('未登录 CM Pro：所有流程按开源版本地逻辑运行。');return 0;}
  if(current.state==='invalid'){
    out(`登录文件不能用，已按未登录处理：${PROBLEMS[current.reason]??'内容损坏'}（${current.reason}）。\n文件：${proAuthPath(env)}`);
    if(current.reason==='auth_permissions')out(`修复：chmod 600 "${proAuthPath(env)}"`);
    return 1;
  }
  const {auth}=current;
  out(`已登录：${auth.githubLogin}\n云端：${auth.endpoint}\n经验同步：${auth.memorySync?'开':'关'}\n联网记录：${auditPath(env)}`);
  return 0;
}
function audit(args,{env,out}){
  const count=args.length===0?20:args.length===2&&args[0]==='--last'&&/^[1-9]\d{0,3}$/.test(args[1])?Number(args[1]):null;
  if(count===null)return null;
  let text;try{text=fs.readFileSync(auditPath(env),'utf8');}catch(error){if(error.code!=='ENOENT')throw error;out('没有任何联网记录。');return 0;}
  out(`${auditPath(env)}\n${text.trimEnd().split('\n').slice(-count).join('\n')}`);return 0;
}
function config(args,{env,out}){
  if(args.length!==2||args[0]!=='memory-sync'||!['on','off'].includes(args[1]))return null;
  const current=readProAuth(env);if(current.state!=='ok'){out('还没有可用的登录，设置没有改。');return 1;}
  writeProAuth({...current.auth,memorySync:args[1]==='on'},env);
  out(args[1]==='on'?'经验同步已开启。':'经验同步已关闭，以后不再上传教训；云端已有的不会自动删除。');return 0;
}
function logout({env,out}){
  try{fs.unlinkSync(proAuthPath(env));}catch(error){if(error.code!=='ENOENT')throw error;out('本来就没有登录。');return 0;}
  out('已退出：本机凭证已删除。');return 0;
}
export async function main(argv=process.argv.slice(2),{env=process.env,out=console.log,error=console.error,sleep=wait}={}){
  const [command='status',...rest]=argv,io={env,out,sleep};let code=null;
  try{
    if(command==='login')code=await login(rest,io);
    else if(command==='audit')code=audit(rest,io);
    else if(command==='config')code=config(rest,io);
    else if(rest.length===0&&['status','whoami'].includes(command))code=status(io);
    else if(rest.length===0&&command==='logout')code=logout(io);
    else if(rest.length===0&&['--help','-h'].includes(command)){out(usage);return 0;}
  }catch(failure){error(`CM Pro 操作没有完成：${failure.code??'unexpected_error'}`);return 1;}
  if(code===null){error(usage);return 2;}
  return code;
}
if(isEntry(import.meta.url))process.exitCode=await main();
