// Read-only admission for the existing cm-init workflow.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectCmInitProjectScan} from '../runtime/js/cm-init/project-scan.mjs';
import {inspectCmInitProjectAnalysis} from '../runtime/js/cm-init/project-analysis.mjs';
import {inspectCmInitDraft} from '../runtime/js/cm-init/draft-inspection.mjs';
import {generateCmInitDraft} from '../runtime/js/cm-init/draft-generation.mjs';
import {inspectCmInitRecovery} from '../runtime/js/cm-init/review-evidence.mjs';
import {executorRelease} from '../runtime/js/executor-version.mjs';
import {diagnosticReason} from '../runtime/js/cm-ai/diagnostic-reason.mjs';

const IGNORED_ROOT_ENTRIES=new Set(['.git','.DS_Store']);

function reject(code) {
  const error=new Error(code);
  error.code=code;
  throw error;
}

function frozen(value) {
  if(value&&typeof value==='object'){
    for(const item of Object.values(value))frozen(item);
    Object.freeze(value);
  }
  return value;
}

function text(value,code) {
  if(typeof value!=='string'||value.trim().length===0||value.includes('\0'))reject(code);
  return value;
}

function realDirectory(raw,code) {
  try {
    const target=fs.realpathSync(path.resolve(text(raw,code)));
    const stat=fs.lstatSync(target);
    if(!stat.isDirectory()||stat.isSymbolicLink())reject(code);
    return target;
  } catch(error) {
    if(error?.code===code)throw error;
    reject(code);
  }
}

function ownedFile(root,relative,code) {
  try {
    const target=path.join(root,relative);
    const stat=fs.lstatSync(target);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||fs.realpathSync(target)!==target)reject(code);
    return target;
  } catch(error) {
    if(error?.code===code)throw error;
    reject(code);
  }
}

function workflowRoot(skillDir) {
  const skill=realDirectory(skillDir,'skill_path_invalid');
  const root=realDirectory(path.resolve(skill,'../..'),'skill_path_invalid');
  if(skill!==path.join(root,'skills','cm-init'))reject('skill_path_invalid');
  let layout;
  if(fs.existsSync(path.join(root,'VERSION'))){
    ownedFile(root,'VERSION','skill_path_invalid');layout='plugin';
  }else if(fs.existsSync(path.join(root,'templates','cm-VERSION'))){
    ownedFile(root,'templates/cm-VERSION','skill_path_invalid');layout='claude-compat';
  // No release marker at all: a broken install, reported with its reinstall hint.
  }else{executorRelease(root);reject('skill_path_invalid');}
  if(realDirectory(path.join(root,'templates'),'skill_path_invalid')!==path.join(root,'templates'))
    reject('skill_path_invalid');
  ownedFile(root,'skills/cm-init/SKILL.md','skill_path_invalid');
  ownedFile(root,'runtime/project-context.md','skill_path_invalid');
  ownedFile(root,'scripts/cm-init-entry.mjs','skill_path_invalid');
  return {root,skill,layout};
}

function normalizeInput(input) {
  if(!input||typeof input!=='object'||Array.isArray(input)
    ||Object.keys(input).length!==2||!Object.hasOwn(input,'skillDir')||!Object.hasOwn(input,'project'))
    reject('invalid_input');
  return input;
}

function hasProjectMaterial(project) {
  try {
    return fs.readdirSync(project).some(name=>!IGNORED_ROOT_ENTRIES.has(name));
  } catch {
    reject('project_path_invalid');
  }
}

export function inspectCmInitAdmission(raw) {
  const input=normalizeInput(raw);
  const {root,skill,layout}=workflowRoot(input.skillDir);
  const project=realDirectory(input.project,'project_path_invalid');
  const existing=hasProjectMaterial(project);
  return frozen({
    schemaVersion:1,workflow:'cm-init',status:existing?'ready':'blocked',
    reason:existing?null:'existing_project_required',next:existing?'analyze_project':'cm-prd',
    workflowRoot:root,skillDir:skill,runtimeLayout:layout,project,
    projectState:existing?'existing':'empty',executionAuthorized:false,writeAuthorized:false
  });
}

export function inspectCmInitProject(input){
  const admission=inspectCmInitAdmission(input);
  if(admission.status!=='ready')return admission;
  return frozen({...admission,projectScan:inspectCmInitProjectScan({project:admission.project,workflowRoot:admission.workflowRoot})});
}

export function analyzeCmInitProject(input){
  const admission=inspectCmInitAdmission(input);
  if(admission.status!=='ready')return admission;
  return frozen({...admission,projectAnalysis:inspectCmInitProjectAnalysis({project:admission.project})});
}

// In-process host adapter only: CLI JSON cannot nominate code/modules or a provider.
export async function generateCmInitRules(input,selection,host){
  const admission=inspectCmInitAdmission(input);
  if(admission.status!=='ready')return admission;
  return generateCmInitDraft({project:admission.project,workflowRoot:admission.workflowRoot,selection},host);
}

function parseCli(argv) {
  const input={};
  for(let index=0;index<argv.length;index+=1){
    const flag=argv[index];
    if(!['--skill-dir','--project'].includes(flag)||index+1>=argv.length
      ||['--skill-dir','--project'].includes(argv[index+1]))reject('invalid_arguments');
    const key=flag==='--skill-dir'?'skillDir':'project';
    if(Object.hasOwn(input,key))reject('invalid_arguments');
    input[key]=argv[index+1];index+=1;
  }
  if(!Object.hasOwn(input,'skillDir')||!Object.hasOwn(input,'project'))reject('invalid_arguments');
  return input;
}

function isMainModule(entry) {
  if(!entry)return false;
  try {
    return fs.realpathSync(entry)===fileURLToPath(import.meta.url);
  } catch {
    return path.resolve(entry)===fileURLToPath(import.meta.url);
  }
}

if(isMainModule(process.argv[1])){
  try {
    const argv=process.argv.slice(2);
    const draft=argv[0]==='--inspect-draft';
    const recovery=argv[0]==='--inspect-recovery';
    const operation=argv[0]==='--inspect-project'?inspectCmInitProject:
      argv[0]==='--analyze-project'?analyzeCmInitProject:inspectCmInitAdmission;
    let result=operation(parseCli(recovery?argv.slice(2):operation===inspectCmInitAdmission&&!draft?argv:argv.slice(1)));
    if(recovery&&result.status==='ready')result=frozen({...result,
      recoveryInspection:inspectCmInitRecovery({project:result.project,packageDigest:argv[1]})});
    if(draft&&result.status==='ready'){
      const chunks=[];let size=0;
      for await(const chunk of process.stdin){size+=chunk.length;if(size>1048576)reject('init_draft_input_limit');chunks.push(chunk);}
      const documents=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      result=frozen({...result,draftInspection:inspectCmInitDraft({project:result.project,documents})});
    }
    if(fileURLToPath(import.meta.url)!==path.join(result.workflowRoot,'scripts','cm-init-entry.mjs'))
      reject('entry_path_invalid');
    const output=`${JSON.stringify(result)}\n`;
    if(result.status==='ready')process.stdout.write(output);
    else { process.stderr.write(output);process.exitCode=2; }
  } catch(error) {
    process.stderr.write(`${JSON.stringify({schemaVersion:1,workflow:'cm-init',status:'error',
      reason:error?.code??'admission_failed',...(diagnosticReason(error)?{detail:diagnosticReason(error)}:{}),executionAuthorized:false,writeAuthorized:false})}\n`);
    process.exitCode=2;
  }
}
