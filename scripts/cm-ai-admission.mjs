#!/usr/bin/env node
// Product CLI for cm-ai N1/N2 inspection and explicit human approval.
import fs from 'node:fs';
import {declaredTaskScope,sameScope} from '../runtime/js/task-scope.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectCmAiAdmission,approveCmAiSpecs,matchesCmAiTaskSelection,explainCmAiTaskSelection} from '../runtime/js/cm-ai/cm-ai-admission.mjs';
import {validateRunDefinition} from './cm-ai-run.mjs';
import {spawnPythonLogWriter} from '../runtime/js/python-log-writer.mjs';
import {scanRows} from '../runtime/js/cm-ai/log-rows.mjs';

const usage='usage: cm-ai-admission.mjs --specs-dir PATH --code-project PATH [--code-project PATH ...] [--approval-response TEXT | --yes] [--approve (--approval-response TEXT | --standing-authorization | --standing-initial) (no --yes) [--expect-revision-digest HEX] [--no-spec-amend]] [--feature N.slug] [--print-run-definition --scope a,b [--task T-xxx] [--requirements c,d] [--run-id X] [--repository-id Y]]';

function parse(argv){
  const result={codeProjects:[]};
  for(let index=0;index<argv.length;index++){
    const flag=argv[index];
    if(flag==='--help'||flag==='-h')return {help:true};
    if(flag==='--approve'){
      if(result.approve)throw new Error('invalid arguments');
      result.approve=true;continue;
    }
    if(flag==='--standing-authorization'){
      if(result.standingAuthorization)throw new Error('invalid arguments');
      result.standingAuthorization=true;continue;
    }
    if(flag==='--standing-initial'){
      if(result.standingInitial)throw new Error('invalid arguments');
      result.standingInitial=true;continue;
    }
    if(flag==='--no-spec-amend'){
      if(Object.hasOwn(result,'specAmend'))throw new Error('invalid arguments');
      result.specAmend=false;continue;
    }
    if(flag==='--print-run-definition'){
      if(result.printRunDefinition)throw new Error('invalid arguments');
      result.printRunDefinition=true;continue;
    }
    if(flag==='--yes'){if(result.assumeYes||Object.hasOwn(result,'approvalResponse'))throw new Error('approval input is duplicated');result.assumeYes=true;continue;}
    if(flag==='--code-project'){
      if(index+1>=argv.length||result.codeProjects.length>=16)throw new Error('invalid arguments');
      result.codeProjects.push(argv[++index]);continue;
    }
    const key={'--specs-dir':'specsDir','--approval-response':'approvalResponse','--expect-revision-digest':'expectRevisionDigest','--feature':'feature',
      '--scope':'scope','--task':'task','--requirements':'requirements','--run-id':'runId','--repository-id':'repositoryId'}[flag];
    if(!key||index+1>=argv.length||Object.hasOwn(result,key))throw new Error('invalid arguments');
    result[key]=argv[++index];
  }
  if(!result.specsDir||result.codeProjects.length===0)throw new Error('specs and code project paths are required');
  if(result.assumeYes&&Object.hasOwn(result,'approvalResponse'))throw new Error('approval input is duplicated');
  if(Object.hasOwn(result,'expectRevisionDigest')&&(!result.approve||!/^[0-9a-f]{64}$/.test(result.expectRevisionDigest)))
    throw new Error('--expect-revision-digest requires --approve and a 64-character lowercase hex digest');
  if(result.standingInitial&&(!result.approve||result.standingAuthorization||Object.hasOwn(result,'expectRevisionDigest')||result.assumeYes||Object.hasOwn(result,'approvalResponse')))
    throw new Error('--standing-initial requires --approve, without --standing-authorization, --expect-revision-digest, --approval-response or --yes');
  if(result.standingAuthorization&&(!result.approve||!Object.hasOwn(result,'expectRevisionDigest')||result.assumeYes||Object.hasOwn(result,'approvalResponse')))
    throw new Error('--standing-authorization requires --approve and --expect-revision-digest, without --approval-response or --yes');
  if(Object.hasOwn(result,'specAmend')&&!result.approve)throw new Error('--no-spec-amend requires --approve');
  if(!result.printRunDefinition&&['scope','task','requirements','runId','repositoryId'].some(key=>Object.hasOwn(result,key)))
    throw new Error('run definition options require --print-run-definition');
  return result;
}

function buildRunDefinition(admission,input){
  if(!admission.codeProject)throw new Error('--print-run-definition requires one --code-project');
  // An explicit feature never yields another feature's definition.
  if(input.feature!==undefined&&admission.nextTask.feature!==input.feature)
    throw Object.assign(new Error('feature_tasks_terminal'),{code:'feature_tasks_terminal',
      reason:`所选 feature ${input.feature} 已无待办任务，不为其他 feature 生成运行定义；请明确选择下一个 feature`});
  const selected=input.task===undefined?admission.nextTask:{feature:admission.nextTask.feature,id:input.task};
  if(input.task!==undefined&&!matchesCmAiTaskSelection(admission,selected.feature,selected.id,{version:1,taskId:input.task}))
    throw Object.assign(new Error('task_selection_mismatch'),{code:'task_selection_mismatch',
      reason:explainCmAiTaskSelection(admission,{feature:selected.feature,taskId:input.task,selection:{version:1,taskId:input.task}})});
  let repositoryId=input.repositoryId;
  if(repositoryId===undefined){
    let name;
    try{name=JSON.parse(fs.readFileSync(path.join(admission.codeProject,'package.json'),'utf8')).name;}
    catch(error){if(error.code!=='ENOENT')throw error;}
    repositoryId=name??path.basename(admission.codeProject);
  }
  const list=value=>value===undefined||value===''?[]:value.split(',').map(item=>item.trim());
  // tasks.md is the authority once it declares the task's files; a session-supplied
  // --scope must then match it exactly. Without a declaration --scope stays required.
  const declared=declaredTaskScope(admission.specsDir,selected.feature,selected.id);
  if(declared&&Object.hasOwn(input,'scope')&&!sameScope(declared.scope,list(input.scope)))
    throw Object.assign(new Error('task_scope_mismatch'),{code:'task_scope_mismatch',
      reason:`tasks.md 为 ${selected.id} 写的范围是 ${declared.scope.join(', ')}；--scope 给的是 ${list(input.scope).join(', ')}。去掉 --scope 即按 tasks.md`});
  if(!declared&&!Object.hasOwn(input,'scope'))
    throw Object.assign(new Error('scope_required'),{code:'scope_required',
      reason:'tasks.md 没有为该任务写范围，--print-run-definition 需要 --scope：本任务允许修改的文件，相对代码根，逗号分隔（例：--scope src/todos.js,test/todos.test.js）'});
  const definition={version:1,specsDir:admission.specsDir,codeProject:admission.codeProject,
    feature:selected.feature,
    identity:{repositoryId,runId:input.runId??`${selected.feature.replace(/^\d+\./,'')}-${selected.id}`,
      taskId:selected.id,attempt:1},
    scope:declared?[...declared.scope]:list(input.scope),requirements:list(input.requirements),
    ...(input.task===undefined?{}:{taskSelection:{version:1,taskId:selected.id}}),
    ...(input.feature===undefined?{}:{featureSelection:{version:1,feature:input.feature}})};
  return validateRunDefinition(definition);
}

// Diagnostic only: record how long the published specs waited for this approval.
// It is appended to the cm-prd run whose awaiting_review row matches this very
// publication time (same second), as a diagnostic row that never re-points or
// opens a run. Without that match, or on any failure, nothing is recorded.
export function logApprovalTiming(specsDir,codeProject,timing){
  try{
    const published=Date.parse(timing.publishedAt??''),approved=Date.parse(timing.approvedAt);
    if(!Number.isFinite(published)||!Number.isFinite(approved)||approved<published)return true;
    const second=Math.floor(published/1000);let runId=null;
    scanRows(path.join(specsDir,'运行日志.jsonl'),row=>{
      if(row?.workflow==='cm-prd'&&row.event==='spec_lifecycle'&&row.phase==='awaiting_review'&&typeof row.run_id==='string'
        &&Math.floor(Date.parse(row.at)/1000)===second)runId=row.run_id;});
    if(runId===null)return true; // no matching publication row: nothing to record
    const data={diagnostic:true,feature_count:timing.featureCount,approval_kind:timing.kind,wait_ms:approved-published};
    const result=spawnPythonLogWriter([fileURLToPath(new URL('./cm-log-event.py',import.meta.url)),'--workflow','cm-prd',
      '--event','spec_approval','--phase','written','--runtime','unknown','--project-root',codeProject,'--specs-dir',specsDir,
      '--run-id',runId,'--at',timing.approvedAt,'--detail','规格审批已写入','--data-json',JSON.stringify(data)],
    {timeout:10000,maxBuffer:64*1024});
    return !result.error&&result.status===0;
  }catch{return false;}
}

export function main(argv=process.argv.slice(2)){
  let input;
  try{input=parse(argv);}catch(error){process.stderr.write(`${usage}\nERROR: ${error.message}\n`);return 2;}
  if(input.help){process.stdout.write(`${usage}\n`);return 0;}
  const approval=input.approve?approveCmAiSpecs(input):null;
  if(approval?.approvalTiming&&!logApprovalTiming(approval.projectResults?.[0]?.specsDir??input.specsDir,input.codeProjects[0],approval.approvalTiming))
    try{process.stderr.write('{"diagnostic":"approval_timing_log_skipped"}\n');}catch{}
  const projectResults=approval?.projectResults??input.codeProjects.map(codeProject=>inspectCmAiAdmission({...input,codeProject}));
  const firstBlocked=projectResults.find(item=>item.state==='blocked');
  const reference=firstBlocked??projectResults[0];
  const decision=JSON.stringify({state:reference.state,reason:reference.reason,features:reference.features,nextTask:reference.nextTask});
  const mismatch=!firstBlocked&&projectResults.some(item=>JSON.stringify({state:item.state,reason:item.reason,features:item.features,nextTask:item.nextTask})!==decision);
  const selected=mismatch?{...reference,state:'blocked',reason:'project_admission_mismatch',nextTask:null}:reference;
  const result={...selected,...(approval?.approveRefused?{approveRefused:approval.approveRefused}:{}),
    ...(approval?.approveReason?{approveReason:approval.approveReason}:{}),
    ...(approval?.specAmend?{specAmend:approval.specAmend}:{}),codeProject:input.codeProjects.length===1?selected.codeProject:null,
    codeProjects:projectResults.map(item=>item.codeProject),
    projectAdmissions:projectResults.map(item=>({codeProject:item.codeProject,state:item.state,reason:item.reason}))};
  if(result.state==='awaiting_spec_approval'&&(result.approvalIntent!=='explicit'||input.assumeYes))
    result.message='确认规格摘要后，用 --approval-response 传入用户原话，并明确回复“开始”（也认“开工”“批准开工”“同意开始”等整句）。';
  // An explicit feature with nothing left never prints a definition, whether the
  // project still has other work (ready) or none (complete).
  if(input.printRunDefinition&&!result.approveRefused&&input.feature!==undefined&&result.requestedFeatureComplete===input.feature){
    process.stderr.write(`${JSON.stringify({error:{code:'feature_tasks_terminal',
      reason:`所选 feature ${input.feature} 已无待办任务，不为其他 feature 生成运行定义；请明确选择下一个 feature`}})}\n`);return 1;
  }
  if(input.printRunDefinition&&!result.approveRefused&&result.state==='ready'){
    try{process.stdout.write(`${JSON.stringify(buildRunDefinition(result,input))}\n`);return 0;}
    catch(error){process.stderr.write(`${JSON.stringify({error:{code:error.code??error.message,
      ...(typeof error.reason==='string'?{reason:error.reason}:{})}})}\n`);return 1;}
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.state==='blocked'||result.approveRefused?1:0;
}

function isMain(entry){
  if(!entry)return false;
  try{return fs.realpathSync(entry)===fileURLToPath(import.meta.url);}catch{return path.resolve(entry)===fileURLToPath(import.meta.url);}
}
if(isMain(process.argv[1]))process.exitCode=main();
