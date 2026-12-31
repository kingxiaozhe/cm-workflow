// N1/N2 inspection is read-only; explicit approval uses the shared status writer.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {readSpecsStatus,writeSpecsStatus} from '../specs-status.mjs';
import {readAutonomy,standingArchiveProblem} from '../autonomy.mjs';
import {digest} from './contracts.mjs';
import {identifyApprovedBootstrapFeature} from './bootstrap-feature.mjs';
import {buildManifest,verifyApprovedManifest} from '../../../scripts/cm-spec-manifest.mjs';
import {writeApprovalSnapshot,removeApprovalSnapshot,withApprovalLock,readApprovalSnapshot,snapshotRows} from './spec-amendment.mjs';
import {outstandingFeatureQa,describeOutstandingQa} from './project-qa-gate.mjs';
import {taskLines,taskDeclarations,approvedTaskGrammar,recordedTaskGrammar,TASK_GRAMMAR,SHARED_TASK_GRAMMAR,LEGACY_TASK_GRAMMAR,TASK_ID_SOURCE,isTaskId} from '../spec-task-line.mjs';
export {identifyApprovedBootstrapFeature} from './bootstrap-feature.mjs';

export const DEPENDENCY=new RegExp(`^\\s*-\\s*(${TASK_ID_SOURCE})\\s+依赖\\s+(.+)$`);
const ACCEPTANCE=/^\s*[-*]\s+(?:\[[ xX]\]\s+)?(?:\[(AC-\d{3,})\]|(AC-\d{3,}))(?=[:\s])/;
const FEATURE=/^(\d+)\.(.+)$/;
const TEST_CASE_VALIDATOR=fileURLToPath(new URL('../../../scripts/validate-test-cases.mjs',import.meta.url));

// Greenfield's T-001 scaffolds; its subsequent instruction task (normally
// T-002) owns init-equivalent rules. Use the existing parser and approval gate.
export function inspectCmAiBootstrapTask({specsDir,codeProject,taskId},inProgress=false) {
  const admission=admissionFor({specsDir,codeProject},inProgress?taskId:null);
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  if(!['ready','complete'].includes(admission.state))fail(admission.reason);
  const feature=identifyApprovedBootstrapFeature(readSpecsStatus(admission.specsDir).value.features);
  if(feature===null)fail('bootstrap_task_required');
  const parsed=readFeature(admission.specsDir,feature);if(parsed.error)fail(parsed.error);
  const task=parsed.tasks.find(item=>item.id===taskId&&!item.dropped);
  const mode=task?.id==='T-001'&&/(?:脚手架|骨架|scaffold)/i.test(task.description)?'scaffold':'instructions';
  if(!task||mode==='instructions'&&(!/(?:cm-init|\.claude\/|AGENTS\.md)/i.test(task.description)
    ||!/(?:生成|规范|规则|instruction|rules|generate)/i.test(task.description)))fail('bootstrap_task_required');
  return frozen({task,mode,admission});
}

// Read N6 task counts with the original task parser, including later features.
export function inspectCmAiQaTaskContext({specsDir,codeProject,feature,taskId,featureSelection}) {
  const admission=inspectCmAiAdmission({specsDir,codeProject,...selectedFeature(featureSelection)});
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  if(!['ready','complete'].includes(admission.state))fail(admission.reason);
  const discovered=discoverFeatures(admission.specsDir);if(discovered.error)fail(discovered.error);
  const completed=[],pendingFeatures=[];let selected=null;
  for(const name of discovered.names){
    const parsed=readFeature(admission.specsDir,name);if(parsed.error)fail(parsed.error);
    if(name===feature)selected=parsed.tasks;
    if(parsed.tasks.some(task=>!task.completed&&!task.dropped))pendingFeatures.push(name);
    for(const task of parsed.tasks)if(task.completed&&!task.dropped)completed.push({feature:name,id:task.id});
  }
  // Plan construction happens before task completion; decisions still bind a completed task.
  if(!selected||(taskId!==undefined&&!selected.some(task=>task.id===taskId&&task.completed&&!task.dropped)))fail('qa_not_ready');
  const pending=selected.filter(task=>!task.completed&&!task.dropped).length;
  // The feature's [DROPPED] task ids: N6 does not plan a case bound only to them.
  const dropped=selected.filter(task=>task.dropped).map(task=>task.id);
  return frozen({completed,pendingFeatures,pending,dropped,mergeEligible:pending===1&&admission.nextTask?.feature===feature});
}

// Admission's public feature summary stops at the selected feature. Count all
// approved features with the same parser before treating a task as the last one.
export function isFinalCmAiTask({specsDir,codeProject,feature,taskId,parallelSelection=null,featureSelection}) {
  const admission=inspectCmAiAdmission({specsDir,codeProject,...selectedFeature(featureSelection)});
  if(!matchesCmAiTaskSelection(admission,feature,taskId,parallelSelection))
    throw Object.assign(new Error('documentation_admission_required'),{code:'documentation_admission_required'});
  const discovered=discoverFeatures(admission.specsDir);
  if(discovered.error)throw Object.assign(new Error(discovered.error),{code:discovered.error});
  let pending=0;
  for(const name of discovered.names){
    const parsed=readFeature(admission.specsDir,name);
    if(parsed.error)throw Object.assign(new Error(parsed.error),{code:parsed.error});
    pending+=parsed.tasks.filter(task=>!task.completed&&!task.dropped).length;
  }
  return pending===1;
}

// An explicit feature selection is bound by the run definition (featureSelection)
// and only then passed to admission. Without it, selection is the original
// lowest-numbered feature with pending tasks.
export const selectedFeature=feature=>feature===undefined||feature===null?{}:{feature};

function frozen(value){
  if(value && typeof value==='object'){for(const item of Object.values(value))frozen(item);Object.freeze(value);}
  return value;
}

function result(base,state,reason,extra={}){
  return frozen({...base,state,reason,features:[],nextTask:null,eligibleTasks:[],warnings:[],...extra});
}

function directory(value){
  if(typeof value!=='string'||!value.trim())return null;
  const resolved=path.resolve(value);
  try{return fs.statSync(resolved).isDirectory()?resolved:null;}catch{return null;}
}

// Whole-sentence start phrases only; generic consent stays not_approval (dogfood: 「批准开工」 was refused).
export const APPROVAL_PHRASES=new Set(['开始','开始吧','可以开始','确认开始','开始执行','现在开始','可以，请开始开发',
  '开工','开工吧','批准开工','同意开工','批准开始','同意开始']);
// Commas, 、, 。 and spaces between two characters carry no meaning (dogfood: 「批准，开工」 was refused).
// Everything else stays and breaks the match: question marks, and a trailing comma that reads as unfinished.
const withoutSeparators=value=>value.replace(/(?<=\p{Script=Han})[，,、。\s]+(?=\p{Script=Han})/gu,'');
const APPROVAL_KEYS=new Set([...APPROVAL_PHRASES].map(withoutSeparators));
function approvalIntent(response,assumeYes){
  if(assumeYes===true)return 'explicit';
  if(response===undefined||response===null||response==='')return 'none';
  if(typeof response!=='string')return 'not_approval';
  const normalized=response.trim().replace(/[。！!.～~\s]+$/gu,'');
  return APPROVAL_KEYS.has(withoutSeparators(normalized))?'explicit':'not_approval';
}


function contained(root,target){
  const relative=path.relative(root,target);
  return relative===''||(!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative));
}

function discoverFeatures(specsDir){
  const specsRoot=fs.realpathSync(specsDir);
  const names=fs.readdirSync(specsDir,{withFileTypes:true})
    .filter(entry=>entry.isDirectory()&&FEATURE.test(entry.name))
    .map(entry=>entry.name)
    .sort((a,b)=>{
      if(/^\d+\.bootstrap$/.test(a))return /^\d+\.bootstrap$/.test(b)?0:-1;
      if(/^\d+\.bootstrap$/.test(b))return 1;
      const an=Number(a.match(FEATURE)[1]),bn=Number(b.match(FEATURE)[1]);
      return an-bn||(a<b?-1:a>b?1:0);
    });
  if(!names.length)return {error:'features_missing'};
  try{identifyApprovedBootstrapFeature(names);}catch(error){return {error:error.code};}
  const reviewKeys=names.flatMap(name=>[name,name.replace(/^\d+\./,'')]);
  if(new Set(reviewKeys).size!==reviewKeys.length)return {error:'feature_contract_invalid'};
  for(const name of names){
    const root=path.join(specsDir,name);
    let featureRoot;
    try{featureRoot=fs.realpathSync(root);}catch{return {error:'feature_contract_missing'};}
    if(!contained(specsRoot,featureRoot))return {error:'feature_contract_invalid'};
    for(const file of ['requirements.md','design.md','tasks.md']){
      try{
        const target=path.join(root,file);
        if(!fs.statSync(target).isFile())return {error:'feature_contract_missing'};
        if(!contained(featureRoot,fs.realpathSync(target)))return {error:'feature_contract_invalid'};
      }
      catch{return {error:'feature_contract_missing'};}
    }
  }
  return {names};
}

function approvedFeaturesProblem(status,names){
  if(!Array.isArray(status.features)||status.features.some(name=>typeof name!=='string'||!FEATURE.test(name)))
    return 'spec_status_invalid';
  const approved=new Set(status.features);
  if(approved.size!==status.features.length)return 'spec_status_invalid';
  if(approved.size!==names.length||names.some(name=>!approved.has(name)))return 'spec_features_changed';
  return null;
}

// The approval record as admission judges it, for readers that must not accept a record
// admission would refuse: null when it is valid, approved, names exactly the feature
// directories present and its test-case entries match the files, otherwise the reason
// code. These are admission's own checks of the record, in admission's order; whether
// the spec files still match it is the separate manifest check (verifyApprovedManifest).
export function approvalRecordProblem(specsDir){
  const discovered=discoverFeatures(specsDir);
  if(discovered.error)return discovered.error;
  const status=readSpecsStatus(specsDir);
  if(status.kind==='invalid')return 'spec_status_invalid';
  if(status.kind==='missing'||status.value.status==='awaiting_review')return 'spec_approval_required';
  return approvedFeaturesProblem(status.value,discovered.names)??validateTestCases(specsDir,status.value,discovered.names);
}

function validJson(bytes){
  try{JSON.parse(bytes.toString('utf8'));return true;}catch{return false;}
}

function validTestContract(target,featureName){
  const checked=spawnSync(process.execPath,[TEST_CASE_VALIDATOR,target],{stdio:'ignore'});
  if(checked.error||checked.status!==0)return false;
  let data;
  try{data=JSON.parse(fs.readFileSync(target,'utf8'));}catch{return false;}
  if(data.feature!==featureName)return false;
  const featureRoot=path.dirname(target);
  let sources;
  try{sources=['requirements.md','design.md','tasks.md'].map(file=>fs.readFileSync(path.join(featureRoot,file),'utf8'));}
  catch{return false;}
  const acIds=new Set(sources.flatMap(source=>source.split(/\r?\n/).map(line=>line.match(ACCEPTANCE)).filter(Boolean).map(match=>match[1]||match[2])));
  const taskIds=new Set(taskDeclarations(sources[2],{grammar:approvedTaskGrammar(path.dirname(featureRoot))}).map(task=>task.id));
  return data.cases.every(item=>item.acIds.every(id=>acIds.has(id))&&item.taskIds.every(id=>taskIds.has(id)));
}

function validateTestCases(specsDir,status,names){
  if(Object.hasOwn(status,'testCases')){
    if(!Array.isArray(status.testCases))return 'spec_status_invalid';
    const expected=new Set(names.map(name=>path.resolve(specsDir,name,'test-cases.json')).filter(target=>fs.existsSync(target)));
    const recorded=new Set();
    for(const item of status.testCases){
      if(item===null||typeof item!=='object'||Array.isArray(item)||typeof item.path!=='string'||!item.path||
        path.isAbsolute(item.path)||typeof item.sha256!=='string'||!/^[a-fA-F0-9]{64}$/.test(item.sha256))return 'spec_status_invalid';
      const target=path.resolve(specsDir,item.path);
      if(!target.startsWith(`${path.resolve(specsDir)}${path.sep}`)||recorded.has(target))return 'spec_status_invalid';
      recorded.add(target);
      if(!expected.has(target))return 'test_cases_changed';
      let bytes;
      try{
        const featureRoot=fs.realpathSync(path.dirname(target)),realTarget=fs.realpathSync(target);
        if(!contained(featureRoot,realTarget))return 'spec_status_invalid';
        bytes=fs.readFileSync(realTarget);
      }catch{return 'test_cases_changed';}
      const actual=createHash('sha256').update(bytes).digest('hex');
      if(actual!==item.sha256.toLowerCase())return 'test_cases_changed';
      if(!validJson(bytes))return 'test_cases_invalid';
      const featureName=path.basename(path.dirname(target)).replace(/^\d+\./,'');
      if(!validTestContract(target,featureName))return 'test_cases_invalid';
    }
    if(expected.size!==recorded.size||[...expected].some(target=>!recorded.has(target)))return 'test_cases_changed';
    return null;
  }
  for(const name of names){
    const target=path.join(specsDir,name,'test-cases.json');
    try{
      if(fs.existsSync(target)){
        const featureRoot=fs.realpathSync(path.join(specsDir,name)),realTarget=fs.realpathSync(target);
        if(!contained(featureRoot,realTarget)||!validJson(fs.readFileSync(realTarget))||
          !validTestContract(target,name.replace(/^\d+\./,'')))return 'test_cases_invalid';
      }
    }
    catch{return 'test_cases_invalid';}
  }
  return null;
}

function readFeature(specsDir,name){
  const parsed=parseFeatureTaskText(fs.readFileSync(path.join(specsDir,name,'tasks.md'),'utf8'),
    {allowDependencyPunctuation:true,grammar:approvedTaskGrammar(specsDir)});
  if(parsed.error)parsed.detail={feature:name,...parsed.detail};
  return parsed;
}

export function declaredAcceptanceIds(source){
  return new Set(source.split(/\r?\n/).map(line=>line.match(ACCEPTANCE)).filter(Boolean).map(match=>match[1]||match[2]));
}
// 每条验收声明一行：{id, inapplicable}。紧跟编号写明 NOT_APPLICABLE（可隔冒号，如
// `- [ ] [AC-012] NOT_APPLICABLE：…（依据）`）的条目 inapplicable 为真；正文顺带提到的不算。
// 调用方自己决定围栏与同编号冲突的处理（Wue specs8 AC-012，2026-11-14）。
export function acceptanceDeclarations(source){
  return source.split(/\r?\n/).map(line=>{const match=line.match(ACCEPTANCE);if(!match)return null;
    return {id:match[1]||match[2],inapplicable:/^\s*[:：]?\s*NOT_APPLICABLE(?=[\s:：]|$)/.test(line.slice(match[0].length))};}).filter(Boolean);
}

// Shared declaration grammar (spec-task-line.mjs), versioned by the approval.
export function parseFeatureTaskText(source,{allowDependencyPunctuation=false,grammar=TASK_GRAMMAR}={}){
  const lines=taskLines(source,{grammar});
  const tasks=[];
  const taskIds=new Set();
  const dependencies=new Map();
  const dependencyLocations=new Map();
  const location=index=>({line:index+1,text:lines[index].body.slice(0,120)});
  const invalid=(error,index)=>({error,detail:location(index)});
  for(const {index,body:line,fenced,declaration:task} of lines){
    if(fenced)continue;
    if(task){
      if(taskIds.has(task.id))return invalid('tasks_invalid',index);
      taskIds.add(task.id);
      const rest=task.description;
      const dropped=/\[DROPPED(?:\s[^\]]*)?\]/.test(rest);
      tasks.push({
        id:task.id,
        description:rest.replace(/~~\s*\[DROPPED(?:\s[^\]]*)?\].*$/,'').trim(),
        completed:task.completed,
        dropped,
      });
      continue;
    }
    const dependency=line.match(DEPENDENCY);
    if(dependency){
      if(dependencies.has(dependency[1]))return invalid('dependencies_invalid',index);
      // Only cm-ai admission opts in; cm-prd self-check retains strict parsing.
      const required=dependency[2].split(/[,，]/).map(value=>value.trim()).filter(Boolean)
        .map(value=>allowDependencyPunctuation?value.replace(/[。．.；;、\s]+$/u,''):value);
      if(!required.length||required.some(id=>!isTaskId(id)))return invalid('dependencies_invalid',index);
      dependencies.set(dependency[1],required);
      dependencyLocations.set(dependency[1],location(index));
    }
  }
  if(!tasks.length)return invalid('tasks_invalid',Math.max(0,lines.findIndex(line=>line.body.trim())));
  return {tasks,dependencies,dependencyLocations};
}

export function validDependencies(tasks,dependencies){
  return invalidDependency(tasks,dependencies)===null;
}

function invalidDependency(tasks,dependencies){
  const ids=new Set(tasks.map(task=>task.id));
  for(const [taskId,required] of dependencies){
    if(!ids.has(taskId)||required.some(id=>id===taskId||!ids.has(id)))return taskId;
  }
  const visiting=new Set(),visited=new Set();
  let cycleTask=null;
  const visit=id=>{
    if(visiting.has(id)){cycleTask=id;return false;}
    if(visited.has(id))return true;
    visiting.add(id);
    for(const dependency of dependencies.get(id)||[])if(!visit(dependency))return false;
    visiting.delete(id);visited.add(id);return true;
  };
  tasks.every(task=>visit(task.id));
  return cycleTask;
}

function validateBootstrap(codeProject,specsDir,names){
  const empty=fs.readdirSync(codeProject).length===0;
  const bootstrap=identifyApprovedBootstrapFeature(names);
  if(empty&&!bootstrap)return 'bootstrap_required';
  if(!empty&&bootstrap){
    const parsed=readFeature(specsDir,bootstrap);
    if(parsed.error)return null; // Let selection retain the parser's location and feature summaries.
    const bootstrapTask=parsed.tasks.find(task=>task.id==='T-001');
    if(bootstrapTask&&!bootstrapTask.completed&&!bootstrapTask.dropped)return 'bootstrap_conflict';
  }
  return null;
}

function reviewEvidenceNames(specsDir){
  const reviews=path.join(specsDir,'.reviews');
  try{
    const info=fs.lstatSync(reviews);
    if(info.isSymbolicLink()||!info.isDirectory())return {error:'review_evidence_invalid',names:[]};
    return {names:fs.readdirSync(reviews,{withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>entry.name)};
  }
  catch(error){return error&&error.code==='ENOENT'?{names:[]}:{error:'review_evidence_invalid',names:[]};}
}

function regexEscape(value){return value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}

function missingReviewIds(featureName,tasks,evidenceNames){
  const featureKeys=[...new Set([featureName,featureName.replace(/^\d+\./,'')])].map(regexEscape);
  return tasks.filter(task=>task.completed&&!task.dropped).map(task=>task.id).filter(taskId=>{
    const escaped=regexEscape(taskId);
    return !evidenceNames.some(name=>featureKeys.some(feature=>new RegExp(`^${feature}-${escaped}-r\\d+\\.md$`).test(name)));
  });
}

function dependenciesSatisfied(task,parsed,byId){
  return (parsed.dependencies.get(task.id)||[]).every(id=>{
    const dependency=byId.get(id);
    return dependency&&(dependency.completed||dependency.dropped);
  });
}

function selectTask(specsDir,names,requestedFeature=null){
  const features=[];
  const warnings=[];
  const evidence=reviewEvidenceNames(specsDir);
  if(evidence.error)return {error:evidence.error,features,warnings};
  const evidenceNames=evidence.names;
  for(const name of names){
    const parsed=readFeature(specsDir,name);
    if(parsed.error)return {error:parsed.error,detail:parsed.detail,features,warnings};
    const invalidId=invalidDependency(parsed.tasks,parsed.dependencies);
    if(invalidId!==null)return {error:'dependencies_invalid',
      detail:{feature:name,...parsed.dependencyLocations.get(invalidId)},features,warnings};
    const byId=new Map(parsed.tasks.map(task=>[task.id,task]));
    const pending=parsed.tasks.filter(task=>!task.completed&&!task.dropped);
    const missing=missingReviewIds(name,parsed.tasks,evidenceNames);
    if(missing.length)warnings.push(`⚠ 凭证缺失: ${missing.join(',')}（存量欠账,如实留档,恢复起严格执行）`);
    features.push({
      name,
      total:parsed.tasks.length,
      completed:parsed.tasks.filter(task=>task.completed).length,
      dropped:parsed.tasks.filter(task=>task.dropped).length,
      pending:pending.length,
    });
    if(!pending.length)continue;
    // An explicitly selected later feature passes over earlier unfinished ones;
    // they stay pending and unchanged, with their counts in features.
    if(requestedFeature!==null&&name!==requestedFeature)continue;
    // One dependency rule for nextTask and --task/parallel eligibility: a
    // prerequisite is satisfied once it is completed or DROPPED.
    const ready=task=>dependenciesSatisfied(task,parsed,byId);
    const eligible=pending.find(ready);
    if(!eligible)return {error:'dependencies_not_ready',features,warnings};
    return {features,warnings,nextTask:{feature:name,id:eligible.id,description:eligible.description},
      eligibleTasks:pending.filter(ready).map(task=>({feature:name,id:task.id}))};
  }
  // The selected feature has nothing left: say so, and report the project's own
  // next task rather than "complete". Callers never bind it to the selection.
  // Keep this loop's feature summaries (every feature, the selected one too):
  // the run of that feature still refreshes its context after its last task.
  if(requestedFeature!==null){
    const project=selectTask(specsDir,names);
    if(project.error)return project;
    return {...project,features,warnings:[...warnings,`所选 feature ${requestedFeature} 已无待办任务；`
      +'不会为其他 feature 建运行或生成运行定义，请明确选择下一个 feature'],requestedFeatureComplete:requestedFeature};
  }
  return {features,warnings,nextTask:null};
}

// Selection stays tasks.md-driven; an earlier feature's unfinished QA is surfaced
// here and enforced at N8 (finish/run_finalize), never by reordering tasks.
function featureQaWarnings(specsDir,features){
  try{
    return outstandingFeatureQa({specsDir,features:features.map(({name,pending})=>({name,pending}))}).map(item=>
      `⚠ QA 未通过: ${describeOutstandingQa(item)}；它通过之前项目不能收尾（run_done）`);
  }catch{return ['⚠ QA 日志无法读取，未能确认各 feature 的最新 QA 是否通过'];}
}

export function inspectCmAiAdmission(options){
  return admissionFor(options);
}

// The CLI supplies every code project so no project can be skipped before writing.
// Shared by approval and its read-only preview; returns diagnostics only.
export function inspectTaskGrammarTransition(source,{grammar,fromLegacy=false}){
  const parsed=parseFeatureTaskText(source,{allowDependencyPunctuation:true,grammar});
  if(parsed.error)return {parsed,differing:[]};
  if(!fromLegacy)return {parsed,differing:[]};
  const view=version=>taskDeclarations(source,{grammar:version}).map(item=>({line:item.index+1,
    key:`${item.id}\0${item.completed}\0${item.body.trim()}`,text:item.body.trim()}));
  const legacy=view(LEGACY_TASK_GRAMMAR),current=view(grammar);
  const legacyKeys=new Set(legacy.map(item=>item.key)),currentKeys=new Set(current.map(item=>item.key));
  return {parsed,differing:[...current.filter(item=>!legacyKeys.has(item.key)),...legacy.filter(item=>!currentKeys.has(item.key))]
    .sort((a,b)=>a.line-b.line)};
}

// cm-prd's marker (cm-prd/standing-eligibility.mjs) must bind this very publication.
// null when absent; throws when present but outside .reviews or not JSON.
function readReviewsJson(specsDir,name){
  const file=path.join(specsDir,'.reviews',name);
  try{fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  if(path.dirname(fs.realpathSync(file))!==fs.realpathSync(path.join(specsDir,'.reviews')))throw new Error('review_file_outside');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
// Features approved before must keep the bytes that approval bound (.cm-specs-approved.json):
// a new feature may ride on the standing authorization, an edit to an old one may not.
// No snapshot means nothing was approved before (or it could not be written: refused below).
function approvedFeaturesProblemForStanding(specsDir,specFiles){
  const snapshot=readApprovalSnapshot(specsDir);
  if(snapshot.kind==='missing')return null;
  const refused={code:'standing_initial_not_eligible',reason:'已批准功能的规格与上次批准不一致或批准快照读不出，要用户本人确认'};
  if(snapshot.kind!=='valid'||!Array.isArray(specFiles))return refused;
  const old=new Set(snapshot.value.features),rows=list=>JSON.stringify(list.filter(row=>old.has(String(row?.path).split('/')[0]))
    .map(row=>({path:row.path,sha256:row.sha256})).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0));
  try{return rows(snapshotRows(snapshot.value.files))===rows(specFiles)?null:refused;}catch{return refused;}
}
function standingInitialProblem(specsDir,status){
  let marker=null;
  try{marker=readReviewsJson(specsDir,'prd-standing-eligibility.json');}
  catch{return {code:'standing_initial_not_eligible',reason:'资格标记读不出'};}
  if(marker===null)return {code:'standing_initial_not_eligible',reason:'cm-prd 没有把这份规格标为可免回复开工，看摘要卡里的原因'};
  if(marker?.version!==1||typeof marker.summaryDigest!=='string'||typeof marker.specFilesDigest!=='string')
    return {code:'standing_initial_not_eligible',reason:'资格标记格式不对'};
  let specFilesDigest=null;try{specFilesDigest=digest(status.specFiles);}catch{}
  if(marker.summaryDigest!==status.summaryDigest||marker.specFilesDigest!==specFilesDigest)
    return {code:'standing_initial_stale',reason:'资格标记不是这次发布的规格'};
  return null;
}

export function approveCmAiSpecs(options){
  const projects=options.codeProjects??[options.codeProject];
  // The standing authorization (autonomy.mjs) stands in for the reply, only for a bound change proposal
  // or (standingInitial) a publication cm-prd marked as free of risk points (standing-initial-approval.md).
  const initial=options.standingInitial===true;
  const standing=options.standingAuthorization===true||initial?readAutonomy(options.env):null;
  const inspect=()=>projects.map(codeProject=>inspectCmAiAdmission({...options,...(standing?.on?{assumeYes:true}:{}),codeProject}));
  const projectResults=inspect();
  const refuse=(approveRefused,approveReason=null)=>({projectResults,approveRefused,...(approveReason?{approveReason}:{})});
  if(options.assumeYes)return refuse('assume_yes_not_allowed');
  if(initial&&(options.standingAuthorization===true||options.expectRevisionDigest!==undefined||options.approvalResponse!==undefined))
    return refuse('standing_initial_not_applicable','新规格首次批准的常设授权不与变更提案摘要或用户原话同用');
  if(standing&&!standing.on)return refuse('standing_authorization_off');
  if(standing&&!initial&&(options.expectRevisionDigest===undefined||options.approvalResponse!==undefined))
    return refuse('standing_authorization_not_applicable','常设授权只用于绑定提案摘要的规格变更，且不与用户原话同用');
  const approvalResponse=standing?`常设授权（${standing.value.at}）：${standing.value.response}${initial?'（新规格首次批准，守卫已满足）':''}`:options.approvalResponse;
  if(typeof approvalResponse!=='string'||!approvalResponse.trim())
    return refuse('approval_response_required');
  const allowed=new Set(['approval_write_required','spec_features_changed','test_cases_changed']);
  const rejected=projectResults.find(item=>item.state!=='awaiting_spec_approval'
    ||item.approvalIntent!=='explicit'||!allowed.has(item.reason));
  if(rejected)return refuse(rejected.approvalIntent!=='explicit'?'explicit_approval_required':rejected.reason);
  const specsDir=projectResults[0].specsDir,status=readSpecsStatus(specsDir,{withBytes:true});
  if(status.kind==='invalid')return refuse('spec_status_invalid');
  // A change confirmed together with "开始" binds this approval to the saved proposal:
  // any other status, or spec bytes that moved since the save, is not what the user saw.
  // The write re-checks both just before its rename, so changes after this check are refused too.
  let bound=null;
  if(initial){
    // A changed test contract of an approved feature always needs the person.
    const other=projectResults.find(item=>!['approval_write_required','spec_features_changed'].includes(item.reason));
    if(other)return refuse('standing_initial_not_applicable',`准入原因 ${other.reason} 不能由常设授权批准，要用户本人确认`);
    if(status.kind!=='valid'||status.value.status!=='awaiting_review'||status.value.approval!=null)return refuse('standing_initial_not_eligible');
    // A change proposal edits approved features, which the byte check below refuses. revisionDigest
    // alone is often a leftover of an earlier approved change; only without a snapshot to compare
    // against can it not be told apart from a pending proposal.
    if(Object.hasOwn(status.value,'revisionDigest')&&readApprovalSnapshot(specsDir).kind!=='valid')
      return refuse('standing_initial_not_applicable','状态带变更标记且没有批准快照，无法证明旧功能未改；变更提案走 --standing-authorization');
    const problem=approvedFeaturesProblemForStanding(specsDir,status.value.specFiles)??standingInitialProblem(specsDir,status.value);
    if(problem)return refuse(problem.code,problem.reason);
  }
  if(options.expectRevisionDigest!==undefined||initial){
    if(!initial&&(status.kind!=='valid'||status.value.status!=='awaiting_review'
      ||status.value.revisionDigest!==options.expectRevisionDigest))return refuse('revision_digest_mismatch');
    const statusFile=path.join(specsDir,'.cm-specs-status'),saved=status.value.specFiles;
    const unchanged=()=>{try{return Array.isArray(saved)&&JSON.stringify(saved)===JSON.stringify(buildManifest(specsDir));}catch{return false;}};
    if(!unchanged())return refuse(initial?'standing_initial_stale':'revision_files_changed');
    if(standing&&!initial){
      let archive=null;
      try{archive=readReviewsJson(specsDir,`prd-change-${options.expectRevisionDigest}.json`);}catch{}
      const problem=standingArchiveProblem(specsDir,archive,options.expectRevisionDigest);
      if(problem)return refuse('standing_authorization_not_applicable',`${problem}，要用户本人确认`);
    }
    // The baseline is the very bytes just validated, never a later re-read.
    bound={statusBytes:status.bytes,saved,check(){
      options.beforeApprovalWrite?.();
      if(!fs.readFileSync(statusFile).equals(this.statusBytes)||!unchanged())
        throw Object.assign(new Error('revision_changed_during_approval'),{code:'revision_changed_during_approval'});
    }};
  }
  let specAmend,approvalTiming=null;
  // Runs under the approval lock shared with spec amendment re-binding. The decision
  // rests on the status bytes validated above; it is void if another approval or
  // publication replaced them since (inspect is re-run below for the rest).
  const decidedStatus=status.bytes??null;
  const write=()=>{
    let now=null;
    try{now=fs.readFileSync(path.join(specsDir,'.cm-specs-status'));}catch{}
    if(!(decidedStatus===null?now===null:now!==null&&decidedStatus.equals(now)))
      return refuse(bound?'revision_changed_during_approval':'spec_status_changed_during_approval');
    if(inspect().some(item=>item.state!=='awaiting_spec_approval'||!allowed.has(item.reason)))
      return refuse('spec_status_changed_during_approval');
    const discovered=discoverFeatures(specsDir);
    if(discovered.error)return refuse(discovered.error);
    // An approval binds a shared grammar (2 or 3) to every feature, including ones this change
    // did not touch. Refuse rather than silently re-reading bytes that an older
    // approval parsed differently (e.g. an unfenced `- [ ] T-001：例` becoming a
    // duplicate of the real T-001), and rather than keeping grammar 1, which
    // would leave newly drafted full-width task lines silently not tasks.
    // Moving from the pre-grammar parse must not change which lines are tasks
    // either (e.g. a unique `- [ ] T-099：示例` would become a pending task). The
    // status carries the last approval's grammar through cm-prd publication;
    // once a project is on grammar 2 or 3 there is nothing to reconcile.
    // No status at all means nothing was approved before: no earlier meaning to keep.
    const fromLegacy=status.kind==='valid'&&recordedTaskGrammar(status.value.taskGrammar)===LEGACY_TASK_GRAMMAR;
    // Grammar 2 and 3 share declarations; 3 adds `- 开发: 会话`. The approval binds the
    // grammar the publication carried (the cm-prd session's), so a grammar-2 draft never
    // gains that meaning; with none carried (legacy, first approval) it binds 2, the
    // grammar such drafts were written with.
    const grammar=status.kind==='valid'&&!fromLegacy?status.value.taskGrammar:SHARED_TASK_GRAMMAR;
    for(const name of discovered.names){
      const source=fs.readFileSync(path.join(specsDir,name,'tasks.md'),'utf8');
      const {parsed,differing}=inspectTaskGrammarTransition(source,{grammar,fromLegacy});
      if(parsed.error)return refuse('task_grammar_conflict',`${name}/tasks.md 第 ${parsed.detail.line} 行在新任务行语法下无效（${parsed.error}）：`
        +`${parsed.detail.text}。此前的批准把它当作说明文字；把这类示例放进 \`\`\` 围栏或删去后再批准。`);
      if(!fromLegacy)continue;
      if(differing.length)return refuse('task_grammar_conflict',`${name}/tasks.md 在新任务行语法下任务集合会变化：`
        +differing.slice(0,5).map(item=>`第 ${item.line} 行 ${item.text}`).join('；')+`${differing.length>5?` 等 ${differing.length} 行`:''}`
        +'。此前的批准不把这些行当任务（或反之）；是示例就放进 ``` 围栏或删去，是任务就改用英文冒号「:」写法后再批准。');
    }
    const specFiles=bound?bound.saved:buildManifest(specsDir),at=new Date().toISOString();
    // Drop the previous round's snapshot first: if writing the new one fails,
    // no older round or policy can stay in force.
    removeApprovalSnapshot(specsDir);
    writeSpecsStatus(specsDir,{status:'approved',summaryDigest:status.value?.summaryDigest??null,at,
      features:discovered.names,specFiles,testCases:specFiles.filter(item=>item.path.endsWith('/test-cases.json')),
      approval:{response:approvalResponse,at},taskGrammar:grammar,
      ...(status.value&&Object.hasOwn(status.value,'revisionDigest')?{revisionDigest:status.value.revisionDigest}:{})},
      bound?{beforeRename:()=>bound.check()}:{});
    // Diagnostic timing only: how long the published specs waited for this approval.
    approvalTiming={publishedAt:status.value?.status==='awaiting_review'?status.value.at??null:null,approvedAt:at,
      kind:initial?'standing_initial':standing?'standing':'response',featureCount:discovered.names.length};
    // The snapshot only enables later reviewed corrections; failing to write it
    // never undoes the human approval, it just leaves every change at tier 2.
    try{specAmend={...writeApprovalSnapshot(specsDir,{features:discovered.names,specFiles,
      approval:{response:approvalResponse,at},policy:options.specAmend===false?'off':'reviewed'}),snapshot:'written'};}
    catch(error){specAmend={snapshot:'failed',reason:error.code??'spec_amend_snapshot_failed'};}
    return null;
  };
  try{
    if(typeof options._beforeApprovalLock==='function')options._beforeApprovalLock(); // test seam
    const refused=withApprovalLock(specsDir,write);
    if(refused)return refused;
  }catch(error){return refuse(error.code??error.message);}
  return {projectResults:inspect(),specAmend,approvalTiming};
}

function admissionFor(options,inProgressBootstrap=null){
  const input=options&&typeof options==='object'&&!Array.isArray(options)?options:{};
  const specsDir=directory(input.specsDir),codeProject=directory(input.codeProject);
  const base={version:1,workflow:'cm-ai',phase:'admission',approvalIntent:approvalIntent(input.approvalResponse,input.assumeYes),specsDir,codeProject};
  if(!specsDir)return result(base,'blocked','specs_missing');
  if(!codeProject)return result(base,'blocked','code_project_missing');
  const discovered=discoverFeatures(specsDir);
  if(discovered.error)return result(base,'blocked',discovered.error);
  const requestedFeature=input.feature===undefined?null:input.feature;
  if(requestedFeature!==null&&!discovered.names.includes(requestedFeature))
    return result(base,'blocked','feature_selection_invalid');
  const status=readSpecsStatus(specsDir);
  if(status.kind==='invalid')return result(base,'blocked','spec_status_invalid');
  if(status.kind==='missing'||status.value.status==='awaiting_review'){
    const reason=base.approvalIntent==='explicit'?'approval_write_required':'spec_approval_required';
    return result(base,'awaiting_spec_approval',reason);
  }
  const featuresProblem=approvedFeaturesProblem(status.value,discovered.names);
  if(featuresProblem==='spec_features_changed')return result(base,'awaiting_spec_approval',featuresProblem);
  if(featuresProblem)return result(base,'blocked',featuresProblem);
  if(Object.hasOwn(status.value,'specFiles')){
    try{verifyApprovedManifest(specsDir,path.join(specsDir,'.cm-specs-status'));}
    catch{return result(base,'blocked','spec_drift');}
  }
  const testCasesProblem=validateTestCases(specsDir,status.value,discovered.names);
  if(testCasesProblem==='test_cases_changed')return result(base,'awaiting_spec_approval',testCasesProblem);
  if(testCasesProblem)return result(base,'blocked',testCasesProblem);
  const bootstrapProblem=validateBootstrap(codeProject,specsDir,discovered.names);
  if(bootstrapProblem&&!(bootstrapProblem==='bootstrap_conflict'&&inProgressBootstrap==='T-001'))
    return result(base,'blocked',bootstrapProblem);
  const selection=selectTask(specsDir,discovered.names,requestedFeature);
  if(selection.error)return result(base,'blocked',selection.error,{features:selection.features,warnings:selection.warnings,
    ...(selection.detail?{detail:selection.detail}:{})});
  const warnings=[...selection.warnings,...featureQaWarnings(specsDir,selection.features)];
  const requested=selection.requestedFeatureComplete?{requestedFeatureComplete:selection.requestedFeatureComplete}:{};
  if(!selection.nextTask)return result(base,'complete','all_tasks_terminal',{features:selection.features,warnings,...requested});
  return result(base,'ready','task_selected',{features:selection.features,nextTask:selection.nextTask,eligibleTasks:selection.eligibleTasks,warnings,...requested});
}

// Diagnostic only: why an explicit --task selection is not eligible. Never used
// to grant a selection; matchesCmAiTaskSelection remains the sole gate.
export function explainCmAiTaskSelection(admission,{feature,taskId,selection=null}){
  if(admission.state!=='ready')return `当前准入状态为 ${admission.state}/${admission.reason}，不能选择任务`;
  const next=admission.nextTask;
  if(admission.requestedFeatureComplete===feature)return `所选 feature ${feature} 已无待办任务，不能为它新建运行；请明确选择下一个 feature`;
  if(next&&next.feature!==feature)return `--task 只能选择当前 feature ${next.feature} 的任务（运行定义为 ${feature}）`
    +(admission.requestedFeatureComplete===undefined?`；已批准的跨 feature 顺序要先做 ${feature} 时，用 cm-ai-admission.mjs --feature ${feature} --print-run-definition 重新生成运行定义，或给 cm-ai-host.mjs 加 --feature ${feature}`:'');
  if(!admission.specsDir)return `${taskId} 不在可选任务中`;
  let parsed;
  try{parsed=readFeature(admission.specsDir,feature);}catch{return `无法读取 ${feature}/tasks.md`;}
  if(parsed.error)return `${feature}/tasks.md 无法解析（${parsed.error}）`;
  const byId=new Map(parsed.tasks.map(task=>[task.id,task]));
  const task=byId.get(taskId);
  if(!task)return `${feature}/tasks.md 中没有任务 ${taskId}`;
  if(task.dropped)return `${taskId} 已标记 DROPPED`;
  if(task.completed)return `${taskId} 已勾选完成`;
  const waiting=(parsed.dependencies.get(taskId)||[]).filter(id=>{const item=byId.get(id);return !item||!item.completed&&!item.dropped;});
  if(waiting.length)return `${taskId} 依赖的 ${waiting.join('、')} 尚未完成`;
  const eligible=(admission.eligibleTasks??[]).filter(item=>item.feature===feature).map(item=>item.id);
  if(selection===null&&next&&next.id!==taskId&&eligible.includes(taskId))
    return `运行定义未写 taskSelection，只能运行 nextTask ${next.id}；改选 ${taskId} 请用 cm-ai-admission.mjs --print-run-definition --task ${taskId} 重新生成运行定义`;
  return `${taskId} 不在可选任务中；当前可选：${eligible.join('、')||'无'}`;
}

// Trusted caller selection is data bound by openControlRun, never message authority.
// A batch group may have one member (a task alone in its own worktree); every member,
// alone or not, must still be an eligible task of the feature.
export function matchesCmAiTaskSelection(admission,feature,taskId,parallelSelection=null){
  if(parallelSelection===null)return admission.state==='ready'
    &&admission.nextTask?.feature===feature&&admission.nextTask.id===taskId;
  const value=parallelSelection;
  if(value?.version===1&&Object.keys(value).sort().join(',')==='taskId,version')
    return value.taskId===taskId&&admission.state==='ready'
      &&admission.eligibleTasks?.some(task=>task.feature===feature&&task.id===taskId)===true;
  return admission.state==='ready'&&value?.version===1
    &&Object.keys(value).sort().join(',')==='group,version'&&Array.isArray(value.group)
    &&value.group.length>=1&&new Set(value.group).size===value.group.length
    &&value.group.every(isTaskId)&&value.group.includes(taskId)
    &&admission.eligibleTasks?.some(task=>task.feature===feature&&task.id===taskId)===true;
}
