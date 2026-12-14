import {inspectVerificationDiagnostic,splitVerificationResult,verificationCallbackFailure,inspectResultWithFailureDiagnostic} from './review-verification-diagnostic.mjs';
import {validStderrTail} from '../cm-ai/review-stderr-tail.mjs';
import {readReviewVerification,inspectReviewVerificationEvidence} from './review-verification-contract.mjs';
import {readExecutionPolicy} from '../cm-ai/execution-policy.mjs';
import {inspectFixReconciledResult} from './review-reconciliation.mjs';
// Existing V3 grants and standard implementation-review observations only.
// The owning execution store registers callbacks; this module issues no receipt.
import {randomUUID} from 'node:crypto';
import {types} from 'node:util';
import {digest,json,need,shape,requestFor,validIdentity,failureCode} from '../cm-ai/effect-contract.mjs';
import {readReviewPackage} from '../cm-ai/review-package.mjs';
import {validateReviewDispatchGrant} from '../cm-ai/durable-runner-state.mjs';
import {inspectProviderReview} from '../cm-ai/provider-review-observation.mjs';
import {validateCauseReviewer,fixHostContexts} from './cause-invocation.mjs';
import {inspectFixWalkthrough} from './walkthrough.mjs';
import {inspectFixRegressionFailure} from './regression-evidence.mjs';

// Preserve old persisted configuration bytes: reuse its reviewer model settings,
// never its cause-review authority or actual provider thread.
export function fixFinalReviewConfiguration(configuration,causeThread=null){
  const hosts=fixHostContexts(configuration);
  const base=validateCauseReviewer(configuration.causeReview,hosts);
  return {...(Object.hasOwn(configuration,'reviewVerification')?{reviewVerification:readReviewVerification(configuration.reviewVerification)}:{}),...(configuration.executionPolicy?{executionPolicy:readExecutionPolicy(configuration.executionPolicy)}:{}),...(configuration.externalModels?{externalModels:configuration.externalModels}:{}),hostContextId:configuration.hostContextId,...(hosts.length>1?{hostContextIds:hosts}:{}),
    reviewer:{...base,reviewerId:'fix-final-reviewer',
    adapterId:`${base.provider}-review-adapter`,contextId:'fix-final-review-context',
    excludedThreadIds:[...new Set([...base.excludedThreadIds,...(Array.isArray(causeThread)?causeThread:causeThread?[causeThread]:[])])]}};
}

function expectation(request,configuration){
  const hosts=fixHostContexts(configuration);
  return {request,developerThreadId:hosts[0],
    excludedThreadIds:[...configuration.reviewer.excludedThreadIds,...hosts.slice(1),request.contextId]};
}

// Immediate diagnostics only, never approval or replay evidence. Do not expose
// exception messages, provider text, arbitrary event labels or accessors.
function reviewDiagnostic(phase,error,event=null){
  let code=failureCode(error);
  try{
    const descriptor=error&&Object.getOwnPropertyDescriptor(error,'code');
    if(descriptor&&Object.hasOwn(descriptor,'value')&&['observation_invalid','observation_binding',
      'observation_context','final_context_mismatch','final_registration_mismatch','final_sync_registration_required'].includes(descriptor.value))code=descriptor.value;
  }catch{/* Uninspectable errors remain execution_error. */}
  const result={phase,code};
  if(phase==='event'){
    result.event=['thread.started','turn.started','item.started','item.updated','item.completed','turn.completed',
      'turn.failed','error','process_closed'].includes(event?.event)?event.event:'other';
    result.itemType=event?.item_type===null?null:['agent_message','reasoning','command_execution','error'].includes(event?.item_type)?event.item_type:'other';
  }
  return result;
}
export function inspectFixFinalRegistration(raw,configuration,options){
  const value=json(raw,12*1024*1024);shape(value,['request','authorizationAt','registeredAt','grant']);
  const reviewer=validateCauseReviewer(configuration.reviewer,fixHostContexts(configuration),configuration.reviewFeedback?35:34),request=value.request;
  need(request.provider===reviewer.provider&&request.requestedModel===reviewer.requestedModel&&request.contextId===reviewer.contextId,'final_registration_mismatch');
  const pkg=readReviewPackage(request.payload.reviewPackage);
  const previous=configuration.reviewFeedback?inspectFixRepairReview(configuration.reviewFeedback,pkg.identity,options):null;
  need(pkg.handoff&&digest(request.payload.priorReview)===digest(previous?.review??null),'final_handoff_required');
  if(previous)need(reviewer.excludedThreadIds.includes(previous.providerThreadId),'final_context_mismatch');
  validateReviewDispatchGrant(value.grant,{request,reviewerId:reviewer.reviewerId,adapterId:reviewer.adapterId,
    packageDigest:pkg.packageDigest,hostContextIds:fixHostContexts(configuration),authorizationAt:value.authorizationAt,registeredAt:value.registeredAt});
  inspectProviderReview(JSON.stringify({version:1,kind:'cm-provider-review-observation',requestDigest:request.requestDigest,
    events:[],result:{status:'failed',code:'in_progress'}}),JSON.stringify(expectation(request,configuration)));
  return value;
}
export function inspectFixFinalResult(raw,registration,configuration,started){
  const value=json(raw,1024*1024);shape(value,['dispatchAt','observation',...(Object.hasOwn(value,'reconciliationReceipt')?['reconciliationReceipt']:[]),...(Object.hasOwn(value,'verification')?['verification']:[]),...(Object.hasOwn(value,'verificationDiagnostic')?['verificationDiagnostic']:[]),...(Object.hasOwn(value,'stderrTail')?['stderrTail']:[])]);
  // Optional diagnostic (cm-ai review-stderr-tail.mjs): the reviewer CLI's bounded, already
  // redacted stderr tail of a result with no verdict. Shape-checked only, never evidence;
  // records without it read exactly as before.
  if(Object.hasOwn(value,'stderrTail'))need(validStderrTail(value.stderrTail),'review_stderr_tail_invalid');
  need(Number.isSafeInteger(value.dispatchAt)&&value.dispatchAt>=registration.registeredAt
    &&value.dispatchAt<registration.grant.expiresAt,'final_registration_mismatch');
  need(!value.reconciliationReceipt||(configuration.externalModels||configuration.executionPolicy),'review_reconciliation_unavailable');
  const expected=expectation(registration.request,configuration);
  let checked=value.reconciliationReceipt?inspectFixReconciledResult(value,expected):inspectProviderReview(JSON.stringify(value.observation),JSON.stringify(expected));
  need(checked.providerThreadId===started,'final_registration_mismatch');
  if(Object.hasOwn(value,'stderrTail')){
    need(value.reconciliationReceipt||checked.observationStatus!=='completed','review_stderr_tail_invalid');
    if(checked.observationStatus!=='completed')checked={...checked,stderrTail:value.stderrTail};
  }
  if(configuration.reviewVerification){
    readReviewVerification(configuration.reviewVerification);
    need(!value.reconciliationReceipt,'review_verification_invalid');
    if(checked.observationStatus==='completed'||Object.hasOwn(value,'verification'))
      inspectReviewVerificationEvidence(value.verification,{request:registration.request,configuration:configuration.reviewVerification,providerThreadId:started});
  }else need(!Object.hasOwn(value,'verification'),'review_verification_invalid');
  if(Object.hasOwn(value,'verificationDiagnostic')){
    need(configuration.reviewVerification&&checked.observationStatus!=='completed','review_verification_invalid');
    const diagnostic=inspectVerificationDiagnostic(value.verificationDiagnostic,{request:registration.request,configuration:configuration.reviewVerification,providerThreadId:started});
    return {...checked,verificationDiagnostic:diagnostic};
  }
  return checked;
}

// Read-only feedback for the next repair; registration is still supplied by the
// serial owner. This is neither a dispatch grant nor a completion receipt.
export function inspectFixRepairReview(raw,nextIdentity,{historical=false}={}){
  validIdentity(nextIdentity);
  const value=json(raw,12*1024*1024);
  shape(value,['configuration','registration','started','result',...(Object.hasOwn(value,'walkthroughFailure')?['walkthroughFailure']:[]),
    ...(Object.hasOwn(value,'regressionFailure')?['regressionFailure']:[])]);
  need(!(Object.hasOwn(value,'walkthroughFailure')&&Object.hasOwn(value,'regressionFailure')),'fix_review_repair_unavailable');
  const registered=inspectFixFinalRegistration(value.registration,value.configuration);
  const previous=registered.request.identity;
  need(previous.attempt===1&&nextIdentity.attempt===2,'fix_review_limit');
  need(['repositoryId','runId','taskId'].every(key=>previous[key]===nextIdentity[key]),'fix_review_identity_mismatch');
  const checked=inspectFixFinalResult(value.result,registered,value.configuration,value.started);
  need(checked.observationStatus==='completed','fix_review_repair_unavailable');
  if(value.walkthroughFailure){
    const failure=value.walkthroughFailure;shape(failure,['configuration','binding','result']);
    shape(failure.binding,['identity','packageDigest','diagnosisDigest','configurationDigest']);
    need(checked.review.verdict==='approved'&&digest(failure.binding.identity)===digest(previous)
      &&failure.binding.packageDigest===registered.request.payload.reviewPackage.packageDigest
      &&failure.binding.configurationDigest===digest(failure.configuration),'fix_review_repair_unavailable');
    need(inspectFixWalkthrough(failure.result,{binding:failure.binding,configuration:failure.configuration}).status==='failed','fix_review_repair_unavailable');
  }else if(value.regressionFailure){
    need(checked.review.verdict==='approved','fix_review_repair_unavailable');
    const pkg=registered.request.payload.reviewPackage;
    inspectFixRegressionFailure(value.regressionFailure,{identity:previous,packageDigest:pkg.packageDigest,
      priorHandoff:JSON.parse(Buffer.from(pkg.handoff.contentBase64,'base64').toString('utf8')),historical});
  }else need(checked.review.verdict==='changes_requested','fix_review_repair_unavailable');
  return json({identity:previous,review:checked.review,providerThreadId:checked.providerThreadId,
    registrationDigest:digest(registered),observationDigest:checked.observationDigest,
    ...(value.walkthroughFailure?{walkthroughFailure:value.walkthroughFailure}:{}),
    ...(value.regressionFailure?{regressionFailure:value.regressionFailure}:{})});
}

// The persisted feedback carries the configuration of the session that recorded
// it. A later session passes its own host contexts so its grants are accepted too.
export function fixRevisionReviewConfiguration(feedback,nextIdentity,hostContextIds=null,options){
  const previous=inspectFixRepairReview(feedback,nextIdentity,options),config=json(feedback.configuration);
  return {...config,...(hostContextIds&&hostContextIds.length>1?{hostContextIds}:{}),reviewer:{...config.reviewer,excludedThreadIds:[...new Set([...config.reviewer.excludedThreadIds,previous.providerThreadId])]},reviewFeedback:feedback};
}

export function createFixFinalReview({reviewPackage,configuration,timeoutMs},{authorize,run}){
  const pkg=readReviewPackage(reviewPackage);need(pkg.handoff,'final_handoff_required');
  const config=json(configuration,12*1024*1024);shape(config,['hostContextId','reviewer',...(Object.hasOwn(config,'externalModels')?['externalModels']:[]),...(Object.hasOwn(config,'executionPolicy')?['executionPolicy']:[]),
    ...(Object.hasOwn(config,'hostContextIds')?['hostContextIds']:[]),
    ...(Object.hasOwn(config,'reviewVerification')?['reviewVerification']:[]),
    ...(Object.hasOwn(config,'reviewFeedback')?['reviewFeedback']:[])]);
  if(config.executionPolicy)readExecutionPolicy(config.executionPolicy);
  if(Object.hasOwn(config,'reviewVerification'))readReviewVerification(config.reviewVerification);
  const previous=config.reviewFeedback?inspectFixRepairReview(config.reviewFeedback,pkg.identity):null;
  const reviewer=validateCauseReviewer(config.reviewer,fixHostContexts(config),previous?35:34);
  if(previous)need(reviewer.excludedThreadIds.includes(previous.providerThreadId),'final_context_mismatch');
  need(Number.isInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=3600000,'invalid_timeout');
  need(typeof authorize==='function'&&typeof run==='function','final_review_unavailable');
  let used=false;
  return async({signal,register,onStarted,onReconciliation})=>{
    need(!used,'final_review_already_attempted');need(!signal.aborted,'cancelled');
    need(typeof register==='function'&&typeof onStarted==='function','final_registration_required');used=true;
    const request=requestFor({invocationId:`fix-final.${randomUUID()}`,identity:pkg.identity,role:'reviewer',provider:reviewer.provider,
      requestedModel:reviewer.requestedModel,contextId:reviewer.contextId,payload:{reviewPackage:pkg,priorReview:previous?.review??null}});
    const authorizationAt=Date.now(),grant=authorize(request,{authorizationAt});
    if(types.isPromise(grant)){Promise.prototype.then.call(grant,()=>{},()=>{});need(false,'final_authorization_invalid');}
    if(digest(grant)===digest({status:'denied',code:'permission_denied'}))return {outcome:'denied',completionEligible:false};
    const registration=inspectFixFinalRegistration({request,authorizationAt,registeredAt:Date.now(),grant},config);
    const sync=callback=>{const value=callback();if(types.isPromise(value))Promise.prototype.then.call(value,()=>{},()=>{});
      need(value===undefined,'final_sync_registration_required');};
    sync(()=>register(registration));need(!signal.aborted,'cancelled');
    const dispatchAt=Date.now();need(dispatchAt>=registration.registeredAt&&dispatchAt<grant.expiresAt,'grant_expired');
    const controller=new AbortController(),events=[];let started=null,sealed=false,timedOut=false,timer,rejectAbort,diagnostic=null,phase='transport';
    const observation=result=>({version:1,kind:'cm-provider-review-observation',requestDigest:request.requestDigest,events,result});
    const interrupted=new Promise((resolve,reject)=>{rejectAbort=()=>reject(Object.assign(new Error('interrupted'),{code:'interrupted'}));});
    const cancel=()=>controller.abort();signal.addEventListener('abort',cancel,{once:true});
    controller.signal.addEventListener('abort',rejectAbort,{once:true});
    const onEvent=raw=>{
      if(sealed||controller.signal.aborted)return false;
      let event=null,eventPhase='event';
      try{
        event=json(raw,64*1024);
        inspectProviderReview(JSON.stringify({...observation({status:'failed',code:'in_progress'}),events:[...events,event]}),JSON.stringify(expectation(request,config)));
        if(event.event==='thread.started'){eventPhase='registration';sync(()=>onStarted(event.provider_thread));started=event.provider_thread;}
        events.push(event);return true;
      }catch(error){diagnostic=reviewDiagnostic(eventPhase,error,event);controller.abort();return false;}
    };
    // Diagnostic only: the worker's redacted stderr tail for a result with no verdict.
    let stderrTail=null;
    const onStderrTail=tail=>{try{if(!sealed&&stderrTail===null&&validStderrTail(tail))stderrTail=tail;}catch{}};
    let transport,verification,verificationInvalid=false,verificationError;
    const onVerification=raw=>{
      if(sealed||controller.signal.aborted)return false;
      try{
        need(config.reviewVerification&&verification===undefined&&!verificationInvalid,'review_verification_invalid');
        const value=json(raw,1024*1024);
        inspectReviewVerificationEvidence(value,{request,configuration:config.reviewVerification,providerThreadId:started});
        verification=value;return undefined;
      }catch(error){verificationInvalid=true;verificationError??=error;throw error;}
    };
    try{
      timer=setTimeout(()=>{timedOut=true;controller.abort();},timeoutMs);
      transport=Promise.resolve().then(()=>{need(!controller.signal.aborted,'cancelled');return run(request,{signal:controller.signal,onEvent,onStderrTail,...(config.reviewVerification?{onVerification}:{}),...(!config.reviewVerification&&onReconciliation?{onReconciliation}:{})});});
      let result;try{result=await Promise.race([interrupted,transport]);}catch(error){
        if(!verificationInvalid||controller.signal.aborted)throw error;
      }
      need(!controller.signal.aborted,'interrupted');
      if(verificationInvalid){result=verificationCallbackFailure(verificationError,{request,configuration:config.reviewVerification,providerThreadId:started});verification=undefined;}
      const response=splitVerificationResult(result);
      let value={dispatchAt,observation:observation(response.result),...(stderrTail!==null&&response.result?.status!=='succeeded'?{stderrTail}:{}),...(verification===undefined?{}:{verification}),
        ...(response.verificationDiagnostic?{verificationDiagnostic:response.verificationDiagnostic}:{})};
      phase='result';
      let inspection;({value,inspection}=inspectResultWithFailureDiagnostic(value,v=>inspectFixFinalResult(v,registration,config,started),
        {request,configuration:config.reviewVerification,providerThreadId:started}));
      return {outcome:'observed',value,inspection,completionEligible:false};
    }catch(error){
      const reason=timedOut?'timeout':signal.aborted?'cancelled':'transport_incomplete';
      if(timedOut&&onReconciliation&&transport){let drain;await Promise.race([transport.catch(()=>{}),new Promise(resolve=>{drain=setTimeout(resolve,2500);})]);clearTimeout(drain);}
      return {outcome:'unknown',...((config.externalModels||config.executionPolicy)&&timedOut&&!diagnostic?{value:{dispatchAt,observation:observation({status:'failed',code:'timeout'})}}:{}),reason,diagnostic:diagnostic??(reason==='transport_incomplete'
        ?reviewDiagnostic(phase,error):{phase:'transport',code:reason}),completionEligible:false};
    }
    finally{sealed=true;clearTimeout(timer);signal.removeEventListener('abort',cancel);controller.signal.removeEventListener('abort',rejectAbort);controller.abort();}
  };
}
