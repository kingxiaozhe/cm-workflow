#!/usr/bin/env node
// Follows a background driver's output for a Monitor: prints each live request
// line and ends by itself once that driver has exited, so the Monitor does not
// outlive the run until its own expiry. Read-only; it never answers a request.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {LIVE_REQUEST_PREFIX} from '../runtime/js/cm-ai/live-evidence.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';

const USAGE='用法: cm-drive-watch.mjs --output <后台驾驶员的输出文件> --plan <该驾驶员的 PLAN.json>\n'
  +'只打印 live_evidence_request 行；驾驶员进程退出且输出读完后自行结束。\n'
  +'--plan 要与启动驾驶员时写的是同一个绝对路径：找不到对应的驾驶员进程时打印一行说明并以退出码 1 结束。';
const NOT_SEEN='[watch] 没看到用这份 PLAN 的驾驶员进程，监视已结束，之后的请求不会再报。它可能已经退出（看后台任务的结束通知）；'
  +'若它还在运行，说明 --plan 与启动驾驶员时的写法不一致，两边改用同一个绝对路径后重新监视。';
const POLL_MS=500,GRACE_MS=5000;

function parse(argv){
  const options={};
  for(let i=0;i<argv.length;i+=2){
    if(!['--output','--plan'].includes(argv[i])||typeof argv[i+1]!=='string'||argv[i+1]==='')return null;
    options[argv[i].slice(2)]=argv[i+1];
  }
  return options.output&&options.plan?options:null;
}
// A driver for this plan: a *-drive.mjs command line whose --plan value, wherever it sits,
// is this very path (absolute, or with links resolved), not a longer path that starts with it.
// A relative --plan on the driver is not matched: it could be any run's, and the watch then says so.
export function driverAlive(plan,{self=process.pid,list=()=>execFileSync('ps',['-axo','pid=,command='],{encoding:'utf8'})}={}){
  const names=new Set([path.resolve(plan)]);
  try{names.add(fs.realpathSync(plan));}catch{}
  const literal=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const named=[...names].map(name=>new RegExp(`\\s--plan[\\s=]["']?${literal(name)}["']?(\\s|$)`));
  return list().split('\n').some(row=>{
    const match=/^\s*(\d+)\s+(.*)$/.exec(row);
    return match&&Number(match[1])!==self&&/-drive\.mjs["']?(\s|$)/.test(match[2])&&named.some(pattern=>pattern.test(match[2]));
  });
}

async function main(){
  const options=parse(process.argv.slice(2));
  if(!options){process.stderr.write(USAGE+'\n');process.exit(2);}
  const started=Date.now();let offset=0,rest='',seen=false;
  for(;;){
    let size=0;
    try{size=fs.statSync(options.output).size;}catch(error){if(error.code!=='ENOENT')throw error;}
    if(size<offset){offset=0;rest='';}
    if(size>offset){
      const fd=fs.openSync(options.output,'r'),chunk=Buffer.alloc(size-offset);
      try{fs.readSync(fd,chunk,0,chunk.length,offset);}finally{fs.closeSync(fd);}
      offset=size;
      const lines=(rest+chunk.toString('utf8')).split('\n');rest=lines.pop();
      for(const line of lines)if(line.startsWith(LIVE_REQUEST_PREFIX))process.stdout.write(line+'\n');
      continue;
    }
    // ps 不可用（如原生 Windows）时无法判断退出：保持跟随，由 Monitor 自己的期限收尾。
    let alive=true;
    try{alive=driverAlive(options.plan);}catch{}
    seen=seen||alive;
    if(!alive&&(seen||Date.now()-started>=GRACE_MS)){
      if(rest.startsWith(LIVE_REQUEST_PREFIX))process.stdout.write(rest+'\n');
      // Never having seen the driver is ambiguous, so it is said out loud rather than ended quietly.
      if(!seen){process.stdout.write(NOT_SEEN+'\n');process.exitCode=1;}
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,POLL_MS));
  }
}
if(isEntry(import.meta.url))await main();
