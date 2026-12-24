#!/usr/bin/env node
// Machine-wide stop switch for every cm workflow (runtime/js/stop-flag.mjs).
//   status (default)      read-only
//   on [--reason TEXT]    stop: every run finishes its current step and starts no other
//   off --response TEXT   the person's own words that work may go on; nothing else lifts it
// Creating or deleting the file by hand does the same.
import fs from 'node:fs';
import path from 'node:path';
import {stopFlagPath,stopRequested} from '../runtime/js/stop-flag.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';

const usage='usage: cm-stop.mjs [status] | on [--reason TEXT] | off --response TEXT';
function parse(argv){
  const [command='status',...rest]=argv,flag={status:null,on:'--reason',off:'--response'}[command];
  if(flag===undefined||rest.length&&(rest.length!==2||rest[0]!==flag))throw new Error('invalid arguments');
  const text=rest[1]?.trim()??'';
  if(rest.length&&!text)throw new Error(`${flag} needs text`);
  if(command==='off'&&!text)throw new Error('off needs --response with the person\'s own words');
  return {command,text};
}
export function main(argv=process.argv.slice(2),{env=process.env,stdout=process.stdout,stderr=process.stderr}={}){
  let input;
  try{input=parse(argv);}catch(error){stderr.write(`${usage}\nERROR: ${error.message}\n`);return 2;}
  const file=stopFlagPath(env);
  try{
    if(input.command==='on'){
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      // An existing switch keeps its first time and reason.
      try{fs.writeFileSync(file,JSON.stringify({at:new Date().toISOString(),reason:input.text||null})+'\n',{mode:0o600,flag:'wx'});}
      catch(error){if(error.code!=='EEXIST')throw error;stdout.write(`急停本来就开着：${file}\n`);return 0;}
      stdout.write(`急停已打开：本机所有 cm 流程做完手头这一步就停，不再开始新的步骤。\n标记文件：${file}\n`);
      return 0;
    }
    if(input.command==='off'){
      try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')throw error;stdout.write('急停本来就没开。\n');return 0;}
      stdout.write(`急停已解除（用户原话：${input.text}）。停下的运行不会自己动，重发原来的操作即可接着做。\n`);
      return 0;
    }
  }catch(error){stderr.write(`急停开关没有改成：${error.code??error.message}（${file}）\n`);return 1;}
  if(!stopRequested(env)){stdout.write(`急停没开。标记文件位置：${file}\n`);return 0;}
  let note='';
  try{const value=JSON.parse(fs.readFileSync(file,'utf8'));note=`\n时间：${value.at??'未记录'}\n原因：${value.reason??'未填写'}`;}catch{/* made by hand */}
  stdout.write(`急停开着：本机所有 cm 流程不开始新的步骤。\n标记文件：${file}${note}\n`);
  return 0;
}
if(isEntry(import.meta.url))process.exitCode=main();
