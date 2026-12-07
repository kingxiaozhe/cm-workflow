// Root-cause evidence is not an implementation-review receipt or a completion grant.
import {readReviewSourceFiles,readReviewSourceRecords,readReviewPackage} from '../cm-ai/review-package.mjs';
import {digest,id,json,need,shape,text,validIdentity} from '../cm-ai/effect-contract.mjs';
import {inspectFixLearning} from './learning.mjs';
import {inspectFixInvestigation} from './investigation.mjs';
import {inspectFixReproductionAttempts} from './reproduce.mjs';
import {inspectFixTestAuthor} from './test-author.mjs';
import {inventory} from './test-extension.mjs';
import {inspectVisualCarrier} from './visual.mjs';
import {inspectFixDiagnosis} from './diagnosis.mjs';
import {readPriorDefectReviews} from './defect-continuation.mjs';

// A module-only correction is separate evidence, never a rewritten diagnosis or
// permission to change the code scope. The owner binds the target to history;
// every cause package carries both the original answer and that exact binding.
export function readDiagnosisModuleCorrection(raw,{identity,diagnosis}={}){
  const value=json(raw,128*1024);
  shape(value,['originalDiagnosis','target','reason','previousInvocationStopped','correctionDigest']);
  const original=inspectFixDiagnosis(value.originalDiagnosis),t=value.target;
  shape(t,['identity','configurationDigest','historyDigest','diagnosisRecordDigest','diagnosisDigest',
    'reproductionDigest','walkthroughDigest','originalModules','modules','files','snapshotDigest']);
  validIdentity(t.identity);
  need(original.status==='diagnosed'&&value.previousInvocationStopped===true
    &&typeof value.reason==='string'&&value.reason.trim().length>0&&Buffer.byteLength(value.reason)<=1000
    &&!/[\r\n\0\u0085\u2028\u2029]/.test(value.reason),'fix_diagnosis_module_correction_binding');
  need(['configurationDigest','historyDigest','diagnosisRecordDigest','diagnosisDigest','reproductionDigest','walkthroughDigest','snapshotDigest']
    .every(key=>typeof t[key]==='string'&&/^[a-f0-9]{64}$/.test(t[key])),'fix_diagnosis_module_correction_binding');
  const corrected=inspectFixDiagnosis({...original,affectedModules:t.modules});
  need(digest(t.modules)===digest([...new Set(t.modules)].sort())
    &&digest(t.originalModules)===digest(original.affectedModules)
    &&t.originalModules.length<t.modules.length&&t.originalModules.every(module=>t.modules.includes(module))
    &&t.diagnosisDigest===digest(original),'fix_diagnosis_module_correction_binding');
  need(Array.isArray(t.files)&&t.files.length>0&&t.files.length<=32
    &&digest(t.files.map(file=>file.path))===digest([...original.affectedPaths].sort()),'fix_diagnosis_module_correction_binding');
  for(const file of t.files){
    shape(file,['path','type','mode','size','sha256']);
    need(file.type==='file'&&Number.isInteger(file.mode)&&file.mode>=0&&file.mode<=511
      &&Number.isSafeInteger(file.size)&&file.size>=0&&file.size<=1024*1024
      &&typeof file.sha256==='string'&&/^[a-f0-9]{64}$/.test(file.sha256),'fix_diagnosis_module_correction_binding');
  }
  need(t.snapshotDigest===digest(t.files)&&value.correctionDigest===digest({target:t,reason:value.reason,
    previousInvocationStopped:value.previousInvocationStopped}),'fix_diagnosis_module_correction_binding');
  if(identity!==undefined)need(digest(t.identity)===digest(identity),'fix_diagnosis_module_correction_binding');
  if(diagnosis!==undefined)need(digest(corrected)===digest(diagnosis),'fix_diagnosis_module_correction_binding');
  return value;
}

export const rediagnosisPackage=value=>({historyDigest:value.historyDigest,priorPackageDigest:value.priorPackageDigest,
  priorObservationDigest:value.priorObservationDigest,reason:value.reason,reviewFeedback:value.reviewFeedback});

// Round 2 shows the reviewer the round-1 review; every file that review examined
// or cited (outside the revised affectedPaths) is supplied as read-only context so
// the reviewer can examine and cite it. Old round-2 packages have no contextFiles.
const priorReviewPaths=feedback=>[...new Set([...(feedback?.examinedPaths??[]),...(feedback?.findings??[]).map(f=>f?.path)]
  .filter(p=>typeof p==='string'&&!p.startsWith('specs:')))].sort();
function readContextFiles(codeProject,feedback,affectedPaths){
  const files=[];
  for(const p of priorReviewPaths(feedback).filter(p=>!affectedPaths.includes(p))){
    // Only existing, ordinary source files inside the code root; anything else is omitted, never forged.
    try{files.push(...readReviewSourceFiles(codeProject,[p]));}catch{}
  }
  return files;
}

export function createFixCausePackage({codeProject,defect,status,context=true,priorDefectReviews}){
  need((status.stage==='cause_review_required'||status.stage==='observation_cause_review_correction_required'&&status.causeReviewCorrection)
    &&status.reproduction?.status==='reproduced'
    &&status.diagnosis!==null,'fix_cause_review_unavailable');
  const contextFiles=context&&status.rediagnosis?readContextFiles(codeProject,status.rediagnosis.reviewFeedback,status.diagnosis.affectedPaths):[];
  const value=json({version:1,kind:'cm-fix-cause-review-package',identity:status.identity,defect,
    reproduction:status.reproduction,diagnosis:status.diagnosis,learning:status.learning,
    ...(status.diagnosisModuleCorrection?{diagnosisModuleCorrection:readDiagnosisModuleCorrection(status.diagnosisModuleCorrection,{identity:status.identity,...(!status.rediagnosis?{diagnosis:status.diagnosis}:{})})}:{}),
    ...(status.rediagnosis?{rediagnosis:rediagnosisPackage(status.rediagnosis)}:{}),
    ...(status.causeReviewCorrection?{correction:status.causeReviewCorrection}:{}),
    ...(status.sourceRevision?{sourceRevision:status.sourceRevision}:{}),
    ...(priorDefectReviews===undefined?{}:{priorDefectReviews:readPriorDefectReviews(priorDefectReviews,status.identity.runId)}),
    files:readReviewSourceFiles(codeProject,status.diagnosis.affectedPaths),...(contextFiles.length?{contextFiles}:{})},4*1024*1024);
  return json({...value,packageDigest:digest(value)},4*1024*1024);
}

export function readFixCausePackage(raw){
  const value=json(raw,4*1024*1024);
  shape(value,['version','kind','identity','defect','reproduction','diagnosis','learning','files','packageDigest',
    ...(Object.hasOwn(value,'correction')?['correction']:[]),...(Object.hasOwn(value,'rediagnosis')?['rediagnosis']:[]),
    ...(Object.hasOwn(value,'contextFiles')?['contextFiles']:[]),...(Object.hasOwn(value,'sourceRevision')?['sourceRevision']:[]),
    ...(Object.hasOwn(value,'priorDefectReviews')?['priorDefectReviews']:[]),
    ...(Object.hasOwn(value,'diagnosisModuleCorrection')?['diagnosisModuleCorrection']:[])]);
  if(Object.hasOwn(value,'diagnosisModuleCorrection'))readDiagnosisModuleCorrection(value.diagnosisModuleCorrection,{identity:value.identity,...(!value.rediagnosis?{diagnosis:value.diagnosis}:{})});
  if(value.sourceRevision){
    shape(value.sourceRevision,['previousPackageDigest','correctionDigest','path','beforeSha256','afterSha256']);
    const r=value.sourceRevision;need([r.previousPackageDigest,r.correctionDigest,r.beforeSha256,r.afterSha256].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))
      &&r.beforeSha256!==r.afterSha256&&value.files.some(f=>f.path===r.path&&f.sha256===r.afterSha256),'invalid_package');
  }
  if(value.rediagnosis){
    shape(value.rediagnosis,['historyDigest','priorPackageDigest','priorObservationDigest','reason','reviewFeedback']);
    need([value.rediagnosis.historyDigest,value.rediagnosis.priorPackageDigest,value.rediagnosis.priorObservationDigest].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)), 'invalid_package');
    text(value.rediagnosis.reason);need(value.rediagnosis.reviewFeedback?.verdict==='changes_requested','invalid_package');
  }
  if(value.correction){
    shape(value.correction,['reason','resumeDigest','historyDigest','resumeStage',
      ...(Object.hasOwn(value.correction,'repairPackage')?['repairPackage']:[]),
      ...(Object.hasOwn(value.correction,'handoffSha256')?['handoffSha256']:[]),
      ...(Object.hasOwn(value.correction,'finalReview')?['finalReview']:[])]);
    const reviewed=['completion_gate_required','post_review_regression_required','closeout_required'].includes(value.correction.resumeStage);
    need(reviewed===Object.hasOwn(value.correction,'finalReview'),'invalid_package');
    if(reviewed){
      const prior=value.correction.finalReview;shape(prior,['registrationDigest','observationDigest','providerThreadId']);id(prior.providerThreadId);
      need([prior.registrationDigest,prior.observationDigest].every(item=>typeof item==='string'&&/^[a-f0-9]{64}$/.test(item)),'invalid_package');
    }
    const handed=reviewed||value.correction.resumeStage==='final_review_required';
    need(handed===Object.hasOwn(value.correction,'handoffSha256'),'invalid_package');
    if(handed)need(typeof value.correction.handoffSha256==='string'&&/^[a-f0-9]{64}$/.test(value.correction.handoffSha256),'invalid_package');
    const afterRepair=reviewed||['regression_required','handoff_required','learning_writeback_required','handoff_ready','final_review_required'].includes(value.correction.resumeStage);
    need(afterRepair===Object.hasOwn(value.correction,'repairPackage'),'invalid_package');
    if(afterRepair)need(digest(readReviewPackage(value.correction.repairPackage).identity)===digest(value.identity),'invalid_package');
    need(value.correction.reason==='observation_cause_review_omitted'
      &&(reviewed||['red_test_required','baseline_required','repair_required','regression_required','handoff_required','learning_writeback_required','handoff_ready','final_review_required'].includes(value.correction.resumeStage))
      &&[value.correction.resumeDigest,value.correction.historyDigest].every(item=>typeof item==='string'&&/^[a-f0-9]{64}$/.test(item)),'invalid_package');
  }
  need(value.version===1&&value.kind==='cm-fix-cause-review-package','invalid_package');validIdentity(value.identity);text(value.defect);
  if(Object.hasOwn(value,'priorDefectReviews'))readPriorDefectReviews(value.priorDefectReviews,value.identity.runId);
  const {packageDigest,...body}=value;need(packageDigest===digest(body),'invalid_package');
  const files=readReviewSourceRecords(value.files),d=value.diagnosis,r=value.reproduction;
  shape(d,['status','rootCause','affectedPaths','plan','crossLayer','affectedModules',...(Object.hasOwn(d,'investigation')?['investigation']:[])]);
  need(['diagnosed','design_change'].includes(d.status)&&typeof d.crossLayer==='boolean','invalid_package');
  if(Object.hasOwn(d,'investigation'))inspectFixInvestigation(d.investigation,d.crossLayer);
  text(d.rootCause);text(d.plan);need(Array.isArray(d.affectedModules)&&d.affectedModules.length>0,'invalid_package');
  d.affectedModules.forEach(text);
  need(Array.isArray(d.affectedPaths)&&digest([...d.affectedPaths].sort())===digest(files.map(file=>file.path)),'invalid_package');
  if(Object.hasOwn(value,'contextFiles')){
    need(value.rediagnosis&&Array.isArray(value.contextFiles)&&value.contextFiles.length>0,'invalid_package');
    const context=readReviewSourceRecords(value.contextFiles).map(file=>file.path),allowed=priorReviewPaths(value.rediagnosis.reviewFeedback);
    need(digest(context)===digest([...context].sort())&&new Set(context).size===context.length
      &&context.every(p=>allowed.includes(p)&&!d.affectedPaths.includes(p)),'invalid_package');
  }
  shape(r,['status','next','observation',...(Object.hasOwn(r,'attempts')?['attempts']:[])]);
  need(r.status==='reproduced'&&r.next==='diagnose','invalid_package');inspectFixReproductionAttempts(r);
  const o=r.observation;
  if(o.kind==='visual'){
    shape(o,['kind','phase','carrier','environment','reason']);need(o.phase==='before','invalid_package');
    inspectVisualCarrier(o.carrier);text(o.reason);
  }else{
  shape(o,['id','command','outcome','exitCode','evidence','signatureMatched']);
  need(o.id==='reproduce'&&o.outcome==='failed'&&Number.isInteger(o.exitCode)&&o.exitCode>0&&o.exitCode<=255
    &&o.signatureMatched===true&&Array.isArray(o.command)&&o.command.length>0,'invalid_package');
  o.command.forEach(text);text(o.evidence);
  }
  if(value.learning!==null)inspectFixLearning(value.learning);
  return value;
}

export const causeReviewPaths=pkg=>[...pkg.files,...(pkg.contextFiles??[])].map(file=>file.path);

// Validate the original package, then admit only the exact registered test transition.
export function verifyFixCauseTransition(original,current,authorBaseline,authorResult){
  const reviewed=readFixCausePackage(original),now=readFixCausePackage(current);
  const expected=new Map(reviewed.files.map(file=>[file.path,file]));
  // Round-2 context files (e.g. an existing regression test the narrowed
  // diagnosis no longer covers) admit the same registered test transition;
  // any other change to them is drift.
  const expectedContext=new Map((reviewed.contextFiles??[]).map(file=>[file.path,file]));
  if(authorBaseline&&authorResult){
    const authored=inspectFixTestAuthor(authorResult,authorBaseline);
    need(authored.outcome==='authored','cause_review_drift');
    const before=new Map(authorBaseline.files.map(file=>[file.path,file]));
    for(const file of authored.testFiles){
      const target=expected.has(file.path)?expected:expectedContext.has(file.path)?expectedContext:null;
      if(!target)continue;
      need(digest(inventory([before.get(file.path)]))===digest(inventory([target.get(file.path)])),'cause_review_drift');
      target.set(file.path,file);
    }
  }
  need(digest(inventory(now.files))===digest(inventory([...expected.values()])),'cause_review_drift');
  need(Object.hasOwn(now,'contextFiles')===Object.hasOwn(reviewed,'contextFiles')
    &&digest(inventory(now.contextFiles??[]))===digest(inventory([...expectedContext.values()])),'cause_review_drift');
  const {packageDigest,...body}=now;
  need(digest({...body,files:reviewed.files,...(reviewed.contextFiles?{contextFiles:reviewed.contextFiles}:{})})===reviewed.packageDigest,'cause_review_drift');
}
