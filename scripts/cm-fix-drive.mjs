#!/usr/bin/env node
// cm-fix 的驾驶员：替你开宿主、发一条指令、代答宿主的反问、把结果打出来、关进程。
//
// 为什么需要它：cm-fix-host.mjs 是个服务端，靠标准输入一行一行喂 JSON。而 AI 助手每次
// 只能执行一条命令，抱不住一个长活进程，于是每个用它的人——包括模型自己——都得先
// 临时手搓一个中间人。一次真实实跑里就是这么干的，两次配错（走查模块对不上、任务编号
// 重名）根源都在这儿：没有现成的护栏。
//
// 它只是方便，不是放权：能做什么仍由宿主的 --allow-* 开关说了算；它绝不替你编诊断、
// 测试或修复内容，缺哪份答案就停在发指令之前。
//
//   node scripts/cm-fix-drive.mjs --plan PLAN.json <operation>
//
// PLAN.json（路径都相对于 PLAN.json 所在目录）：
//   {
//     "config": "fix-config.json",          宿主配置，格式见 cm-fix-host.mjs --help
//     "cwd": "/abs/project",                 代码根，须等于 config.reproduction.cwd
//     "mode": "create" | "resume",
//     "hostContext": "<当前真实会话 ID>",
//     "originalHostContext": "<旧会话 ID>", 只在换会话恢复时填
//     "runtime": "codex" | "claude",        缺省 codex
//     "reviewRuntime": "codex" | "claude",  可选；省略沿用 runtime，恢复不能改
//     "reviewConfig": "review.json",         可选
//     "permissions": ["--allow-red-test", ...],   原样传给宿主，不另造一套词
//     "answers": "answers",                  答案目录；abandon_step / abandon_review / rerun_blocked_step / rewrite_step 可省略
//     "reason": "旧本地步骤结果丢失"           abandon_step 必填并需 --allow-abandon；abandon_review 必填并需 --allow-abandon-review；rerun_blocked_step 必填并需 --allow-rerun-blocked-step；rewrite_step 必填并需 --allow-rewrite-step
//     "inputLimit": 1048576                  可选；宿主输入与应答上限（65536–4194304，默认 65536）
//   }
//
// answers/ 里按反问种类放文件，一种一个：
//   learning.json       {status, summary}            恢复时若存档里已有记录会自动复用
//   diagnosis.json      首次诊断结论对象
//   diagnosis-rediagnosis.json  显式原运行重新诊断的新结论，不能复用首次文件
//                       两份诊断都在开宿主前用宿主同一校验器检查（如 investigation.discardedAlternatives 最多 3 项）
//   retrospective.json  {status, candidates, reason}
//   test-edits.json     {"仓库内路径": "本目录下的内容文件"}；修订轮用 test-edits-a2.json
//   repair-edits.json   同上；修订轮用 repair-edits-a2.json
//
// 走查漏写模块的补正（诊断点名的模块多于走查声明）：先用 cm-fix-walkthrough-module-correction.mjs
// --config FIX_CONFIG --flow FLOW_ID 只读预览；再用原 PLAN 执行 prepare_walkthrough_module_correction。
// PLAN 须 mode:resume、完整 expected、walkthroughModuleCorrection:{kind:'add-diagnosed-modules',flowId}、
// previousInvocationStopped:true、单行 reason 和 permissions:['--allow-walkthrough-module-correction']。
// 受控 Jest 启动更正：先用 cm-fix-command-correction.mjs --config FIX_CONFIG
// --jest-config mobile/package.json 只读预览；再用原 PLAN 执行 prepare_command_correction。
// PLAN 须 mode:resume、完整 expected、commandCorrection:{kind:'jest-config-path',path}、
// previousInvocationStopped:true、reason 和 permissions:['--allow-command-correction']。
// 只追加 --config，保留原配置/历史，每 run 一次；准备不跑测试或 provider。
// 详见 skills/cm-fix/references/command-correction.md。新 run 会预检 Jest 配置发现。
import fs from 'node:fs';
import {assertJestConfigurationDiscovery} from '../runtime/js/cm-fix/jest-command-correction.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fixEvidenceNames} from '../runtime/js/cm-fix/layout.mjs';
import {inspectFixDiagnosis,describeFixDiagnosisError} from '../runtime/js/cm-fix/diagnosis.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {stderr,stop,readJson,loadPlanFile,requireFields,preflightAnswers,driveHost} from '../runtime/js/cm-ai/drive-core.mjs';
import {cmFixSessionBoundary} from '../runtime/js/session-boundary.mjs';
import {printHandoff} from '../runtime/js/session-handoff.mjs';
import {recordFixStepTiming,fixTimingSpecsRoot} from '../runtime/js/cm-fix/step-timing.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';
import {reworkReminderLines} from './cm-rework-ratio.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const HOST=path.join(here,'cm-fix-host.mjs');

// 每个步骤会反问什么。unknown 默认不重派；仅显式授权的本地 abandon_step 可重做。
// 答案必须在发原步骤前查齐，缺一个都不发——这是驾驶员最要紧的一条护栏。
// design_change_required uses red_test (or test_author_required/author_tests).
// escalation_required uses publish_dossier/finish: neither requests answers.
const ASKS={
  advance:['learning','diagnosis'],rediagnose:['learning','diagnosis'],
  author_tests:['learning','test-edits'],
  repair:['learning','repair-edits'],
  retrospective:['learning','retrospective'],
  red_test:['learning'],baseline:['learning'],regression:['learning'],
  post_review_regression:['learning'],prepare_revision:['learning'],
};
const READ_ONLY=new Set(['status','final_review_package','completion_evidence','cause_review_package']);
const KNOWN=new Set([...Object.keys(ASKS),...READ_ONLY,'cancel','handoff','publish_review','check_n5',
  'publish_dossier','learning_writeback','walkthrough','finish','final_review','cause_review',
  'prepare_test_type_correction','prepare_command_correction','prepare_diagnosis_module_correction','prepare_walkthrough_module_correction','prepare_verification_recovery','reconcile_review','recover_final_review','abandon_step','abandon_review','rerun_blocked_step','rewrite_step','resume','revision_test_check']);

// Operations that need only a single-line reason and their own launch flag, no answers.
const REASONED_FLAGS=Object.freeze({abandon_step:'--allow-abandon',abandon_review:'--allow-abandon-review',
  rerun_blocked_step:'--allow-rerun-blocked-step',rewrite_step:'--allow-rewrite-step'});
function loadPlan(){
  const {operation,plan,base}=loadPlanFile({name:'cm-fix-drive.mjs',known:KNOWN});
  const abandoning=Object.hasOwn(REASONED_FLAGS,operation);
  requireFields(plan,['config','cwd','mode','hostContext','permissions',...(abandoning||['reconcile_review','prepare_test_type_correction','prepare_command_correction','prepare_diagnosis_module_correction','prepare_walkthrough_module_correction','prepare_verification_recovery','recover_final_review'].includes(operation)?[]:['answers'])]);
  if(!['create','resume'].includes(plan.mode))stop(2,'mode 只能是 create 或 resume');
  for(const key of ['runtime','reviewRuntime'])
    if(Object.hasOwn(plan,key)&&!['codex','claude'].includes(plan[key]))stop(2,`${key} 只能是 codex 或 claude`);
  if(!Array.isArray(plan.permissions))stop(2,'permissions must be an array');
  for(let i=0;i<plan.permissions.length;i++){
    const flag=plan.permissions[i];
    if(flag==='--external-models-config'){
      if(typeof plan.permissions[i+1]!=='string')stop(2,'external model configuration path required');
      plan.permissions[++i]=path.resolve(base,plan.permissions[i]);
    }else if(!['--execution-optimizations','--external-models'].includes(flag)&&!/^--allow-[a-z-]+$/.test(flag))stop(2,'invalid permissions');
  }
  if(operation==='prepare_test_type_correction'&&(plan.mode!=='resume'||!plan.permissions.includes('--allow-test-type-correction')||!plan.expected||!plan.testTypeCorrection||plan.previousInvocationStopped!==true||typeof plan.reason!=='string'||!plan.reason.trim()))stop(2,'prepare_test_type_correction requires resume, expected, testTypeCorrection, stopped confirmation, reason and --allow-test-type-correction');
  if(operation==='prepare_command_correction'&&(plan.mode!=='resume'||!plan.permissions.includes('--allow-command-correction')||!plan.expected||!plan.commandCorrection||plan.previousInvocationStopped!==true||typeof plan.reason!=='string'||!plan.reason.trim()))stop(2,'prepare_command_correction requires resume, expected, commandCorrection, stopped confirmation, reason and --allow-command-correction');
  if(operation==='prepare_diagnosis_module_correction'&&(plan.mode!=='resume'||!plan.permissions.includes('--allow-diagnosis-module-correction')||!plan.expected||plan.previousInvocationStopped!==true||typeof plan.reason!=='string'||!plan.reason.trim()||Buffer.byteLength(plan.reason,'utf8')>1000||/[\r\n\0\u0085\u2028\u2029]/.test(plan.reason)))stop(2,'prepare_diagnosis_module_correction requires resume, complete expected, stopped confirmation, single-line reason and --allow-diagnosis-module-correction');
  if(operation==='prepare_walkthrough_module_correction'&&(plan.mode!=='resume'||!plan.permissions.includes('--allow-walkthrough-module-correction')||!plan.expected||!plan.walkthroughModuleCorrection||plan.previousInvocationStopped!==true||typeof plan.reason!=='string'||!plan.reason.trim()||Buffer.byteLength(plan.reason,'utf8')>1000||/[\r\n\0\u0085\u2028\u2029]/.test(plan.reason)))stop(2,'prepare_walkthrough_module_correction 需要 resume、完整 expected、walkthroughModuleCorrection、previousInvocationStopped:true、单行 reason 和 --allow-walkthrough-module-correction');
  if(operation==='prepare_verification_recovery'&&(plan.mode!=='resume'||!plan.permissions.includes('--allow-verification-recovery')||!plan.expected||plan.previousInvocationStopped!==true||typeof plan.reason!=='string'||!plan.reason.trim()))stop(2,'prepare_verification_recovery 需要 resume、expected、previousInvocationStopped:true、reason 和 --allow-verification-recovery');
  if(Object.hasOwn(plan,'sourceCorrection')&&(operation!=='prepare_verification_recovery'||plan.mode!=='resume'||!plan.permissions.includes('--allow-source-correction')))stop(2,'sourceCorrection 仅用于 resume 的 prepare_verification_recovery，并须 --allow-source-correction');
  if(Object.hasOwn(plan,'verificationRecoveryAuthorization')&&!/^[a-f0-9]{64}$/.test(plan.verificationRecoveryAuthorization))stop(2,'verificationRecoveryAuthorization 必须是准备记录的摘要');
  if(operation==='reconcile_review'&&(plan.mode!=='resume'||typeof plan.invocationId!=='string'||!plan.invocationId))stop(2,'reconcile_review requires resume and original invocationId');
  const abandonFlag=REASONED_FLAGS[operation];
  if(abandoning&&(!plan.permissions.includes(abandonFlag)||typeof plan.reason!=='string'
    ||!plan.reason.trim().length||Buffer.byteLength(plan.reason,'utf8')>1000||/[\r\n\0\u0085\u2028\u2029]/.test(plan.reason)))
    stop(2,`${operation} 需要 PLAN.reason（单行，最多 1000 字节）和 ${abandonFlag}`);
  if(operation==='rediagnose'&&(plan.mode!=='resume'||!plan.permissions.includes('--allow-rediagnosis')
    ||typeof plan.reason!=='string'||!plan.reason.trim()||Buffer.byteLength(plan.reason,'utf8')>1000
    ||/[\r\n\0\u0085\u2028\u2029]/.test(plan.reason)))stop(2,'rediagnose 需要 mode:resume、--allow-rediagnosis 和单行 reason');
  if(plan.originalHostContext&&plan.mode!=='resume')stop(2,'originalHostContext 只在 resume 时有意义');
  if(Object.hasOwn(plan,'inputLimit')&&!(Number.isSafeInteger(plan.inputLimit)&&plan.inputLimit>=65536&&plan.inputLimit<=4194304))
    stop(2,'inputLimit 需要 65536–4194304 的整数（字节）');
  const resolve=p=>path.resolve(base,p);
  return {operation,plan,paths:{config:resolve(plan.config),answers:plan.answers?resolve(plan.answers):null,
    review:plan.reviewConfig?resolve(plan.reviewConfig):null}};
}

// 恢复时宿主要求学习记录和上次一字不差；从存档里读上次记的那份，省掉一个必踩的坑。
// 只读，且宿主仍会自己校验摘要——读错了也只是被宿主拒绝，不会放行。
function recordedLearning(config,cwd){
  const archive=config.specsRoot??path.join(cwd,'docs','fixes');
  const state=path.join(archive,'.reviews','.execution',config.identity.runId,'state.json');
  const stored=readJson(state,'存档');
  let current=null;
  for(const row of stored?.records??[]){
    if(row.kind==='result'&&/^fix-learning-[1-9]\d*-[0-9a-f]{64}$/.test(row.id))current=row.payload;
    else if(row.kind==='intent'&&row.id==='fix-rediagnosis-intent')current=row.payload.learning;
  }
  return current?.application??null;
}
function answerRound(config,operation,cwd){
  if(!['repair','author_tests'].includes(operation))return 1;
  const archive=config.specsRoot??path.join(cwd,'docs','fixes');
  const state=path.join(archive,'.reviews','.execution',config.identity.runId,'state.json');
  if(!fs.existsSync(state))return 1;
  try{
    const snapshot=readExecutionSnapshot({specsRoot:archive,identity:{
      repositoryId:config.identity.repositoryId,runId:config.identity.runId}});
    return snapshot.records.some(row=>row.id==='fix-revision-prepared')?2:1;
  }catch(error){stop(2,`无法只读检查 cm-fix 修订轮次: ${error.code??error.message}`);}
}
function roundAnswerName(root,kind,round){
  const legacy=`${kind}.json`,first=`${kind}-a1.json`;
  if(round===1){
    if(fs.existsSync(path.join(root,legacy))&&fs.existsSync(path.join(root,first)))
      stop(2,`${legacy} 与 ${first} 不能同时存在`);
    return fs.existsSync(path.join(root,first))?first:legacy;
  }
  return `${kind}-a${round}.json`;
}

export function preflight({operation,plan,paths}){
  const config=readJson(paths.config,'宿主配置');
  if(config===undefined)stop(2,`宿主配置不存在: ${paths.config}`);
  if(path.resolve(plan.cwd)!==path.resolve(config.reproduction?.cwd??''))
    stop(2,`PLAN.cwd 与 config.reproduction.cwd 不一致`);
  const round=answerRound(config,operation,plan.cwd);
  const need=(kind,file)=>{const value=readJson(path.join(paths.answers,file),kind);
    if(value===undefined)stop(2,`步骤 ${operation} 会反问「${kind}」，但答案文件不存在: ${path.join(paths.answers,file)}\n        先把它写好，再来调驾驱员。缺答案而硬发指令，会把这次运行做死。`);
    return value;};
  const answers=preflightAnswers(ASKS[operation]??[],kind=>{
    if(kind==='learning'){
      const recorded=plan.mode==='resume'&&operation!=='rediagnose'?recordedLearning(config,plan.cwd):null;
      if(recorded){stderr(`恢复：复用存档里已记的学习记录（${recorded.status}）`);return recorded;}
      return need('学习记录','learning.json');
    }
    if(kind==='diagnosis'){
      // 用宿主同一个校验器：不合格的答案在开宿主前就拦下，免得登记了却交不出结论。
      const file=operation==='rediagnose'?'diagnosis-rediagnosis.json':'diagnosis.json';
      const value=need('诊断',file);
      try{inspectFixDiagnosis(value,config);}catch(error){stop(2,`${path.join(paths.answers,file)}：${describeFixDiagnosisError(error)}；改好再来，宿主未启动`);}
      return value;
    }
    if(kind==='retrospective')return need('复盘','retrospective.json');
    const file=roundAnswerName(paths.answers,kind,round);
    const map=need(kind==='test-edits'?'测试内容':'修复内容',file);
    for(const [target,local] of Object.entries(map)){
      const file=path.join(paths.answers,local);
      if(!fs.existsSync(file))stop(2,`${kind}.json 把 ${target} 指向 ${file}，但那个文件不存在`);
    }
    return map;
  });
  if(plan.mode==='create'){
    try{assertJestConfigurationDiscovery(config);}catch(e){stop(2,`${e.code}: Jest needs an explicit --config path before this run is frozen; --rootDir is not config discovery.`);}
    // 建运行前的体检：宿主也会查，但这里把「是哪个文件」提前说清。
    const cwd=path.resolve(plan.cwd);
    for(const file of [...(config.testAuthor?.requirements??[]),...(config.repair?.requirements??[]),
      ...(config.redTest?.testFiles??[]),...(config.baseline?.testFiles??[])])
      if(!fs.existsSync(path.join(cwd,file)))stderr(`注意：配置引用的文件不存在 ${file}`);
    const archive=config.specsRoot??path.join(cwd,'docs','fixes');
    for(const name of fixEvidenceNames(config.identity,config)){
      if(!fs.existsSync(path.join(archive,'.reviews',name)))continue;
      if(/-(?:cause-)?r\d+\.md$/.test(name))stderr(`会被拦：${name} 是审查结论，这个任务编号已占住，换一个`);
      else stderr(`注意：${name} 已存在，宿主会把它归档到 .superseded/ 再继续`);
    }
    if(config.protectSpecs){
      const commands=[config.reproduction?.command,config.redTest?.command,...(config.baseline?.commands??[]).map(c=>c.command),
        ...(config.walkthrough?.flows??[]).map(f=>f.command)].filter(Array.isArray);
      for(const command of commands)
        if(command.some(arg=>/(^|\/)(tsx|vitest)$/.test(String(arg))||/\btsx\b|\bvitest\b/.test(String(arg))))
          stderr(`注意：受保护模式的沙箱跑不了 tsx / vitest 这类要开本地 socket 的命令：${command.join(' ')}\n        见 skills/cm-fix/references/js-host.md「同仓 specs 的受保护修复」`);
    }
  }
  return {config,answers,round};
}

function hostArgs({plan,paths}){
  return [HOST,'serve','--config',paths.config,'--mode',plan.mode,'--host-context',plan.hostContext,'--allow-reproduction',
    ...(plan.originalHostContext?['--original-host-context',plan.originalHostContext]:[]),
    '--runtime',plan.runtime??'codex',
    ...(Object.hasOwn(plan,'reviewRuntime')?['--review-runtime',plan.reviewRuntime]:[]),
    ...(Object.hasOwn(plan,'inputLimit')?['--input-limit',String(plan.inputLimit)]:[]),
    ...(plan.verificationRecoveryAuthorization?['--verification-recovery-authorization',plan.verificationRecoveryAuthorization]:[]),
    ...(plan.finalReviewRecoveryInvocation?['--final-review-recovery-invocation',plan.finalReviewRecoveryInvocation]:[]),
    ...(paths.review?['--review-config',paths.review]:[]),
    ...plan.permissions];
}

export function answerFor(row,answers,paths){
  const {kind,payload}=row;
  if(kind==='fix_learning')return {contextDigest:payload.contextDigest,status:answers.learning.status,summary:answers.learning.summary};
  if(kind==='fix_diagnose')return answers.diagnosis;
  if(kind==='fix_retrospective')return answers.retrospective;
  if(kind==='fix_test_author'||kind==='fix_repair'){
    const requestAttempt=payload.identity?.attempt??payload.request?.identity?.attempt;
    if(requestAttempt!==undefined&&requestAttempt!==paths.round)
      throw Error(`修订轮次 ${requestAttempt} 与已预检答案轮次 ${paths.round} 不一致`);
    const map=answers[kind==='fix_repair'?'repair-edits':'test-edits'],expected=payload.expected??{};
    const done=kind==='fix_repair'?'repaired':'authored';
    // F11: outside protected mode the session itself writes inside the supplied
    // scope and answers only {outcome} (test-author.mjs / repair.mjs); a
    // {outcome,edits} proposal there always failed its shape check. The driver,
    // standing in for the session, writes the planned files the same way.
    if(payload.editMode!=='protected-text-v1'){
      const scope=Array.isArray(payload.scope)?payload.scope:[];
      if(typeof payload.codeProject!=='string'||!path.isAbsolute(payload.codeProject))throw Error('宿主没有给出代码根，无法写入');
      const outside=Object.keys(map).filter(target=>!scope.includes(target));
      if(outside.length){stderr(`${outside.join(', ')} 不在宿主本次允许的范围内，回 blocked`);return {outcome:'blocked'};}
      for(const [target,local] of Object.entries(map)){
        const file=path.join(payload.codeProject,target);
        if(path.relative(payload.codeProject,file).startsWith('..'))throw Error(`${target} 越出代码根`);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,fs.readFileSync(path.join(paths.answers,local),'utf8'));
      }
      return {outcome:done};
    }
    const edits=[];
    for(const [target,local] of Object.entries(map)){
      // 路径不在宿主给的范围里：不能硬塞，也不能断线（断线会把运行做死）。
      // 回一个合法的 blocked，运行停在可续的状态，把原因打出来。
      if(!Object.hasOwn(expected,target)){stderr(`${target} 不在宿主本次允许的范围内，回 blocked`);return {outcome:'blocked',edits:[]};}
      edits.push({path:target,beforeSha256:expected[target],content:fs.readFileSync(path.join(paths.answers,local),'utf8')});
    }
    return {outcome:done,edits};
  }
  return null;
}

function main(){
  const loaded=loadPlan();
  const {config,answers,round}=preflight(loaded);
  const {operation,plan,paths}=loaded;
  const archive=config.specsRoot??path.join(path.resolve(plan.cwd),'docs','fixes');
  if(plan.mode==='create')printHandoff(archive);
  // Step timing target, fixed before the host starts (null: bare project or unresolvable, not timed).
  let timingRoot=null;try{timingRoot=fixTimingSpecsRoot(config,plan.cwd);}catch{stderr('[drive] 步骤计时目录无法确定，本步不计时；修复结果不受影响');}
  driveHost({host:HOST,args:hostArgs(loaded).slice(1),cwd:path.resolve(plan.cwd),operation,
    request:{...(operation==='prepare_diagnosis_module_correction'?{expected:plan.expected,previousInvocationStopped:plan.previousInvocationStopped,reason:plan.reason}:{}),...(operation==='prepare_walkthrough_module_correction'?{expected:plan.expected,walkthroughModuleCorrection:plan.walkthroughModuleCorrection,previousInvocationStopped:plan.previousInvocationStopped,reason:plan.reason}:{}),...(operation==='prepare_test_type_correction'?{expected:plan.expected,testTypeCorrection:plan.testTypeCorrection,previousInvocationStopped:plan.previousInvocationStopped,reason:plan.reason}:{}),...(operation==='prepare_command_correction'?{expected:plan.expected,commandCorrection:plan.commandCorrection,previousInvocationStopped:plan.previousInvocationStopped,reason:plan.reason}:{}),...(operation==='prepare_verification_recovery'?{expected:plan.expected,...(Object.hasOwn(plan,'sourceCorrection')?{sourceCorrection:plan.sourceCorrection}:{}),previousInvocationStopped:plan.previousInvocationStopped,reason:plan.reason}:{}),
      ...(operation==='recover_final_review'?{invocationId:plan.invocationId,packageDigest:plan.packageDigest,previousInvocationStopped:plan.previousInvocationStopped,reason:plan.reason}:{}),
      ...(operation==='reconcile_review'?{invocationId:plan.invocationId}:{}),...(Object.hasOwn(REASONED_FLAGS,operation)||operation==='rediagnose'?{reason:plan.reason}:{}),
      ...(operation==='prepare_revision'&&Object.hasOwn(plan,'revisionTests')?{tests:plan.revisionTests}:{})},
    answers,paths:{...paths,round},answerFor,
    sessionBoundary:(result,op)=>cmFixSessionBoundary(result,op,{archive,runId:config.identity?.runId}),
    taskTimes:result=>reworkReminderLines(result,{surface:'cm-fix',operation,project:path.resolve(plan.cwd)}),
    // After the host has closed: one diagnostic timing row for this step (never changes the result).
    onStepTiming:timing=>recordFixStepTiming({config,specsRoot:timingRoot,planCwd:plan.cwd,timing,stderr})});
}

if(isEntry(import.meta.url))main();
