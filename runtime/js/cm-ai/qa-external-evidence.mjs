// Strict owner check of a skip by policy qa:"external" (qa-external-policy.mjs), for
// the places that gate run_done. A log row's reason alone proves nothing. The row must
// be the one effective N6 decision of its round, belong to the expected repository and
// to a run whose frozen control policy is external, match that run's feature, completed
// task round and reviewed package, and no later run may have superseded that run. A
// feature-completion claim also needs the host's own evidence: the tasks.md bytes that
// run's completion wrote (task-commit-intent plan) leave no task of the feature pending.
// Read-only; any doubt is a refusal, named in one short phrase.
import fs from 'node:fs';
import path from 'node:path';
import {readExecutionSnapshot} from './execution-snapshot.mjs';
import {readRunnerHistory} from './durable-runner-state.mjs';
import {readEvidenceSupersession} from './reviewed-evidence-supersession-record.mjs';
import {findCmAiQaDecision} from './cm-ai-qa-log.mjs';
import {parseFeatureTaskText} from './cm-ai-admission.mjs';
import {approvedTaskGrammar} from '../spec-task-line.mjs';
import {verifyApprovedManifest} from '../../../scripts/cm-spec-manifest.mjs';
import {digest} from './effect-contract.mjs';
import {isExternalQaSkip,externalQaClosesFeature} from './qa-external-policy.mjs';

// The feature directory a run was created for, from every place its first record names
// it; they must agree, and at least one must exist. (completion.owner.feature holds the
// short name without the number prefix, so it is not one of them.)
function runFeature(init){
  const named=[init.config?.taskLearning?.feature,init.baseline?.specification?.feature]
    .filter(value=>value!==undefined);
  return named.length>0&&named.every(value=>value===named[0])?named[0]:null;
}
// The later run of the repository that superseded runId, or the store that cannot be
// read (then a supersession cannot be ruled out); null when neither.
function supersededBy(specsRoot,repositoryId,runId){
  const execution=path.join(specsRoot,'.reviews','.execution');
  for(const entry of fs.readdirSync(execution,{withFileTypes:true})){
    if(!entry.isDirectory()||entry.name===runId)continue;
    try{fs.lstatSync(path.join(execution,entry.name,'state.json'));}
    catch(error){if(error?.code==='ENOENT')continue;return `存档 ${entry.name} 无法读取，不能排除它替代了原运行`;}
    let snapshot;
    try{snapshot=readExecutionSnapshot({specsRoot,identity:{repositoryId,runId:entry.name}});}
    catch(error){
      // identity_mismatch also covers a store of this repository whose run id does not
      // match its directory: only a store that names another repository is skipped.
      if(error?.code==='identity_mismatch'&&otherRepository(path.join(execution,entry.name,'state.json'),repositoryId))continue;
      return `存档 ${entry.name} 无法读取，不能排除它替代了原运行`;
    }
    const record=snapshot.records.find(row=>row.payload?.type==='evidence-superseded')?.payload?.record;
    try{if(record&&readEvidenceSupersession(record).previousRunIds.includes(runId))return `原运行已被运行 ${entry.name} 替代`;}
    catch{return `存档 ${entry.name} 的替代记录无法读取`;}
  }
  return null;
}
function otherRepository(file,repositoryId){
  try{const value=JSON.parse(fs.readFileSync(file,'utf8'))?.identity?.repositoryId;
    return typeof value==='string'&&value!==repositoryId;}catch{return false;}
}
// The current approval of the feature is one the run itself accepts: its baseline or
// its last explicit rebind (the same two the runner accepts, specification-material.mjs
// accepted). A later re-approval that added tasks is not closed by a skip decided under
// the old task list.
export function currentSpecification(records,specsRoot,feature){
  const accepted=[records[0]?.payload?.baseline?.specification?.sources,
    records.findLast(row=>row.payload?.type==='specification-rebound')?.payload?.record?.sources].filter(Array.isArray);
  if(!accepted.length)return false;
  const current=digest(verifyApprovedManifest(specsRoot,path.join(specsRoot,'.cm-specs-status'))
    .filter(item=>item.path.startsWith(feature+'/')));
  return accepted.some(sources=>digest(sources)===current);
}
// Pending active tasks of the feature in the tasks.md bytes the run's last completion wrote.
function pendingAfterCompletion(records,specsRoot,taskId){
  const intent=records.filter(row=>row.payload?.type==='task-commit-intent').at(-1)?.payload?.commit;
  if(intent?.plan?.taskId!==taskId||typeof intent.plan.afterBase64!=='string')return null;
  const parsed=parseFeatureTaskText(Buffer.from(intent.plan.afterBase64,'base64').toString('utf8'),
    {allowDependencyPunctuation:true,grammar:approvedTaskGrammar(specsRoot)});
  return parsed.error?null:parsed.tasks.filter(task=>!task.completed&&!task.dropped).length;
}

// row: the N6 qa log row; repositoryId: the repository the gating run belongs to.
// Returns true, or the reason it is not verified.
export function explainExternalQaSkip({specsDir,row,repositoryId=null}){
  try{
    if(!isExternalQaSkip(row))return '不是按策略 qa:"external" 的跳过';
    if(repositoryId!==null&&row.repository_id!==repositoryId)return '记录属于另一个仓库的运行';
    const specsRoot=fs.realpathSync(specsDir);
    const identity={repositoryId:row.repository_id,runId:row.run_id,taskId:row.task,attempt:row.attempt};
    let effective;
    try{effective=findCmAiQaDecision({specsDir:specsRoot,feature:row.feature,identity,packageDigest:row.package_digest});}
    catch{return '该任务轮次的 QA 决定读不出或不止一条';}
    if(effective?.decisionId!==row.decision_id||effective.status!==row.status||effective.reason!==row.reason)
      return '记录不是该任务轮次唯一有效的 QA 决定';
    let snapshot;
    try{snapshot=readExecutionSnapshot({specsRoot,identity:{repositoryId:row.repository_id,runId:row.run_id}});}
    catch{return `原运行 ${row.run_id} 的存档读不出`;}
    const init=snapshot.records[0]?.payload;
    if(init?.type!=='init'||init.config?.controlPolicy?.qa!=='external')return `原运行 ${row.run_id} 的存档策略不是 qa:"external"`;
    if(runFeature(init)!==row.feature)return '记录的功能与原运行不一致';
    const {pending,state}=readRunnerHistory(snapshot.records,init.config,init.version),owner=state.receipt?.identity;
    if(!(pending===null&&state.state==='fixture_completed'&&state.attempt===row.attempt
      &&state.reviewPackage?.packageDigest===row.package_digest
      &&owner?.repositoryId===row.repository_id&&owner.runId===row.run_id&&owner.taskId===row.task&&owner.attempt===row.attempt))
      return '原运行没有完成该任务轮次，或审查包不符';
    if(externalQaClosesFeature(row)){
      let current=false;try{current=currentSpecification(snapshot.records,specsRoot,row.feature);}catch{current=false;}
      if(!current)return '原运行绑定的规格已不是当前批准的版本';
      if(pendingAfterCompletion(snapshot.records,specsRoot,row.task)!==0)return '原运行勾选该任务后功能仍有未完成任务，不是功能收尾';
    }
    return supersededBy(specsRoot,row.repository_id,row.run_id)??true;
  }catch{return '核实时出错';}
}
export const verifyExternalQaSkip=input=>explainExternalQaSkip(input)===true;
// The verifier a run of repositoryId passes to the project QA gate: rows of another
// repository sharing the specs root never exempt it.
export const policySkipVerifierFor=repositoryId=>input=>explainExternalQaSkip({...input,repositoryId});
