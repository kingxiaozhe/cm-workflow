// Explicit restart boundary. Discovery reads old stores as immutable snapshots;
// only the new runner may record the authorization and move named projections.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {spawnPythonLogWriter} from '../python-log-writer.mjs';
import {fileURLToPath} from 'node:url';
import {readExecutionSnapshot} from './execution-snapshot.mjs';
import {openExecutionStore} from './execution-store.mjs';
import {readRunnerHistory} from './durable-runner-state.mjs';
import {supersedeWorkflowFile} from './review-evidence-file.mjs';
import {need,digest} from './effect-contract.mjs';
import {readEvidenceSupersession,supersedableEvidenceName} from './reviewed-evidence-supersession-record.mjs';
import {boundReviewText} from './review-runner.mjs';
import {scanRows} from './cm-ai-qa-log.mjs';
import {taskDeclarations,approvedTaskGrammar} from '../spec-task-line.mjs';
import {compareReviewInventoryToBaseline,readReviewBaseline} from './review-package.mjs';

const writer=fileURLToPath(new URL('../../../scripts/cm-log-event.py',import.meta.url));
const unavailable=reason=>{const error=new Error('supersede_unavailable');error.code='supersede_unavailable';error.reason=reason;throw error;};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const targetChanged=reason=>{const error=new Error('snapshot_changed');error.code='snapshot_changed';error.reason=reason;throw error;};
const codeDrift=reason=>{const error=new Error('supersede_code_drift');error.code='supersede_code_drift';error.reason=reason;throw error;};
const driftInstruction='这些文件与直接前驱运行开工前的基线不一致。手动还原这些文件后重建运行；或确认保留这些改动时加 --accept-superseded-code-drift 重建（这些文件会被当成已有代码，不进新运行的审查改动）。';

function verifyOldCodeBaseline(codeProject,rawBaseline){
  // Legacy journals without a complete V2 inventory cannot prove code drift.
  if(![2,3].includes(rawBaseline?.version))return [];
  const baseline=readReviewBaseline(rawBaseline);
  let current;
  try{
    if(fs.realpathSync(codeProject)!==codeProject||!fs.lstatSync(codeProject).isDirectory())
      codeDrift(`无法安全核对代码根目录。${driftInstruction}`);
    current=compareReviewInventoryToBaseline(codeProject,baseline);
  }catch(error){
    if(error.code==='supersede_code_drift')throw error;
    codeDrift(`无法安全核对代码树（${error.code??'read_failed'}）。${driftInstruction}`);
  }
  // The shared comparison filters both sides with one ignore-decision union.
  return current;
}

// The direct predecessor's last review receipt, or the context it carried itself
// when it never reached a review. Bounded like any journaled review text.
function carriedReviewFrom(runId,state,supersession){
  const result=state.receipts.at(-1)?.result;
  if(!result)return supersession?.carriedReview??null;
  // A carried review uses the existing context format. Rules and resolutions
  // remain part of the predecessor's receipt, never this run's prior review.
  const findings=Object.hasOwn(result,'resolutions')?result.findings.map(({rule,...finding})=>finding):result.findings;
  const bounded=boundReviewText({verdict:result.verdict,packageDigest:result.packageDigest,
    examinedPaths:[],findings,summary:result.summary});
  return bounded?{previousRunId:runId,verdict:bounded.verdict,summary:bounded.summary,findings:bounded.findings}:null;
}

function directPredecessors({priorRuns,alreadySuperseded}){
  return priorRuns.filter(run=>!alreadySuperseded.has(run.runId)).sort((a,b)=>a.runId.localeCompare(b.runId));
}

// The review carried into the new run. With a selected predecessor only that run's
// review counts, even if another direct predecessor carried one; without one, the
// latest not-yet-superseded run's. Exported so the selection is tested directly:
// today a dismissed predecessor is an init+cancel journal with nothing to carry, so
// no end-to-end input tells the two rules apart (backlog: carriedReview mutation guard).
export function pickCarriedReview(priorRuns,{selectedRunId,alreadySuperseded,previousRunIds}){
  const previous=new Set(previousRunIds);
  return priorRuns.filter(run=>(selectedRunId===null?!alreadySuperseded.has(run.runId):run.runId===selectedRunId)&&run.carriedReview
    &&previous.has(run.carriedReview.previousRunId))
    .sort((a,b)=>a.runId<b.runId?-1:a.runId>b.runId?1:0).at(-1)?.carriedReview??null;
}

// A run nothing was ever dispatched in: created, possibly recorded as the successor of
// older runs, possibly cancelled. Cancelling or recreating one loses no work.
export function runNeverRan(records){
  return records.length>0&&records.every(({payload})=>['init','evidence-superseded'].includes(payload.type)
    ||payload.type==='control'&&payload.event==='cancel');
}

function canOnlyBePreflight(run){
  // Replay has already validated these records. Only a journal with no event
  // besides init and explicit cancel can be dismissed as having never run.
  const {records}=run.snapshot;
  return records.length===2&&records[1].payload.type==='control'&&records[1].payload.event==='cancel';
}

function lockPredecessor(specsDir,execution,repositoryId,run,holds){
  let held;
  try{held=openExecutionStore({specsRoot:specsDir,identity:{repositoryId,runId:run.runId},
    fingerprints:run.snapshot.fingerprints,create:false});}
  catch(error){unavailable(`旧运行 ${run.runId} 的 writer 无法锁定（${error.code??'open_failed'}）；可能正被恢复或另一次重开占用`);}
  const writerFile=path.join(execution,run.runId,'writer.sqlite');
  ownedWriters.add(writerFile);
  holds.push({snapshot:held.snapshot,close(){try{held.close();}finally{ownedWriters.delete(writerFile);}}});
  try{return held.snapshot();}catch(error){targetChanged(`旧运行 ${run.runId} 的状态无法再次验证（${error.code??'read_failed'}）；先只读 inspect-history 核对。`);}
}

function taskChecked(tasksPath,taskId){
  const rows=taskDeclarations(fs.readFileSync(tasksPath,'utf8'),
    {grammar:approvedTaskGrammar(path.dirname(path.dirname(tasksPath)))}).filter(task=>task.id===taskId);
  if(rows.length!==1)unavailable('tasks.md 中任务身份不唯一或不存在');
  return rows[0].completed;
}

function qaTerminal(specsDir,runId,taskId){
  const log=path.join(specsDir,'运行日志.jsonl');if(!fs.existsSync(log))return 'never_finished';
  let result='never_finished';
  scanRows(log,row=>{
    if(row.workflow!=='cm-ai'||row.run_id!==runId||row.task!==taskId)return;
    if(row.event==='run_done')result='completed';
    else if(result!=='completed'&&row.event==='test_run'&&row.phase==='complete')result=row.result;
  });
  return result;
}

function evidenceNames(reviewsDir,feature,taskId){
  return fs.readdirSync(reviewsDir,{withFileTypes:true}).filter(entry=>entry.isFile()
    &&supersedableEvidenceName(entry.name,feature,taskId))
    .map(entry=>entry.name).sort();
}

// Writer files of predecessors this process locked itself for an in-flight v2 restart.
// Only an exact registered lock held by this very process is exempt from the
// open-descriptor check; any other process holding the file still counts.
const ownedWriters=new Set();
const onlyThisProcess=pids=>pids.length>0&&pids.every(pid=>Number(pid)===process.pid);

export function oldWriterOpen(execution,runId,{lsofPath}={}){
  // Inspect descriptor ownership without opening the old SQLite store.
  const writerFile=path.join(execution,runId,'writer.sqlite');
  const lsof=lsofPath??['/usr/sbin/lsof','/usr/bin/lsof'].find(file=>fs.existsSync(file));
  if(lsof){
    const result=spawnSync(lsof,['-F','p','--',writerFile],
      {timeout:10000,maxBuffer:64*1024,encoding:'utf8'});
    const diagnostics=(result.stderr??'').split(/\r?\n/).filter(line=>line.trim()&&!/^lsof: WARNING:/.test(line));
    if(result.error||result.signal||![0,1].includes(result.status)||diagnostics.length)
      unavailable(`无法核对旧运行 ${runId} 的 writer 状态`);
    if(result.status===0&&!/^p\d+$/m.test(result.stdout))unavailable(`无法核对旧运行 ${runId} 的 writer 状态`);
    if(result.status===0&&ownedWriters.has(writerFile)
      &&onlyThisProcess([...result.stdout.matchAll(/^p(\d+)$/gm)].map(match=>match[1])))return false;
    return result.status===0;
  }
  const fuser='/usr/bin/fuser';
  if(process.platform==='linux'&&fs.existsSync(fuser)){
    const result=spawnSync(fuser,[writerFile],{timeout:3000,maxBuffer:64*1024,encoding:'utf8'});
    if(result.error||result.signal||![0,1].includes(result.status))
      unavailable(`无法核对旧运行 ${runId} 的 writer 状态`);
    if(result.status===0&&!/\b\d+\b/.test(result.stdout))unavailable(`无法核对旧运行 ${runId} 的 writer 状态`);
    if(result.status===0&&ownedWriters.has(writerFile)&&onlyThisProcess(result.stdout.match(/\b\d+\b/g)??[]))return false;
    return result.status===0;
  }
  unavailable(`缺少核对旧运行 ${runId} writer 占用的本地工具`);
}

export function prepareReviewedEvidenceSupersession({specsDir,codeProject,feature,identity,reason,tasksPath,acceptSupersededCodeDrift=false,
  expectedPredecessor=null,predecessorTarget=null,holds=null,afterDiscovery=null}){
  if((expectedPredecessor===null)!==(predecessorTarget===null))unavailable('重开目标与核对函数必须同时提供');
  if(typeof reason!=='string'||!reason.trim()||Buffer.byteLength(reason,'utf8')>500||/[\r\n\0]/.test(reason))
    unavailable('必须提供单行且不超过 500 字节的 --supersede-reason');
  if(taskChecked(tasksPath,identity.taskId))unavailable('tasks.md 已将任务标为完成；若 QA BLOCKED 后确需重跑，先将该任务改回 - [ ]，再以 --supersede-reviewed-evidence 和 --supersede-reason 创建新运行');
  const reviewsDir=path.join(specsDir,'.reviews');
  if(!fs.existsSync(reviewsDir))unavailable('没有同 feature、task 的旧运行');
  const execution=path.join(reviewsDir,'.execution');
  // Discovery runs once up front and, for a v2 restart, again under the predecessor lock.
  // Every run directory that exists right now (except this call's own new run), including
  // ones the scan below cannot attribute to a task yet, such as a fresh run whose journal
  // is still empty. A directory that appears between the two discoveries is a new run.
  const listRunDirectories=()=>fs.existsSync(execution)
    ?fs.readdirSync(execution,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&entry.name!==identity.runId)
      .map(entry=>entry.name).sort():[];
  const scan=()=>{
  const runDirectories=listRunDirectories();
  const previousRunIds=[],priorRuns=[],alreadySuperseded=new Set();
  if(fs.existsSync(execution))for(const entry of fs.readdirSync(execution,{withFileTypes:true})){
    if(!entry.isDirectory()||entry.name===identity.runId)continue;
    const stateFile=path.join(execution,entry.name,'state.json');
    if(!fs.existsSync(stateFile)||!mayBeSameTask(stateFile,feature,identity.taskId))continue;
    let snapshot;
    try{snapshot=readExecutionSnapshot({specsRoot:specsDir,
      identity:{repositoryId:identity.repositoryId,runId:entry.name}});}
    catch(error){if(error.code==='identity_mismatch')continue;throw error;}
    const first=snapshot.records[0]?.payload;
    if(first?.config?.identity?.taskId!==identity.taskId||first?.config?.taskLearning?.feature!==feature)continue;
    if(first.config.identity.repositoryId!==identity.repositoryId||first.config.identity.runId!==entry.name
      ||first.config.root!==codeProject||first.config.completion?.owner?.specsRoot!==specsDir
      ||first.config.completion?.owner?.tasksPath!==tasksPath)
      unavailable(`旧运行 ${entry.name} 的任务身份或路径不匹配`);
    if(first.version!==3)unavailable(`旧运行 ${entry.name} 的 journal 版本无法验证`);
    const history=readRunnerHistory(snapshot.records,first.config,3);
    if(history.pending){
      const exit=history.pendingAbandonable||history.pendingInterruptible||history.pendingReviewExhausted?'abandon_effect':
        history.pending.kind==='review'&&history.state.reviewInvocation?.registration
          &&history.state.reviewInvocation.result===null?'abandon_review':'原运行恢复入口';
      unavailable(`旧运行 ${entry.name} 的 ${history.pending.kind} effect 已中断且未结；先确认旧 host 和子进程已退出，再在原 run 上使用 ${exit}，随后重新发起 supersede`);
    }
    if(!['blocked','cancelled','unknown','fixture_completed'].includes(history.state.state))
      unavailable(`旧运行 ${entry.name} 仍可继续或有未结操作`);
    if(oldWriterOpen(execution,entry.name))unavailable(`旧运行 ${entry.name} 的 writer 仍被进程持有`);
    const qa=qaTerminal(specsDir,entry.name,identity.taskId);
    if(history.state.state==='fixture_completed'&&!['BLOCKED','never_finished'].includes(qa))
      unavailable(qa==='completed'?`旧运行 ${entry.name} 已完成（run_done）`
        :['PASS','PASSED'].includes(qa)?`旧运行 ${entry.name} 的 QA 已通过`
        :['FAIL','FAILED'].includes(qa)?`旧运行 ${entry.name} 的最新 QA 结果为 FAIL（未通过），失败要修复而不是重开发：在原运行上用 QA 修复（fix_advance / fix_run）处理；修复子运行的审查卡在结果未知时，确认旧进程已退出后用 abandon_review 放弃一次再重审`
        :`旧运行 ${entry.name} 的最新 QA 结果为 ${qa}，不是 BLOCKED，不能用重开发替换；请在原运行上按该结果的恢复入口处理`);
    priorRuns.push({runId:entry.name,baseline:first.baseline,snapshot,
      carriedReview:carriedReviewFrom(entry.name,history.state,history.supersession)});
    for(const runId of history.supersession?.previousRunIds??[])alreadySuperseded.add(runId);
    previousRunIds.push(entry.name);
  }
  return {previousRunIds,priorRuns,alreadySuperseded,runDirectories};
  };
  let {previousRunIds,priorRuns,alreadySuperseded,runDirectories}=scan();
  if(!previousRunIds.length)unavailable('没有同 feature、task 的旧运行');
  if(typeof afterDiscovery==='function')afterDiscovery();
  let selectedRunId=null;
  if(expectedPredecessor){
    const direct=directPredecessors({priorRuns,alreadySuperseded});
    const eligible=direct.length===1?direct:direct.filter(run=>!canOnlyBePreflight(run));
    if(eligible.length!==1)unavailable(`新版重开需要唯一直接前驱。当前有 ${direct.length} 条未被取代的运行，${eligible.length} 条进入实际工作或包含其他记录`);
    const [run]=eligible;
    if(expectedPredecessor.identity.repositoryId!==identity.repositoryId||expectedPredecessor.identity.runId!==run.runId
      ||expectedPredecessor.identity.taskId!==identity.taskId)
      targetChanged(`重开目标指向的旧运行与实际直接前驱 ${run.runId} 不一致；先只读 inspect-history 核对，不自动替换目标。`);
    selectedRunId=run.runId;
    // Hold every direct writer through the journal and archive. A preflight
    // history also participates in the rediscovery and drift checks.
    need(Array.isArray(holds),'supersede_unavailable');
    for(const prior of direct){
      const current=lockPredecessor(specsDir,execution,identity.repositoryId,prior,holds);
      if(current.revision!==prior.snapshot.revision
        ||(prior.runId===selectedRunId&&digest(predecessorTarget(current))!==digest(expectedPredecessor)))
        targetChanged(`旧运行 ${prior.runId} 的状态已经变化；先只读 inspect-history 核对当前 supersedeTarget，不自动替换目标。`);
    }
    // Another restart may have completed between discovery and writer locks.
    const again=scan();
    const revisions=rows=>rows.map(({runId,snapshot})=>[runId,snapshot.revision]);
    if(digest(revisions(directPredecessors(again)))!==digest(revisions(direct))
      ||[...again.previousRunIds].sort().join('\n')!==[...previousRunIds].sort().join('\n'))
      targetChanged('持锁后重新发现的同任务运行与批准时不同（另一次重开或新运行已出现）；先只读 inspect-history 核对，不自动替换目标。');
    // A run directory with no readable task identity yet (for example the leftover of a
    // restart that failed before its first journal record, still resumable) is invisible
    // to the comparison above, so any directory that is new since the first discovery
    // also stops this restart and keeps the scene.
    if(again.runDirectories.join('\n')!==runDirectories.join('\n'))
      targetChanged('持锁后 .execution 下出现了批准时没有的运行目录（可能是另一次重开的残留或新运行）；先只读核对该目录，不自动替换目标。');
    ({previousRunIds,priorRuns,alreadySuperseded,runDirectories}=again);
  }
  const drift=priorRuns.filter(run=>!alreadySuperseded.has(run.runId))
    .flatMap(run=>verifyOldCodeBaseline(codeProject,run.baseline)
      .map(file=>({predecessorRunId:run.runId,...file})))
    .sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:
      a.predecessorRunId<b.predecessorRunId?-1:a.predecessorRunId>b.predecessorRunId?1:0);
  if(drift.length&&!acceptSupersededCodeDrift){
    const paths=[...new Set(drift.map(file=>file.path))],listed=paths.slice(0,20).join('、');
    codeDrift(`${listed}${paths.length>20?` 等 ${paths.length-20} 个`:''}：${driftInstruction}`);
  }
  // A run that stopped before any handoff or review has nothing to archive; the
  // record still ends the prior runs and carries any accepted code drift.
  const carriedReview=pickCarriedReview(priorRuns,{selectedRunId,alreadySuperseded,previousRunIds});
  const names=evidenceNames(reviewsDir,feature,identity.taskId);
  const files=names.map(name=>{
    const p=path.join(reviewsDir,name),stat=fs.lstatSync(p);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)unavailable(`证据文件不可安全归档：${name}`);
    return {name,sha256:hash(fs.readFileSync(p))};
  });
  return readEvidenceSupersession({version:1,feature,taskId:identity.taskId,newRunId:identity.runId,
    previousRunIds:previousRunIds.sort(),reason,files,authorizedAt:new Date().toISOString(),
    ...(drift.length?{acceptedCodeDrift:drift}:{}),...(carriedReview?{carriedReview}:{})});
}

const sameTaskFirst=(first,{codeProject,feature,identity,tasksPath})=>first?.version===3
  &&first.config?.identity?.taskId===identity.taskId&&first.config?.taskLearning?.feature===feature
  &&first.config.root===codeProject&&first.config.completion?.owner?.tasksPath===tasksPath;

// 只凭第一条记录就能确定「不是本任务的运行」时直接跳过，不整份解码。第一条记录从不压缩
// （cm-fix 只压缩第 2 条以后的记录），所以原样就是逻辑内容。不这样做，同一 specs 下任何一份
// 读不了的别家存档（2026-12-14 实例：一份 cm-fix 运行里有两条超过 1 MiB 的压缩记录）
// 都会让所有新运行在创建时以 limit_exceeded 失败。拿不准（读不了、不是普通文件、过大、
// 格式不对）一律返回真，交给下面的完整读取照旧报错，不放松对本任务旧运行的核对。
function mayBeThisTask(file,task){
  try{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)return true;
    const first=JSON.parse(fs.readFileSync(file,'utf8'))?.records?.[0]?.payload;
    return first===null||typeof first!=='object'||sameTaskFirst(first,task);
  }catch{return true;}
}

// 重开找旧运行用的预筛：条件与下面完整读取后的「不是本任务就跳过」逐字相同（任务号或功能不同），
// 只是先凭第一条记录判断，不整份解码。不这样做，同一 specs 下别家一份读不了的存档
// （2026-12-14 实例：cm-fix 运行里超过 1 MiB 的压缩记录）会让所有重开以 limit_exceeded 失败。
// 路径/身份不匹配的同任务运行仍要完整读取后报错，所以这里不比代码根与 tasks.md 路径；
// 拿不准（读不了、不是普通文件、过大、格式不对、第一条不是对象）一律返回真，照旧完整读取。
function mayBeSameTask(file,feature,taskId){
  try{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)return true;
    const first=JSON.parse(fs.readFileSync(file,'utf8'))?.records?.[0]?.payload;
    if(first===null||typeof first!=='object')return true;
    return first.config?.identity?.taskId===taskId&&first.config?.taskLearning?.feature===feature;
  }catch{return true;}
}

// A plain create (no supersede) must not silently adopt a previous run's
// unreviewed edits as its baseline. Same comparison as supersede, over the runs
// of this task that no later run has superseded; the only way to keep the
// edits is the explicit supersede record with --accept-superseded-code-drift.
export function assertNoUnrecordedPriorCode({specsDir,codeProject,feature,identity,tasksPath}){
  const execution=path.join(specsDir,'.reviews','.execution');
  if(!fs.existsSync(execution))return;
  const priorRuns=[],superseded=new Set(),task={codeProject,feature,identity,tasksPath};
  for(const entry of fs.readdirSync(execution,{withFileTypes:true})){
    if(!entry.isDirectory()||entry.name===identity.runId)continue;
    const stateFile=path.join(execution,entry.name,'state.json');
    if(!fs.existsSync(stateFile)||!mayBeThisTask(stateFile,task))continue;
    let snapshot;
    try{snapshot=readExecutionSnapshot({specsRoot:specsDir,
      identity:{repositoryId:identity.repositoryId,runId:entry.name}});}
    catch(error){if(error.code==='identity_mismatch')continue;throw error;}
    const first=snapshot.records[0]?.payload;
    // Other tasks, roots and pre-V3 journals are out of this comparison (the
    // latter cannot prove drift, as in supersede).
    if(!sameTaskFirst(first,task))continue;
    const record=snapshot.records[1]?.payload;
    if(record?.type==='evidence-superseded')for(const runId of readEvidenceSupersession(record.record).previousRunIds)
      superseded.add(runId);
    priorRuns.push({runId:entry.name,baseline:first.baseline});
  }
  const drift=priorRuns.filter(run=>!superseded.has(run.runId))
    .flatMap(run=>verifyOldCodeBaseline(codeProject,run.baseline).map(file=>({runId:run.runId,path:file.path})));
  if(!drift.length)return;
  const paths=[...new Set(drift.map(file=>file.path))].sort(),runs=[...new Set(drift.map(file=>file.runId))].sort();
  codeDrift(`旧运行 ${runs.join('、')} 开工后这些文件被改动，且没有替代记录：${paths.slice(0,20).join('、')}`
    +`${paths.length>20?` 等 ${paths.length-20} 个`:''}。新运行不会把它们当成已有代码。`
    +'可选：回到旧运行继续；手动还原这些文件后再新建；或旧运行结束后用 --supersede-reviewed-evidence --supersede-reason 原因 '
    +'--accept-superseded-code-drift 新建（改动记入替代记录，作为已有代码，不进新运行的审查改动）。');
}

export function archiveReviewedEvidence(reviewsDir,raw){
  const record=readEvidenceSupersession(raw);
  const archive=path.join(reviewsDir,'.superseded');
  for(const file of record.files){
    const source=path.join(reviewsDir,file.name),target=path.join(archive,`${file.name}.${file.sha256.slice(0,16)}`);
    let archived=false;
    if(fs.existsSync(target)){
      const stat=fs.lstatSync(target);
      need(stat.isFile()&&!stat.isSymbolicLink()&&hash(fs.readFileSync(target))===file.sha256,'supersede_archive_conflict');
      archived=true;
    }
    if(fs.existsSync(source)){
      const stat=fs.lstatSync(source);
      need(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink<=2,'supersede_file_changed');
      if(hash(fs.readFileSync(source))===file.sha256)supersedeWorkflowFile(reviewsDir,file.name);
      else need(archived,'supersede_file_changed'); // New run has already published its own bytes.
    }
    need(fs.existsSync(target)&&hash(fs.readFileSync(target))===file.sha256,'supersede_archive_missing');
  }
  return record;
}

// Diagnostic only: how the superseded runs ended, counted by cause (review limit,
// blocked checks, QA BLOCKED) instead of read from the free-text reason.
// Read-only snapshots; an unreadable run counts as such. At most 16 causes.
function predecessorCauses(specsDir,identity,taskId,runIds){
  const causes={};
  for(const runId of runIds){
    let cause='unreadable';
    try{
      const snapshot=readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId:identity.repositoryId,runId}});
      const first=snapshot.records[0]?.payload,{state}=readRunnerHistory(snapshot.records,first.config,first.version);
      cause=state.state==='fixture_completed'?`qa/${qaTerminal(specsDir,runId,taskId)}`:[state.state,state.code].filter(Boolean).join('/');
    }catch{}
    cause=String(cause).replace(/[^A-Za-z0-9_./-]/g,'_').slice(0,64);
    if(Object.hasOwn(causes,cause)||Object.keys(causes).length<16)causes[cause]=(causes[cause]??0)+1;
    else causes.other=(causes.other??0)+1;
  }
  return causes;
}
export function recordEvidenceSupersession({specsDir,codeProject,identity,record,logHome}){
  const data={node:'N3',feature:record.feature,task:record.taskId,
    previous_run_count:record.previousRunIds.length,file_count:record.files.length,
    record_digest:digest(record),reason:record.reason};
  const args=[writer,'--workflow','cm-ai','--event','supersede','--runtime','codex',
    '--project-root',codeProject,'--specs-dir',specsDir,'--run-id',identity.runId,
    '--at',record.authorizedAt,'--detail','显式归档旧任务证据','--data-json',JSON.stringify(data)];
  // Same interpreter choice as the diagnostic row below (only-`python` platforms).
  const result=spawnPythonLogWriter(args,{timeout:10000,maxBuffer:1024*1024,
    ...(logHome?{env:{...process.env,CM_WORKFLOW_LOG_HOME:logHome}}:{})});
  need(!result.error&&result.status===0,'supersede_log_failed');
  // Separate, best-effort diagnostic row: the restart event above keeps its exact
  // historical content (and event id), and a failure here never fails the restart.
  try{
    spawnPythonLogWriter([writer,'--workflow','cm-ai','--event','supersede_cause','--runtime','codex',
      '--project-root',codeProject,'--specs-dir',specsDir,'--run-id',identity.runId,'--at',record.authorizedAt,
      '--detail','重开前旧运行的结束原因','--data-json',JSON.stringify({diagnostic:true,feature:record.feature,task:record.taskId,
        record_digest:data.record_digest,causes:predecessorCauses(specsDir,identity,record.taskId,record.previousRunIds)})],
    {timeout:10000,maxBuffer:1024*1024,...(logHome?{env:{...process.env,CM_WORKFLOW_LOG_HOME:logHome}}:{})});
  }catch{/* diagnostics never change the restart */}
}
