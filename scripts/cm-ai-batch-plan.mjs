#!/usr/bin/env node
// Prints the batch configuration /cm-ai runs for the feature admission selects,
// grouped from the approved tasks.md (runtime/js/cm-ai/batch-plan.mjs). The
// session no longer writes groups by hand; the batch host validates them again.
//
// stdout: {mode:"batch",feature,groups,config} — pass config to cm-ai-batch-host
//         as the batch configuration file;
//         {mode:"serial",feature,reason} — run the feature's tasks one at a time
//         with cm-ai-admission --print-run-definition, as before;
//         {mode:"complete"} — no task is left.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadConfig} from './cm-workflow-config.mjs';
import {planCmAiBatch,parallelSettings} from '../runtime/js/cm-ai/batch-plan.mjs';
import {validateHostWorkflowConfiguration} from '../runtime/js/cm-ai/host-workflow-capabilities.mjs';

const usage='usage: cm-ai-batch-plan.mjs --specs-dir PATH --code-project PATH --repository-id ID --batch-id ID [--workflow-config PATH]';
function parse(argv){
  const flags=new Map([['--specs-dir','specsDir'],['--code-project','codeProject'],['--repository-id','repositoryId'],
    ['--batch-id','batchId'],['--workflow-config','workflowConfig']]);
  const input={};
  for(let index=0;index<argv.length;index+=2){
    const key=flags.get(argv[index]);
    if(!key||index+1>=argv.length||Object.hasOwn(input,key))return null;
    input[key]=argv[index+1];
  }
  return ['specsDir','codeProject','repositoryId','batchId'].every(key=>typeof input[key]==='string')?input:null;
}
// A config error says what is wrong instead of a bare code (2026-12-01 probe). Parser
// messages that quote the file's own text keep only their fixed prefix, so a value written
// in .cm-workflow.yml is never echoed; field paths, line numbers and key names stay.
const QUOTING_PREFIXES=['invalid inline mapping item','invalid quoted scalar','invalid JSON','unsupported YAML feature'];
function planFailureReason(error){
  if(typeof error?.reason==='string')return {reason:error.reason};
  if(error instanceof SyntaxError)return {reason:'--workflow-config 文件不是合法 JSON；改正后重新运行 cm-ai-batch-plan'};
  if(error?.name!=='ConfigError'||typeof error.message!=='string')return {};
  // Control and bidi characters never reach the terminal; a quoting prefix anywhere in the
  // message (a runtimes.yml error arrives as "runtimes.yml: invalid inline mapping item: …")
  // cuts everything after it.
  let message=error.message.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g,' ').trim();
  // The earliest prefix decides; only a message that ends in exactly "invalid JSON near byte N"
  // there keeps its byte position (Codex round 3: that text written inside a value skipped the cut).
  const at=Math.min(...QUOTING_PREFIXES.map(prefix=>message.indexOf(prefix)).filter(index=>index!==-1));
  if(Number.isFinite(at)&&!/^invalid JSON near byte \d+$/.test(message.slice(at))){
    const prefix=QUOTING_PREFIXES.find(prefix=>message.startsWith(prefix,at));
    message=`${message.slice(0,at+prefix.length)}（原文不回显）`;
  }
  return {reason:`项目工作流配置无效：${message.slice(0,500)}。检查代码根的 .cm-workflow.yml（或 .yaml/.json）与用户级 ~/.cm-workflow/runtimes.yml，改正后重新运行 cm-ai-batch-plan`};
}
export function main(argv=process.argv.slice(2)){
  if(argv.length===1&&['--help','-h'].includes(argv[0])){process.stdout.write(usage+'\n');return 0;}
  const input=parse(argv);
  if(!input){process.stderr.write(usage+'\n');return 2;}
  try{
    const specsDir=fs.realpathSync(path.resolve(input.specsDir)),codeProject=fs.realpathSync(path.resolve(input.codeProject));
    const settings=parallelSettings(loadConfig({projectRoot:codeProject}));
    // The single-task workflow configuration the batch host gets for these tasks: its
    // QA critical paths keep tasks that would hit them out of one-member groups.
    const workflow=input.workflowConfig===undefined?null
      :validateHostWorkflowConfiguration(JSON.parse(fs.readFileSync(path.resolve(input.workflowConfig),'utf8')));
    const plan=planCmAiBatch({specsDir,codeProject,repositoryId:input.repositoryId,batchId:input.batchId,settings,workflow});
    process.stdout.write(JSON.stringify(plan)+'\n');return 0;
  }catch(error){
    process.stderr.write(JSON.stringify({error:{code:error.code??'batch_plan_failed',...planFailureReason(error)}})+'\n');return 1;
  }
}
function isMain(entry){
  if(!entry)return false;
  try{return fs.realpathSync(entry)===fileURLToPath(import.meta.url);}catch{return path.resolve(entry)===fileURLToPath(import.meta.url);}
}
if(isMain(process.argv[1]))process.exitCode=main();
