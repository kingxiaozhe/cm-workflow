import {reviewResultSchemaPath} from './review-accounting-schema.mjs';
import {DEFAULT_CALL_TIMEOUT_MS} from './call-timeout.mjs';
import {createNativeUsageLog} from './native-usage-log.mjs';
import {readExecutionPolicy} from './execution-policy.mjs';
import {readControlPolicy} from './control-policy.mjs';
import {selectExternalModels} from './external-models.mjs';
// Fixed current-conversation factory, separate from CLI top-level execution.
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {protectedEditDigest,validateProtectedEdit} from './symlink-material.mjs';
import {loadConfig,resolveProtectedRuntimes} from '../../../scripts/cm-workflow-config.mjs';
import {claudeDeveloperWorker,validateClaudeProposal} from './worker-claude-developer.mjs';
import {codexDeveloperWorker} from './worker-codex-developer.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readCodexDeveloperRequest} from './codex-developer-adapter.mjs';
import {readClaudeDeveloperRequest} from './claude-developer-adapter.mjs';
import {createDeveloperRun,validateDeveloperValue,prefixedCodexDeveloperPrompt,buildReducedDeveloperPrompt} from './developer-adapter.mjs';
import {createCodexReviewRun} from './codex-review-adapter.mjs';
import {createClaudeReviewRun} from './claude-review-adapter.mjs';
import {claudeWorker,claudePreflightMatches} from './worker-claude.mjs';
import {claudeProbeDiagnosis} from './claude-probe-diagnosis.mjs';
import {codexWorker,preflightMatches} from './worker-codex.mjs';
import {withProReviewPrompt} from '../pro-client.mjs';
import {createHostWorkflowCapabilities,createImplicitQaDecision} from './host-workflow-capabilities.mjs';
import {resolveHostRole} from './host-role-routing.mjs';
import {checklistGaps} from './checklist-coverage.mjs';
import {readRequirementItems,splitRequirementReport} from './requirement-evidence.mjs';
import {replayDelivery,notReplayed} from './host-replay.mjs';
import {autoVerificationVerdict} from './verification-auto.mjs';
import {acceptanceProblems,acceptanceCoverage,describeAcceptanceProblems} from './acceptance-contract.mjs';
import {declaredTaskScope} from '../task-scope.mjs';
import {specsPermissionArgs} from './codex-config.mjs';
import {createProjectExecution} from './host-project-execution.mjs';
import {codeProjectPaths,codeProjectInstructionPaths,resolveCodeProjects} from './code-projects.mjs';
import {readProjectInstructionContext} from './cm-ai-context-refresh.mjs';
import {validateDocumentationPaths} from './host-documentation.mjs';
import {verifySpecificationMaterial} from './specification-material.mjs';
import {isFinalCmAiTask} from './cm-ai-admission.mjs';
import {createHostBootstrap} from './host-bootstrap.mjs';
import {withHostProgress,recordCheckReuse} from './host-progress.mjs';
import {digest,id,json,need,shape,freeze,arrayItems,boundedReason} from './effect-contract.mjs';
export const protectedTextInstructions='\nProtected current-host mode: do not write files or run commands. Return {status,value,edits} on success; '
  +'value retains the original implementation/Learning contract. edits is [{path,beforeSha256,content[,mode]}], complete UTF-8 text or null for deletion; '
  +'optional mode "0755" or "0644" sets the permission bits of a written file. '
  +'Only the supplied scope and expected hashes are allowed. The fixed sandbox applies these edits. On failure return {status,code} without edits. '
  +'status must be exactly "succeeded" on success (with value and edits) or "failed" (with code). Return the object through the structured output schema; never wrap it in markdown fences.';
const protectedConversations=new WeakMap();
export const conversationProtection=execution=>protectedConversations.get(execution)??null;
const externalConversations=new WeakMap();
export const externalConversationDefinition=execution=>externalConversations.get(execution)??null;
// An explicit reviewer budget wins over the protected-mode budget: it is the
// narrower knob, and raising it must not require switching development mode.
// Absent both, the worker default applies. Returns a spread-ready fragment so
// an unset budget never plants an undefined timeoutMs on the worker options.
// Between the task's own checks and the independent review. It may only block:
// passing it is not an approval, produces no receipt and consumes no review
// round. A satisfied gate still leaves the full independent review ahead.
//
// This parser validates reports, not coverage. The caller and runner separately
// compare new reports with their approved acceptanceContract. Legacy reports
// keep their original shape. Nonempty evidence is still not semantic proof.
export function readVerificationPrecheck(raw){
  const value=json(raw,256*1024);shape(value,['items']);
  const items=readRequirementItems(arrayItems(value.items));
  return freeze({satisfied:items.every(item=>item.satisfied===true),
    unsatisfied:items.filter(item=>item.satisfied!==true).map(item=>item.requirement),
    evidence:items.map(item=>item.evidence).join('\n'),items});
}

// The delivered evidence usually lives in the scope files (a walkthrough
// document, a baseline note), not in the gate answers, so the coverage
// reminder reads both. Unreadable, oversized, symlinked or binary entries are
// skipped: a file this reminder cannot read is the review's problem, not its
// own, and it must never turn a readable delivery into a failure.
const COVERAGE_FILE_LIMIT=256*1024;
export function deliveredText(codeProject,scope){
  if(typeof codeProject!=='string'||!Array.isArray(scope))return '';
  const parts=[];
  for(const entry of scope.slice(0,64)){
    if(typeof entry!=='string'||entry.length===0)continue;
    try{
      const file=path.join(codeProject,entry);
      const info=fs.lstatSync(file);
      if(!info.isFile()||info.isSymbolicLink()||info.size>COVERAGE_FILE_LIMIT)continue;
      const body=fs.readFileSync(file,'utf8');
      if(!body.includes('\u0000'))parts.push(body);
    }catch{/* a file the reminder cannot read simply contributes nothing */}
  }
  return parts.join('\n');
}

export function resolveReviewTimeout(review,protection){
  if(review?.timeoutMs!=null)return {timeoutMs:review.timeoutMs};
  if(protection)return {timeoutMs:protection.timeoutMs};
  return {timeoutMs:900000};
}
// The runner races each review against its own timer. That timer must outlast
// the reviewer's budget, or a budget raised above the runner's journaled call
// timeout (fixed at 30 minutes here) is still cut at 30 minutes and the attempt's
// only redispatch is spent. The worker stops its process group about a second
// after its own deadline; the margin leaves room for that and for close.
export const REVIEW_BOUND_MARGIN_MS=60000;
export const reviewRaceTimeout=(outerTimeoutMs,reviewTimeoutMs)=>Math.max(outerTimeoutMs,reviewTimeoutMs+REVIEW_BOUND_MARGIN_MS);
export function createConversationExecution(definition,hostContextId,bridge,review=null,reservedReviewAttempt=null,workflow=null,allowQa=false,runtime='codex',options={}){
  definition=json(definition);workflow=workflow===null?null:json(workflow);options=json(options);
  shape(options,[...['originalHostContextId','protection','batchWorkflowsDigest','qaLogHome','bootstrap','providerDevelopment','externalModels','reviewerRuntime','reviewRuntime','parallelMember','soloMember','verificationPrecheck','executionPolicy','controlPolicy','memberDevelopment','callTimeoutMs'].filter(key=>Object.hasOwn(options,key))]);
  need(!Object.hasOwn(options,'callTimeoutMs')||(Number.isInteger(options.callTimeoutMs)&&options.callTimeoutMs>=DEFAULT_CALL_TIMEOUT_MS&&options.callTimeoutMs<=3600000),'invalid_input');
  const controlPolicy=options.controlPolicy?readControlPolicy(options.controlPolicy):null;
  need(!Object.hasOwn(options,'verificationPrecheck')||typeof options.verificationPrecheck==='boolean','invalid_input');
  const executionPolicy=options.executionPolicy?readExecutionPolicy(options.executionPolicy):null;
  const parallelMember=options.parallelMember??false;need(typeof parallelMember==='boolean','invalid_input');
  // soloMember: a worktree member alone in its group (batch-plan.mjs worktree_all). It
  // keeps the worktree review and bridge of a member but not the deferred QA: only a
  // member developed alongside others defers its N6 to the feature's final task.
  const soloMember=options.soloMember??false;need(typeof soloMember==='boolean'&&(!soloMember||parallelMember),'invalid_input');
  const deferMemberQa=parallelMember&&!soloMember;
  const provider=options.providerDevelopment??null;
  // memberDevelopment 'session': a batch execution table (batch-plan.mjs) has the
  // current session develop this member, so it never carries providerDevelopment, even
  // under a provider policy; every other member of such a policy carries it.
  need(!Object.hasOwn(options,'memberDevelopment')||options.memberDevelopment==='session','invalid_input');
  const sessionMember=options.memberDevelopment==='session';
  need(!sessionMember||!provider,'invalid_arguments');
  if(controlPolicy){
    need((controlPolicy.development==='provider'&&!sessionMember)===Boolean(provider),'invalid_arguments');
    need(controlPolicy.bootstrap!=='write'||Boolean(options.bootstrap),'invalid_arguments');
    need(controlPolicy.qa!=='run'||workflow?.qa!=null,'invalid_arguments');
    // external skips a required QA and goes on to run_done, which needs the closeout
    // capabilities of a workflow configuration (its qa may be null).
    need(controlPolicy.qa!=='external'||workflow!=null,'invalid_arguments');
    need(!options.bootstrap||controlPolicy.bootstrap==='write','invalid_arguments');
    need(allowQa===(controlPolicy.qa==='run'),'invalid_input');
  }
  if(provider){
    shape(provider,['model','attempt','coderRuntime','reviewerRuntime',...(Object.hasOwn(provider,'effort')?['effort']:[])]);
    need(options.protection&&review!==null,'protected_configuration_required');
    need([1,2].includes(provider.attempt),'provider_development_authorization_required');
    need(/^[a-zA-Z0-9._-]+$/.test(provider.model),'invalid_model');
    need(digest(resolveProtectedRuntimes(loadConfig({projectRoot:definition.codeProject}),runtime))
      ===digest({coderRuntime:provider.coderRuntime,reviewerRuntime:provider.reviewerRuntime}),'runtime_selection_mismatch');
  }
  if(Object.hasOwn(options,'reviewerRuntime'))need(options.externalModels&&['codex','claude'].includes(options.reviewerRuntime)
    &&options.reviewerRuntime===resolveProtectedRuntimes(loadConfig({projectRoot:definition.codeProject}),runtime).reviewerRuntime,'runtime_selection_mismatch');
  // --review-runtime: the current session develops, the other tool reviews.
  // It must match the declared roles/runtimes and is bound into the run (the
  // configuration key reviewRuntime, as the 0.16.6 project patch wrote it).
  need(options.reviewRuntime===undefined||['codex','claude'].includes(options.reviewRuntime),'invalid_runtime');
  need(options.reviewRuntime===undefined||provider===null&&!Object.hasOwn(options,'reviewerRuntime'),'invalid_input');
  const coderRuntime=provider?.coderRuntime??runtime,reviewerRuntime=provider?.reviewerRuntime??options.reviewerRuntime??options.reviewRuntime??runtime;
  if(options.reviewRuntime!==undefined)need(digest(resolveProtectedRuntimes(loadConfig({projectRoot:definition.codeProject}),runtime))
    ===digest({coderRuntime,reviewerRuntime}),'runtime_selection_mismatch');
  const externalModels=options.externalModels?selectExternalModels(options.externalModels,provider?[coderRuntime,reviewerRuntime]:[reviewerRuntime]):null;
  if(externalModels){
    const selected=externalModels.providers[reviewerRuntime];need(review!==null&&review.model===selected.model&&review.effort===selected.effort,'external_model_configuration_conflict');
    if(provider){const selected=externalModels.providers[coderRuntime];need(provider.model===selected.model&&provider.effort===selected.effort,'external_model_configuration_conflict');}
  }else need(!Object.hasOwn(provider??{},'effort')&&!Object.hasOwn(review??{},'effort'),'external_model_feature_required');
  let bootstrap=null;
  if(options.bootstrap){
    shape(options.bootstrap,['selection','allowWrite']);
    bootstrap=createHostBootstrap({definition,workflowRoot:path.resolve(fileURLToPath(new URL('../../..',import.meta.url))),
      selection:options.bootstrap.selection,bridge,allowWrite:options.bootstrap.allowWrite});
  }
  const protection=options.protection??null;
  need(!Object.hasOwn(options,'callTimeoutMs')||protection===null,'invalid_input');
  if(protection){shape(protection,['checkCommands','timeoutMs']);specsPermissionArgs({cwd:definition.codeProject,specsRoot:definition.specsDir});}
  need(!definition.codeProjects||protection,'multi_root_protection_required');
  const projectExecution=protection?createProjectExecution({definition,protection,executionPolicy,runtime}):null;
  const check=projectExecution?.check??null;
  const documentationPaths=workflow?validateDocumentationPaths(workflow.documentationPaths,definition.scope):[];
  need(['codex','claude'].includes(runtime),'invalid_runtime');
  need(reservedReviewAttempt===null,'invalid_input');
  const author='cm-conversation-author',reviewContexts=['cm-conversation-review-1','cm-conversation-review-2'];
  const durableHostContextId=options.originalHostContextId??hostContextId;
  for(const context of [hostContextId,durableHostContextId]){
    id(context);need(![author,...reviewContexts].includes(context),'not_independent');
  }
  // Keep the unverified native permissions boundary intact for this first host
  // slice too. A transport is not physical protection of nested specs.
  need(protection||!definition.specsDir.startsWith(definition.codeProject+path.sep),'nested_specs_protection_required');
  const configuration={kind:'cm-current-conversation-v1',...(parallelMember?{parallelMember}:{}),...(soloMember?{soloMember}:{}),definitionDigest:digest(definition),hostContextId:durableHostContextId,
    ...(controlPolicy?{controlPolicy}:{}),
    ...(runtime==='claude'?{runtime}:{}),
    ...(options.reviewRuntime===undefined?{}:{reviewRuntime:options.reviewRuntime}),
    ...(executionPolicy?{executionPolicy}:{}),
    ...(externalModels?{externalModels}:{}),
    ...(provider?{providerDevelopment:{model:provider.model,coderRuntime,reviewerRuntime,...(externalModels?{effort:provider.effort}:{})}}:{}),
    ...(protection?{protection}:{}),
    ...(bootstrap?{bootstrap:bootstrap.configuration}:{}),
    ...(options.batchWorkflowsDigest?{batchWorkflowsDigest:options.batchWorkflowsDigest}:{}),
    ...(review?{review:{version:1,model:review.model,disabledSkills:review.disabledSkills,...(externalModels?{effort:review.effort}:{})}}:{}),
    ...(workflow?{workflow}: {})};
  // --call-timeout-minutes 不进执行配置与运行指纹：它只决定单次调用等多久，不授予任何能力；
  // 现行版本建的运行在设备检查超时后，恢复时可放宽到 60 分钟（durable-runner-state.mjs sameRunnerConfig）。
  const reviewOptions={cwd:definition.codeProject,model:review?.model??'unconfigured',...(externalModels?{effort:review.effort}:{}),preflight:review?.preflight??null,
    disabledSkills:review?.disabledSkills??[],
    ...resolveReviewTimeout(review,protection),
    promptTransport:'stdin',schemaPath:fileURLToPath(new URL('./review-result.schema.json',import.meta.url))};
  if((review!==null||provider)&&!(reviewerRuntime==='codex'?preflightMatches:claudePreflightMatches)(reviewOptions.preflight,reviewOptions))
    throw Object.assign(new Error('tool_preflight_missing'),{code:'tool_preflight_missing',reason:preflightMissingReason(reviewerRuntime,reviewOptions)});
  need(reviewerRuntime!=='claude'||!review||review.disabledSkills.length===0,'invalid_review_config');
  // Preserve P4a's unauthorizable placeholder bytes for existing unconfigured runs.
  const reviewProvider=review?reviewerRuntime:'codex', adapterId=`${reviewProvider}-review-adapter`;
  // Reread role declarations at each boundary; never switch a bound invocation.
  // A session member's review (bound pair checked at construction) is rechecked too.
  // onWorker (provider development, task-runner.mjs) journals the worker's
  // identity right before and right after the spawn; a journal failure kills
  // the new process group like a refused role route does.
  const dispatchSpawn=(role,identity,signal,onWorker=null)=>{
    const configuration=loadConfig({projectRoot:definition.codeProject});
    need(digest(resolveProtectedRuntimes(configuration,runtime))===digest({coderRuntime,reviewerRuntime}),'runtime_selection_mismatch');
    return (cli,args,options)=>{
      onWorker?.({phase:'spawning'});
      const child=spawn(cli,args,options);
      if(Number.isInteger(child.pid)){
        try{onWorker?.({phase:'started',pid:child.pid});
          resolveHostRole({definition,identity,role,signal,runtime,configuration,
          dispatchedRuntime:role==='coder'?coderRuntime:reviewerRuntime});}
        catch(error){child.on('error',()=>{});child.stdin?.on('error',()=>{});
          try{options.detached?process.kill(-child.pid,'SIGKILL'):child.kill('SIGKILL');}catch{}throw error;}
      }
      return child;
    };
  };
  const used=new Set();
  // Host replay (host-replay.mjs) restores the task baseline the runner hands the
  // gate (control.baselineSnapshot). Each attempt's per-requirement report is split
  // off the developer value before it is validated or journaled; it lives in memory
  // only, so a resumed process without it reports the report as missing.
  const requirementReports=new Map();
  const reportKey=identity=>`${identity.taskId}:${identity.attempt}`;
  const replayable=projectExecution!==null&&!definition.codeProjects;
  const declaredTests=taskId=>{try{return declaredTaskScope(definition.specsDir,definition.feature,taskId)?.tests??[];}catch{return [];}};
  // Only a protected single-root run has host checks to replay; any other run
  // keeps its gate request and handoff exactly as before (facts null).
  const hostRuns=(request,control)=>replayable?replayDelivery({codeProject:definition.codeProject,specsDir:definition.specsDir,
    snapshot:control.baselineSnapshot??null,scope:request.scope??definition.scope,
    tests:declaredTests(request.identity.taskId),checkCommands:protection.checkCommands,timeoutMs:protection.timeoutMs,
    identity:request.identity,greenChecks:request.checks,signal:control.signal}):null;
  // The optional legacy gate retains its original policy. A new frozen contract
  // always runs, including when the optional precheck/auto setting is disabled.
  // A failed gate carries a bounded diagnostic through the existing checkpoint
  // reason. It survives restart without becoming approval or recovery authority.
  // A v2 policy may enable the gate durably (it is part of the run fingerprint);
  // the legacy launch flag keeps working for runs created without it.
  // auto: the host answers from the developer's report and its own runs
  // (verification-auto.mjs); precheck: the session answers, seeing the host runs.
  const gateMode=controlPolicy?.verification==='auto'?'auto'
    :options.verificationPrecheck===true||controlPolicy?.verification==='precheck'?'precheck':null;
  const verificationGate=async(request,control)=>{
    const contract=request.acceptanceContract??null;
    if(!gateMode&&!contract)return {satisfied:true}; // original, unprotected run
    const facts=await hostRuns(request,control);
    const report=requirementReports.get(reportKey(request.identity))??null;
    const verdict=gateMode!=='precheck'?autoVerificationVerdict({report,contract,
      facts:facts??notReplayed(definition.codeProjects?'multi_root':'no_host_checks',request.checks)})
      :readVerificationPrecheck(await bridge.call('verification_precheck',
      {...request,codeProject:definition.codeProject,feature:definition.feature,
        scope:request.scope??definition.scope,...(facts?{hostRuns:facts}:{})},control.signal));
    const coverage=contract?acceptanceCoverage(contract,request.checks):null;
    const problems=contract?acceptanceProblems(contract,gateMode==='precheck'?verdict.items:report,facts):[];
    if(coverage&&!coverage.satisfied)problems.push('mandatory checks missing or unverifiable: '+JSON.stringify(coverage));
    if(problems.length){
      try{process.stderr.write(JSON.stringify({diagnostic:'acceptance_contract_failed',task:request.identity.taskId,problems})+'\n');}
      catch{/* presentation never changes the blocking verdict */}
      return {satisfied:false,reason:boundedReason('verification_precheck_failed: ',
        describeAcceptanceProblems(contract,[...new Set([...problems,...(verdict.unsatisfied??[])])]))};
    }
    if(!verdict.satisfied)try{
      process.stderr.write(JSON.stringify({diagnostic:'verification_precheck_failed',
        task:request.identity.taskId,attempt:request.identity.attempt,mode:gateMode,
        unsatisfied:verdict.unsatisfied})+'\n');
    }catch{/* diagnostics never change the verdict */}
    // Advisory only. An enumerated list in the task text whose entries are not
    // all present in the delivery is the cheapest rejection to catch, but
    // wording differs legitimately ("列表为空" vs "空列表"), so this reports and
    // never rejects: the verdict below is the gate's, untouched.
    try{
      const gaps=checklistGaps([request.description,request.verification]
        .filter(text=>typeof text==='string').join('\n'),
        [verdict.evidence??(verdict.items??[]).map(item=>item.evidence).join('\n'),
          deliveredText(definition.codeProject,request.scope??definition.scope)].join('\n'));
      if(gaps.length>0)process.stderr.write(JSON.stringify({diagnostic:'checklist_coverage',
        task:request.identity.taskId,attempt:request.identity.attempt,advisory:true,
        gaps:gaps.map(gap=>({total:gap.total,missing:gap.missing}))})+'\n');
    }catch{/* diagnostics never change the verdict */}
    // The answered items travel to the runner, which binds them into the host
    // handoff the reviewer reads; a failed gate halts before any handoff exists.
    // The host record travels as its own handoff entry (host-replay.mjs), never inside the items.
    return verdict.satisfied?{satisfied:true,items:verdict.items,...(facts?{hostRecord:facts}:{}),...(coverage?{coverage}:{})}
      :{satisfied:false,reason:boundedReason('verification_precheck_failed: ',verdict.unsatisfied??['门禁未记录具体缺项'])};
  };
  const outerTimeoutMs=provider?protection.timeoutMs:(options.callTimeoutMs??DEFAULT_CALL_TIMEOUT_MS);
  // 当前会话运行默认 30 分钟；--call-timeout-minutes 可放宽到 60 分钟（设备检查）。首条 journal 记录保留创建时的值，
  // 普通当前会话运行恢复时用本次传入值，不得低于创建值（durable-runner-state.mjs sameRunnerConfig）
  const progress=(request,control,stage,run,selectedRuntime=runtime)=>withHostProgress({definition,
    identity:request.identity,runtime:selectedRuntime,stage,signal:control.signal},run);
  const execution={configuration,timeoutMs:outerTimeoutMs,excludedContexts:[durableHostContextId],applicableAgentFiles:[],
    onChecksReused:({identity,checkCount})=>recordCheckReuse({definition,identity,runtime,checkCount}),
    ...(verificationGate?{verificationGate:(request,control)=>progress(request,control,'verifying',()=>verificationGate(request,control))}:{}),
    ...(bootstrap?{bootstrap}:{}),
    ...(provider&&!controlPolicy?{developmentAttempt:provider.attempt}:{}),
    ...(workflow?createHostWorkflowCapabilities({definition,configuration:workflow,bridge,allowQa,runtime,protectedExecution:protection!==null,bootstrap,parallelMember:deferMemberQa,controlPolicy})
      :controlPolicy?createImplicitQaDecision({definition,bridge,parallelMember:deferMemberQa,controlPolicy}):{}),
    ...(options.qaLogHome?{qaLogHome:options.qaLogHome}:{}),
    developer:{provider:coderRuntime,requestedModel:provider?.model??'current-session',contextId:author,run:async(request,control)=>{
      const bound=(coderRuntime==='codex'?readCodexDeveloperRequest:readClaudeDeveloperRequest)(request);
      if(provider){
        need((controlPolicy?[1,2].includes(bound.identity.attempt):bound.identity.attempt===provider.attempt)
          &&digest({...bound.identity,attempt:1})===digest(definition.identity),'invalid_development_attempt');
        need(!used.has(bound.invocationId),'duplicate_dispatch');used.add(bound.invocationId);
      }
      const route=provider?null:resolveHostRole({definition,identity:bound.identity,role:'coder',signal:control.signal,runtime});
      const allowSymlinks=control.allowSymlinks===true;
      let developerUsage=null;const developerLog=executionPolicy&&provider?createNativeUsageLog({definition,request:bound,provider:coderRuntime,role:'developer'}):null;
      const processWorker=provider?(coderRuntime==='codex'?codexDeveloperWorker:claudeDeveloperWorker)({
        ...(developerLog?{onUsageClaim:()=>developerLog.claimed(),onUsage:value=>{developerUsage=value;}}:{}),
        cwd:definition.codeProject,model:provider.model,reviewAccounting:bound.payload.reviewAccounting,...(externalModels?{effort:provider.effort}:{}),timeoutMs:protection.timeoutMs,
        ...(coderRuntime==='codex'?{specsRoot:definition.specsDir}:{allowSymlinks}),
        spawnProcess:dispatchSpawn('coder',bound.identity,control.signal,typeof control.onWorker==='function'?control.onWorker:null)}):null;
      const splitReport=response=>{
        if(response?.status!=='succeeded')return response;
        const split=splitRequirementReport(response.value);
        requirementReports.set(reportKey(bound.identity),split.items);
        if(split.items==='invalid')try{process.stderr.write(JSON.stringify({diagnostic:'requirement_report_invalid',
          task:bound.identity.taskId,attempt:bound.identity.attempt,problem:split.problem})+'\n');}catch{/* diagnostics never change the result */}
        return {...response,value:split.value};
      };
      const worker=async({prompt})=>{
        if(provider&&coderRuntime==='codex'){
          if(documentationPaths.length)prompt=prefixedCodexDeveloperPrompt(
            'Synchronize approved documentation inside this invocation: '+JSON.stringify(documentationPaths)+'\n',prompt,
            buildReducedDeveloperPrompt(bound,'codex'));
          const response=splitReport(await processWorker({prompt},control));
          developerLog?.complete(developerUsage??{usage_state:'unavailable'},response.status==='succeeded'?'success':response.status==='cancelled'?'cancelled':'error');
          return response;
        }
        const expected=projectExecution?projectExecution.expected(bound.payload.scope,allowSymlinks):null;
        if(protection){
          prompt+=protectedTextInstructions;
          if(allowSymlinks)prompt+=' For a link, return {path,beforeSha256,symlink} with a relative target inside its code root. Delete links with content:null.';
          if(!parallelMember&&documentationPaths.length&&isFinalCmAiTask({specsDir:definition.specsDir,codeProject:definition.codeProject,
            feature:definition.feature,taskId:bound.identity.taskId,featureSelection:definition.featureSelection?.feature}))prompt+=' Include necessary documentation synchronization in the same edits: '+JSON.stringify(documentationPaths);
        }
        const response=splitReport(provider?await processWorker({prompt:prompt+'\n'+JSON.stringify({editMode:'protected-text-v1',expected})},control):json(await bridge.call('develop',{request:bound,prompt,codeProject:definition.codeProject,route,
          ...(definition.codeProjects?{codeProjects:resolveCodeProjects(definition.codeProject,definition.codeProjects),
            projectInstructions:definition.codeProjects.map(root=>({codeProject:root,files:readProjectInstructionContext(root)}))}:{}),
          ...(allowSymlinks?{allowSymlinks}:{}),
          ...(protection?{editMode:'protected-text-v1',expected}: {})},control.signal)));
        if(provider)developerLog?.complete(developerUsage??{usage_state:'unavailable'},response.status==='succeeded'?'success':response.status==='cancelled'?'cancelled':'error');
        if(response.status==='succeeded'){
          const edits=[];
          try{
            shape(response,['status','value',...(protection?['edits']:[]),...(provider?['providerThread']:[])]);
            if(provider){const {providerThread,...proposal}=response;id(providerThread);validateClaudeProposal(proposal,{allowSymlinks,reviewAccounting:bound.payload.reviewAccounting});}
            if(protection){
              // Complete local validation precedes every protected write.
              validateDeveloperValue(response.value,bound);
              need(Array.isArray(response.edits),'protected_edit_invalid');
              if(response.value.outcome==='blocked')need(response.edits.length===0,'protected_edit_invalid');
              const seen=new Set();
              for(const edit of response.edits){
                validateProtectedEdit(edit,allowSymlinks);
                need(bound.payload.scope.includes(edit.path)&&!seen.has(edit.path),'out_of_scope');seen.add(edit.path);
                // Reuse a previous proposal only when its exact output is
                // already present. A stale proposal never overwrites drift.
                if(edit.beforeSha256!==expected[edit.path]){
                  const after=protectedEditDigest(edit);
                  need(after===expected[edit.path],'protected_edit_stale');
                }else edits.push(edit);
              }
            }
          }catch(error){
            if(error.code==='review_response_invalid')return {status:'failed',code:error.code,reason:error.reason};
            return {status:'failed',code:error.code==='protected_edit_stale'?'protected_edit_stale':'invalid_result',reason:error.code??'invalid_input'};
          }
          if(protection&&response.value.outcome!=='blocked'){
            if(bound.payload.specification)verifySpecificationMaterial({specificationRoot:definition.specsDir,
              specification:bound.payload.specification,identity:bound.identity});
            // The applying sandbox subprocess is journaled like the worker (V9).
            try{await projectExecution.commit({scope:bound.payload.scope,
              edits,expected,allowSymlinks,identity:bound.identity,signal:control.signal,
              ...(typeof control.onWorker==='function'?{onApply:event=>control.onWorker(event)}:{})});}
            catch(error){
              // This code is emitted by the pre-write expected-hash check.
              // Sandbox execution/partial-write failures stay ambiguous.
              if(error.code==='protected_edit_stale')return {status:'failed',code:'protected_edit_stale'};
              if(allowSymlinks&&['invalid_symlink_target','unsupported_path','protected_edit_invalid'].includes(error.code))
                return {status:'failed',code:'invalid_result',reason:error.code};
              throw error;
            }
          }
          // CLI session identity comes from the observed process stream; current
          // conversation responses retain the declared host context.
          return {status:response.status,value:response.value,providerThread:provider?response.providerThread:hostContextId};
        }
        if(provider){const {providerThread,...failure}=response;shape(failure,['status','code']);return failure;}
        shape(response,['status','code',...(bound.payload.reviewAccounting===1&&response.code==='review_response_invalid'&&Object.hasOwn(response,'reason')?['reason']:[])]);return response;
      };
      return progress(bound,control,'developing',()=>createDeveloperRun({worker,provider:coderRuntime,requestedModel:provider?.model??'current-session',
        protectedCurrentSession:protection!==null&&provider===null})(bound,control),coderRuntime);
    }},
    check:(request,control)=>progress(request,control,'checking',({operationId:checkBatchId})=>{
      if(check)return check(request,{signal:control.signal,checkBatchId});
      const route=resolveHostRole({definition,identity:request.identity,role:'tester',signal:control.signal,runtime});
      return bridge.call('check',{...request,codeProject:definition.codeProject,
        scope:request.scope??definition.scope,requirements:definition.requirements,route,checkBatchId},control.signal);
    }),
    // The process adapter records observed reviewer events. Preflight checks capability.
    reviewers:[{id:'reviewer',adapterId,provider:reviewProvider,requestedModel:reviewOptions.model,
      allowed:true,available:true,contexts:reviewContexts,
      run:(request,control)=>{
        need(review!==null,'review_configuration_required');
        let observedUsage=null;const usageLog=executionPolicy?createNativeUsageLog({definition,request,provider:reviewerRuntime,role:'reviewer'}):null;
        const selectedOptions={...reviewOptions,...(request.payload?.reviewAccounting===1?{
          reviewAccounting:1,schemaPath:reviewResultSchemaPath(1)}:{}),...(usageLog?{onUsageClaim:()=>usageLog.claimed(),onUsage:value=>{observedUsage=value;}}:{}),...(provider||sessionMember&&options.reviewRuntime!==undefined?{spawnProcess:dispatchSpawn('reviewer',request.identity,control.signal)}:{})};
        return progress(request,control,'review_starting',async observation=>{
          const observedControl={...control,onEvent:event=>{
            control.onEvent(event);
            if(event.event==='thread.started')observation.reviewStarted();
          }};
          // Without a CM Pro login this returns the worker itself (pro-client.mjs).
          const worker=withProReviewPrompt((reviewerRuntime==='codex'?codexWorker:claudeWorker)(selectedOptions),{reviewerRuntime,request,definition});
          const result=await (reviewerRuntime==='codex'?createCodexReviewRun:createClaudeReviewRun)(worker,executionPolicy)(request,observedControl);
          usageLog?.complete(observedUsage??{usage_state:'unavailable'},result.status==='succeeded'?'success':result.status==='cancelled'?'cancelled':'error');
          return result;
        },reviewerRuntime);
      }}],
    reviewInvocation:{developerThreadId:author,excludedThreadIds:[durableHostContextId],hostContextId,
      // Not journaled (unlike timeoutMs above), so a resumed run may raise it.
      timeoutMs:reviewRaceTimeout(outerTimeoutMs,reviewOptions.timeoutMs)},
  };
  if(definition.codeProjects)execution.applicableAgentFiles=[...new Set([...execution.applicableAgentFiles,
    ...codeProjectInstructionPaths(codeProjectPaths(definition.codeProject,definition.codeProjects))
      .filter(file=>file!=='AGENTS.md'&&fs.existsSync(path.join(definition.codeProject,file)))])];
  if(protection){freeze(execution);protectedConversations.set(execution,freeze({codeProject:definition.codeProject,
    specsRoot:definition.specsDir,definitionDigest:digest(definition)}));}
  if(externalModels||executionPolicy){freeze(execution);externalConversations.set(execution,digest(definition));}
  return execution;
}

// Which side reviews and how to regenerate its diagnostic (2026-12-01 probe: the batch
// stopped at tool_preflight_missing with neither). Names only facts the host already holds.
export function preflightMissingReason(reviewerRuntime,{preflight,model,effort}){
  const madeFor=preflight?.provider==='claude'?'claude':typeof preflight?.cli_model==='string'?'codex':null;
  const why=preflight==null?'review-config 里没有预检回执'
    :preflight.passed!==true?'review-config 里的预检没有通过'
    :madeFor&&madeFor!==reviewerRuntime?`review-config 里的预检是给 ${madeFor} 做的`
    :`review-config 里的预检与本次审查条件不一致（审查模型 ${model}、本运行的代码根与审查选项须与预检时相同）`;
  // External-model runs carry an effort and preflight their frozen pair instead of a free model;
  // a pair frozen from a custom file needs that same file, not today's user default.
  const command=effort!==undefined
    ?`--external-provider ${reviewerRuntime} --external-models-config {写着这组值的配置文件}（预检读的是这份文件里 ${reviewerRuntime} 的模型与强度，必须等于本运行冻结的模型 ${model}、强度 ${effort}；`
      +'创建时用的那份文件没改过就直接用它，用户默认配置后来改过就另写一份，否则恢复时以 external_model_configuration_conflict 拒绝）'
    :`--review-model ${model==='unconfigured'?'{审查模型}':model} --runtime ${reviewerRuntime}`;
  const base=`审查端是 ${reviewerRuntime}，${why}。用同一代码根的单任务运行定义重新预检：`
    +`cm-ai-host.mjs preflight --config {单任务运行定义.json} ${command}，`
    +'把输出原样存为 review-config 后重新启动；另一端的预检不能复用，也不要手改 passed 或指纹';
  // Only append when the whole stays well inside the 8192-byte reason bound (a batch adds its own note),
  // so an unusually long model name never makes the original reason disappear.
  const diagnosis=reviewerRuntime==='claude'?claudeProbeDiagnosis({preflight}):null;
  const combined=diagnosis?`${base}。${diagnosis}`:base;
  return Buffer.byteLength(combined,'utf8')<=7000?combined:base;
}
