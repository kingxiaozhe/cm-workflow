import {reviewAccountingEnabled,validateReviewResponses} from './review-accounting.mjs';
import {DEVELOPER_REVIEW_ACCOUNTING} from './review-accounting-schema.mjs';
// Approved bootstrap instruction task, inside the original develop effect.
// A factory capability owns only init's fixed paths; never a developer grant.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {cmInitRuleTargets,generateCmInitDraft,validateCmInitSelection} from '../cm-init/draft-generation.mjs';
import {inspectCmInitDraft,readCmInitSource} from '../cm-init/draft-inspection.mjs';
import {replaceSessionFile} from '../cm-prd/session.mjs';
import {readReviewSourceFiles,readReviewBaseline} from './review-package.mjs';
import {inspectCmAiBootstrapTask,identifyApprovedBootstrapFeature,parseFeatureTaskText} from './cm-ai-admission.mjs';
import {approvedTaskGrammar} from '../spec-task-line.mjs';
import {readCommittedRuleBasis} from './committed-rule-basis.mjs';
import {readProjectInstructionContext,createCmAiTaskLearningApplication,createCmAiTaskLearningRetrospective} from './cm-ai-context-refresh.mjs';
import {validateDeveloperScope,readDeveloperRequest} from './developer-adapter.mjs';
import {digest,json,shape,need,freeze,validIdentity,hex,requestFor,terminalFor,boundedReason} from './effect-contract.mjs';

const capabilities=new WeakMap();
const categories=['commands','globs','file_references','constraint_preservation','rule_applicability'];
const sha=bytes=>bytes===null?null:createHash('sha256').update(bytes).digest('hex');
const same=(a,b)=>need(digest(a)===digest(b),'bootstrap_binding_changed');
const learningSection=source=>/^## 项目教训[ \t]*\r?$/gmu.test(source);
const canonical=root=>need(typeof root==='string'&&path.isAbsolute(root)&&fs.realpathSync(root)===root
  &&fs.lstatSync(root).isDirectory(),'bootstrap_root_invalid');

export function committedBootstrapBasis({specsDir,codeProject,feature,taskId,instructionPaths,requireCleanIndex=true}){
  const parsed=parseFeatureTaskText(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),
    {allowDependencyPunctuation:true,grammar:approvedTaskGrammar(specsDir)});
  need(!parsed.error,'bootstrap_task_required');
  const index=parsed.tasks.findIndex(task=>task.id===taskId);
  const priorRules=index>0&&parsed.tasks.slice(0,index).some(task=>task.completed&&!task.dropped
    &&/(?:cm-init|\.claude\/|AGENTS\.md)/i.test(task.description)
    &&/(?:生成|规范|规则|instruction|rules|generate)/i.test(task.description));
  return priorRules?readCommittedRuleBasis(codeProject,instructionPaths,{requireCleanIndex}):undefined;
}

export function mergeBootstrapAgents(existing,generated,{refresh=false}={}){
  need(typeof existing==='string'&&typeof generated==='string','bootstrap_instruction_conflict');
  if(!existing)return generated;
  const heading=/^## 项目教训[ \t]*\r?$/gmu.exec(existing);
  if(!heading){need(refresh||generated.includes(existing),'bootstrap_instruction_conflict');return generated;}
  const next=/^## [^\r\n]+\r?$/gmu;
  next.lastIndex=heading.index+heading[0].length;
  const end=next.exec(existing)?.index??existing.length;
  const section=existing.slice(heading.index,end);
  const before=existing.slice(0,heading.index),after=existing.slice(end);
  need(refresh||(!before||generated.includes(before))&&(!after||generated.includes(after)),'bootstrap_instruction_conflict');
  if(generated.includes(section))return generated;
  need(!/^## 项目教训[ \t]*\r?$/gmu.test(generated),'bootstrap_instruction_conflict');
  return generated+(generated.endsWith('\n')?'':'\n')+'\n'+section;
}

export function readBootstrapEvidence(raw,configuration,identity){
  const value=json(raw);
  shape(value,['version','workflow','phase','identity','invocationId','configurationDigest','files','contextFiles','evidenceDigest']);
  need(value.version===1&&value.workflow==='cm-ai'&&value.phase==='bootstrap_instructions','bootstrap_evidence_invalid');
  validIdentity(value.identity);same(value.identity,identity);same(value.configurationDigest,digest(configuration));
  need(typeof value.invocationId==='string'&&value.invocationId.length>0,'bootstrap_evidence_invalid');
  need(Array.isArray(value.files)&&value.files.length===configuration.instructionPaths.length,'bootstrap_evidence_invalid');
  same(value.files.map(file=>file.path),configuration.instructionPaths);
  for(const file of value.files){shape(file,['path','beforeSha256','afterSha256']);
    if(file.beforeSha256!==null)hex(file.beforeSha256);hex(file.afterSha256);}
  need(Array.isArray(value.contextFiles),'bootstrap_evidence_invalid');
  for(const file of value.contextFiles){shape(file,['scope','path','sha256']);need(file.scope==='project','bootstrap_evidence_invalid');hex(file.sha256);}
  for(const file of value.files)need(value.contextFiles.some(item=>item.path===file.path&&item.sha256===file.afterSha256),'bootstrap_context_missing');
  const {evidenceDigest,...body}=value;same(evidenceDigest,digest(body));return value;
}

// Journal validation consumes data only. Callback provenance is checked at
// construction by bootstrapConfiguration, never inferred from this descriptor.
export function validateBootstrapReviewPackage(pkg,evidence,configuration,identity,writeback){
  const value=readBootstrapEvidence(evidence,configuration,identity);
  for(const file of value.files){
    const change=pkg.changes.find(item=>item.path===file.path);
    const expected=file.path==='AGENTS.md'&&writeback.outcome==='written'?writeback.agentsFile.sha256:file.afterSha256;
    need(pkg.scope.includes(file.path),'bootstrap_review_mismatch');
    if(change!==undefined){
      // The package covers the whole delivery against the run's original
      // baseline. Both a new attempt and a same-attempt retry may start from
      // already-written rules. Write admission checks that starting content;
      // package validation binds the final bytes, not this effect's before hash.
      need(change.after?.sha256===expected,'bootstrap_review_mismatch');
    }else need(pkg.unchangedScope?.some(item=>item.path===file.path&&item.sha256===expected),
      'bootstrap_review_mismatch');
  }
  return value;
}

export function bootstrapConfiguration(capability,{root,identity,scope,feature}){
  const configuration=capabilities.get(capability);need(configuration,'bootstrap_capability_required');
  same(configuration.codeProject,root);same(configuration.identity, {...identity,attempt:1});
  same(configuration.scope,scope);need(feature===configuration.feature
    &&feature===identifyApprovedBootstrapFeature([configuration.feature]),'bootstrap_task_required');return configuration;
}

export function createHostBootstrap({definition,workflowRoot,selection,bridge,allowWrite}){
  const data=json(definition);validIdentity(data.identity);need(data.identity.attempt===1
    &&data.feature===identifyApprovedBootstrapFeature(data.specsDir),'bootstrap_task_required');
  canonical(data.codeProject);canonical(data.specsDir);canonical(workflowRoot);
  need(typeof bridge?.call==='function'&&typeof allowWrite==='boolean','bootstrap_configuration_invalid');
  // Construction is non-writing and may occur during resume. Only the runner's
  // validated original empty baseline permits an in-progress scaffold below.
  const selected=inspectCmAiBootstrapTask({specsDir:data.specsDir,codeProject:data.codeProject,taskId:data.identity.taskId},true);
  const mode=selected.mode,choice=mode==='scaffold'?null:validateCmInitSelection(selection);
  const instructionPaths=mode==='scaffold'?[]:cmInitRuleTargets(choice);
  const committedBasis=mode==='instructions'?committedBootstrapBasis({specsDir:data.specsDir,
    codeProject:data.codeProject,feature:data.feature,taskId:data.identity.taskId,instructionPaths,
    requireCleanIndex:false}):undefined;
  need(Array.isArray(data.scope)&&new Set(data.scope).size===data.scope.length
    &&instructionPaths.every(file=>data.scope.includes(file)),'bootstrap_scope_required');
  const businessScope=data.scope.filter(file=>!instructionPaths.includes(file));
  if(businessScope.length)validateDeveloperScope(businessScope);
  for(const file of instructionPaths){const target=path.join(data.codeProject,file);
    need(target!==data.specsDir&&!target.startsWith(data.specsDir+path.sep),'bootstrap_specs_overlap');}
  const bootstrapRequirements={specsRoot:data.specsDir,feature:data.feature,
    files:readReviewSourceFiles(data.specsDir,[`${data.feature}/requirements.md`,`${data.feature}/design.md`])};
  const policyDigest=digest(instructionPaths.slice(2).map(file=>{
    const relative='templates/rules/'+path.basename(file);return [relative,sha(readCmInitSource(workflowRoot,relative))];}));
  const configuration=json({version:1,mode,codeProject:data.codeProject,specsDir:data.specsDir,feature:data.feature,
    identity:data.identity,scope:data.scope,businessScope,instructionPaths,workflowRoot,selection:choice,policyDigest,bootstrapRequirements,
    ...(committedBasis!==undefined?{committedBasisRequired:true,committedBasis}:{})});
  const used=new Set();
  const admission=baseline=>{
    const original=readReviewBaseline(baseline);
    same(original.bootstrapRequirements,bootstrapRequirements);
    if(mode==='scaffold')need(original.files.length===0,'bootstrap_original_not_empty');
    return inspectCmAiBootstrapTask({specsDir:data.specsDir,codeProject:data.codeProject,taskId:data.identity.taskId},mode==='scaffold').admission;
  };
  const instructionBaseline=({identity,previous=null,previousWriteback=null})=>{
    need(mode==='instructions','bootstrap_task_required');
    if(committedBasis===null){
      const error=new Error('bootstrap_instruction_conflict');error.code='bootstrap_instruction_conflict';
      error.paths=instructionPaths;throw error;
    }
    if(committedBasis!==undefined){
      const current=readCommittedRuleBasis(data.codeProject,instructionPaths);
      if(digest(current)!==digest(committedBasis)){
        const error=new Error('bootstrap_instruction_conflict');error.code='bootstrap_instruction_conflict';
        error.paths=instructionPaths;throw error;
      }
    }
    const retry=previous!==null&&previous.identity?.attempt===identity.attempt;
    const prior=previous===null?null:readBootstrapEvidence(previous,configuration,
      {...identity,attempt:retry?identity.attempt:identity.attempt-1});
    need(identity.attempt===1?prior===null||retry:prior!==null,'bootstrap_prior_evidence_required');
    const originals=instructionPaths.map(file=>({path:file,bytes:readCmInitSource(data.codeProject,file)}));
    const conflicts=[];
    for(const file of originals){
      const initial=configuration.committedBasisRequired
        ?configuration.committedBasis.files.find(item=>item.path===file.path).sha256
        :file.path==='AGENTS.md'&&file.bytes!==null
          &&learningSection(new TextDecoder('utf8',{fatal:true}).decode(file.bytes))?sha(file.bytes):null;
      const expected=file.path==='AGENTS.md'&&prior!==null&&previousWriteback?.outcome==='written'
        ?previousWriteback.agentsFile.sha256:prior?.files.find(item=>item.path===file.path).afterSha256??initial;
      if(sha(file.bytes)!==expected)conflicts.push(file.path);
    }
    if(conflicts.length){const error=new Error('bootstrap_instruction_conflict');error.code='bootstrap_instruction_conflict';
      error.paths=conflicts;throw error;}
    return {originals,prior};
  };
  const capability={configuration,inspectAdmission:admission,assertInstructionBaseline:instructionBaseline,
    assertWriteAuthorized(){need(allowWrite,'bootstrap_write_authorization_required');},
    async run(request,control,develop,{previous=null,previousWriteback=null,baseline,verificationFailed=null}={}){
    need(allowWrite,'bootstrap_write_authorization_required');
    need(!control.signal.aborted,'cancelled');
    same({...request.identity,attempt:1},data.identity);same(request.payload.scope,data.scope);
    need(!used.has(request.invocationId),'bootstrap_dispatch_unknown');
    const currentAdmission=admission(baseline);
    need(currentAdmission.nextTask?.feature===data.feature&&currentAdmission.nextTask.id===request.identity.taskId,'bootstrap_task_required');
    // A revision binds to the previous attempt's evidence. A retryable develop
    // block after this effect wrote the rules (develop_checks_not_passed) retries
    // the same attempt, so it binds to that attempt's own recorded evidence.
    const {originals}=mode==='instructions'?instructionBaseline({identity:request.identity,previous,previousWriteback})
      :{originals:instructionPaths.map(file=>({path:file,bytes:readCmInitSource(data.codeProject,file)}))};
    used.add(request.invocationId);
    const current=()=>{
      canonical(data.codeProject);
      if(committedBasis!==undefined)need(digest(readCommittedRuleBasis(data.codeProject,instructionPaths))
        ===digest(committedBasis),'bootstrap_instruction_conflict');
      for(const file of originals)need(sha(readCmInitSource(data.codeProject,file.path))===sha(file.bytes),'bootstrap_instruction_conflict');
    };
    let response=null;
    const accounting=reviewAccountingEnabled(request.payload);
    const instructionAccounting=accounting&&mode==='instructions';
    const accountInVerification=instructionAccounting&&businessScope.length===0;
    if(businessScope.length){
      const {requestDigest,...body}=request;
      const scoped=requestFor({...body,payload:{...request.payload,scope:businessScope,
        requirements:[...request.payload.requirements,...bootstrapRequirements.files],
        ...(instructionAccounting?{reviewResponseScope:data.scope}:{})}});
      readDeveloperRequest(scoped,request.provider);
      response=terminalFor(await develop(scoped,control),scoped);
      if(response.status!=='succeeded')return terminalFor(response,request);
    }
    if(mode==='scaffold'){
      need(response!==null,'bootstrap_business_scope_required');
      // The scaffold still cannot create project instructions. Native workers
      // enforce this; the host also rejects an inconsistent synthetic result.
      need(readProjectInstructionContext(data.codeProject).length===0,'bootstrap_instruction_conflict');
      return terminalFor(response,request);
    }
    current();need(!control.signal.aborted,'cancelled');
    const generated=await generateCmInitDraft({project:data.codeProject,workflowRoot,selection:choice},{signal:control.signal,
      generate:(payload,signal)=>bridge.call('init_generate',{...payload,bootstrap:{identity:request.identity,
        invocationId:request.invocationId,requirements:[...request.payload.requirements,...bootstrapRequirements.files],
        priorReview:request.payload.priorReview}},signal)});
    need(generated.status==='draft_generated'&&generated.inspection.status==='structurally_checked','bootstrap_generation_blocked');
    const agentsBefore=originals.find(file=>file.path==='AGENTS.md').bytes;
    const documents=generated.documents.map(document=>document.path==='AGENTS.md'
      ?{path:document.path,content:mergeBootstrapAgents(agentsBefore?.toString('utf8')??'',document.content,
        {refresh:committedBasis!==undefined})}:document);
    const inspection=inspectCmInitDraft({project:data.codeProject,documents,selection:choice});
    need(inspection.status==='structurally_checked','bootstrap_generation_blocked');
    const verified=json(await bridge.call('init_verify',{project:data.codeProject,selection:choice,documents,
      inspection,categories,learningInput:request.payload.learningInput,
      instructions:'Verify every generated instruction against the approved bootstrap selection and current project. Do not write files, install or dispatch providers. Return {checks,constraintChanges,application,retrospective}; checks use status/evidence. Application and retrospective use the original developer Learning response fields. Unverified assertions block. This is host verification, not independent Review.'
        +(accountInVerification?DEVELOPER_REVIEW_ACCOUNTING:''),
      ...(accountInVerification?{reviewAccounting:1,priorReview:request.payload.priorReview,scope:data.scope}:{})},control.signal));
    shape(verified,['checks','constraintChanges','application','retrospective',
      ...(accountInVerification&&Object.hasOwn(verified,'reviewResponses')?['reviewResponses']:[])]);shape(verified.checks,categories);
    const unverified=[];
    for(const name of categories){const check=verified.checks[name];shape(check,['status','evidence']);
      need(typeof check.status==='string'&&typeof check.evidence==='string','bootstrap_verification_blocked');
      if(!['verified','not_applicable'].includes(check.status)||!check.evidence.trim())
        unverified.push(`${name}: ${check.status}; ${check.evidence.trim()||'(no evidence)'}`);}
    // A well-formed verify that does not pass is a determinate answer, not an
    // unknown effect: nothing has been written yet (writes follow below), so the
    // same attempt redoes generation and verification against the evidence it
    // started from. Only the runner's callback may carry the bounded reason.
    if(unverified.length){
      need(typeof verificationFailed==='function','bootstrap_verification_blocked');
      current();verificationFailed(boundedReason('bootstrap_verification_failed: init_verify 未通过的核验组：',unverified,
        '。规范尚未写入；按证据修正项目或生成内容后恢复运行，本轮重新生成并核验'));
      return terminalFor({version:1,invocationId:request.invocationId,contextId:request.contextId,provider:request.provider,
        effectiveModel:response?.effectiveModel??'host-bootstrap',status:'failed',accepted:true,
        ...(response?.providerThreadId?{providerThreadId:response.providerThreadId}:{}),
        result:{code:'bootstrap_verification_failed',reason:'bootstrap_verification_failed'}},request);
    }
    need(Array.isArray(verified.constraintChanges)&&verified.constraintChanges.length===0,'bootstrap_constraint_confirmation_required');
    let reviewResponses=response?.result?.reviewResponses??null;
    if(accountInVerification)try{
      reviewResponses=validateReviewResponses({outcome:'implemented',reviewResponses:verified.reviewResponses},request.payload);
    }
    catch(error){
      if(error.code!=='review_response_invalid')throw error;
      return terminalFor({version:1,invocationId:request.invocationId,contextId:request.contextId,provider:request.provider,
        effectiveModel:response?.effectiveModel??'host-bootstrap',status:'failed',accepted:true,
        ...(response?.providerThreadId?{providerThreadId:response.providerThreadId}:{}),
        result:{code:error.code,reason:error.reason}},request);
    }
    const learning=request.payload.learningInput;
    need(learning?.feature===data.feature,'bootstrap_learning_required');
    shape(verified.application,['status','note']);shape(verified.retrospective,['status','candidates','reason']);
    const binding={feature:learning.feature,identity:request.identity,learningDigest:learning.learningDigest};
    const application=createCmAiTaskLearningApplication({...binding,...verified.application});
    const retrospective=createCmAiTaskLearningRetrospective({...binding,...verified.retrospective});
    current();need(!control.signal.aborted,'cancelled');
    same(inspectCmInitDraft({project:data.codeProject,documents}).changes,inspection.changes);
    // All targets are prechecked before the first write. Interruption stays in
    // the runner's original unknown develop effect, never an automatic retry.
    for(const document of documents){
      need(!control.signal.aborted,'cancelled');canonical(data.codeProject);
      let parent=data.codeProject;
      for(const part of document.path.split('/').slice(0,-1)){
        parent=path.join(parent,part);try{fs.mkdirSync(parent,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
        canonical(parent);
      }
      const before=originals.find(file=>file.path===document.path).bytes;
      replaceSessionFile(data.codeProject,document.path,before===null?null:new TextDecoder('utf8',{fatal:true}).decode(before),document.content);
    }
    const after=inspectCmInitDraft({project:data.codeProject,documents});
    need(after.status==='structurally_checked'&&after.changes.every(file=>file.action==='unchanged'),'bootstrap_write_unknown');
    const contextFiles=readProjectInstructionContext(data.codeProject).map(({content,...file})=>file);
    // Optional module rules must be reachable through the generated entry.
    const evidenceBody={version:1,workflow:'cm-ai',phase:'bootstrap_instructions',identity:request.identity,
      invocationId:request.invocationId,configurationDigest:digest(configuration),
      files:instructionPaths.map(file=>{const change=inspection.changes.find(item=>item.path===file);
        return {path:file,beforeSha256:change.beforeSha256,afterSha256:change.afterSha256};}),contextFiles};
    const bootstrap=readBootstrapEvidence({...evidenceBody,evidenceDigest:digest(evidenceBody)},configuration,request.identity);
    return terminalFor({version:1,invocationId:request.invocationId,contextId:request.contextId,provider:request.provider,
      effectiveModel:response?.effectiveModel??'host-bootstrap',status:'succeeded',accepted:true,
      ...(response?.providerThreadId?{providerThreadId:response.providerThreadId}:{}),
      result:{outcome:'implemented',application,retrospective,bootstrap,...(accounting?{reviewResponses}:{})}},request);
  }};
  freeze(capability);capabilities.set(capability,configuration);return capability;
}
