// The fields each cm-prd host operation accepts besides requestId and operation.
// The host checks requests against this list and the driver sends only these
// fields from PLAN.request, so a field left over from an earlier step (say,
// text after advance) never makes a later operation such as cancel fail.
// Optional fields (degradedReason, review_findings' disposition fields) count
// only when the request carries them; status and read_batch take no fields.
export function prdRequestFields(operation,request={}){
  const has=key=>request!==null&&typeof request==='object'&&Object.hasOwn(request,key);
  if(['start','advance','plan_design'].includes(operation))return ['text'];
  if(operation==='narrow_user_decision')return ['stage','feature','packageDigest','round','designSha256','decision','userWords','acceptedFindingIds','at'];
  if(operation==='narrow_review')return ['stage','feature','packageDigest','round','designSha256','reviewer','sessionId','independent','at','verdict','summary','findings',
    ...(has('degradedReason')?['degradedReason']:[])];
  if(['final_review_package','review_findings','correct_findings','inspect_correction','resume_correction','narrow_status'].includes(operation))
    return ['stage','feature',...(operation==='review_findings'&&has('packageDigest')?['packageDigest','decisions','artifacts']:[])];
  if(operation==='review_disposition')return ['stage','feature','packageDigest','decisions','artifacts'];
  if(operation==='publish_summary')return ['summaryDigest'];
  if(operation==='select_design_reviews')return ['draftDigest','risks'];
  if(operation==='promote_design')return ['draftDigest','reason'];
  if(operation==='revise_product_decision')return ['id','decision','userWords'];
  if(operation==='prepare_revision')return ['reason'];
  if(operation==='decision')return ['proposalDigest','approved','allowUserCaseChanges'];
  if(operation==='final_review')return ['stage','feature','mode'];
  if(operation==='resume')return ['resolution'];
  if(operation==='repair_review_response')return ['binding'];
  if(operation==='replace_inputs')return ['approved','reason','successorSpecs','successorSessionId'];
  return [];
}

// What the driver sends: only the operation's own fields, as PLAN.request gives them.
export function prdRequestForOperation(operation,request={}){
  const out={};
  for(const key of prdRequestFields(operation,request))if(Object.hasOwn(request,key))out[key]=request[key];
  return out;
}
