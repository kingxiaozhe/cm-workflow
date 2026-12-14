import {inspectFixExecutionHistory} from '../cm-fix/execution.mjs';
// Reuse the existing SQLite ownership protocol; never unlock an unknown call.
import fs from 'node:fs';
import path from 'node:path';
import {openExecutionStore} from './execution-store.mjs';
import {readExecutionSnapshot} from './execution-snapshot.mjs';
import {fixReviewLedger} from '../cm-fix/review-reconciliation.mjs';
import {inspectProviderReview,inspectProviderCauseReview} from './provider-review-observation.mjs';
import {validateReviewDispatchGrant} from './durable-runner-state.mjs';
import {readRunnerHistory} from './durable-runner-state.mjs';
import {oldWriterOpen} from './reviewed-evidence-supersede.mjs';
import {digest,need,shape,id} from './effect-contract.mjs';
import {readModelJsonRecord,writeModelJson} from './model-configuration-file.mjs';
function fixCallsResolved(records,configuration){
  const ledger=fixReviewLedger(records,configuration);
  const hosts=[configuration.hostContextId,...records.filter(r=>/^fix-host-joined-/.test(r.id)).map(r=>r.payload.hostContextId)];
  for(const registration of records.filter(r=>/^fix-.*-registered$/.test(r.id))){
    const prefix=registration.id.slice(0,-'-registered'.length),request=registration.payload.request;
    const started=records.find(r=>r.id===prefix+'-started'),result=records.find(r=>r.id===prefix+'-result');
    // Settled on the record: abandoned, or (first final review) recovered. The fix owner's
    // replay, which ran before this, admits either in a strict run only for a reviewer
    // process proven gone with no final message and no receipt.
    // A run without external models or the execution policy admits these records on a
    // person's word alone, so there they settle nothing here (as before).
    const settled=Boolean(configuration.externalModels||configuration.executionPolicy)
      &&records.some(r=>/^fix-(?:cause(?:-rediagnosis)?|revision-final)-abandoned(?:-2)?$/.test(r.id)&&r.payload.invocationId===request.invocationId
        ||/^fix-final-recovery-(?:[1-9]\d*-)?authorized$/.test(r.id)&&r.payload.invocationId===request.invocationId);
    if(!result||!started&&!settled)return false;
    const cause=prefix.includes('cause'),reviewer=configuration.causeReview;
    validateReviewDispatchGrant(registration.payload.grant,{request,reviewerId:cause?reviewer.reviewerId:'fix-final-reviewer',adapterId:cause?reviewer.adapterId:`${reviewer.provider}-review-adapter`,packageDigest:request.payload.reviewPackage.packageDigest,hostContextIds:hosts,authorizationAt:registration.payload.authorizationAt,registeredAt:registration.payload.registeredAt});
    need(result.payload.dispatchAt>=registration.payload.registeredAt&&result.payload.dispatchAt<registration.payload.grant.expiresAt,'external_prior_run_unverifiable');
    if(settled)continue;
    const proof=ledger.receipts.get(request.invocationId);
    if(proof&&ledger.applied.has(request.invocationId))continue;
    const excluded=[...reviewer.excludedThreadIds,...hosts.slice(1),request.contextId,...records.filter(r=>r.seq<registration.seq&&/-started$/.test(r.id)&&r.payload.providerThreadId).map(r=>r.payload.providerThreadId)];
    const checked=(cause?inspectProviderCauseReview:inspectProviderReview)(JSON.stringify(result.payload.observation),JSON.stringify({request,developerThreadId:hosts[0],excludedThreadIds:[...new Set(excluded)]}));
    if(checked.observationStatus!=='completed'||checked.providerThreadId!==started.payload.providerThreadId)return false;
  }
  return true;
}
const codeBinding=codeProject=>path.join(codeProject,'.cm-external-models-v1.json');
// The two refusals below are shared with callers that must tell, read-only, whether
// a new run on the same code root would pass this guard (cm-ai-batch-run.mjs hints).
// A strict (external-model or execution-policy) prior run: unknown external work
// belongs to the code root, even across tasks/features.
export function strictPriorAttemptResolved(config,history,records){
  return !(config.externalModels||config.executionPolicy)||!history.pending&&history.state.state!=='unknown'
    &&history.state.reviewInvocation?.result?.reconciliationRequired!==true
    &&!history.state.calls.some(call=>call.requestedModel!=='current-session'
      &&!['succeeded','not_dispatched'].includes(call.terminal)
      // Settled on the record: reconciled from its receipt, or abandoned. Replay admits
      // an abandonment in a strict run only for a reviewer process proven gone with no
      // final message, so it never stands for a call that may still be running.
      &&!records.some(row=>row.payload.type==='review-invocation-reconciled'&&row.payload.invocationId===call.invocationId)
      &&!(call.terminal==='abandoned'&&records.some(row=>row.payload.type==='review-invocation-abandoned'&&row.payload.invocationId===call.invocationId)));
}
// external_prior_attempt_unresolved names the run that blocks and how to settle it.
// Only identifiers and states the journal already holds; no paths, no provider text.
const safeWord=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(value)?value:null;
function unresolvedPriorAttempt(runId,{taskId=null,state=null,code=null,fix=false,sameTask=false}={}){
  const name=safeWord(runId)??'（运行名无法显示）',task=safeWord(taskId),where=safeWord(state)?`${state}${safeWord(code)?`/${code}`:''}`:null;
  const reason=`同一代码根上的${fix?' cm-fix ':''}运行 ${name}${task?`（任务 ${task}）`:''}${where?`停在 ${where}`:''}，`
    +(sameTask?'它是同一任务的上一次运行、还没有了结；':'它有还没有了结的外部模型调用或未知结果；')
    +'外部运行守卫因此不允许在这个代码根上新建运行（防止换一个运行绕过它）。'
    +`解法：用运行 ${name} 的原配置以 --mode resume 只读 status，按它给出的 pendingAction 处理`
    // cm-fix names its own operations for a reviewer process proven gone.
    +(fix?'（reconcile_review 对账；status 给出 reviewAbandonable 时 abandon_review、给出 finalReviewRecoverable 时 recover_final_review，处理已证明退出的审查后重新审查；其余按原运行的恢复说明）；'
      :'（reconcile_review 对账；abandon_review 放弃已证明退出的审查后 advance 重派；其余按原运行的恢复说明）；')
    +'status 没有可用操作时，把它的 reason 和要附的信息交维护者。不要删除或改写那个运行的存档。';
  return Object.assign(new Error('external_prior_attempt_unresolved'),{code:'external_prior_attempt_unresolved',reason,blockingRunId:safeWord(runId)});
}
// A prior run of the same task on the same code root.
export function sameTaskPriorAttemptResolved(history){
  return !history.pending&&!['unknown','ready','awaiting_review','pending_review','changes_requested','approved'].includes(history.state.state)
    &&history.state.reviewInvocation?.result?.reconciliationRequired!==true;
}
export const externalRunGuardExists=(specsDir,codeProject)=>fs.existsSync(path.join(specsDir,'.cm-external-models-v1'))||fs.existsSync(codeBinding(codeProject));
// A specs root may hold runs recorded under an older repositoryId (for example a
// renamed package). Reading them only under the current one threw identity_mismatch
// and blocked every strict run on any code root. Read such a run under the identity
// it recorded, then inspect it like any other: skipping it could hide an attempt.
// 只凭第一条记录（从不压缩，原样即逻辑内容）就能确定「代码根不是本代码根」的旧运行，
// 不整份解码、也不对它的旧路径取真实路径：串行锁只管同一代码根，下面完整读取后对别的
// 代码根同样是直接跳过。不这样做，同一 specs 下任何一份读不了的别家存档（2026-12-14 实例：
// cm-fix 运行里超过 1 MiB 的压缩记录）或已删掉的旧工作区路径（realpath 抛 ENOENT，只报
// host_launch_failed）都会让所有新运行建不起来。拿不准一律返回真，交给完整读取照旧报错。
function mayShareCodeRoot(file,codeProject){
  try{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)return true;
    const init=JSON.parse(fs.readFileSync(file,'utf8'))?.records?.[0]?.payload;
    if(init?.workflow==='cm-fix-stages-v1'){
      const cwd=init.configuration?.reproduction?.cwd;
      if(typeof cwd!=='string'||!path.isAbsolute(cwd))return true;
      // 不存在的目录不可能是本代码根（本代码根已核实存在且是真实路径）
      return fs.existsSync(cwd)&&fs.realpathSync(cwd)===codeProject;
    }
    const root=init?.config?.root;
    return typeof root!=='string'||root===codeProject;
  }catch{return true;}
}
function readPriorSnapshot(specsDir,repositoryId,execution,runId){
  try{return readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId,runId}});}
  catch(error){
    if(error.code!=='identity_mismatch')throw error;
    return readExecutionSnapshot({specsRoot:specsDir,identity:{
      repositoryId:recordedRepositoryId(path.join(execution,runId,'state.json'),repositoryId,runId),runId}});
  }
}
// The repositoryId a store recorded. The caller's full read still verifies the
// store's digest chain under it, so a forged file cannot vouch for another run.
function recordedRepositoryId(file,repositoryId,runId){
  let recorded;
  try{recorded=JSON.parse(fs.readFileSync(file,'utf8')).identity;}
  catch{need(false,'external_prior_run_unverifiable');}
  need(recorded&&typeof recorded.repositoryId==='string'&&recorded.repositoryId!==repositoryId
    &&recorded.runId===runId,'external_prior_run_unverifiable');
  return recorded.repositoryId;
}
export function acquireExternalRunGuard(definition,{strictOnly=false}={}){
  const {specsDir,codeProject,identity,feature}=definition;
  for(const folder of [specsDir,codeProject])need(path.isAbsolute(folder)&&fs.realpathSync(folder)===folder,'external_run_guard_path');
  // A code checkout belongs to one specs root; changing specs cannot hide an attempt.
  const binding={version:1,kind:'cm-external-code-binding',specsDir},file=codeBinding(codeProject);
  if(!fs.existsSync(file))try{writeModelJson(file,binding,{expectedSha256:null,replace:false});}
    catch(error){if(!['model_configuration_exists','model_configuration_changed'].includes(error.code))throw error;}
  const bound=readModelJsonRecord(file).value;
  if(digest(bound)!==digest(binding)){
    // Rebinding is deliberately not automatic: old evidence, path aliases and live writers
    // cannot all be proven settled here. Say where the code root belongs and the safe way out.
    // Name only the bound folder (not the full local path), and only for a well-formed record.
    const valid=bound?.version===1&&bound?.kind==='cm-external-code-binding'&&typeof bound?.specsDir==='string'&&path.isAbsolute(bound.specsDir);
    process.stderr.write(`[cm-ai] ${valid?`代码根已绑定规格目录 ${JSON.stringify(path.basename(bound.specsDir))}`:'代码根的绑定记录无法识别'}（外部模型/效率策略运行的归属保护，防止换规格掩盖旧运行的未结调用）。换用新规格时，请用 git worktree add 另开一个代码工作树来跑新规格；旧运行仍在原工作树恢复；不要删除或改写 .cm-external-models-v1.json。\n`);
    need(false,'external_code_specs_conflict');
  }
  const root=path.join(specsDir,'.cm-external-models-v1');
  try{fs.mkdirSync(root,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  const stat=fs.lstatSync(root);
  need(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0,'external_run_guard_path');
  const leaseId='external-provider-'+digest(codeProject).slice(0,32);
  const leaseDir=path.join(root,'.reviews/.execution',leaseId);
  const fingerprint=digest('cm-external-models-serial-lease-v1');
  const leaseOptions=repositoryId=>({specsRoot:root,identity:{repositoryId,runId:leaseId},
    fingerprints:{workflow:fingerprint,config:fingerprint,inputs:fingerprint},create:!fs.existsSync(leaseDir)});
  // The lease is one serial lock per code root; the repositoryId it was first opened
  // under is incidental. After a repository rename, reopen it under the recorded one.
  let lease;
  try{lease=openExecutionStore(leaseOptions(identity.repositoryId));}
  catch(error){
    if(error.code!=='identity_mismatch')throw error;
    lease=openExecutionStore(leaseOptions(recordedRepositoryId(path.join(leaseDir,'state.json'),identity.repositoryId,leaseId)));
  }
  try{
    const execution=path.join(specsDir,'.reviews/.execution');
    if(fs.existsSync(execution))for(const entry of fs.readdirSync(execution,{withFileTypes:true})){
      if(entry.name===identity.runId)continue;
      if(entry.name==='batch.lock'){
        const file=path.join(execution,entry.name),stat=fs.lstatSync(file);
        need(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&(stat.mode&0o077)===0&&stat.size<=4096,'external_prior_run_unverifiable');
        const lock=JSON.parse(fs.readFileSync(file,'utf8'));shape(lock,['batchId','pid','at']);id(lock.batchId);
        need(Number.isSafeInteger(lock.pid)&&lock.pid>0&&typeof lock.at==='string','external_prior_run_unverifiable');
        continue;
      }
      need(entry.isDirectory()&&!entry.isSymbolicLink(),'external_prior_run_unverifiable');
      if(!mayShareCodeRoot(path.join(execution,entry.name,'state.json'),codeProject))continue;
      const snapshot=readPriorSnapshot(specsDir,identity.repositoryId,execution,entry.name);
      const init=snapshot.records[0]?.payload,config=init?.config;
      if(init?.workflow==='cm-fix-stages-v1'){
        const fix=init.configuration;need(fix?.reproduction?.cwd,'external_prior_run_unverifiable');
        if(fs.realpathSync(fix.reproduction.cwd)!==codeProject)continue;
        if(strictOnly&&!(fix.externalModels||fix.executionPolicy))continue;
        need(!oldWriterOpen(execution,entry.name),'external_prior_writer_active');
        inspectFixExecutionHistory({specsRoot:specsDir,identity:snapshot.identity});
        // A completed parent may reopen read-only between its original serial child steps.
        if(fix.qaSource&&digest(fix.qaSource.identity)===digest(identity))continue;
        if(!fixCallsResolved(snapshot.records,fix))throw unresolvedPriorAttempt(entry.name,{fix:true});
        continue;
      }
      // An unfinished initializer has no task identity and cannot safely be ignored.
      need(config,'external_prior_run_unverifiable');
      if(strictOnly&&!(config.externalModels||config.executionPolicy))continue;
      if(config.root!==codeProject)continue;
      const history=readRunnerHistory(snapshot.records,config,init.version);
      // Unknown external work belongs to the code root, even across tasks/features.
      const prior={taskId:config.identity?.taskId,state:history.state.state,code:history.state.code};
      if(!strictPriorAttemptResolved(config,history,snapshot.records))throw unresolvedPriorAttempt(entry.name,prior);
      need(!oldWriterOpen(execution,entry.name),'external_prior_writer_active');
      if(config.identity.taskId!==identity.taskId
        ||config.completion?.owner?.tasksPath!==path.join(specsDir,feature,'tasks.md'))continue;
      if(!sameTaskPriorAttemptResolved(history))throw unresolvedPriorAttempt(entry.name,{...prior,sameTask:true});
      need(!oldWriterOpen(execution,entry.name),'external_prior_writer_active');
    }
    return lease;
  }catch(error){lease.close();throw error;}
}
