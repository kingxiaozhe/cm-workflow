// Read-only delivery manifest: which file states of a code project an independent
// review has approved, and what is still open around them. Facts only. It grants
// nothing, decides nothing, writes nothing and opens no writer; whoever acts on it
// (a person, or an extension holding the person's standing grant) applies its own
// rules. Evidence is the same replay the runner trusts (reviewed-deliveries.mjs):
// a run counts only once its own journal replays to a committed completion.
// Whatever could not be read is never dropped: it is listed where it belongs and
// named in `gaps` (deliveryGaps below). With any gap the manifest is incomplete (a path
// in `files` may show an earlier review than the latest work on it), and a reader that
// needs the whole picture has to stop. `features` covers only features that have a run
// here; it is not the completion of the whole specs root.
// One case is listed but is no gap: a cm-fix run counts through its owner's closeout
// (the run log rows, METRICS.md and its fixes/ record). When that evidence is missing,
// unreadable or altered, the owner itself no longer calls the run completed, which is
// indistinguishable from a fix that never finished: it shows in `otherRuns` as
// `fix_not_delivered` and `files` keeps the earlier review. So `gaps` being empty is not
// the whole picture by itself; `otherRuns` is the other half.
// `specs` says whether the spec files on disk are the ones the person approved, and
// which files that approval covers; it is a fact beside the reviewed files, not a gap.
// `closeouts` lists the runs the log records as closed out (run_done): which features a
// closeout covered and the run and review package of the task it was recorded for. A run
// that never reached its closeout simply has none. Whether a closeout still covers the
// latest reviewed work is for the reader to compare against `deliveries`.
// Every row of `otherRuns` also states what the run's journal records: its `repositoryId`,
// `codeRoot`, `scope`, `committed` and `review` (delivery-run-facts.mjs). These are direct
// readings of the records, not conclusions of a replay, so a run that cannot be replayed
// still has them; one that could not be read says `unreadable` in the row and is no gap.
// `otherRunsAllRepositories` has the same rows for every repository id in the specs root, in
// id order, then the stores that name none (`repositoryId` null); each run appears once.
// Every row is judged by its own repository's deliveries, supersessions and merges, and
// `where` and `mergedByBatch` are relative to the code project read, as in `otherRuns`.
// Every other key, `gaps` included, still describes only the repository read.
// What it cannot see: a run directory without a state.json is not a run (other tools
// keep their own directories beside the stores), and a log someone emptied or rewrote
// reads as a log in which nothing happened.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readExecutionSnapshot} from './execution-snapshot.mjs';
import {readRunnerHistory} from './durable-runner-state.mjs';
import {readRunFacts} from './delivery-run-facts.mjs';
import {reviewedDeliveriesIn} from './reviewed-deliveries.mjs';
import {parseFeatureTaskText,approvalRecordProblem} from './cm-ai-admission.mjs';
import {scanRows,findCmAiQaDecision,latestCmAiQaRun} from './cm-ai-qa-log.mjs';
import {approvedTaskGrammar} from '../spec-task-line.mjs';
import {readParked} from '../autonomy.mjs';
import {verifyApprovedManifest} from '../../../scripts/cm-spec-manifest.mjs';

const RUN_ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,HEX=/^[a-f0-9]{64}$/,SYNC_ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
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

// Which deliveries describe this checkout's files: delivered in this code root and
// not replaced by a rerun. One reviewed in another directory never counts here, even
// when its work was merged in: the merge is not what the review examined.
export const appliedDeliveries=deliveries=>deliveries.filter(delivery=>delivery.via==='direct'&&!delivery.superseded);

// Everything that keeps a manifest from being the whole picture, by name. QA results, a
// fix run's closeout, the batch's merges and the closeouts are read from the run log, so
// with run stores present a missing log hides as much as an unreadable one.
export function deliveryGaps({log,runCount,deliveries,otherRuns,unordered,features,parked}){
  const packages=deliveries.flatMap(delivery=>delivery.packages);
  return [log==='unreadable'&&'run_log_unreadable',log==='missing'&&runCount>0&&'run_log_missing',
    otherRuns.some(run=>run.state==='unreadable')&&'runs_unreadable',unordered.length>0&&'packages_unordered',
    packages.some(pkg=>pkg.handoff?.state==='unreadable')&&'handoff_unreadable',
    packages.some(pkg=>pkg.qa.decision==='unreadable')&&'qa_unreadable',
    features.some(feature=>feature.error)&&'features_unreadable',parked.unreadable>0&&'parked_unreadable'].filter(Boolean);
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

// Every run directory of the repository: its task, where it ran, where it stands and the
// facts its journal records. `repositoryId` is what the store file names, read before its
// integrity check; null when it names none.
function readRuns(specsRoot,repositoryId){
  const execution=path.join(specsRoot,'.reviews','.execution'),runs=[],superseded=new Set(),unidentified=[];
  let entries;
  // Only "there is no store" is an empty answer; a store that cannot be listed is an error.
  try{entries=fs.readdirSync(execution,{withFileTypes:true});}
  catch(error){
    if(error.code==='ENOENT')return {runs,superseded,repositories:[],unidentified};
    fail('delivery_store_unreadable',`运行存档目录读不了（${error.code??'unknown'}）：${execution}`);
  }
  const repositories=new Set();
  for(const entry of entries.sort((left,right)=>ascending(left.name,right.name))){
    if(!entry.isDirectory()||!RUN_ID.test(entry.name))continue;
    const file=path.join(execution,entry.name,'state.json');
    let owner;
    try{owner=JSON.parse(fs.readFileSync(file,'utf8'))?.identity?.repositoryId;}
    catch(error){if(error.code==='ENOENT')continue;owner=undefined;}
    const unreadable={runId:entry.name,kind:'unreadable',taskId:null,feature:null,tasksPath:null,root:null,state:'unreadable',code:null,pending:false,
      repositoryId:typeof owner==='string'?owner:null,facts:readRunFacts({snapshot:null,specsRoot})};
    if(typeof owner==='string')repositories.add(owner);
    // A store that cannot even name its repository may still be this one's:
    // it is reported whichever repository is read, never skipped.
    else unidentified.push(unreadable);
    if(repositoryId===null||typeof owner!=='string'||owner!==repositoryId)continue;
    let snapshot;
    try{snapshot=readExecutionSnapshot({specsRoot,identity:{repositoryId,runId:entry.name}});}
    catch{runs.push(unreadable);continue;}
    // Read before the replay, so a run the replay refuses keeps its facts.
    const read={...unreadable,facts:readRunFacts({snapshot,specsRoot})};
    let task=null;
    try{
      const init=snapshot.records[0]?.payload;
      if(init?.workflow==='cm-fix-stages-v1'){
        // A fix run that is no delivery of its own: a QA-fix child is delivered through
        // its parent run's acceptance and an archive lives outside any delivery; any
        // other one here has not replayed to its completed closeout.
        const configuration=init.configuration??{};
        runs.push({...read,kind:'fix',root:real(configuration.reproduction?.cwd??''),
          state:Object.hasOwn(configuration,'qaSource')?'qa_fix_child':configuration.archiveMode!==undefined?'fix_archive':'fix_not_delivered'});continue;
      }
      if(init?.protocol!=='cm-task-runner'||init.type!=='init'){runs.push(read);continue;}
      const tasksPath=init.config.completion?.owner?.tasksPath??null;
      task={...read,kind:'task',taskId:init.config.identity.taskId,
        feature:tasksPath?path.basename(path.dirname(tasksPath)):null,tasksPath,root:init.config.root};
      const history=readRunnerHistory(snapshot.records,init.config,init.version);
      for(const id of history.supersession?.previousRunIds??[])superseded.add(id);
      runs.push({...task,state:history.state.state,code:history.state.code??null,pending:history.pending!==null});
    }catch{
      // The replay binds a journal to its code root, so a run whose root is gone
      // cannot be replayed: every parallel batch member after its merge, whose
      // worktree the batch removed. It is named and left out of the reviewed files.
      runs.push(task?{...task,state:'unreadable',code:fs.existsSync(task.root)?'replay_failed':'root_missing',pending:false}:read);
    }
  }
  return {runs:[...runs,...(repositoryId===null?[]:unidentified)],superseded,repositories:[...repositories].sort(),unidentified};
}

// A closeout the log records for this repository: the run_done row the closeout gate
// writes once documentation sync, the project's QA and the release of QA resources all
// held (cm-ai-run-finalizer.mjs), with the fields completion-summary.mjs requires of it.
// A row from before closeouts named their repository and scope fits no repository and is
// not one; neither is a row with a field missing. Leaving a row out can only make a
// reader see less closed out, never more.
function closeoutOf(row,repositoryId){
  const scope=row.scope_features;
  if(typeof repositoryId!=='string'||row.event!=='run_done'||row.node!=='N8'||row.repository_id!==repositoryId)return null;
  if(![row.run_id,row.task,row.feature].every(value=>typeof value==='string'&&value!=='')||!RUN_ID.test(row.run_id))return null;
  if(![row.package_digest,row.context_digest].every(value=>typeof value==='string'&&HEX.test(value)))return null;
  if(typeof row.documentation_sync_id!=='string'||!SYNC_ID.test(row.documentation_sync_id))return null;
  if(!Array.isArray(scope)||!scope.every(name=>typeof name==='string'&&name!=='')||!scope.includes(row.feature))return null;
  // The gate writes the policy name only when it skipped a required QA; any other value is not its row.
  const skipped=row.qa_skipped_by_policy??null;
  if(skipped!==null&&(typeof skipped!=='string'||skipped===''))return null;
  return {runId:row.run_id,taskId:row.task,feature:row.feature,packageDigest:row.package_digest,scope:[...scope],qaSkippedByPolicy:skipped};
}

// What the run log records besides QA, read in one pass.
// merges: the merges the batch recorded as verified for members that ran in their own
// worktree, run id -> merge commit. Only rows naming this code project count. It tells
// where such a member's work went; the log row is no review evidence by itself.
// closeouts: closeoutOf for every row, in log order.
// log: 'ok', 'missing' (no log file: nothing was ever logged) or 'unreadable'. QA
// results, a fix run's closeout, these merges and the closeouts all come from the log,
// so an unreadable log is a gap, never "nothing happened".
function logFacts(specsRoot,root,repositoryId){
  const merges=new Map(),closeouts=[],file=path.join(specsRoot,'运行日志.jsonl');
  try{fs.lstatSync(file);}catch(error){return {merges,closeouts,log:error.code==='ENOENT'?'missing':'unreadable'};}
  try{scanRows(file,row=>{
    if(row?.schema_version!==1||row.workflow!=='cm-ai')return;
    const closeout=closeoutOf(row,repositoryId);
    if(closeout)closeouts.push(closeout);
    if(row.phase!=='batch_merge_verified'||row.repository_id!==repositoryId)return;
    if(real(row.project_path??'')!==root||typeof row.identity?.runId!=='string'||!/^[a-f0-9]{40}$/.test(row.merge_commit??''))return;
    merges.set(row.identity.runId,row.merge_commit);
  });}catch{return {merges:new Map(),closeouts:[],log:'unreadable'};}
  return {merges,closeouts,log:'ok'};
}

// Runs of one repository as `otherRuns` rows: those that are not a completed delivery.
// delivered, superseded and merges are that same repository's; root is the code project read.
function otherRunRows({runs,delivered,superseded,merges,root}){
  return runs.filter(run=>!delivered.has(run.runId)).map(({tasksPath,root:runRoot,repositoryId,facts,...run})=>
    ({...run,where:runRoot===null?'unknown':runRoot===root?'here':'elsewhere',superseded:superseded.has(run.runId),
      mergedByBatch:merges.get(run.runId)??null,repositoryId,...facts}));
}

// The same rows for a repository other than the one read, from that repository's own records.
// readRuns also returns the stores that name no repository; the caller lists those once.
function rowsOfRepository({specsRoot,root,repositoryId}){
  const {runs,superseded}=readRuns(specsRoot,repositoryId),{merges}=logFacts(specsRoot,root,repositoryId);
  const delivered=new Set(reviewedDeliveriesIn({specsRoot,repositoryId}).map(delivery=>delivery.runId));
  return otherRunRows({runs:runs.filter(run=>run.repositoryId===repositoryId),delivered,superseded,merges,root});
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

// Whether the spec files are still the approved ones, and the files that approval
// covers, relative to the specs root. Both of admission's checks must hold: the record
// (.cm-specs-status) is one admission accepts, and the files match its manifest (only
// task and acceptance marks may differ). Never approved, changed since, a record that
// cannot be read or that admission would refuse, and an older record without a file
// manifest are all `approved:false`: none of them names approved files.
function specApproval(specsRoot){
  try{
    if(approvalRecordProblem(specsRoot)===null)
      return {approved:true,files:verifyApprovedManifest(specsRoot,path.join(specsRoot,'.cm-specs-status')).map(row=>row.path)};
  }catch{}
  return {approved:false,files:[]};
}

export function buildDeliveryManifest({specsDir,codeProject,repositoryId=null,env=process.env}){
  const specsRoot=real(specsDir),root=real(codeProject);
  if(!specsRoot||!fs.statSync(specsRoot).isDirectory())fail('delivery_invalid_arguments','规格目录不存在');
  if(!root||!fs.statSync(root).isDirectory())fail('delivery_invalid_arguments','代码目录不存在');
  if(repositoryId!==null&&(typeof repositoryId!=='string'||!repositoryId))fail('delivery_invalid_arguments','仓库编号无效');
  const found=readRuns(specsRoot,null);
  let selected=repositoryId;
  if(selected===null){
    // Never pick one of several repositories sharing a specs root.
    if(found.repositories.length>1)fail('delivery_repository_ambiguous',`规格目录里有多个仓库编号的运行：${found.repositories.join('、')}；用 --repository 指明`);
    selected=found.repositories[0]??null;
  }else if(found.repositories.length&&!found.repositories.includes(selected))
    // A mistyped id must not read as "nothing was ever run here".
    fail('delivery_repository_unknown',`规格目录里没有仓库编号 ${selected} 的运行；现有编号：${found.repositories.join('、')}`);
  // No readable repository at all: the stores that could not name theirs are still reported.
  const {runs,superseded}=selected===null?{runs:found.unidentified,superseded:new Set()}:readRuns(specsRoot,selected);
  const {merges,closeouts,log}=logFacts(specsRoot,root,selected);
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
  const applied=appliedDeliveries(deliveries)
    .flatMap(delivery=>delivery.sources.map(({pkg,reviewedAt})=>({runId:delivery.runId,packageDigest:pkg.packageDigest,reviewedAt,changes:pkg.changes})));
  const {files,unordered}=foldReviewedFiles(applied);
  const delivered=new Set(deliveries.map(delivery=>delivery.runId));
  const taskFiles=[...new Set(runs.filter(run=>run.tasksPath).map(run=>run.tasksPath))].sort();
  let parked;
  try{const {items,unreadable}=readParked(env);parked={tasks:items.filter(item=>real(item.project)===root).map(item=>item.task),unreadable};}
  catch{parked={tasks:[],unreadable:1};}
  const otherRuns=otherRunRows({runs,delivered,superseded,merges,root});
  // The rows of the repository read are the ones above, never a second replay of its runs.
  const otherRunsAllRepositories=[...found.repositories.flatMap(id=>
    id===selected?otherRuns.filter(run=>run.repositoryId===id):rowsOfRepository({specsRoot,root,repositoryId:id})),
  ...otherRuns.filter(run=>run.repositoryId===null)];
  const features=taskFiles.map(file=>featureState(specsRoot,file));
  const listed=deliveries.map(({order,sources,...delivery})=>delivery);
  const gaps=deliveryGaps({log,runCount:runs.length,deliveries:listed,otherRuns,unordered,features,parked});
  return Object.freeze({version:1,specsDir:specsRoot,codeProject:root,repositoryId:selected,
    deliveries:listed,files,unordered,
    // Runs that are not a completed delivery: still open, stopped, replaced, or unreadable.
    otherRuns,otherRunsAllRepositories,features,parked,specs:specApproval(specsRoot),closeouts,log,gaps});
}
