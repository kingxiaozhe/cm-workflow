// One additive walkthrough-module correction. The frozen walkthrough omitted modules
// that the just-completed first diagnosis named; before this the only exit was to
// cancel and recreate the run (real run: one missing module cost a full restart).
// Only module names already present in the diagnosis may be added, to one existing
// flow. Flows, commands, steps, expectations, timeout and the diagnosis never change.
import {digest,id,json,need,shape} from '../cm-ai/effect-contract.mjs';
import {inspectFixDiagnosis} from './diagnosis.mjs';
export const WALKTHROUGH_MODULE_CORRECTION='fix-walkthrough-module-corrected';
export const walkthroughCorrectionRow=records=>records.find(row=>row.id===WALKTHROUGH_MODULE_CORRECTION)??null;
const UNAVAILABLE='fix_walkthrough_module_correction_unavailable',BINDING='fix_walkthrough_module_correction_binding';
const EARLY=['fix-configuration','fix-reproduce-intent','fix-reproduce-result','fix-diagnose-intent','fix-diagnose-result'];
const early=row=>EARLY.includes(row.id)||/^fix-learning-[1-9]\d*-[a-f0-9]{64}$/.test(row.id);
function declared(raw){
  const d=json(raw,4096);shape(d,['kind','flowId']);
  need(d.kind==='add-diagnosed-modules','fix_walkthrough_module_correction_declaration');
  try{id(d.flowId);}catch{need(false,'fix_walkthrough_module_correction_declaration');}
  return d;
}
function correctedWalkthrough(walkthrough,declaration,added){
  need(walkthrough.flows.some(flow=>flow.id===declaration.flowId),'fix_walkthrough_module_correction_declaration');
  return json({...walkthrough,flows:walkthrough.flows.map(flow=>flow.id===declaration.flowId
    ?{...flow,modules:[...flow.modules,...added]}:flow)});
}
// Shared by the live preview and replay, so a stored record is re-derived from the
// immutable prefix rather than trusted.
export function walkthroughModuleCorrectionTarget({configuration,identity,records,declaration}){
  const last=records.at(-1),original=last?.payload?.value;
  need(!walkthroughCorrectionRow(records)&&last?.id==='fix-diagnose-result'&&last.kind==='result'
    &&last.payload.stage==='diagnose'&&original?.status==='diagnosed'
    &&configuration.walkthrough&&records.every(early),UNAVAILABLE);
  need(records.find(row=>row.id==='fix-reproduce-result')?.payload.value?.status==='reproduced',UNAVAILABLE);
  const diagnosed=inspectFixDiagnosis(original),d=declared(declaration);
  const covered=[...new Set(configuration.walkthrough.flows.flatMap(flow=>flow.modules))];
  // Strict subset only: a walkthrough module the diagnosis did not name is a different
  // disagreement, and this correction never removes or renames a declared module.
  need(covered.every(module=>diagnosed.affectedModules.includes(module))
    &&covered.length<diagnosed.affectedModules.length,UNAVAILABLE);
  const addedModules=diagnosed.affectedModules.filter(module=>!covered.includes(module));
  const corrected=correctedWalkthrough(configuration.walkthrough,d,addedModules);
  need(corrected.flows.every(flow=>flow.modules.length<=32),'fix_walkthrough_module_correction_declaration');
  return json({identity,configurationDigest:digest(configuration),historyDigest:digest(records),
    diagnosisRecordDigest:digest(last),diagnosisDigest:digest(diagnosed),walkthroughDigest:digest(configuration.walkthrough),
    declaration:d,addedModules,correctedWalkthroughDigest:digest(corrected)});
}
export function readWalkthroughModuleCorrection(raw,{configuration,identity,records}){
  const p=json(raw,64*1024);shape(p,['target','reason','previousInvocationStopped']);
  need(p.previousInvocationStopped===true&&typeof p.reason==='string'&&p.reason.trim().length>0
    &&Buffer.byteLength(p.reason)<=1000&&!/[\r\n\0\u0085\u2028\u2029]/.test(p.reason),'fix_walkthrough_module_correction_confirmation');
  need(p.target!==null&&typeof p.target==='object'&&!Array.isArray(p.target),BINDING);
  const target=walkthroughModuleCorrectionTarget({configuration,identity,records,declaration:p.target.declaration});
  need(digest(target)===digest(p.target),BINDING);
  return p;
}
// The original configuration and its fingerprint stay as stored; later steps read
// this overlay, exactly as they read the command-correction overlay.
export function applyWalkthroughModuleCorrection(configuration,payload){
  const {declaration,addedModules,walkthroughDigest,correctedWalkthroughDigest}=payload.target;
  need(configuration.walkthrough&&digest(configuration.walkthrough)===walkthroughDigest,BINDING);
  const walkthrough=correctedWalkthrough(configuration.walkthrough,declaration,addedModules);
  need(digest(walkthrough)===correctedWalkthroughDigest,BINDING);
  return json({...configuration,walkthrough});
}
