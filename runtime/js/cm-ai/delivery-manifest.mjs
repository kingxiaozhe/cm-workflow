// Read-only delivery manifest: which file states of a code project an independent
// review has approved, and what is still open around them. Facts only. It grants
// nothing, decides nothing, writes nothing and opens no writer; whoever acts on it
// (a person, or an extension holding the person's standing grant) applies its own
// rules. Evidence is the same replay the runner trusts (reviewed-deliveries.mjs):
// a run counts only once its own journal replays to a committed completion.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readExecutionSnapshot} from './execution-snapshot.mjs';
import {readRunnerHistory} from './durable-runner-state.mjs';
import {reviewedDeliveriesIn} from './reviewed-deliveries.mjs';
import {parseFeatureTaskText} from './cm-ai-admission.mjs';
import {scanRows,findCmAiQaDecision,latestCmAiQaRun} from './cm-ai-qa-log.mjs';
import {approvedTaskGrammar} from '../spec-task-line.mjs';
import {readParked} from '../autonomy.mjs';

const RUN_ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=(code,reason)=>{throw Object.assign(new Error(code),{code,reason});};
const real=target=>{try{return fs.realpathSync(target);}catch{return null;}};
const ascending=(left,right)=>left<right?-1:left>right?1:0;

// The reviewed state of every path, applying packages in the order their approving
// reviews were registered (ties: run id, then package digest, so the input order
// never matters). A reviewed deletion stays as a deleted row: "absent" is a reviewed
// state too. A package without a durable review time cannot be ordered against the
// others; it is reported and never applied.
export function foldReviewedFiles(packages){
  const ordered=packages.filter(item=>Number.isSafeInteger(item.reviewedAt)).sort((left,right)=>left.reviewedAt-right.reviewedAt
    ||ascending(left.runId,right.runId)||ascending(left.packageDigest,right.packageDigest));
  const files=new Map();
  for(const {runId,packageDigest,reviewedAt,changes} of ordered)for(const change of changes){
    const after=change.after;
    files.set(change.path,{path:change.path,state:after?'present':'deleted',type:after?.type??null,mode:after?.mode??null,
      sha256:after?.sha256??null,...(after?.type==='symlink'?{target:after.target??null}:{}),runId,packageDigest,reviewedAt});
  }
  return {files:[...files.values()].sort((left,right)=>ascending(left.path,right.path)),
    unordered:packages.filter(item=>!Number.isSafeInteger(item.reviewedAt)).map(({runId,packageDigest})=>({runId,packageDigest}))};
}

// A change as the review saw it, digests only: the content itself never travels.
const record=file=>file?{type:file.type,mode:file.mode??null,sha256:file.sha256??null,...(file.type==='symlink'?{target:file.target??null}:{})}:null;

// The handoff the review package was built on, as it is on disk now.
function handoffState(reviews,handoff){
  if(!handoff)return null;
  let bytes;
  try{
    const file=path.join(reviews,handoff.path),stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink())return {state:'changed'};
    bytes=fs.readFileSync(file);
  }catch(error){return error.code==='ENOENT'?{state:'missing'}:{state:'unreadable'};}
  if(sha(bytes)!==handoff.sha256)return {state:'changed'};
  try{
    const value=JSON.parse(bytes.toString('utf8'));
    return {state:'ok',status:value.status??null,
      failedVerification:(value.verification??[]).filter(item=>item?.status!=='passed').length,
      blockers:(value.blockers??[]).length,scopeDeviation:(value.scope_deviation??[]).length};
  }catch{return {state:'unreadable'};}
}

// The QA decision and latest QA run recorded for exactly this package, as logged.
function qaState(specsDir,feature,pkg){
  if(!feature)return {decision:null,run:null};
  const input={specsDir,feature,identity:pkg.identity,packageDigest:pkg.packageDigest};
  try{
    const decision=findCmAiQaDecision(input);
    if(!decision)return {decision:null,run:null};
    return {decision:decision.status,run:decision.status==='triggered'?(latestCmAiQaRun(input)?.status??null):null};
  }catch{return {decision:'unreadable',run:null};}
}

// Every run directory of the repository: its task, where it ran and where it stands.
function readRuns(specsRoot,repositoryId){
  const execution=path.join(specsRoot,'.reviews','.execution'),runs=[],superseded=new Set();
  let entries;
  try{entries=fs.readdirSync(execution,{withFileTypes:true});}catch{return {runs,superseded,repositories:[]};}
  const repositories=new Set();
  for(const entry of entries.sort((left,right)=>ascending(left.name,right.name))){
    if(!entry.isDirectory()||!RUN_ID.test(entry.name))continue;
    const file=path.join(execution,entry.name,'state.json');
    let owner;
    try{owner=JSON.parse(fs.readFileSync(file,'utf8'))?.identity?.repositoryId;}
    catch(error){if(error.code==='ENOENT')continue;owner=undefined;}
    if(typeof owner==='string')repositories.add(owner);
    // A store that cannot even name its repository may still be this one's:
    // report it rather than skip it.
    if(repositoryId===null||(owner!==undefined&&owner!==repositoryId))continue;
    const unreadable={runId:entry.name,kind:'unreadable',taskId:null,feature:null,tasksPath:null,root:null,state:'unreadable',code:null,pending:false};
    let task=null;
    try{
      const snapshot=readExecutionSnapshot({specsRoot,identity:{repositoryId,runId:entry.name}}),init=snapshot.records[0]?.payload;
      if(init?.workflow==='cm-fix-stages-v1'){
        runs.push({...unreadable,kind:'fix',state:'fix_run',root:real(init.configuration?.reproduction?.cwd??'')});continue;
      }
      if(init?.protocol!=='cm-task-runner'||init.type!=='init'){runs.push(unreadable);continue;}
      const tasksPath=init.config.completion?.owner?.tasksPath??null;
      task={runId:entry.name,kind:'task',taskId:init.config.identity.taskId,
        feature:tasksPath?path.basename(path.dirname(tasksPath)):null,tasksPath,root:init.config.root};
      const history=readRunnerHistory(snapshot.records,init.config,init.version);
      for(const id of history.supersession?.previousRunIds??[])superseded.add(id);
      runs.push({...task,state:history.state.state,code:history.state.code??null,pending:history.pending!==null});
    }catch{
      // The replay binds a journal to its code root, so a run whose root is gone
      // cannot be replayed: every parallel batch member after its merge, whose
      // worktree the batch removed. It is named and left out of the reviewed files.
      runs.push(task?{...task,state:'unreadable',code:fs.existsSync(task.root)?'replay_failed':'root_missing',pending:false}:unreadable);
    }
  }
  return {runs,superseded,repositories:[...repositories].sort()};
}

// Merges the batch recorded as verified for members that ran in their own worktree:
// run id -> merge commit. Only rows naming this code project count. It tells where
// such a member's work went; the log row is no review evidence by itself.
function verifiedMerges(specsRoot,root,repositoryId){
  const merges=new Map();
  try{scanRows(path.join(specsRoot,'运行日志.jsonl'),row=>{
    if(row?.schema_version!==1||row.workflow!=='cm-ai'||row.phase!=='batch_merge_verified'||row.repository_id!==repositoryId)return;
    if(real(row.project_path??'')!==root||typeof row.identity?.runId!=='string'||!/^[a-f0-9]{40}$/.test(row.merge_commit??''))return;
    merges.set(row.identity.runId,row.merge_commit);
  });}catch{/* no log: no merge is known */}
  return merges;
}

function featureState(specsRoot,tasksPath){
  const row={feature:path.basename(path.dirname(tasksPath)),tasksPath:path.relative(specsRoot,tasksPath)};
  try{
    const parsed=parseFeatureTaskText(fs.readFileSync(tasksPath,'utf8'),{allowDependencyPunctuation:true,grammar:approvedTaskGrammar(specsRoot)});
    if(parsed.error)return {...row,error:parsed.error};
    const tasks=parsed.tasks.filter(task=>!task.dropped);
    return {...row,total:tasks.length,done:tasks.filter(task=>task.completed).length,open:tasks.filter(task=>!task.completed).map(task=>task.id)};
  }catch{return {...row,error:'tasks_unreadable'};}
}

export function buildDeliveryManifest({specsDir,codeProject,repositoryId=null,env=process.env}){
  const specsRoot=real(specsDir),root=real(codeProject);
  if(!specsRoot||!fs.statSync(specsRoot).isDirectory())fail('delivery_invalid_arguments','规格目录不存在');
  if(!root||!fs.statSync(root).isDirectory())fail('delivery_invalid_arguments','代码目录不存在');
  if(repositoryId!==null&&(typeof repositoryId!=='string'||!repositoryId))fail('delivery_invalid_arguments','仓库编号无效');
  let selected=repositoryId;
  if(selected===null){
    const {repositories}=readRuns(specsRoot,null);
    // Never pick one of several repositories sharing a specs root.
    if(repositories.length>1)fail('delivery_repository_ambiguous',`规格目录里有多个仓库编号的运行：${repositories.join('、')}；用 --repository 指明`);
    selected=repositories[0]??null;
  }
  const {runs,superseded}=selected===null?{runs:[],superseded:new Set()}:readRuns(specsRoot,selected);
  const merges=selected===null?new Map():verifiedMerges(specsRoot,root,selected);
  const reviews=path.join(specsRoot,'.reviews');
  const deliveries=(selected===null?[]:reviewedDeliveriesIn({specsRoot,repositoryId:selected})).map(delivery=>{
    const via=delivery.root===root?'direct':'elsewhere';
    const feature=delivery.tasksPath?path.basename(path.dirname(delivery.tasksPath)):null;
    return {runId:delivery.runId,kind:delivery.tasksPath?'task':'fix',taskId:delivery.taskId,feature,via,
      superseded:superseded.has(delivery.runId),
      packages:delivery.packages.map(({pkg,reviewedAt})=>({packageDigest:pkg.packageDigest,reviewedAt:reviewedAt??null,
        changes:pkg.changes.map(change=>({path:change.path,before:record(change.before),after:record(change.after)})),
        handoff:handoffState(reviews,pkg.handoff??null),qa:qaState(specsRoot,feature,pkg)})),
      order:Math.min(...delivery.packages.map(item=>item.reviewedAt??Infinity)),sources:delivery.packages};
  }).sort((left,right)=>left.order-right.order||ascending(left.runId,right.runId));
  // Only what was delivered in this checkout and not replaced by a rerun describes its files.
  const applied=deliveries.filter(delivery=>delivery.via==='direct'&&!delivery.superseded)
    .flatMap(delivery=>delivery.sources.map(({pkg,reviewedAt})=>({runId:delivery.runId,packageDigest:pkg.packageDigest,reviewedAt,changes:pkg.changes})));
  const {files,unordered}=foldReviewedFiles(applied);
  const delivered=new Set(deliveries.map(delivery=>delivery.runId));
  const taskFiles=[...new Set(runs.filter(run=>run.tasksPath).map(run=>run.tasksPath))].sort();
  let parked;
  try{const {items,unreadable}=readParked(env);parked={tasks:items.filter(item=>real(item.project)===root).map(item=>item.task),unreadable};}
  catch{parked={tasks:[],unreadable:1};}
  return Object.freeze({version:1,specsDir:specsRoot,codeProject:root,repositoryId:selected,
    deliveries:deliveries.map(({order,sources,...delivery})=>delivery),files,unordered,
    // Runs that are not a completed delivery: still open, stopped, replaced, or unreadable.
    otherRuns:runs.filter(run=>!delivered.has(run.runId)).map(({tasksPath,root:runRoot,...run})=>
      ({...run,where:runRoot===null?'unknown':runRoot===root?'here':'elsewhere',superseded:superseded.has(run.runId),
        mergedByBatch:merges.get(run.runId)??null})),
    features:taskFiles.map(file=>featureState(specsRoot,file)),parked});
}
