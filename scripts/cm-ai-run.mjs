#!/usr/bin/env node
// Fixed, no-provider control entry. Executing adapters are a subsequent slice.
import fs from 'node:fs';
import {reviewResultSchemaPath} from '../runtime/js/cm-ai/review-accounting-schema.mjs';
import {SYMLINK_BASELINE_VERSION} from '../runtime/js/cm-ai/symlink-material.mjs';
import {assertDeclaredScope} from '../runtime/js/task-scope.mjs';
import {spawn as spawnChild} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {serveCmAiHost} from '../runtime/js/cm-ai/host-session.mjs';
import {digest as sha} from '../runtime/js/cm-ai/contracts.mjs';
import {resolveCodeProjects,codeProjectPaths,assertCodeProjectSelections} from '../runtime/js/cm-ai/code-projects.mjs';
import {preQaConfigurations,preQaUpgradeConfigurations,readQaAttachment} from '../runtime/js/cm-ai/qa-attachment.mjs';
import {isImplicitQaDecision} from '../runtime/js/cm-ai/implicit-qa-decision.mjs';
import {recordCmAiQaAttachment} from '../runtime/js/cm-ai/cm-ai-qa-log.mjs';
import {writeCmAiQaStatus} from '../runtime/js/cm-ai/cm-ai-run-finalizer.mjs';
import {isSupportedExecutionPlatform,unsupportedExecutionPlatformReason} from '../runtime/js/cm-ai/execution-platform.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {assertControlEntry,withControlPolicyHost,controlTarget,assertExpectedControl,readControlTarget,readControlPolicy,controlPolicyFromSnapshot,launchPolicyFor} from '../runtime/js/cm-ai/control-policy.mjs';
import {readRunnerHistory,projectedRunnerStatus} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {hasLegacyQaPlanFingerprint,previousQaMaterial,qaConfigurationSlice,qaExecutorMaterial,qaInvariantDigest,qaRevisionChain,verifyQaRevisionMaterial} from '../runtime/js/cm-ai/qa-config-revision.mjs';
import {hasCmAiQaRun,inspectCmAiQaRevisionTarget,recordCmAiQaConfigurationRevision} from '../runtime/js/cm-ai/cm-ai-qa-log.mjs';
import {prepareReviewedEvidenceSupersession,archiveReviewedEvidence,recordEvidenceSupersession,assertNoUnrecordedPriorCode,runNeverRan} from '../runtime/js/cm-ai/reviewed-evidence-supersede.mjs';
import {explainFingerprintMismatch} from '../runtime/js/cm-ai/launch-mismatch.mjs';
import {recordReviewAbandonment} from '../runtime/js/cm-ai/review-abandon-log.mjs';
import {recordEffectAbandonment} from '../runtime/js/cm-ai/effect-abandon-log.mjs';
import {reviewConsumedHandoff,reviewedHandoffConflict} from '../runtime/js/cm-ai/host-handoff.mjs';
import {RUN_ID_RULE,validRunId} from './cm-log-event.mjs';
import {JOURNAL_PAYLOAD_LIMIT,boundedReason,shape,hex} from '../runtime/js/cm-ai/effect-contract.mjs';
import {protectedScopePaths,prefixedCodexDeveloperPrompt,buildReducedDeveloperPrompt} from '../runtime/js/cm-ai/developer-adapter.mjs';
import {closeoutPolicyCandidates} from '../runtime/js/cm-ai/knowledge-closeout.mjs';
import {EXECUTOR_REASON_CODES,assertResumable} from '../runtime/js/executor-version.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';

const usage='cm-ai-run.mjs inspect-history --config RUN_DEFINITION.json (validated read-only history; no owner lock or provider dispatch)\ncm-ai-run.mjs serve --config RUN_DEFINITION.json --mode create|resume (no provider dispatch)\nNew runs bind approved specification material from specsDir; requirements may be [] or supplemental code-project files. Manifest drift blocks as spec_drift; legacy journals retain their original format.';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const unsupportedRunnerPlatform=()=>{throw Object.assign(new Error('unsupported_runner_platform'),{code:'unsupported_runner_platform',reason:unsupportedExecutionPlatformReason()});};
// In-process provenance only; a config flag cannot certify protected callbacks.
const protectedExecutions=new WeakMap();

// Launch recovery binds the durable runner projection, while controlTarget on
// ordinary status may additionally project current QA/specification evidence.
export function controlLaunchTarget(snapshot){
  const initial=snapshot.records[0]?.payload;
  if(initial?.type!=='init')fail('snapshot_changed');
  const history=readRunnerHistory(snapshot.records,initial.config,initial.version);
  const status=projectedRunnerStatus(history,initial.config);
  return controlTarget({...status,identity:{...initial.config.identity,attempt:status.attempt},
    packageDigest:status.reviewPackage?.packageDigest??null},snapshot);
}

// Fixed adapter assembly for a trusted host. The authority callbacks are never
// sourced from run.json or the JSONL channel. Construction performs no dispatch.
export async function createCodexExecution(configuration,authority){
  const {json,shape,need,id,text,validCallTimeout,freeze}=await import('../runtime/js/cm-ai/effect-contract.mjs');
  const config=json(configuration);
  shape(config,['codeProject','developerModel','reviewerModel','hostContextId','developerContextId',
    'checkCommands','timeoutMs','reviewerPreflight',...['specsRoot','disabledSkills','workflow','bootstrap'].filter(key=>Object.hasOwn(config,key))]);
  text(config.codeProject);text(config.developerModel);text(config.reviewerModel);
  id(config.hostContextId);id(config.developerContextId);need(config.hostContextId!==config.developerContextId);
  need(/^[A-Za-z0-9._-]+$/.test(config.developerModel));
  need(!['codex-independent-review-1','codex-independent-review-2'].some(value=>
    value===config.hostContextId||value===config.developerContextId),'not_independent');
  validCallTimeout(config.timeoutMs);
  shape(authority,['authorizeDevelopment',
    ...['developmentAttempt','workflow','bootstrap'].filter(key=>Object.hasOwn(authority,key))]);
  need(typeof authority.authorizeDevelopment==='function');
  if(Object.hasOwn(authority,'developmentAttempt'))need([1,2].includes(authority.developmentAttempt),'invalid_development_attempt');
  const disabledSkills=config.disabledSkills??[];
  need(Array.isArray(disabledSkills)&&disabledSkills.length<=4096
    &&disabledSkills.every(p=>typeof p==='string'&&path.isAbsolute(p)&&!/[\n\r\0]/.test(p)),'invalid_review_config');
  const {codexWorker,preflightMatches}=await import('../runtime/js/cm-ai/worker-codex.mjs');
  const {codexDeveloperWorker}=await import('../runtime/js/cm-ai/worker-codex-developer.mjs');
  const {createCodexDeveloperRun,readCodexDeveloperRequest}=await import('../runtime/js/cm-ai/codex-developer-adapter.mjs');
  const {createCodexReviewRun}=await import('../runtime/js/cm-ai/codex-review-adapter.mjs');
  const {createHostCheck}=await import('../runtime/js/cm-ai/host-check.mjs');
  const specsRoot=config.specsRoot??null;
  if(Object.hasOwn(config,'specsRoot')){
    need(typeof specsRoot==='string','unsupported_path');
    const {specsPermissionArgs}=await import('../runtime/js/cm-ai/codex-config.mjs');
    specsPermissionArgs({cwd:config.codeProject,specsRoot});
  }
  let bootstrap=null;
  need(Object.hasOwn(config,'bootstrap')===Object.hasOwn(authority,'bootstrap'),'bootstrap_configuration_required');
  if(config.bootstrap){
    shape(config.bootstrap,['definition','selection']);shape(authority.bootstrap,['bridge','allowWrite']);
    need(specsRoot!==null&&config.bootstrap.definition.codeProject===config.codeProject
      &&config.bootstrap.definition.specsDir===specsRoot,'execution_specs_mismatch');
    const {createHostBootstrap}=await import('../runtime/js/cm-ai/host-bootstrap.mjs');
    bootstrap=createHostBootstrap({definition:config.bootstrap.definition,workflowRoot:path.resolve(fileURLToPath(new URL('..',import.meta.url))),
      selection:config.bootstrap.selection,...authority.bootstrap});
  }
  let workflowCapabilities={},documentationPaths=[],workflowDefinition=null;
  need(Object.hasOwn(config,'workflow')===Object.hasOwn(authority,'workflow'),'workflow_configuration_required');
  if(Object.hasOwn(config,'workflow')){
    need(specsRoot!==null,'protected_configuration_required');
    shape(config.workflow,['definition','configuration']);shape(authority.workflow,['bridge','allowQa']);
    need(typeof authority.workflow.bridge?.call==='function'&&typeof authority.workflow.allowQa==='boolean');
    workflowDefinition=validateRunDefinition(config.workflow.definition);
    need(workflowDefinition.codeProject===config.codeProject&&workflowDefinition.specsDir===specsRoot,'execution_specs_mismatch');
    const {validateHostWorkflowConfiguration,createHostWorkflowCapabilities}=await import('../runtime/js/cm-ai/host-workflow-capabilities.mjs');
    const {validateDocumentationPaths}=await import('../runtime/js/cm-ai/host-documentation.mjs');
    const workflow=validateHostWorkflowConfiguration(config.workflow.configuration);
    documentationPaths=validateDocumentationPaths(workflow.documentationPaths,workflowDefinition.scope);
    workflowCapabilities=createHostWorkflowCapabilities({definition:workflowDefinition,configuration:workflow,
      bridge:authority.workflow.bridge,allowQa:authority.workflow.allowQa,protectedExecution:true,bootstrap});
  }
  const reviewOptions={cwd:config.codeProject,model:config.reviewerModel,promptTransport:'stdin',
    schemaPath:fileURLToPath(new URL('../runtime/js/cm-ai/review-result.schema.json',import.meta.url)),
    preflight:config.reviewerPreflight,timeoutMs:config.timeoutMs,disabledSkills};
  need(preflightMatches(config.reviewerPreflight,reviewOptions),'tool_preflight_missing');
  const check=createHostCheck({cwd:config.codeProject,commands:config.checkCommands,timeoutMs:config.timeoutMs,specsRoot});
  const used=new Set();
  const execution={
    configuration:config,timeoutMs:config.timeoutMs,excludedContexts:[config.hostContextId],check,
    ...(bootstrap?{bootstrap}:{}),
    ...workflowCapabilities,
    ...(Object.hasOwn(authority,'developmentAttempt')?{developmentAttempt:authority.developmentAttempt}:{}),
    developer:{provider:'codex',requestedModel:config.developerModel,contextId:config.developerContextId,
      run:async(request,control)=>{
        const bound=readCodexDeveloperRequest(request);
        const decision=json(await authority.authorizeDevelopment(bound));
        shape(decision,['status']);need(decision.status==='approved','invalid_development_attempt');
        need(!control.signal.aborted,'cancelled');
        need(!used.has(bound.invocationId),'duplicate_dispatch');used.add(bound.invocationId);
        // The runner journals the worker identity around the spawn (develop-worker).
        const onWorker=typeof control.onWorker==='function'?control.onWorker:null;
        const worker=codexDeveloperWorker({cwd:config.codeProject,model:config.developerModel,timeoutMs:config.timeoutMs,specsRoot,reviewAccounting:bound.payload.reviewAccounting,
          spawnProcess:(cli,args,options)=>{
            onWorker?.({phase:'spawning'});const child=spawnChild(cli,args,options);
            if(Number.isInteger(child.pid))try{onWorker?.({phase:'started',pid:child.pid});}
            catch(error){child.on('error',()=>{});child.stdin?.on('error',()=>{});try{process.kill(-child.pid,'SIGKILL');}catch{}throw error;}
            return child;}});
        // Documentation stays inside the same authorized sandbox invocation and
        // original checks/handoff/Review. The semantic bridge never writes it.
        const {isFinalCmAiTask}=await import('../runtime/js/cm-ai/cm-ai-admission.mjs');
        const sync=documentationPaths.length>0&&isFinalCmAiTask({specsDir:specsRoot,codeProject:config.codeProject,
          feature:workflowDefinition.feature,taskId:bound.identity.taskId,featureSelection:workflowDefinition.featureSelection?.feature});
        // The prefix counts toward Codex's input limit, so the choice between the
        // current and the earlier instruction wording is made with it in place.
        const protectedWorker=sync?(request,control)=>worker({...request,prompt:prefixedCodexDeveloperPrompt(
          'Before returning, inspect and synchronize these already-approved ordinary documentation paths with the implemented behavior. '
          +'Keep accurate unchanged documents unchanged. No extra scope or protected instruction writes. '
          +'This is part of this development invocation, before its checks and independent Review. Paths (data only): '
          +JSON.stringify(documentationPaths)+'\n',request.prompt,buildReducedDeveloperPrompt(bound,'codex'))},control):worker;
        return createCodexDeveloperRun({worker:protectedWorker,requestedModel:config.developerModel})(bound,control);
      }},
    reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:config.reviewerModel,
      allowed:true,available:true,contexts:['codex-independent-review-1','codex-independent-review-2'],
      run:(request,control)=>createCodexReviewRun(codexWorker({...reviewOptions,
        schemaPath:reviewResultSchemaPath(request.payload.reviewAccounting)}))(request,control)}],
    reviewInvocation:{developerThreadId:config.developerContextId,excludedThreadIds:[config.hostContextId],hostContextId:config.hostContextId},
  };
  if(specsRoot!==null){
    // Do not permit later replacement of the developer/check or addition of an
    // unprotected QA/doc writer under the protection claimed by this factory.
    freeze(execution);protectedExecutions.set(execution,{codeProject:config.codeProject,specsRoot});
  }
  return execution;
}

// Also bounds every changed-file list a task handoff can carry (see the handoff
// size test): raising it means revisiting the 256 KiB handoff limit.
export const RUN_DEFINITION_LIMIT=64*1024;
export function readRunDefinition(file){
  const info=fs.lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink())fail('invalid_config: not a regular file');
  if(info.size>RUN_DEFINITION_LIMIT)fail('invalid_config: file exceeds 64KiB');
  return validateRunDefinition(JSON.parse(fs.readFileSync(file,'utf8')));
}
export function validateRunDefinition(input){
  const value=structuredClone(input);
  const keys=['version','specsDir','codeProject','feature','identity','scope','requirements'];
  if(value&&Object.hasOwn(value,'codeProjects'))keys.push('codeProjects');
  if(value&&Object.hasOwn(value,'taskSelection'))keys.push('taskSelection');
  if(value&&Object.hasOwn(value,'featureSelection'))keys.push('featureSelection');
  if(!value||typeof value!=='object')fail('invalid_config: expected an object');
  const unexpected=Object.keys(value).filter(key=>!keys.includes(key));
  const missing=keys.filter(key=>!Object.hasOwn(value,key));
  if(unexpected.length||missing.length)fail('invalid_config: '+[
    ...(unexpected.length?[`unexpected keys ${unexpected.join(',')}`]:[]),
    ...(missing.length?[`missing keys ${missing.join(',')}`]:[]),
  ].join('; '));
  if(value.version!==1)fail('invalid_config: version must be 1');
  if(typeof value.feature!=='string'||!/^\d+\.[^/\\]+$/.test(value.feature))fail('invalid_feature');
  for(const key of ['specsDir','codeProject']){
    if(typeof value[key]!=='string'||!path.isAbsolute(value[key]))fail('invalid_path');
    value[key]=fs.realpathSync(value[key]);
    if(!fs.statSync(value[key]).isDirectory())fail('invalid_path');
  }
  if(!value.identity||Object.keys(value.identity).sort().join()!=='attempt,repositoryId,runId,taskId'
    ||value.identity.attempt!==1)fail('invalid_identity');
  for(const key of ['repositoryId','runId','taskId']){
    if(typeof value.identity[key]!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.identity[key]))fail('invalid_identity');
  }
  if(Object.hasOwn(value,'taskSelection')&&(!value.taskSelection||value.taskSelection.version!==1
    ||Object.keys(value.taskSelection).sort().join(',')!=='taskId,version'
    ||value.taskSelection.taskId!==value.identity.taskId))fail('invalid_task_selection');
  // Explicit batch choice: run this approved feature even while an earlier one
  // has pending tasks. Bound into the definition, so it is part of the run.
  if(Object.hasOwn(value,'featureSelection')&&(!value.featureSelection||value.featureSelection.version!==1
    ||Object.keys(value.featureSelection).sort().join(',')!=='feature,version'
    ||value.featureSelection.feature!==value.feature))fail('invalid_feature_selection');
  for(const key of ['scope','requirements']){
    if(!Array.isArray(value[key])||(!value[key].length&&!(key==='requirements'))||value[key].length>256
      ||value[key].some(p=>typeof p!=='string'||!p||p.includes('\\')||p.includes('\0')
        ||path.isAbsolute(p)||p.split('/').some(x=>!x||x==='.'||x==='..')))fail('invalid_paths');
  }
  if(Object.hasOwn(value,'codeProjects')){
    value.codeProjects=[...resolveCodeProjects(value.codeProject,value.codeProjects)];
    const prefixes=codeProjectPaths(value.codeProject,value.codeProjects);
    assertCodeProjectSelections(prefixes,[...value.scope,...value.requirements]);
    for(const root of value.codeProjects)if(root===value.specsDir||root.startsWith(value.specsDir+path.sep))fail('overlapping_roots');
  }
  return value;
}
// Read-only, shared by every create entry before it locks, logs or builds an
// execution: the single-task host, openControlRun and the batch owner.
export function assertCreatableScope(scope){
  const paths=protectedScopePaths(scope);
  if(paths.length)throw Object.assign(new Error('protected_scope'),{code:'protected_scope',paths,reason:protectedScopeReason(paths)});
}
export function protectedScopeReason(paths){
  const listed=paths.slice(0,20).join('、')+(paths.length>20?` 等 ${paths.length} 个`:'');
  return `任务 scope 含受保护路径：${listed}。开发者不能写项目规则（AGENTS.md、CLAUDE.md、.claude/、.codex/）、`
    +'tasks.md、.cm-* 或审查记录；未建运行，未写任何运行记录。从 scope 移除这些路径后重新生成运行定义再 create；'
    +'规则文件的修改走 docs/js-workflow-control.md「项目规则文件的修改通道」。';
}
// Create-time only: an existing journal keeps resuming (and can be abandoned)
// exactly as before, while a new run can no longer strand its first develop
// effect on a run ID the run log refuses.
export function assertCreatableRunId(identity){
  if(!validRunId(identity?.runId))fail(`invalid_config: identity.runId must be ${RUN_ID_RULE} (run log requirement)`);
}

// The runner's qaCadence creation choice. An older empty store finished on resume keeps
// the historical count; a batch member takes its batch's (batch-run open), empty store or not.
export function runnerQaCadence({runnerMode,mode,batchQaCadence=null}){
  if(![null,'legacy','feature-v1'].includes(batchQaCadence))fail('invalid_config: batchQaCadence');
  if(runnerMode!=='create')return {};
  return (batchQaCadence===null?mode!=='create':batchQaCadence==='legacy')?{qaCadence:false}:{};
}

// Definition is data, never an import path, command, grant or executable callback.
// legacyQa rebuilds the historical QA executor form for stores created before
// the built-in plan left the fingerprint; it is never used to create a store.
export function runConfigMaterial(definition,execution,{parallelSelection=null,bootstrapConfig=null,legacyQa=false,knowledgeCloseout=null,batchCompletion=null}={}){
  if(execution===null)return parallelSelection===null?definition:{definition,parallelSelection};
  return {definition,...(parallelSelection===null?{}:{parallelSelection}),execution:execution.configuration,
    ...(batchCompletion===null?{}:{batchCompletion}),
    ...(knowledgeCloseout===null?{}:{knowledgeCloseout}),
    ...(bootstrapConfig?{bootstrap:bootstrapConfig}:{}),
    ...(Object.hasOwn(execution,'developmentAttempt')?{developmentAuthorization:'per-attempt-v1'}:{}),
    ...(execution.qaDecisionProvider?{qaDecisionProvider:'host-v1',qaTimeoutMs:execution.qaDecisionProvider.timeoutMs}:{}),
    ...(execution.qaExecutor?{qaExecutor:qaExecutorMaterial(execution.qaExecutor,legacyQa)}:{}),
    ...(execution.applicableAgentFiles?{applicableAgentFiles:execution.applicableAgentFiles}:{}),
    ...(execution.documentationProvider?{documentationProvider:{version:1,timeoutMs:execution.documentationProvider.timeoutMs}}:{}),
    ...(execution.documentationResult?{documentationResult:execution.documentationResult}:{}),
    ...(execution.documentationSync?{documentationSync:{version:1,paths:execution.documentationSync.paths}}:{})};
}
// Inspect only the validated store envelope. Do not replay old grants or open
// a writer merely to explain an unsupported historical execution.
export function inspectRunHistory(definition){
  const snapshot=readExecutionSnapshot({specsRoot:definition.specsDir,
    identity:{repositoryId:definition.identity.repositoryId,runId:definition.identity.runId}});
  // The restart target is the same launch projection a v2 supersede compares;
  // histories this runtime cannot project report null rather than a guess.
  let supersedeTarget=null;
  try{supersedeTarget=controlLaunchTarget(snapshot);}catch{supersedeTarget=null;}
  // createdBy null: the run predates recorded executor releases (created before 0.22.0).
  return {identity:snapshot.identity,revision:snapshot.revision,fingerprints:snapshot.fingerprints,supersedeTarget,
    createdBy:snapshot.createdBy??null,neverRan:runNeverRan(snapshot.records),
    records:snapshot.records.map(record=>({seq:record.seq,id:record.id,kind:record.kind,type:record.payload.type??null,
      legacyReviewGrant:record.payload.type==='review-invocation-registered'
        &&(Object.hasOwn(record.payload,'grant')||Object.hasOwn(record.payload,'authorizationAt'))}))};
}
export function assertSupportedResumeHistory(definition){
  let snapshot;
  try{snapshot=readExecutionSnapshot({specsRoot:definition.specsDir,
    identity:{repositoryId:definition.identity.repositoryId,runId:definition.identity.runId}});}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  // Refuse a run a newer executor created before anything else is opened or written.
  if(snapshot.version===2)assertResumable(snapshot.createdBy);
  if(snapshot.records.some(record=>record.payload.type==='review-invocation-registered'
    &&(Object.hasOwn(record.payload,'grant')||Object.hasOwn(record.payload,'authorizationAt'))))
    throw Object.assign(new Error('runner_invocation'),{code:'runner_invocation',
      reason:'旧授权协议不支持恢复。原运行与审查历史已保留；重复原参数不会恢复。只读查看历史：node scripts/cm-ai-run.mjs inspect-history --config RUN_DEFINITION.json（使用原运行定义文件）。'});
  return snapshot;
}
const LEGACY_QA_FINGERPRINT_REASON='运行指纹与当前配置不符。若此运行由之前的版本创建，它的指纹还含有当时生效的 CM 配置'
  +'（项目 .cm-workflow.yml、~/.cm-workflow/runtimes.yml 与插件内置默认值）：把这些配置恢复为创建时的内容即可恢复；'
  +'现在新建的运行不再把这些可变配置写进指纹。否则请核对 run.json、--workflow-config、宿主身份及授权参数是否与创建时一致。';

export async function openControlRun(definition,mode,execution=null,options={}){
  if(!isSupportedExecutionPlatform())unsupportedRunnerPlatform();
  if(!['create','resume'].includes(mode))fail('invalid_mode');
  let guard;
  const holds=[];
  const releaseHolds=()=>{for(const held of holds.splice(0)){try{held.close();}catch{}}};
  try{
    const acquire=async()=>{
      const {acquireExternalRunGuard,externalRunGuardExists}=await import('../runtime/js/cm-ai/external-run-guard.mjs');
      const strict=Boolean(execution?.configuration?.externalModels||execution?.configuration?.executionPolicy);
      // Switching this binary to a legacy launch must not bypass an existing strict attempt.
      if(strict||externalRunGuardExists(definition.specsDir,definition.codeProject))guard=acquireExternalRunGuard(definition,{strictOnly:!strict});
    };
    // A v2 restart holds the predecessor's writer lock from the target check until
    // the new run has journaled and archived the supersession (or failed).
    const result=await openControlRunOwned(definition,mode,execution,{...options,supersedeHolds:holds},acquire);
    releaseHolds();
    const close=result.close;
    return {...result,close:()=>{try{close();}finally{guard?.close();}}};
  }catch(error){releaseHolds();guard?.close();throw error;}
}
async function openControlRunOwned(definition,mode,execution=null,{supersedeHolds=null,supersedeTarget=null,rerunUnknownQa=false,rerunBlockedQa=false,qaEnvironmentFailure=null,parallelSelection=null,qaConfigRevision=null,supersedeReason=null,acceptSupersededCodeDrift=false,allowAbandonReview=false,allowAbandonEffect=false,allowBootstrapReviewRecovery=false,allowDevelopRedo=false,holdRevision=false,diskEdits=false,specRebindReason=null,expectedControl=null,scopeRevision=null,developmentReworkReason=null,reviewContinuationReason=null,reviewedIntegration=null,batchCompletion=null,batchQaCadence=null}={},acquireGuard=async()=>{}){
  // Check before importing node:sqlite: legacy Node users get a useful error.
  if(!isSupportedExecutionPlatform())unsupportedRunnerPlatform();
  if(batchCompletion!==null&&(execution===null||parallelSelection?.group?.length<2||!parallelSelection
    ||typeof batchCompletion.verify!=='function'))fail('invalid_input');
  const batchCompletionBinding=batchCompletion?.binding??null;
  if(batchCompletion!==null&&batchCompletionBinding===null)fail('invalid_input');
  const {conversationProtection,externalConversationDefinition}=await import('../runtime/js/cm-ai/host-conversation-execution.mjs');
  if(!['create','resume'].includes(mode))fail('invalid_mode');
  runnerQaCadence({runnerMode:mode,mode,batchQaCadence});
  if(mode==='create')assertCreatableRunId(definition?.identity);
  // The developer adapter refuses these paths on every dispatch. Refuse the
  // run here, before any journal, intent or execution directory exists, so it
  // cannot strand its first develop effect. A bootstrap run's own instruction
  // paths are checked by createHostBootstrap against its business scope.
  if(mode==='create'&&!execution?.bootstrap){assertCreatableScope(definition?.scope);assertDeclaredScope(definition);}
  if(supersedeReason!==null&&mode!=='create')fail('supersede_unavailable');
  if(supersedeTarget!==null&&!execution?.configuration?.controlPolicy)fail('invalid_arguments');
  if(allowAbandonEffect&&mode!=='resume')fail('effect_abandon_unavailable');
  if(allowBootstrapReviewRecovery&&mode!=='resume')fail('bootstrap_review_recovery_unavailable');
  if(allowDevelopRedo&&mode!=='resume')fail('develop_redo_unavailable');
  if(typeof holdRevision!=='boolean')fail('invalid_input');
  if(typeof diskEdits!=='boolean')fail('invalid_input');
  if(diskEdits&&(mode!=='resume'||execution===null||protectedExecutions.has(execution)||execution.configuration.providerDevelopment||conversationProtection(execution)!==null))fail('invalid_arguments');
  if(specRebindReason!==null&&(mode!=='resume'||execution===null||typeof specRebindReason!=='string'||!specRebindReason.trim()
    ||Buffer.byteLength(specRebindReason,'utf8')>500||/[\r\n\0]/.test(specRebindReason)))fail('spec_rebind_unavailable');
  if(typeof acceptSupersededCodeDrift!=='boolean'||acceptSupersededCodeDrift&&supersedeReason===null)
    fail('supersede_unavailable');
  if(qaConfigRevision!==null&&(mode!=='resume'||!execution?.qaExecutor||rerunUnknownQa||rerunBlockedQa
    ||typeof qaConfigRevision.reason!=='string'||!qaConfigRevision.reason.trim()||qaConfigRevision.reason.length>500
    ||/[\r\n\0]/.test(qaConfigRevision.reason)||!qaConfigRevision.previousWorkflow))fail('qa_revision_authorization_required');
  if(typeof rerunUnknownQa!=='boolean'||typeof rerunBlockedQa!=='boolean'||rerunUnknownQa&&rerunBlockedQa
    ||(rerunUnknownQa||rerunBlockedQa)&&(mode!=='resume'||!execution?.qaExecutor))fail('qa_recovery_authorization_required');
  const {openTaskExecutionStore}=await import('../runtime/js/cm-ai/task-owner.mjs');
  const controlPolicy=execution?.configuration?.controlPolicy??null;
  const elevatedRecovery=scopeRevision!==null||developmentReworkReason!==null||reviewContinuationReason!==null;
  const launchRecovery=qaConfigRevision!==null||rerunUnknownQa||rerunBlockedQa||specRebindReason!==null||elevatedRecovery||reviewedIntegration!==null;
  if(elevatedRecovery){
    if(!controlPolicy||mode!=='resume'||parallelSelection!==null||conversationProtection(execution)!==null
      ||protectedExecutions.has(execution)||execution.configuration.providerDevelopment)fail('recovery_launch_unavailable');
    if([scopeRevision!==null,developmentReworkReason!==null,reviewContinuationReason!==null,qaConfigRevision!==null,rerunUnknownQa,rerunBlockedQa,specRebindReason!==null].filter(Boolean).length!==1)fail('invalid_input');
    const reason=scopeRevision?.reason??developmentReworkReason??reviewContinuationReason;
    if(typeof reason!=='string'||!reason.trim()||Buffer.byteLength(reason,'utf8')>500||/[\r\n\0]/.test(reason))fail('invalid_input');
  }
  if(reviewedIntegration!==null){
    shape(reviewedIntegration,['evidenceFile','expectedDigest']);hex(reviewedIntegration.expectedDigest);
    if(typeof reviewedIntegration.evidenceFile!=='string'||!path.isAbsolute(reviewedIntegration.evidenceFile)
      ||reviewedIntegration.evidenceFile.includes('\0'))fail('invalid_input');
    if(!controlPolicy||mode!=='resume'||parallelSelection!==null)fail('recovery_launch_unavailable');
    // Integration adoption is its own launch: never together with another recovery.
    if(qaConfigRevision!==null||rerunUnknownQa||rerunBlockedQa||qaEnvironmentFailure!==null
      ||specRebindReason!==null||supersedeReason!==null||holdRevision||elevatedRecovery||supersedeTarget!==null)fail('invalid_input');
  }
  if(controlPolicy){
    // V2 restart: only create, only with the previewed predecessor launch target.
    if(supersedeReason!==null){
      if(mode!=='create')fail('supersede_unavailable');
      if(supersedeTarget===null)fail('invalid_input');
      supersedeTarget=readControlTarget(supersedeTarget);
    }else if(supersedeTarget!==null)fail('invalid_input');
    if(launchRecovery){
      if(mode!=='resume')fail('supersede_unavailable');
      if(expectedControl===null)fail('invalid_input');
      expectedControl=readControlTarget(expectedControl);
    }else if(expectedControl!==null)fail('invalid_input');
  }
  // savedPolicy: set only when a completed qa:"disabled" run is resumed with
  // qa:"run" and a QA workflow (control-policy.mjs isControlQaUpgrade). The
  // runner keeps the saved policy; only the host's QA wiring uses the new one.
  let savedPolicy=null;
  // runnerPolicy: the policy a resumed runner must match. A new single-task run may
  // save the reviewContinuation default (task-runner.mjs defaultReviewContinuation);
  // its resume launches with the same file, which omits the field (launchPolicyFor).
  let runnerPolicy=controlPolicy;
  const defaultReviewContinuation=mode==='create'&&batchQaCadence===null&&parallelSelection===null&&batchCompletion===null;
  if(mode==='resume'){
    const snapshot=assertSupportedResumeHistory(definition);
    if(snapshot?.records.length){
      savedPolicy=assertControlEntry(snapshot,controlPolicy,{allowQaUpgrade:Boolean(execution?.qaExecutor)});
      const saved=controlPolicyFromSnapshot(snapshot);
      runnerPolicy=savedPolicy??(saved===null||controlPolicy===null?controlPolicy:launchPolicyFor(readControlPolicy(saved),readControlPolicy(controlPolicy)));
      // The first upgrade is its own launch; recoveries come after it, on the attached run.
      if(savedPolicy&&!snapshot.records.some(row=>row.payload.type==='qa-attached')
        &&(launchRecovery||supersedeTarget!==null||holdRevision))fail('invalid_input');
    }
  }
  const {createCmAiHost}=await import('../runtime/js/cm-ai/host.mjs');
  const {inspectCmAiAdmission,matchesCmAiTaskSelection,explainCmAiTaskSelection,selectedFeature}=await import('../runtime/js/cm-ai/cm-ai-admission.mjs');
  const {captureReviewBaseline}=await import('../runtime/js/cm-ai/review-package.mjs');
  if(execution!==null){
    const {shape,json,validCallTimeout}=await import('../runtime/js/cm-ai/effect-contract.mjs');
    shape(execution,['configuration','developer','reviewers','reviewInvocation','check','excludedContexts','timeoutMs',
      ...['bootstrap','developmentAttempt','qaDecisionProvider','qaLogHome','qaExecutor','applicableAgentFiles','documentationProvider','documentationResult','documentationSync','verificationGate','onChecksReused'].filter(key=>Object.hasOwn(execution,key))]);
    json(execution.configuration);validCallTimeout(execution.timeoutMs);
    if(Object.hasOwn(execution.configuration,'codeProject'))
      if(execution.configuration.codeProject!==definition.codeProject)fail('execution_root_mismatch');
    if(Object.hasOwn(execution.configuration,'workflow')&&protectedExecutions.has(execution)
      &&sha(execution.configuration.workflow.definition)!==sha(definition))fail('execution_definition_mismatch');
    const conversation=conversationProtection(execution);
    if(execution.configuration.externalModels||execution.configuration.executionPolicy){
      const bound=externalConversationDefinition(execution);
      if(bound===null)fail('external_execution_factory_required');
      if(bound!==sha(definition))fail('execution_definition_mismatch');
    }
    const protection=protectedExecutions.get(execution)??conversation;
    if(conversation&&conversation.definitionDigest!==sha(definition))fail('execution_definition_mismatch');
    if(protection){
      if(protection.codeProject!==definition.codeProject||protection.specsRoot!==definition.specsDir)
        fail('execution_specs_mismatch');
      const {specsPermissionArgs}=await import('../runtime/js/cm-ai/codex-config.mjs');
      specsPermissionArgs({cwd:definition.codeProject,specsRoot:definition.specsDir});
    }
    // Only the unchanged factory object can open the built-in nested execution
    // path. Custom trusted test hosts retain their existing separate contract.
    if((Object.hasOwn(execution.configuration,'codeProject')||execution.configuration.kind==='cm-current-conversation-v1')
      &&definition.specsDir.startsWith(definition.codeProject+path.sep)&&!protection)fail('nested_specs_protection_required');
  }
  const {specsDir,codeProject,feature,identity,scope,requirements}=definition;
  const tasksPath=path.join(specsDir,feature,'tasks.md');
  const featureSlug=feature.replace(/^\d+\./,'');
  const reviewsDir=path.join(specsDir,'.reviews');
  const supersession=mode==='create'&&supersedeReason!==null
    ?prepareReviewedEvidenceSupersession({specsDir,codeProject,feature,identity,reason:supersedeReason,tasksPath,
      acceptSupersededCodeDrift,...(supersedeTarget?{expectedPredecessor:supersedeTarget,predecessorTarget:controlLaunchTarget,holds:supersedeHolds}:{})}):null;
  let bootstrapConfig=null;
  if(execution?.bootstrap){
    const {bootstrapConfiguration}=await import('../runtime/js/cm-ai/host-bootstrap.mjs');
    bootstrapConfig=bootstrapConfiguration(execution.bootstrap,{root:codeProject,identity,scope,feature});
  }
  if(parallelSelection!==null)parallelSelection=JSON.parse(JSON.stringify(parallelSelection));
  if(parallelSelection!==null&&definition.taskSelection)fail('task_selection_mismatch');
  const selection=parallelSelection??definition.taskSelection??null;
  const selectedRoots=definition.codeProjects?codeProjectPaths(codeProject,resolveCodeProjects(codeProject,definition.codeProjects)):null;
  if(selectedRoots){
    if(!execution||conversationProtection(execution)===null)fail('multi_root_protection_required');
    for(const root of definition.codeProjects){
      const selected=inspectCmAiAdmission({specsDir,codeProject:root,...selectedFeature(definition.featureSelection?.feature)});
      if(mode==='create'&&!matchesCmAiTaskSelection(selected,feature,identity.taskId,selection))
        return {blocked:selected,close:()=>{}};
    }
  }
  const developer=execution?.documentationSync
    ?(await import('../runtime/js/cm-ai/host-documentation.mjs')).withHostDocumentation({developer:execution.developer,
      documentationSync:execution.documentationSync,specsDir,codeProject,feature,scope,parallelSelection:selection,
      featureSelection:definition.featureSelection?.feature}):execution?.developer;
  const admission=inspectCmAiAdmission({specsDir,codeProject,...selectedFeature(definition.featureSelection?.feature)});
  // An explicitly selected feature with nothing left never creates a run, even
  // when the project as a whole is complete.
  if(mode==='create'&&definition.featureSelection&&admission.requestedFeatureComplete===feature)
    throw Object.assign(new Error('task_selection_mismatch'),{code:'task_selection_mismatch',
      reason:explainCmAiTaskSelection({...admission,state:'ready'},{feature,taskId:identity.taskId,selection})});
  if(mode==='create'&&admission.state!=='ready')return {blocked:admission,close:()=>{}};
  if(mode==='create'&&!matchesCmAiTaskSelection(admission,feature,identity.taskId,selection))
    throw Object.assign(new Error('task_selection_mismatch'),{code:'task_selection_mismatch',
      reason:explainCmAiTaskSelection(admission,{feature,taskId:identity.taskId,selection})});
  const handoffs=[1,2].map(attempt=>path.join(reviewsDir,`${featureSlug}-${identity.taskId}-a${attempt}-handoff.json`));
  if(mode==='create'&&supersession===null){
    for(const [index,handoff] of handoffs.entries()){
      if(fs.existsSync(handoff)&&reviewConsumedHandoff(reviewsDir,path.basename(handoff),index+1))reviewedHandoffConflict();
    }
    assertNoUnrecordedPriorCode({specsDir,codeProject,feature,identity,tasksPath});
  }
  // Reuse the runner's real validator before creating durable state. A failed
  // baseline must not strand an otherwise unused run ID.
  const specification={specsRoot:specsDir,feature};
  const baselineOptions={root:codeProject,specsRoot:specsDir,identity,scope,requirements,specification,version:SYMLINK_BASELINE_VERSION,
    ...(bootstrapConfig?{bootstrapRequirements:bootstrapConfig.bootstrapRequirements}:{}),
    ...(selectedRoots?{codeProjectPaths:selectedRoots}:{})};
  if(mode==='create'){
    // The baseline is journaled as one record. One that cannot fit even on its own
    // is refused here, before any store exists; the runner checks the exact record.
    const preview=captureReviewBaseline(baselineOptions),bytes=Buffer.byteLength(JSON.stringify(preview));
    if(bytes>JOURNAL_PAYLOAD_LIMIT){
      const largest=preview.files.filter(file=>Object.hasOwn(file,'contentBase64')).sort((a,b)=>b.size-a.size).slice(0,3)
        .map(file=>`${file.path} ${file.size} bytes`);
      throw Object.assign(new Error(boundedReason(`limit_exceeded: the task baseline alone is ${bytes} bytes, above the journal record limit `
        +`${JOURNAL_PAYLOAD_LIMIT}; largest baseline material: `,largest)),{code:'limit_exceeded'});
    }
  }
  const storeIdentity={repositoryId:identity.repositoryId,runId:identity.runId};
  // Publish new ownership only after execution, admission, selection and baseline validation.
  await acquireGuard();
  // Every fingerprint check below runs against one candidate material and
  // closes its store before the next candidate is tried.
  const openFor=material=>{
    const fingerprints={workflow:sha(execution===null?'cm-ai-control-v1':'cm-ai-host-execution-v1'),
      config:sha(material),inputs:sha({feature,task:identity.taskId})};
    const storeOptions={tasksPath,feature:featureSlug,specsRoot:specsDir,identity:storeIdentity,fingerprints,create:mode==='create'};
    let store,attaching=false,priorMaterial=null;
    if(qaConfigRevision!==null)priorMaterial=previousQaMaterial(material,qaConfigRevision.previousWorkflow);
    try{store=openTaskExecutionStore(storeOptions);}
    catch(error){
      if(mode!=='resume'||error.code!=='fingerprint_mismatch')throw error;
      const snapshot=readExecutionSnapshot({specsRoot:specsDir,identity:storeIdentity});
      const last=qaRevisionChain(snapshot).revisions.at(-1);
      if(priorMaterial&&last?.toFingerprint===fingerprints.config&&last.fromFingerprint===sha(priorMaterial)
        &&last.reason===qaConfigRevision.reason)priorMaterial=null;
      if(priorMaterial||snapshot.records.some(row=>row.payload.type==='qa-config-revised')){
        verifyQaRevisionMaterial(snapshot,material,priorMaterial);
        store=openTaskExecutionStore({...storeOptions,fingerprints:{...fingerprints,config:snapshot.fingerprints.config}});
      }
      if(!store){
        for(const previous of [...preQaConfigurations(material),...(savedPolicy?preQaUpgradeConfigurations(material):[])]){
          try{store=openTaskExecutionStore({...storeOptions,fingerprints:{...fingerprints,config:sha(previous)}});break;}
          catch(cause){if(cause.code!=='fingerprint_mismatch')throw cause;}
        }
        if(!store){error.reason=explainFingerprintMismatch({snapshot,definition,execution,fingerprints});throw error;}
        attaching=true;
      }
    }
    try{
      const chain=qaRevisionChain(store.snapshot());
      if(chain.revisions.length&&chain.fingerprint!==fingerprints.config&&!priorMaterial)
        throw Object.assign(new Error('fingerprint_mismatch'),{code:'fingerprint_mismatch',
          reason:'QA 配置与最后一次 --revise-qa-config 修订后的配置不同；请用修订后的 --workflow-config 恢复'});
      if(chain.revisions.length||priorMaterial)verifyQaRevisionMaterial(store.snapshot(),material,priorMaterial);
      const attachments=store.snapshot().records.filter(row=>row.payload.type==='qa-attached');
      if(attachments.length>1)fail('qa_attachment_duplicate');
      const attached=attachments.length?readQaAttachment(attachments[0].payload.record):null;
      if(attached&&!chain.revisions.length&&!priorMaterial&&attached.qaFingerprint!==fingerprints.config)
        throw Object.assign(new Error('fingerprint_mismatch'),{code:'fingerprint_mismatch',
          reason:'启动配置与事后附加 QA 时绑定的配置不同；请用附加 QA 时的 --workflow-config 与参数恢复'});
      if(attaching&&store.snapshot().records.length===0)fail('qa_attach_not_completed');
      if(savedPolicy&&!attaching&&!attached)fail('fingerprint_mismatch');
      return {material,fingerprints,store,attaching,priorMaterial,chain,attached};
    }catch(error){store.close();throw error;}
  };
  const snapshot=mode==='resume'&&(execution?.documentationProvider||execution?.documentationResult)
    ?readExecutionSnapshot({specsRoot:specsDir,identity:storeIdentity}):null;
  let opened,lastMismatch;
  for(const knowledgeCloseout of closeoutPolicyCandidates(execution,mode,snapshot)){
    const materialOptions={parallelSelection,bootstrapConfig,knowledgeCloseout,batchCompletion:batchCompletionBinding};
    try{opened=openFor(runConfigMaterial(definition,execution,materialOptions));break;}
    catch(error){
      if(mode!=='resume'||error.code!=='fingerprint_mismatch')throw error;
      lastMismatch=error;
      if(!hasLegacyQaPlanFingerprint(execution?.qaExecutor))continue;
      // Preserve the original exact historical QA fingerprint fallback.
      try{opened=openFor(runConfigMaterial(definition,execution,{...materialOptions,legacyQa:true}));break;}
      catch(cause){
        if(cause.code!=='fingerprint_mismatch')throw cause;
        lastMismatch=Object.assign(error,{reason:error.reason?`${error.reason}。${LEGACY_QA_FINGERPRINT_REASON}`:LEGACY_QA_FINGERPRINT_REASON});
      }
    }
  }
  // 修复前创建、没有 workflow 配置的 v2 运行：指纹里没有隐式 QA 判定，按原样打开，行为不变。
  // 只用去掉判定的副本算指纹；execution 本身不换，受保护会话等按对象身份登记的状态保持原样。
  let implicitQaSuppressed=false;
  if(!opened&&mode==='resume'&&isImplicitQaDecision(execution?.qaDecisionProvider)){
    const {qaDecisionProvider,...original}=execution;
    for(const knowledgeCloseout of closeoutPolicyCandidates(original,mode,snapshot)){
      try{opened=openFor(runConfigMaterial(definition,original,{parallelSelection,bootstrapConfig,knowledgeCloseout,batchCompletion:batchCompletionBinding}));implicitQaSuppressed=true;break;}
      catch(error){if(error.code!=='fingerprint_mismatch')throw error;}
    }
  }
  if(!opened)throw lastMismatch;
  const {material:configMaterial,fingerprints,store,attaching,priorMaterial,chain,attached}=opened;
  const knowledgeCloseout=configMaterial.knowledgeCloseout??null;
  try{
    // The store owns the actual writer lock. Check before constructing the
    // runner (which may journal a session join), audit repair, or recovery.
    if(controlPolicy&&launchRecovery){
      try{assertExpectedControl(expectedControl,controlLaunchTarget(store.snapshot()));}
      catch(error){
        if(error.code==='snapshot_changed')error.reason='启动恢复目标已经变化；核对当前状态和原操作，不能自动替换原 launchControlTarget 后重试。';
        throw error;
      }
    }
    // Integration acceptance never attaches QA or repairs unrelated audit mirrors.
    if(reviewedIntegration!==null&&attaching)fail('integration_launch_qa_attachment_unavailable');
    let runnerMode=mode;
    if(mode==='resume'&&store.snapshot().records.length===0){
      // Only the genuine, fingerprint-matching empty initializer can be finished.
      // Never reset/recreate a journal that contains any event.
      if(!matchesCmAiTaskSelection(admission,feature,identity.taskId,selection))
        fail('initialization_admission_required');
      captureReviewBaseline(baselineOptions);
      runnerMode='create';
    }
    const unavailable=()=>fail('execution_adapter_required');
    const host=createCmAiHost({
      runner:{root:codeProject,identity,scope,requirements,specification,...(selectedRoots?{codeProjectPaths:selectedRoots}:{}),
        ...(knowledgeCloseout===null?{}:{knowledgeCloseout}),
        ...(execution?.configuration.executionPolicy?{executionPolicy:execution.configuration.executionPolicy}:{}),
        ...(execution?.configuration.externalModels?{externalModels:execution.configuration.externalModels}:{}),excludedContexts:['control-host'],
        ...(controlPolicy?{controlPolicy:runnerPolicy,...(defaultReviewContinuation?{defaultReviewContinuation:true}:{})}:{}),
        ...(parallelSelection===null?{}:{parallelSelection}),
        ...(batchCompletion===null?{}:{batchCompletionGate:batchCompletion.verify}),
        developer:{provider:'codex',requestedModel:'unconfigured',contextId:'control-developer',run:unavailable},
        reviewers:[],check:unavailable,taskCompletion:{reviewsDir,handoffs},taskLearning:{feature},
        persistence:{store,mode:runnerMode,version:execution===null?2:3},
        ...(execution===null?{}:{providerDevelopment:protectedExecutions.has(execution)
          ||Boolean(execution.configuration.providerDevelopment),protectedDevelopment:conversationProtection(execution)!==null,
          ...(diskEdits?{diskEdits:true}:{})}),
        ...(execution===null?{}:{developer,reviewers:execution.reviewers,
          ...(execution.bootstrap?{bootstrap:execution.bootstrap}:{}),
          reviewInvocation:execution.reviewInvocation,check:execution.check,
          excludedContexts:execution.excludedContexts,timeoutMs:execution.timeoutMs,
          ...(Object.hasOwn(execution,'verificationGate')?{verificationGate:execution.verificationGate}:{}),
          ...(typeof execution.onChecksReused==='function'?{onChecksReused:execution.onChecksReused}:{}),
          // Escape hatch for checks that read inputs outside the code (env files,
          // services): a run created with this off always reruns checks at completion.
          // An older empty store finished on resume keeps the old default (no reuse).
          ...(runnerMode==='create'&&(mode!=='create'||process.env.CM_AI_COMPLETION_CHECK_REUSE==='off')?{completionCheckReuse:false}:{}),
          // Same rule for the N6 cadence: an older empty store keeps the historical count.
          ...runnerQaCadence({runnerMode,mode,batchQaCadence}),
          ...(runnerMode==='create'&&(mode!=='create'||process.env.CM_AI_REVIEW_ACCOUNTING==='off')?{reviewAccounting:false}:{}),
          taskLearning:{feature,hostHandoff:true}})},
      // The entry validates the declaration (single line, with --rerun-blocked-qa) before any durable write.
      entry:{specsDir,codeProject,feature,identity,rerunUnknownQa,rerunBlockedQa,
        ...(definition.featureSelection?{featureSelection:definition.featureSelection.feature}:{}),
        ...(knowledgeCloseout===null?{}:{knowledgeCloseout,...(definition.codeProjects?{codeProjects:definition.codeProjects}:{})}),
        ...(qaEnvironmentFailure===null?{}:{qaEnvironmentFailure}),allowAbandonReview,allowAbandonEffect,allowBootstrapReviewRecovery,allowDevelopRedo,allowCompletionRework:Boolean(controlPolicy)&&mode==='resume'&&parallelSelection===null&&conversationProtection(execution)===null
          &&!protectedExecutions.has(execution)&&!execution.configuration.providerDevelopment,...(holdRevision?{holdRevision}:{}),...(selection===null?{}:{parallelSelection:selection}),...(execution===null?{}:{
        ...Object.fromEntries(['developmentAttempt','qaDecisionProvider','qaLogHome','qaExecutor','applicableAgentFiles','documentationProvider','documentationResult'].filter(key=>Object.hasOwn(execution,key)
          &&!(implicitQaSuppressed&&key==='qaDecisionProvider')).map(key=>[key,execution[key]]))})},
    });
    if(elevatedRecovery||reviewedIntegration!==null){
      const result=reviewedIntegration!==null?host.acceptReviewedIntegration({allowed:true,...reviewedIntegration})
        :scopeRevision!==null?host.reviseScope({allowed:true,...scopeRevision})
        :reviewContinuationReason!==null?host.authorizeReviewContinuation({allowed:true,reason:reviewContinuationReason})
        :host.reworkDevelopment({allowed:true,reason:developmentReworkReason});
      if(result.outcome==='rejected')fail(result.code);
    }
    const logAbandonments=()=>{
      for(const record of store.snapshot().records.filter(row=>row.payload.type==='review-invocation-abandoned'))
        recordReviewAbandonment({specsDir,codeProject,feature,identity,record,
          runtime:execution?.reviewers?.[0]?.provider??'codex',
          ...(execution?.qaLogHome?{logHome:execution.qaLogHome}:{})});
      for(const record of store.snapshot().records.filter(row=>['effect-abandoned','effect-interrupted'].includes(row.payload.type)))
        recordEffectAbandonment({specsDir,codeProject,feature,identity,record,
          runtime:execution?.developer?.provider??'codex',
          ...(execution?.qaLogHome?{logHome:execution.qaLogHome}:{})});
    };
    if(mode==='resume'&&reviewedIntegration===null)logAbandonments();
    const recorded=store.snapshot().records.find(row=>row.payload.type==='evidence-superseded')?.payload.record??null;
    if(reviewedIntegration===null&&(supersession!==null||recorded!==null)){
      const record=host.supersedeEvidence(supersession??recorded);
      archiveReviewedEvidence(reviewsDir,record);
      recordEvidenceSupersession({specsDir,codeProject,identity,record,
        ...(execution?.qaLogHome?{logHome:execution.qaLogHome}:{})});
    }
    if(reviewedIntegration===null&&(attaching||attached)){
      const record=host.attachQa(attached??{version:1,qaFingerprint:fingerprints.config,
        attachedAt:new Date().toISOString().replace(/\.\d{3}Z$/,'Z'),hostContextId:execution.configuration.hostContextId});
      // Repeating this deterministic log write also repairs a crash after the
      // journal append; neither the attachment nor QA dispatch is repeated.
      recordCmAiQaAttachment({specsDir,codeProject,feature,identity,record,
        ...(execution.qaLogHome?{logHome:execution.qaLogHome}:{})});
    }
    const qaBinding={specsDir,codeProject,feature,identity,
      ...(execution?.qaLogHome?{logHome:execution.qaLogHome}:{})};
    // Repair a crash after the journal append, before the log supersession.
    for(const record of reviewedIntegration===null?chain.revisions:[])recordCmAiQaConfigurationRevision({...qaBinding,identity:{...identity,attempt:record.taskAttempt},packageDigest:record.packageDigest},record);
    if(specRebindReason!==null){
      // Consumed once on this launch; the journal record is the audit trail.
      host.rebindSpecification({version:1,reason:specRebindReason,at:new Date().toISOString()});
    }
    if(priorMaterial){
      if(sha(priorMaterial)===fingerprints.config)fail('qa_revision_unchanged');
      const current=await host.handle({version:1,operation:'status',requestId:'qa-revision-status',identity});
      // No QA round of this run has started: record a round-0 revision that
      // supersedes nothing and consumes no round. The runner re-checks state.
      const beforeQa=!hasCmAiQaRun({specsDir,feature,identity:current.identity});
      if(!beforeQa&&(current.state!=='fixture_completed'||current.code!==null))fail('qa_revision_not_completed');
      const binding={...qaBinding,identity:current.identity,packageDigest:current.packageDigest};
      const target=beforeQa?{testRunId:null,qaRound:0}:inspectCmAiQaRevisionTarget(binding);
      const record=host.reviseQa({version:1,fromFingerprint:sha(priorMaterial),toFingerprint:fingerprints.config,
        invariantDigest:qaInvariantDigest(configMaterial),previousQaDigest:sha(qaConfigurationSlice(priorMaterial)),qaDigest:sha(qaConfigurationSlice(configMaterial)),
        reason:qaConfigRevision.reason,hostContextId:execution.configuration.hostContextId,
        revisedAt:new Date().toISOString().replace(/\.\d{3}Z$/,'Z'),packageDigest:current.packageDigest??null,
        testRunId:target.testRunId,qaRound:target.qaRound,taskAttempt:current.identity.attempt});
      recordCmAiQaConfigurationRevision(binding,record);
      // Only the newly authorized revision projects a new pending QA phase.
      // Replaying or repairing its audit mirror above is not new execution.
      if(!beforeQa)writeCmAiQaStatus({specsDir,feature,identity:current.identity,phase:'configuration_revised'});
    }
    const legacyHost={acceptReviewedIntegration:host.acceptReviewedIntegration,async handle(request){
      if(reviewedIntegration!==null&&request.operation!=='status')
        return {outcome:'rejected',code:'integration_launch_status_only'};
      if(execution===null&&!['status','cancel'].includes(request.operation)){
        // Do not imply an unavailable execution adapter was dispatched.
        return {outcome:'blocked',code:'execution_adapter_required',providerCalls:0};
      }
      const result=await host.handle(request);
      if(['abandon_review','abandon_effect'].includes(request.operation)&&['abandoned','recorded'].includes(result.outcome)
        ||result.reviewAbandonAuto?.abandoned===true)logAbandonments();
      return result;
    }};
    const controlHost=controlPolicy?withControlPolicyHost(legacyHost,{identity,snapshot:()=>store.snapshot(),launchTarget:controlLaunchTarget}):null;
    return {host:legacyHost,...(host.preflightBatchCompletion?{preflightBatchCompletion:host.preflightBatchCompletion}:{}),...(controlHost?{controlHost}:{}),inspectFixAssociation:host.inspectFixAssociation,acceptCompletedFix:host.acceptCompletedFix,acceptReviewedIntegration:host.acceptReviewedIntegration,
      checkpoint:()=>store.snapshot().revision,close:()=>store.close()};
  }catch(error){store.close();throw error;}
}

// Only a trusted in-process host supplies executable adapters/decisions. JSON
// config and protocol messages cannot load a module or turn execution on.
export async function main(argv=process.argv.slice(2),{input=process.stdin,output=process.stdout,error=process.stderr,execution=null}={}){
  if(argv.length===1&&['--help','-h'].includes(argv[0])){output.write(usage+'\n');return 0;}
  let run;
  try{
    if(argv.length===3&&argv[0]==='inspect-history'&&argv[1]==='--config'){
      output.write(JSON.stringify(inspectRunHistory(readRunDefinition(argv[2])))+'\n');return 0;
    }
    if(argv.length!==5||argv[0]!=='serve'||argv[1]!=='--config'||argv[3]!=='--mode')fail('invalid_arguments');
    run=await openControlRun(readRunDefinition(argv[2]),argv[4],execution);
    if(run.blocked){output.write(JSON.stringify({outcome:'blocked',admission:run.blocked})+'\n');return 1;}
    await serveCmAiHost({host:run.host,input,output});return 0;
  }catch(cause){
    // Config diagnostics contain field names/reasons, never field values or provider text.
    const code=typeof cause.code==='string'&&(/^[a-z_]+$/.test(cause.code)
      ||cause.code.startsWith('invalid_config: '))?cause.code:'control_failed';
    const reason=(['runner_invocation','external_prior_attempt_unresolved','unsupported_runner_platform'].includes(code)||EXECUTOR_REASON_CODES.has(code))&&typeof cause.reason==='string'?cause.reason:null;
    error.write(JSON.stringify({error:{code,...(reason?{reason}:{})}})+'\n');return 1;
  }finally{run?.close();}
}
if(isEntry(import.meta.url))process.exitCode=await main();
