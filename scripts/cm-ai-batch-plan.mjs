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
import {readControlPolicyFile} from '../runtime/js/cm-ai/control-policy.mjs';
import {recordBatchSessionHandoff} from '../runtime/js/cm-ai/host-progress.mjs';
import {batchMemberRunId} from './cm-ai-batch-drive.mjs';

const usage='usage: cm-ai-batch-plan.mjs --specs-dir PATH --code-project PATH --repository-id ID --batch-id ID [--workflow-config PATH] [--control-config POLICY.json]\nOptional --control-config: the v2 control policy the batch host will be launched with; under qa:"external" fixed QA checkpoints no longer keep tasks out of one-member groups.';
function parse(argv){
  const flags=new Map([['--specs-dir','specsDir'],['--code-project','codeProject'],['--repository-id','repositoryId'],
    ['--batch-id','batchId'],['--workflow-config','workflowConfig'],['--control-config','controlConfig']]);
  const input={};
  for(let index=0;index<argv.length;index+=2){
    const key=flags.get(argv[index]);
    if(!key||index+1>=argv.length||Object.hasOwn(input,key))return null;
    input[key]=argv[index+1];
  }
  return ['specsDir','codeProject','repositoryId','batchId'].every(key=>typeof input[key]==='string')?input:null;
}
// A config error says what is wrong instead of a bare code (2026-12-01 probe). Parser messages
// interpolate key names, field paths, file paths and file text, so a message is shown only when
// it matches, whole, one of the parser's fixed templates below (Codex rounds 1-5: every
// cut-and-replace scheme leaked). Field paths in "must be …" templates come from validateRaw,
// which rejects unknown keys first; credential checks run earlier on raw keys, so their
// location is never shown. Anything else is named by category only.
const CONTROL=/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;
const FIXED=new Set(['unclosed quote or inline collection','empty scalar is not allowed','unterminated quoted scalar',
  'mapping key cannot be empty','mapping keys must be strings','tabs are not allowed for indentation','configuration is empty',
  'root indentation must be zero','configuration nesting is too deep','expected an indented mapping or list','unexpected indentation',
  'mixed mapping and list','empty list item',"expected 'key: value'",'unexpected content','invalid JSON: unterminated string',
  'invalid JSON: object key must be a string',"invalid JSON: expected ':'","invalid JSON: expected ',' or '}'","invalid JSON: expected ',' or ']'",
  'configuration must be a regular file','file exceeds configuration size limit','secret-like value is forbidden',
  'configuration contains a secret-like value','user.runtimes.available conflicts with user.preset','configuration text must be a string',
  'roles.external_expert must use adapter external-browser and source browser','policies.tests includes browser but roles.browser_qa.adapter is not browser',
  'invalid_runtime','runtime_not_declared','cross_runtime_review_required']);
const FIELD='(?:config|user|project|roles|policies|parallel|runtimes|preset)(?:\\.[a-z_]{1,32}){0,4}';
const TEMPLATES=[/^invalid JSON near byte \d+$/,/^configuration(?: text)? exceeds \d+ bytes$/,
  /^config\.worktree\.(?:copy must contain at most 32 distinct relative POSIX file paths|setup must contain at most 8 non-empty strings|timeout_seconds must be an integer from 1 to 3600)$/,
  new RegExp(`^${FIELD} (?:must be a mapping|must be a non-empty string|contains unsupported characters|must be boolean|must equal integer 1|must be an integer from 1 to 4|must be a non-empty list(?: of logic/commands/browser)?|contains an unsupported test kind|must be one of: [A-Za-z0-9_.-]+(?:, [A-Za-z0-9_.-]+)*)$`),
  /^multiple CM workflow configs found: \.cm-workflow\.(?:yml|yaml|json)(?:, \.cm-workflow\.(?:yml|yaml|json))+$/,
  /^(?:config\.)?roles\.[a-z_]{1,32}\.(?:adapter cannot be external-browser; only external_expert may use (?:the external browser|it)|adapter browser is reserved for browser_qa|source browser is reserved for external_expert)$/,
  /^roles\.[a-z_]{1,32}\.adapter [a-z-]{1,32} needs the [a-z]{1,16} runtime, but runtimes\.available declares [a-z]{1,16}$/,
  /^roles\.coder and roles\.reviewer both resolve to [a-z]{1,16}; with runtimes\.available both, review must run on the other runtime$/];
// Fixed heads whose tail is file text: the head names the kind of error.
const HEADS=['invalid inline mapping item','invalid quoted scalar','unsupported YAML feature','invalid JSON'];
export function redactConfigMessage(raw){
  let message=String(raw).replace(CONTROL,' ').trim(),head='';
  for(let prefix;(prefix=/^(?:runtimes\.yml|user\.runtimes|line \d{1,7}): /.exec(message));){head+=prefix[0];message=message.slice(prefix[0].length);}
  if(FIXED.has(message)||TEMPLATES.some(template=>template.test(message)))return head+message;
  // Only two parser messages carry a path, each at a fixed place (Codex round 7: scanning every
  // ": " let an unknown key dressed as "<path>: <safe sentence>" through). In the batch plan a
  // message that starts with an absolute path is readConfigText on the user-level runtimes.yml.
  const oversized=/^configuration file exceeds (\d+) bytes: /.exec(message);
  if(oversized)return `${head}项目配置文件 configuration file exceeds ${oversized[1]} bytes（路径不回显）`;
  if(/^(?:\/|[A-Za-z]:\\)(?:.*?[\/\\])?runtimes\.yml: /.test(message)){
    const tail=/: (configuration must be a regular file|configuration exceeds \d+ bytes)$/.exec(message);
    return tail?`${head}用户级 runtimes.yml: ${tail[1]}`:`${head}用户级 runtimes.yml 读取失败（路径与系统原文不回显）`;
  }
  // "user.runtimes: " wraps only the lstat failure of the user-level file (loadUserRuntimes).
  if(head.endsWith('user.runtimes: '))return `${head}用户级 runtimes.yml 读取失败（路径与系统原文不回显）`;
  const unknown=new RegExp(`^(${FIELD}) has unknown field\\(s\\): `).exec(message);
  if(unknown)return `${head}${unknown[1]} has unknown field(s)（字段名不回显）`;
  if(/: (?:credential fields|secret-like values) are forbidden$/.test(message))return '有凭证字段名或疑似密钥的值（位置不回显）';
  if(/^duplicate (?:JSON object )?key "/.test(message))return `${head}有重复的键（键名不回显）`;
  if(/^missing value for "/.test(message))return `${head}缺少值（键名不回显）`;
  const kind=HEADS.find(name=>message.startsWith(`${name}: `));
  return head+(kind?`${kind}（原文不回显）`:'配置格式或字段不合法（原文含用户写的内容，不回显）');
}
function planFailureReason(error){
  if(typeof error?.reason==='string')return {reason:error.reason};
  if(error instanceof SyntaxError)return {reason:'--workflow-config 或 --control-config 文件不是合法 JSON；改正后重新运行 cm-ai-batch-plan'};
  if(error?.name!=='ConfigError'||typeof error.message!=='string')return {};
  return {reason:`项目工作流配置无效：${redactConfigMessage(error.message)}。检查代码根的 .cm-workflow.yml（或 .yaml/.json）与用户级 ~/.cm-workflow/runtimes.yml，改正后重新运行 cm-ai-batch-plan`};
}
export function main(argv=process.argv.slice(2)){
  if(argv.length===1&&['--help','-h'].includes(argv[0])){process.stdout.write(usage+'\n');return 0;}
  const input=parse(argv);
  if(!input){process.stderr.write(usage+'\n');return 2;}
  try{
    const specsDir=fs.realpathSync(path.resolve(input.specsDir)),codeProject=fs.realpathSync(path.resolve(input.codeProject));
    const project=loadConfig({projectRoot:codeProject}),settings=parallelSettings(project);
    // The single-task workflow configuration the batch host gets for these tasks: its
    // QA critical paths keep tasks that would hit them out of one-member groups.
    const workflow=input.workflowConfig===undefined?null
      :validateHostWorkflowConfiguration(JSON.parse(fs.readFileSync(path.resolve(input.workflowConfig),'utf8')));
    const controlPolicy=input.controlConfig===undefined?null:readControlPolicyFile(path.resolve(input.controlConfig));
    // The batch launch refuses these pairs (cm-ai-batch-host.mjs, cm-ai-batch-drive.mjs): say so here.
    if(controlPolicy?.qa==='external'&&workflow===null)throw Object.assign(new Error('batch_workflow_missing'),{code:'batch_workflow_missing',
      reason:'策略 qa:"external" 需要 --workflow-config（其 qa 可为 null）：必需 QA 按策略跳过后的文档核对与 run_done 由它提供'});
    if(controlPolicy?.qa==='run'&&workflow?.qa==null)throw Object.assign(new Error('batch_workflow_missing'),{code:'batch_workflow_missing',
      reason:'策略 qa:"run" 需要 --workflow-config 且其中 qa 不为 null'});
    const plan=planCmAiBatch({specsDir,codeProject,repositoryId:input.repositoryId,batchId:input.batchId,settings,workflow,worktree:project.worktree,controlPolicy});
    // Conversation development: the session now writes every member's first-round
    // answer before the first advance; record the hand-over for run analysis
    // (diagnostic only, a failed write changes nothing here).
    if(plan.mode==='batch'&&controlPolicy?.development==='conversation')
      recordBatchSessionHandoff({specsDir,codeProject,batchId:input.batchId,feature:plan.feature,
        memberRuns:plan.config.batch.tasks.map(task=>batchMemberRunId(input.batchId,`${task.feature}/${task.taskId}`))});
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
