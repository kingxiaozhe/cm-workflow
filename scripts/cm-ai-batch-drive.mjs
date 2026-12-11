#!/usr/bin/env node
// cm-ai-batch-host 的单步驾驶员；PLAN 路径相对 PLAN 文件。
// operation -> possible host_request kinds (conservative over all batch tasks):
// advance -> develop, check: cm-ai-batch-run.mjs handle/driveMember -> start,
//   host-conversation-execution.mjs worker/check. Protected config makes check
//   host-owned in createProjectExecution; provider development makes develop host-owned,
//   except batch.memberDevelopment session members, answered only through live develop.
// advance -> qa_assess, qa_logic, qa_browser, documentation_sync,
//   documentation_inspect: host-workflow-capabilities.mjs createHostWorkflowCapabilities;
//   batch-run.mjs driveMember/handle can reach qa, context_refresh and finalization.
// advance -> verification_precheck: host-conversation-execution.mjs verificationGate.
// advance -> init_generate, init_verify: host-bootstrap.mjs via batch-host.mjs
//   bootstraps; init_verify contains execution evidence, so this driver refuses.
// status/cancel -> none: batch-run.mjs handle routes only these and advance;
//   host-session.mjs operationNames admits all three. Other operationNames belong
//   to child/single-task hosts and are not batch operations.
// develop_redo/abandon_effect/abandon_review/bootstrap_review_recover -> none:
//   batch-run.mjs memberAction forwards one to the stopped member's cm-ai entry (Q24).
import {SYMLINK_BASELINE_VERSION} from '../runtime/js/cm-ai/symlink-material.mjs';
import {readBatchExecutionPolicy} from '../runtime/js/cm-ai/execution-policy.mjs';
import {batchSegments,batchMemberWorktree} from '../runtime/js/cm-ai/batch-location.mjs';
import {readBatchExternalModels,batchModelsFile} from '../runtime/js/cm-ai/external-group-models.mjs';
import {loadConfig,resolveProtectedRuntimes} from './cm-workflow-config.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHostCheck,reportHostCheckProgress} from '../runtime/js/cm-ai/host-check.mjs';
import {recordCheckCommands,recordSessionHandoff} from '../runtime/js/cm-ai/host-progress.mjs';
import {readQaAssessment} from '../runtime/js/cm-ai/host-qa-policy.mjs';
import {validateHostWorkflowConfiguration} from '../runtime/js/cm-ai/host-workflow-capabilities.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {validateRunDefinition} from './cm-ai-run.mjs';
import {createCmAiBatch} from './cm-ai-batch-run.mjs';
import {readConversationReviewConfiguration,readConversationProtection} from './cm-ai-host.mjs';
import {validateCmAiAnswer,developFilename,preflightDevelopDeliveries,baselineScope,inputLimitFrom,
  applyDevelopEdits,protectedDevelopEdits,reviewResponseWriteFailure,developPreview,plannedCheckResults,journalRestBytes,
  readDriverControl,controlDevelopAttempts} from './cm-ai-drive.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {readRunnerHistory,projectedRunnerStatus,RECHECK_CODES,DOCUMENTATION_SYNC_CODES} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {developmentRetryable} from '../runtime/js/cm-ai/cm-ai-conversation-entry.mjs';
import {stderr,stop,readJson,loadPlanFile,requireFields,preflightAnswers,driveHost,planCheckTimeout} from '../runtime/js/cm-ai/drive-core.mjs';
import {rateLimitRetryEligible} from '../runtime/js/cm-ai/drive-rate-limit.mjs';

import {driverLiveEvidence,qaAnswerWindowShortfall} from '../runtime/js/cm-ai/live-evidence.mjs';
import {EXECUTOR_REASON_CODES} from '../runtime/js/executor-version.mjs';
import {HOST_ANSWER_TIMEOUT_DEFAULT_MS,hostAnswerTimeoutMs} from '../runtime/js/cm-ai/host-tool-bridge.mjs';
import {cmAiNextStep,cmAiBatchMemberSessionWork} from '../runtime/js/cm-ai/drive-next-step.mjs';

// PLAN.liveEvidence: fresh current-session evidence; see docs/live-evidence-drivers.md.
const HOST=fileURLToPath(new URL('./cm-ai-batch-host.mjs',import.meta.url));
const KINDS={develop:'develop.json',qa_assess:'qa-assess.json',
  documentation_sync:'documentation-sync.json',documentation_inspect:'documentation-inspect.json'};
// Q24: per-member recovery grants (cm-ai-batch-host.mjs) and their batch operation.
const MEMBER_ACTION_FLAGS={develop_redo:'--allow-develop-redo',abandon_effect:'--allow-abandon-effect',
  abandon_review:'--allow-abandon-review',bootstrap_review_recover:'--allow-bootstrap-review-recovery'};
const PAIRS=new Set(['--external-models-config','--runtime','--review-runtime','--review-config','--browser-qa','--protected-conversation-config',
  '--protected-config','--allow-provider-development','--input-limit','--qa-environment-failure',...Object.values(MEMBER_ACTION_FLAGS)]);
const FLAGS=new Set(['--execution-optimizations','--external-models','--allow-qa','--rerun-unknown-qa','--rerun-blocked-qa','--verification-precheck',
  '--allow-bootstrap-write']);
const isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const nonempty=x=>typeof x==='string'&&x.trim().length>0;
function taskKey(task){return `${task.feature}/${task.taskId}`;}
// v2 provider batch members the current session develops (batch.memberDevelopment,
// validated by createCmAiBatch). No field or another policy: none, the old behavior.
export function batchSessionMembers(batch,policy){
  if(policy?.development!=='provider'||!isObject(batch.memberDevelopment))return new Set();
  const keys=batch.tasks.map(taskKey);
  return new Set(Object.entries(batch.memberDevelopment).filter(([key,value])=>value==='session'&&keys.includes(key)).map(([key])=>key));
}
export function batchLiveDevelopError(sessionMembers,declared,operation){
  if(declared&&!sessionMembers.size)return 'PLAN.liveEvidence.kinds 声明了 develop，但批次没有开发方为会话的成员（v2 development:"provider" 且 batch.memberDevelopment 列出）；develop 只用于这些成员';
  if(operation==='advance'&&sessionMembers.size&&!declared)
    return `批次成员 ${[...sessionMembers].join(', ')} 由当前会话开发：PLAN.liveEvidence.kinds 需要声明 develop；会话成员不能用静态 develop 答案应答`;
  return null;
}
// The session member's develop call is cut by the runner at the host answer limit
// (host-conversation-execution.mjs outerTimeoutMs, 30 minutes) and recorded as
// call_timeout; the driver's wait ends a margin later, never first.
export const LIVE_DEVELOP_MARGIN_MS=60000;
export function liveDevelopWaitMs(env=process.env){
  let limit=HOST_ANSWER_TIMEOUT_DEFAULT_MS;
  try{limit=Math.max(limit,hostAnswerTimeoutMs(env));}catch{/* the batch host does not read it either */}
  return limit+LIVE_DEVELOP_MARGIN_MS;
}
export function liveAnswerRoute(row,{live,runs,sessionMembers}){
  if(!live.has(row.kind))return false;
  return row.kind!=='develop'||sessionMembers.has(runs.get(row.payload?.request?.identity?.runId)?.key);
}
export function batchMemberActionPlanError(operation,plan,permissions,keys){
  const flag=MEMBER_ACTION_FLAGS[operation];if(!flag)return null;
  if(plan.mode!=='resume')return `${operation} 只用于 mode resume`;
  if(!keys.includes(plan.taskKey))return `${operation} 需要 PLAN.taskKey 为本批次当前停住的成员 FEATURE/TASK`;
  if(!(typeof plan.reason==='string'&&plan.reason.trim().length>0&&Buffer.byteLength(plan.reason,'utf8')<=500&&!/[\r\n\0]/.test(plan.reason)))
    return `${operation} 需要单行 PLAN.reason（最多 500 UTF-8 字节）`;
  if(!permissions.some((name,index)=>name===flag&&permissions[index+1]===plan.taskKey))return `${operation} 需要 permissions 中的 ${flag} ${plan.taskKey}`;
  return null;
}
// The member run id the batch host derives for one task (generation 2: the serial fallback).
export function batchMemberRunId(batchId,key,generation=1){
  return `task-${digest(generation===1?{batchId,task:key}:{batchId,task:key,generation}).slice(0,48)}`;
}
// A member stop that hands code work to the session: record it for run analysis.
// Only the member runs of this batch; a failed write never changes the verdict.
export function recordBatchMemberHandoff(row,{exitCode,v2Conversation},{runs,definitions,runtime}){
  const kind=cmAiBatchMemberSessionWork(row,{exitCode,v2Conversation}),identity=row?.result?.identity,binding=runs.get(identity?.runId);
  const definition=binding&&definitions.get(binding.key);
  if(!kind||!definition||identity.taskId!==definition.identity.taskId)return null;
  recordSessionHandoff({definition,identity,runtime:runtime??'codex',kind});
  return kind;
}
export function batchDevelopAttempts(state,key,permissions,controlPolicy=null){
  if(controlPolicy)return controlPolicy.development==='provider'?[]:controlDevelopAttempts(state,'advance').attempts;
  // The configured round-1 review may lead into round 2 within the
  // same advance (Codex round 1 on Q28): list it too; a missing a2 answer then
  // holds the task after that review (revision_answer_required) instead of
  // sending an unanswerable develop request.
  const reviewNext=state.attempt===1;
  // A re-check (check_answer_*) re-runs only the checks: no developer answer for this round.
  if(state.state==='blocked'&&RECHECK_CODES.includes(state.code))return reviewNext?[2]:[];
  // Q16/Q17: a documentation-only redo reuses the journaled developer answer.
  if(state.state==='blocked'&&DOCUMENTATION_SYNC_CODES.includes(state.code))return reviewNext?[2]:[];
  if(developmentRetryable(state))return reviewNext?[1,2]:[state.attempt];
  if(state.state==='ready'&&state.attempt===1)return [1,2];
  if(['ready','changes_requested'].includes(state.state))return [state.attempt];
  if(['awaiting_review','pending_review'].includes(state.state)&&state.attempt<2)return [state.attempt+1];
  return [];
}
function actualCwd(bundle,key,generation=1){
  if(generation===2)return bundle.batch.codeProject;
  const group=bundle.batch.parallel?.find(group=>group.includes(key));
  if(!group)return bundle.batch.codeProject;
  const id=key.slice(key.lastIndexOf('/')+1);
  return batchMemberWorktree({codeProject:bundle.batch.codeProject,taskId:id,
    segments:batchSegments({specsDir:bundle.batch.specsDir,batchId:bundle.batch.batchId})});
}
// The first thing wrong with one PLAN.checks item, said plainly (2026-12-01 probe: a bare
// "格式错误" did not say which item or field). null when the item has the right shape.
export function checkItemProblem(item,ids,executionPolicy){
  if(!isObject(item))return '必须是对象';
  const known=['id','command','timeoutMs',...(executionPolicy?['sameExecutionAs']:[])];
  const unknown=Object.keys(item).filter(field=>!known.includes(field));
  // Field names and ids are echoed bounded and without control or bidi characters.
  const plain=value=>value.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,'?').slice(0,64);
  if(unknown.length)return `不认识的字段 ${unknown.slice(0,8).map(field=>JSON.stringify(plain(field))).join(', ')}（只允许 ${known.join(', ')}）`;
  if(!nonempty(item.id)||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.id))
    // Echo only a string id (bounded); another type is named, never serialized.
    return `id ${typeof item.id==='string'?JSON.stringify(plain(item.id)):`不是字符串（${item.id===null?'null':Array.isArray(item.id)?'array':typeof item.id}）`} 无效：须是以字母或数字开头、只含字母、数字、点、下划线、连字符的字符串，最长 128 个字符`;
  if(ids.has(item.id))return `id ${JSON.stringify(plain(item.id))} 重复，同一任务的检查 id 不能相同`;
  if(!Array.isArray(item.command)||!item.command.length)
    return `command 必须是非空的参数数组（每个参数一项，不经 shell），现在是 ${Array.isArray(item.command)?'空数组':typeof item.command}`;
  const bad=item.command.findIndex(arg=>typeof arg!=='string'||!arg.trim()||arg.includes('\0'));
  if(bad!==-1)return `command[${bad}] 必须是非空字符串（不能只有空白或含 NUL）`;
  return null;
}
function checkCommandShape(commands,key,plan,executionPolicy){
  if(!Array.isArray(commands)||!commands.length||commands.length>32)stop(2,`任务 ${key} 会反问 check，但 PLAN.checks.${key} 缺少真实命令列表`);
  const ids=new Set(),where=index=>`PLAN.checks.${key}[${index}] 格式错误：`;
  for(const [index,item] of commands.entries()){
    const problem=checkItemProblem(item,ids,executionPolicy);
    if(problem)stop(2,`${where(index)}${problem}；每项写成 {"id":"syntax","command":["node","--check","a.mjs"],"timeoutMs":900000}`);
    try{planCheckTimeout(plan,item);}catch{stop(2,`${where(index)}timeoutMs 需要 1..3600000 的整数（毫秒）`);}
    // sameExecutionAs reuses the item right before it: same id link, command and timeout.
    if(Object.hasOwn(item,'sameExecutionAs')){
      const previous=commands[index-1];
      const alias=index===0?'sameExecutionAs 不能写在第 1 项，它复用紧挨着的上一项'
        :item.sameExecutionAs!==previous.id?`sameExecutionAs 须等于紧挨着的上一项 id ${previous.id}`
        :JSON.stringify(item.command)!==JSON.stringify(previous.command)?'command 须与上一项完全相同才能用 sameExecutionAs 复用'
        :planCheckTimeout(plan,item)!==planCheckTimeout(plan,previous)?'timeoutMs 须与上一项相同才能用 sameExecutionAs 复用':null;
      if(alias)stop(2,where(index)+alias);
    }
    ids.add(item.id);
  }
  try{createHostCheck({cwd:process.cwd(),commands:commands.map(({timeoutMs,...item})=>item),reuseDeclared:executionPolicy!==null});}
  catch(error){stop(2,`PLAN.checks.${key} 格式错误: ${error.code??error.message}`);}
}
function preflight(){
  if(process.argv.length===3&&['--help','-h'].includes(process.argv[2])){
    process.stdout.write('新版 PLAN.controlConfig 为相对 PLAN 的 v2 控制配置路径；permissions 禁止所有 --allow-*，批次 qaFix 只能为 disabled。普通 advance 自动独立审查；缺少 develop-a2.json 时保持 revision_answer_required。显式成员恢复需要 resume、taskKey 与此前 status 返回的 PLAN.expectedControl，驾驶员不会读取新目标覆盖它。v2 development:"provider" 批次里 batch.memberDevelopment 列为 session 的成员由当前会话开发：PLAN.liveEvidence.kinds 必须声明 develop，回复原样交宿主校验，不预写 develop 答案。\n');
    process.stdout.write('用法: cm-ai-batch-drive.mjs --plan PLAN.json <operation>\n'
      +'operation: advance, status, cancel, reconcile_review（taskKey、invocationId）, develop_redo / abandon_effect / abandon_review / bootstrap_review_recover（resume、PLAN.taskKey、单行 PLAN.reason，permissions 带对应 --allow-… 任务）。PLAN: config, mode, hostContext, permissions, answers, checks, checkTimeoutMs。\n'
      +'checks 每项为 {id,command,timeoutMs?}；超时为 1..3600000 整数，默认 900000 ms（15 分钟）。\n'
      +'develop.json.edits 与单任务驾驶员相同：内容文件、{file,mode}、{mode}、{delete:true} 和新运行的 {symlink}。启动前同样拒绝超限、空交付与受保护模式下的非 UTF-8 内容（尚未开跑的后续任务不看代码树，只做答案本身就能判定的检查：单文件 1 MiB、答案写入的 scope 文件合计 2 MiB，等等；运行存档单条记录上限要看该任务开跑时的代码树，驾驶员事先算不出，超限交付写入后由宿主拦下，停在可重试的 blocked/develop_package_too_large）。\n'
      +'按已有配置自动审查，还没有 develop-a2.json 时照常启动：审查若要求修改，该任务停在 changes_requested（revision_answer_required），读 .reviews/<feature>-<task>-r1.md 的 findings 写好 develop-a2.json 后再 advance。\n');
    process.exit(0);
  }
  const loaded=loadPlanFile({name:'cm-ai-batch-drive.mjs',known:new Set(['advance','status','cancel','reconcile_review',...Object.keys(MEMBER_ACTION_FLAGS)])});
  const {plan,base,operation}=loaded;
  requireFields(plan,['config','mode','hostContext','permissions']);
  let control;
  try{control=readDriverControl(plan,base,operation,operation==='reconcile_review'||Object.hasOwn(MEMBER_ACTION_FLAGS,operation));}
  catch(error){stop(2,error.message);}
  if(control&&control.policy.qaFix!=='disabled')stop(2,'invalid_arguments: batch qaFix 必须为 disabled');
  if(control&&control.policy.reviewContinuation==='auto')stop(2,'invalid_arguments: 批次成员不支持第三次受控审查，batch reviewContinuation 不能为 auto（去掉该字段或改为 manual）');
  try{planCheckTimeout(plan);}catch(error){stop(2,error.message);}
  if(!['create','resume'].includes(plan.mode))stop(2,'mode 只能是 create 或 resume');
  if(!nonempty(plan.hostContext))stop(2,'hostContext 必须是当前真实会话 ID');
  if(plan.mode==='resume'&&plan.originalHostContext!==plan.hostContext)
    stop(2,'batch 宿主没有跨会话恢复入口；resume 需要 originalHostContext 等于 hostContext');
  if(plan.mode==='create'&&plan.originalHostContext)stop(2,'originalHostContext 只在 resume 时有意义');
  if(!Array.isArray(plan.permissions))stop(2,'permissions 必须是宿主参数数组');
  const permissions=[];
  for(let i=0;i<plan.permissions.length;i++){
    const name=plan.permissions[i];
    if(FLAGS.has(name))permissions.push(name);
    else if(PAIRS.has(name)&&nonempty(plan.permissions[i+1]))permissions.push(name,plan.permissions[++i]);
    else stop(2,`permissions 无效或缺少参数: ${name}`);
  }
  const config=path.resolve(base,plan.config),bundle=readJson(config,'批次定义');
  if(bundle===undefined)stop(2,`批次定义不存在: ${config}`);
  const configInfo=fs.lstatSync(config);
  if(!configInfo.isFile()||configInfo.isSymbolicLink()||configInfo.size>64*1024)
    stop(2,`批次定义不是安全的普通文件: ${config}`);
  if(!isObject(bundle)||!isObject(bundle.batch)||!isObject(bundle.workflows)
    ||!Array.isArray(bundle.batch.tasks)||!bundle.batch.tasks.length)stop(2,`批次定义格式错误: ${config}`);
  const batch=bundle.batch,keys=batch.tasks.map(taskKey);
  if(Object.hasOwn(batch,'reviewRuntime'))stop(2,'批次配置文件不能写 reviewRuntime；审查端只用 PLAN.permissions 的 --review-runtime 选择');
  if(new Set(keys).size!==keys.length||keys.length!==Object.keys(bundle.workflows).length
    ||keys.some(key=>!Object.hasOwn(bundle.workflows,key)))stop(2,'批次定义 workflows 与 tasks 不匹配');
  const sessionMembers=batchSessionMembers(batch,control?.policy);
  const liveDevelopError=batchLiveDevelopError(sessionMembers,Array.isArray(plan.liveEvidence?.kinds)&&plan.liveEvidence.kinds.includes('develop'),operation);
  if(liveDevelopError)stop(2,liveDevelopError);
  const definitions=new Map(),runs=new Map();
  try{
    for(const task of batch.tasks){
      const key=taskKey(task);
      definitions.set(key,validateRunDefinition({version:1,specsDir:batch.specsDir,
        codeProject:batch.codeProject,...(batch.codeProjects?{codeProjects:batch.codeProjects}:{}),
        feature:task.feature,identity:{repositoryId:batch.repositoryId,
          runId:batchMemberRunId(batch.batchId,key),
          taskId:task.taskId,attempt:1},scope:task.scope,requirements:task.requirements}));
      runs.set(definitions.get(key).identity.runId,{key,generation:1});
      runs.set(batchMemberRunId(batch.batchId,key,2),{key,generation:2});
      if(bundle.workflows[key]!==null)validateHostWorkflowConfiguration(bundle.workflows[key]);
    }
    // Use the batch owner's selection/parallel-group validator without opening a run.
    // The host validates groups with the launch policy (cm-ai-batch-host.mjs injects it); so does this check.
    createCmAiBatch({configuration:{...batch,...(control?{controlPolicy:control.policy}:{})},executionFor:async()=>({}),bootstrapKeys:Object.keys(bundle.bootstraps??{}),workflows:bundle.workflows,
      logHome:path.join(batch.specsDir,'.reviews','host-log-mirror')});
  }catch(error){
    // A release refusal is not an invalid definition: show its own exit (upgrade or reinstall).
    if(EXECUTOR_REASON_CODES.has(error?.code))stop(2,`${error.code}: ${error.reason}`);
    stop(2,`批次定义、scope 或 workflow 无效: ${error.code??error.message}${error.code==='protected_scope'&&typeof error.reason==='string'?`；${error.reason}`:''}`);}
  const log=path.join(batch.specsDir,'运行日志.jsonl');
  // Members the batch already rescheduled into a serial second generation
  // (batch_member_blocked). Their gen-2 run starts fresh at attempt 1.
  const rescheduled=new Set(),handedOff=new Set();
  // The project log is shared by every run in this specs root; only rows this
  // batch wrote (the scheduler's own decision rows, keyed by batchId) mean the
  // batch already exists. Any earlier task, PRD or batch run leaves the file.
  let batchRows=0;
  if(fs.existsSync(log))for(const line of fs.readFileSync(log,'utf8').split('\n')){
    if(!line.trim())continue;let row;try{row=JSON.parse(line);}catch{continue;}
    if(row?.workflow==='cm-ai'&&row.event==='decision'&&row.run_id===batch.batchId
      &&typeof row.phase==='string'&&row.phase.startsWith('batch_'))batchRows++;
    if(row?.workflow==='cm-ai'&&row.event==='decision'&&row.phase==='batch_member_blocked'&&row.run_id===batch.batchId
      &&row.generation===2&&typeof row.from_key==='string')rescheduled.add(row.from_key);
    // A handed-off task never develops again; a merged parallel member's worktree is gone,
    // so its journal cannot be replayed here (the batch host verifies it on its own).
    if(row?.workflow==='cm-ai'&&row.event==='decision'&&row.phase==='batch_handoff'&&row.run_id===batch.batchId
      &&typeof row.from_key==='string')handedOff.add(row.from_key);
  }
  const stores=Array.from(definitions.values(),d=>path.join(batch.specsDir,'.reviews','.execution',d.identity.runId,'state.json'));
  const hasLog=batchRows>0,hasStore=stores.some(file=>fs.existsSync(file));
  if(plan.mode==='resume'&&!hasLog&&!hasStore)
    stop(2,`恢复存档不存在: ${log} / ${stores.join(', ')}`);
  if(plan.mode==='create'&&operation==='advance'&&(hasLog||hasStore))
    stop(2,`批次已有存档，请用 resume: ${log}`);
  if(operation==='status'&&!hasStore)stop(2,`只读 status 需要已有任务存档: ${stores.join(', ')}`);
  // Only a new batch: an existing one resumes on its original boundary.
  if(operation==='advance'&&control?.policy.qa==='run'&&!hasLog&&!hasStore){
    const missing=keys.filter(key=>bundle.workflows[key]?.qa==null);
    if(missing.length)stop(2,`batch_workflow_missing: 策略 qa:"run" 的成员缺少 QA workflow: ${missing.join(', ')}；用 cm-ai-batch-plan --workflow-config 生成或补齐`);
  }
  if(operation==='advance'&&control?.policy.qa==='external'){
    const missing=keys.filter(key=>bundle.workflows[key]==null);
    if(missing.length)stop(2,`batch_workflow_missing: 策略 qa:"external" 的成员缺少 workflow（其 qa 可为 null；必需 QA 按策略跳过后的文档核对与 run_done 由它提供）: ${missing.join(', ')}；用 cm-ai-batch-plan --workflow-config 生成或补齐`);
  }
  const argumentValue=name=>permissions.includes(name)?permissions[permissions.indexOf(name)+1]:undefined;
  if(argumentValue('--external-models-config'))permissions[permissions.indexOf('--external-models-config')+1]=path.resolve(base,argumentValue('--external-models-config'));
  const chosenRuntime=argumentValue('--runtime')??'codex';
  const routes=permissions.includes('--protected-config')?resolveProtectedRuntimes(loadConfig({projectRoot:batch.codeProject}),chosenRuntime):{reviewerRuntime:argumentValue('--review-runtime')??chosenRuntime};
  let executionPolicy;
  try{executionPolicy=readBatchExecutionPolicy({batch,started:hasStore,enabled:permissions.includes('--execution-optimizations')});}catch(error){stop(2,error.code??'execution_policy_invalid');}
  let externalModels;
  try{externalModels=readBatchExternalModels({batch,started:hasStore,enabled:permissions.includes('--external-models'),inputFile:argumentValue('--external-models-config'),providers:[routes.coderRuntime,routes.reviewerRuntime].filter(Boolean)});}catch(error){stop(2,error.code??'external_model_configuration_invalid');}
  if(operation==='reconcile_review'&&(plan.mode!=='resume'||!keys.includes(plan.taskKey)||!nonempty(plan.invocationId)))stop(2,'reconcile_review requires resume, taskKey and original invocationId');
  if(control&&Object.hasOwn(MEMBER_ACTION_FLAGS,operation)){
    if(!keys.includes(plan.taskKey)||!nonempty(plan.reason)||Buffer.byteLength(plan.reason,'utf8')>500||/[\r\n\0]/.test(plan.reason))
      stop(2,`${operation} 需要本批次 taskKey、expectedControl 与单行 reason（最多 500 UTF-8 字节）`);
  }
  const memberError=control?null:batchMemberActionPlanError(operation,plan,permissions,keys);if(memberError)stop(2,memberError);
  for(let i=0;i<permissions.length;i++)if(PAIRS.has(permissions[i])){
    const name=permissions[i],value=permissions[++i];
    if(['--review-config','--protected-conversation-config','--protected-config'].includes(name)){
      const file=path.resolve(base,value),data=readJson(file,name);
      if(data===undefined)stop(2,`${name} 文件不存在: ${file}`);
      try{
        if(name==='--review-config')readConversationReviewConfiguration(file,externalModels?.providers[routes.reviewerRuntime]??null);
        else if(name==='--protected-conversation-config')readConversationProtection(file);
        else {
          if(!isObject(data)||Object.keys(data).some(key=>!['checkCommands','model','effort','timeoutMs'].includes(key))
            ||!externalModels&&(!nonempty(data.model)||!/^[A-Za-z0-9._-]+$/.test(data.model))
            ||!Number.isSafeInteger(data.timeoutMs)||data.timeoutMs<=0||data.timeoutMs>3600000)
            throw Error('invalid_protected_config');
          createHostCheck({cwd:batch.codeProject,commands:data.checkCommands,timeoutMs:data.timeoutMs});
        }
      }catch(error){stop(2,`${name} 配置无效: ${file}: ${error.code??error.message}`);}
      permissions[i]=file;
    }else if(Object.values(MEMBER_ACTION_FLAGS).includes(name)){
      if(!keys.includes(value))stop(2,`${name} 需要本批次的 FEATURE/TASK: ${value}`);
    }else if(name==='--allow-provider-development'){
      const cut=value.lastIndexOf(':');
      if(!keys.includes(value.slice(0,cut))||!['1','2'].includes(value.slice(cut+1)))
        stop(2,`${name} 任务授权无效: ${value}`);
    }
  }
  const argument=(name)=>permissions[permissions.indexOf(name)+1];
  if(permissions.includes('--runtime')&&!['codex','claude'].includes(argument('--runtime')))
    stop(2,'--runtime 只能是 codex 或 claude');
  if(permissions.includes('--review-runtime')&&!['codex','claude'].includes(argument('--review-runtime')))
    stop(2,'--review-runtime 只能是 codex 或 claude');
  if(permissions.includes('--review-runtime')&&argument('--review-runtime')===(permissions.includes('--runtime')?argument('--runtime'):'codex'))
    stop(2,'--review-runtime 只用于让另一工具审查，不能与写代码方（--runtime，缺省 codex）相同');
  if(permissions.includes('--browser-qa')&&!['available','unavailable'].includes(argument('--browser-qa')))
    stop(2,'--browser-qa 只能是 available 或 unavailable');
  if(permissions.includes('--allow-provider-development')&&!permissions.includes('--protected-config'))
    stop(2,'--allow-provider-development 需要 --protected-config');
  if(!control&&Object.values(bundle.workflows).some(workflow=>workflow?.qa)&&!permissions.includes('--allow-qa'))
    stop(2,'有 QA 工作流时缺少 --allow-qa');
  const protectedMode=permissions.includes('--protected-config')||permissions.includes('--protected-conversation-config');
  const providerAll=control?control.policy.development==='provider':permissions.includes('--protected-config')&&keys.every(key=>
    permissions.includes(`${key}:1`)&&permissions[permissions.indexOf(`${key}:1`)-1]==='--allow-provider-development');
  let live;
  try{live=driverLiveEvidence(plan,{base,protectedRoots:[batch.codeProject,batch.specsDir,path.resolve(batch.codeProject,'..','.cm-worktrees'),...(batch.codeProjects??[])],
    allowedKinds:['qa_logic','qa_browser','verification_precheck','develop'],maxBytes:inputLimitFrom(permissions),
    minimumTimeouts:{develop:liveDevelopWaitMs()}});}
  catch(error){stop(2,error.message);}
  if(operation==='advance'&&(permissions.includes('--verification-precheck')||control?.policy.verification==='precheck')
    &&!live.has('verification_precheck'))
    stop(2,'缺少真实执行 runner: verification_precheck；不能从静态答案文件应答');
  if(operation==='advance'&&bundle.bootstraps&&Object.keys(bundle.bootstraps).length)
    stop(2,'缺少真实执行 runner: init_verify；不能从静态答案文件应答');
  const root=plan.answers?path.resolve(base,plan.answers):null,answers={},developAnswers=new Map(),holds=[];
  const inputLimit=inputLimitFrom(permissions);
  // Tasks that start from today's tree: the first task (and its parallel group) of
  // a new batch. Later tasks start from trees earlier tasks have not written yet.
  const firstGroup=batch.parallel?.find(group=>group.includes(keys[0]))??[keys[0]];
  if(operation==='advance')for(const task of batch.tasks){
    const key=taskKey(task),workflow=bundle.workflows[key],kinds=[];
    if(!providerAll||sessionMembers.has(key))kinds.push('develop');
    if(!protectedMode){
      kinds.push('check');
      if(workflow?.documentationPaths?.length)kinds.push('documentation_sync');
    }
    // v2 成员没有 workflow 配置时宿主也会隐式补上 QA 判定（implicit-qa-decision.mjs）。
    if(control||workflow?.qa){
      // A rescheduled second generation runs serially and asks qa_assess like a serial task;
      // so does a one-member worktree group, whose QA keeps the fixed checkpoints.
      // 策略 qa:"disabled" 或 "external" 时宿主自己确认，不再问（host-workflow-capabilities.mjs）。
      if((!batch.parallel?.some(group=>group.length>1&&group.includes(key))||rescheduled.has(key))&&!['disabled','external'].includes(control?.policy.qa))kinds.push('qa_assess');
      if(workflow?.qa&&(!control||control.policy.qa==='run')){
        const cases=readJson(path.join(batch.specsDir,task.feature,'test-cases.json'),'test-cases');
        for(const kind of ['logic','browser'])if(cases?.cases?.some(item=>item.kind===kind))kinds.push(`qa_${kind}`);
      }
    }
    if(workflow)kinds.push('documentation_inspect');
    const evidence=kinds.filter(kind=>['qa_logic','qa_browser'].includes(kind)&&!live.has(kind));
    if(evidence.length)stop(2,`缺少真实执行 runner: ${evidence.join(', ')}；不能从静态答案文件应答`);
    const shortWindow=qaAnswerWindowShortfall(workflow?.qa,live,kinds);
    if(shortWindow&&plan.mode==='create')stop(2,`${key}: ${shortWindow}`);
    if(shortWindow)process.stderr.write(`[drive] 警告: ${key}: ${shortWindow}\n`);
    if(kinds.includes('check'))checkCommandShape(plan.checks?.[key],key,plan,executionPolicy);
    const taskRoot=root&&path.join(root,task.feature,task.taskId);
    const perAttempt=new Map();
    // A session member answers develop only live: no authored answer, no revision hold.
    if(kinds.includes('develop')&&!sessionMembers.has(key)){
      let attempts=[1],current=1,journal=null;
      if(plan.mode==='resume'&&handedOff.has(key)){attempts=[];journal={handedOff:true};}
      else if(plan.mode==='resume'){
        const runIds=[...runs].filter(([,binding])=>binding.key===key).sort((a,b)=>b[1].generation-a[1].generation);
        // A rescheduled member whose gen-2 run does not exist yet is a new run: preflight
        // its attempt-1 answer instead of the finished first generation.
        const existing=runIds.find(([runId,binding])=>(binding.generation===2||!rescheduled.has(key))
          &&fs.existsSync(path.join(batch.specsDir,'.reviews','.execution',runId,'state.json')));
        if(existing)try{
          const snapshot=readExecutionSnapshot({specsRoot:batch.specsDir,identity:{repositoryId:batch.repositoryId,runId:existing[0]}});
          const history=readRunnerHistory(snapshot.records,snapshot.records[0].payload.config,3);
          // Q28: decide from what the host will show (projected answer-gap blocks), not the raw replay state.
          attempts=batchDevelopAttempts(projectedRunnerStatus(history,snapshot.records[0].payload.config),key,permissions,control?.policy??null);current=history.state.attempt;
          journal={baseline:snapshot.records[0].payload.baseline,generation:existing[1].generation,
            reviewAccounting:snapshot.records[0].payload.config.reviewAccounting===1,
            frame:journalRestBytes(snapshot.records)};
        }catch(error){stop(2,`任务 ${key} 无法只读检查恢复存档: ${error.code??error.message}`);}
      }
      // A task with no run yet (a new batch, or a later task on resume) starts at
      // attempt 1; the configured first-round review can reach attempt 2 as well.
      if(journal===null)attempts=[1,2];
      const deliveries=[],definition=definitions.get(key);
      for(const attempt of attempts){
        const file=path.join(taskRoot??'',developFilename(taskRoot??'',attempt));
        if(!taskRoot||!fs.existsSync(file)){
          // A later attempt is only reached if the configured review asks
          // for changes. Without its answer the task stops right after that review.
          if(attempt>current){
            holds.push(key);
            stderr(`任务 ${key} 没有 ${path.basename(file)}：本次审查若要求修改，任务会停在 changes_requested（revision_answer_required），不会发起第 ${attempt} 轮开发；读取 .reviews/${task.feature.replace(/^\d+\./,'')}-${task.taskId}-r${attempt-1}.md 的 findings，写 ${file} 后再 advance`);
            continue;
          }
          stop(2,attempt===1?`任务 ${key} 会反问 develop，但答案文件不存在: ${file}`
            :`任务 ${key} 已在第 ${attempt} 轮等待修订，但答案文件不存在: ${file}；读取 .reviews/${task.feature.replace(/^\d+\./,'')}-${task.taskId}-r${attempt-1}.md 的 findings 后写入再 advance`);
        }
        const value=readJson(file,'develop');
        validateCmAiAnswer('develop',value,taskRoot,{reviewAccounting:journal===null
          ?process.env.CM_AI_REVIEW_ACCOUNTING!=='off':journal.reviewAccounting===true});
        if(value.status==='succeeded'&&value.edits==='disk')
          stop(2,`任务 ${key} ${path.basename(file)}: 批次驱动暂不支持 edits:"disk"，请使用 answers 文件`);
        if(value.status==='succeeded')for(const target of Object.keys(value.edits))
          if(!definition.scope.includes(target))stop(2,`任务 ${key} ${path.basename(file)}.edits 越过批准 scope: ${target}`);
        perAttempt.set(attempt,value);deliveries.push({file,value,attempt});
      }
      if(deliveries.length){
        const known=journal!==null||plan.mode==='create'&&firstGroup.includes(key);
        const cwd=journal?actualCwd(bundle,key,journal.generation):batch.codeProject;
        const codeProject=fs.existsSync(cwd)?cwd:batch.codeProject;
        const codeProjects=definition.codeProjects?.map(root=>path.join(codeProject,path.relative(definition.codeProject,root)));
        preflightDevelopDeliveries({deliveries,answersRoot:taskRoot,codeProject,codeProjects,
          allowSymlinks:journal===null||journal.baseline.version===SYMLINK_BASELINE_VERSION,
          scope:definition.scope,requirements:definition.requirements,diskChecks:known,specsRoot:definition.specsDir,
          baseline:journal?baselineScope(journal.baseline,definition.scope):'disk',protectedMode,inputLimit,
          checks:plannedCheckResults(protectedMode?null:plan.checks?.[key]),
          preview:known?developPreview({definition,codeProject,journal,
            parallelSelection:batch.parallel?.find(group=>group.includes(key))
              ?{version:1,group:batch.parallel.find(group=>group.includes(key)).map(member=>definitions.get(member).identity.taskId)}:null}):null});
      }
    }
    developAnswers.set(key,perAttempt);
    answers[key]=preflightAnswers(kinds.filter(kind=>KINDS[kind]&&kind!=='develop'),kind=>{
      const file=path.join(taskRoot??'',KINDS[kind]);
      if(!taskRoot||!fs.existsSync(file))stop(2,`任务 ${key} 会反问 ${kind}，但答案文件不存在: ${file}`);
      const value=readJson(file,kind);
      validateCmAiAnswer(kind,value,taskRoot);
      return value;
    });
    if(answers[key].documentation_sync)for(const target of Object.keys(answers[key].documentation_sync.edits))
      if(!workflow.documentationPaths.includes(target))stop(2,`任务 ${key} documentation-sync.json.edits 越过文档 scope: ${target}`);
  }
  return {...loaded,control,executionPolicy,bundle,definitions,runs,config,permissions,answers,developAnswers,answerRoot:root,holds,live,sessionMembers,runtime:chosenRuntime};
}

let loaded;
function safeWrite(map,root,cwd,allowed){
  for(const [target,local] of Object.entries(map)){
    if(!allowed.includes(target))throw Error(`编辑越过本次 scope: ${target}`);
    const file=path.resolve(cwd,target);
    if(!file.startsWith(cwd+path.sep))throw Error('编辑路径越界');
    for(let parent=path.dirname(file);parent!==cwd;parent=path.dirname(parent))
      if(fs.existsSync(parent)&&fs.lstatSync(parent).isSymbolicLink())throw Error('编辑路径经过符号链接');
    if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw Error('编辑路径是符号链接');
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,fs.readFileSync(path.join(root,local)));
  }
}
async function answerFor(row,answers,paths,control){
  // Live replies (including a session member's protected develop proposal) go back as written; the host validates them.
  if(liveAnswerRoute(row,loaded))return loaded.live.answer(row,control);
  const identity=row.payload.identity??row.payload.request?.identity;
  const binding=loaded.runs.get(identity?.runId),key=binding?.key;
  if(!Object.hasOwn(loaded.answers,key))return null;
  const cwd=actualCwd(loaded.bundle,key,binding.generation);
  const task=loaded.bundle.batch.tasks.find(task=>taskKey(task)===key);
  const root=path.join(loaded.answerRoot,task.feature,task.taskId);
  const value=row.kind==='develop'?loaded.developAnswers.get(key)?.get(identity?.attempt):loaded.answers[key][row.kind];
  if(row.kind==='check'){
    if(row.payload.codeProject!==cwd)return null;
    const results=[];
    const record=recordCheckCommands({definition:loaded.definitions.get(key),identity,runtime:loaded.runtime,batchId:row.payload.checkBatchId});
    const groups=[];
    for(const command of loaded.plan.checks[key]){
      const timeoutMs=planCheckTimeout(loaded.plan,command);
      if(groups.at(-1)?.timeoutMs!==timeoutMs)groups.push({timeoutMs,commands:[]});
      const {timeoutMs:ignored,...item}=command;groups.at(-1).commands.push(item);
    }
    for(const group of groups){
      let currentId=group.commands[0].id;
      const run=createHostCheck({cwd,commands:group.commands,reuseDeclared:loaded.executionPolicy!==null,
        timeoutMs:group.timeoutMs,onProgress:event=>{if(event.phase==='start')currentId=event.id;reportHostCheckProgress(event);record(event);},
        // Returns nothing: host-check ignores sync return values but refuses a Promise.
        onOutput:({stream,chunk})=>{process.stderr.write(`[drive check ${key} ${currentId} ${stream}] ${chunk.toString('utf8')}`);}});
      const rows=await run({identity},control);results.push(...rows);if(rows.some(row=>row.outcome!=='passed'))break;
    }
    return results;
  }
  if(row.kind==='develop'){
    if(!value)throw Error(`任务 ${key} develop attempt ${identity?.attempt} 未预检，拒绝复用旧答案`);
    if(row.payload.codeProject!==cwd)return null;
    if(value.status!=='succeeded')return {status:'failed',code:value.code};
    const editOptions={allowSymlinks:row.payload.allowSymlinks===true,specsRoot:loaded.bundle.batch.specsDir,codeProjects:row.payload.codeProjects};
    if(row.payload.editMode==='protected-text-v1')return {status:'succeeded',value:value.value,
      edits:protectedDevelopEdits(value.edits,root,cwd,row.payload.expected,editOptions)};
    const failure=reviewResponseWriteFailure(value.value,row.payload.request);if(failure)return failure;
    applyDevelopEdits(value.edits,root,cwd,row.payload.request.payload.scope,editOptions);
    return {status:'succeeded',value:value.value};
  }
  if(row.kind==='documentation_sync'){
    safeWrite(value.edits,root,cwd,row.payload.paths);return {status:'completed'};
  }
  if(row.kind==='documentation_inspect')return {...value,syncId:row.payload.syncId,
    identity:row.payload.identity,packageDigest:row.payload.packageDigest,
    contextDigest:row.payload.contextDigest,
    at:value.at??new Date().toISOString().replace(/\.\d{3}Z$/,'Z')};
  if(row.kind==='qa_assess'){
    readQaAssessment(value);return value;
  }
  return null;
}
export function buildCmAiBatchDriveHostArgs(plan,permissions,config,controlConfig=null,holds=[]){
  return ['serve','--config',config,...(Object.hasOwn(plan,'controlConfig')?['--mode',plan.mode]:[]),
    '--host-context',plan.hostContext,
    ...(Object.hasOwn(plan,'controlConfig')?['--control-config',controlConfig??plan.controlConfig]:['--allow-development']),
    ...permissions,...holds.flatMap(key=>['--hold-revision',key])];
}
export function buildCmAiBatchDriveRequest(operation,plan){
  const recovery=operation==='reconcile_review'||Object.hasOwn(MEMBER_ACTION_FLAGS,operation);
  return {...(Object.hasOwn(plan,'controlConfig')?{version:2,...(recovery?{expectedControl:plan.expectedControl}:{})}:{}),
    ...(operation==='reconcile_review'?{taskKey:plan.taskKey,invocationId:plan.invocationId}
      :Object.hasOwn(MEMBER_ACTION_FLAGS,operation)?{taskKey:plan.taskKey,reason:plan.reason}:{})};
}
function main(){
  loaded=preflight();
  const {plan,operation,bundle,config,permissions}=loaded;
  // A timed rate-limit retry (drive-core.mjs) is retry_review carrying the frozen
  // batch and member stop; the batch host redispatches only that review or answers staleRetry.
  const expected=loaded.expectedReviewStop??null;
  const request=expected?{...buildCmAiBatchDriveRequest('status',plan),taskKey:expected.batch.taskKey,identity:expected.identity,
    packageDigest:expected.packageDigest,expectedReviewStop:{invocationId:expected.invocationId},batchDigest:expected.batch.batchDigest}
    :buildCmAiBatchDriveRequest(operation,plan);
  driveHost({host:HOST,args:buildCmAiBatchDriveHostArgs(plan,permissions,config,loaded.control?.file,loaded.holds),
    cwd:bundle.batch.codeProject,operation,request,
    answers:loaded.answers,answerFor,rateLimitRetry:rateLimitRetryEligible(operation,plan)?'batch':false,
    nextStep:(row,{operation:sent,exitCode})=>{
      const v2Conversation=loaded.control?.policy?.development==='conversation'
        &&!permissions.includes('--protected-config')&&!permissions.includes('--protected-conversation-config');
      recordBatchMemberHandoff(row,{exitCode,v2Conversation},loaded);
      return cmAiNextStep(row,{surface:'batch',exitCode,operation:sent});
    }});
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))main();
