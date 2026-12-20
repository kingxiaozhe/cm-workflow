// Whether a just-published summary has no risk point a person must weigh, so the
// standing authorization (runtime/js/autonomy.mjs) may stand in for "开始" on a
// new specification. cm-prd only records the verdict next to the published
// status; the approval itself stays with cm-ai admission, which reads this file.
// Any field that is missing, unreadable or the wrong shape counts as a risk.
import fs from 'node:fs';
import path from 'node:path';
import {need,digest} from '../cm-ai/effect-contract.mjs';
import {readSpecsStatus} from '../specs-status.mjs';
import {readPrdSessionFile,replaceSessionFile} from './session.mjs';
import {prdDesignRiskSignals} from './design-risk.mjs';

export const PRD_STANDING_ELIGIBILITY_FILE='.reviews/prd-standing-eligibility.json';
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
// Only the exact answer "无"/"none" means nothing is open; trailing punctuation and spaces are ignored.
export const prdSaysNone=value=>{
  if(typeof value!=='string')return false;
  const text=value.replace(/[\s。．.！!？?；;，,、…~～]+$/u,'').trim();
  return text==='无'||text.toLowerCase()==='none';
};
const noneOrEmpty=value=>value===undefined||(Array.isArray(value)&&value.length===0);

// [name, holds(summary), reason shown when it does not hold]
const CHECKS=[
  ['blockers',s=>Array.isArray(s.blockers)&&s.blockers.length===0,'摘要仍有阻断项'],
  ['riskCard',s=>noneOrEmpty(s.riskCard),'有修正自检失败、待人工裁决的风险卡'],
  ['mechanicalSelfCheck',s=>s.mechanicalSelfCheck?.status==='mechanical_subset_passed','机械自检没有通过'],
  ['featureRevisions',s=>Array.isArray(s.features)&&s.features.length>0&&s.features.every(feature=>record(feature)
    &&!['selfCheckRevision','narrowUserDecision','narrowUserDecisionProblem'].some(key=>Object.hasOwn(feature,key))
    &&record(feature.reviews)&&Object.values(feature.reviews).every(review=>record(review)&&!Object.hasOwn(review,'correctionSelfCheck'))),
  '有功能在自检失败后修订过、带风险继续或修正自检失败'],
  ['designRisk',s=>Array.isArray(s.details?.designRisk)&&s.details.designRisk.length>0&&s.details.designRisk.every(risk=>
    record(risk?.signals)&&prdDesignRiskSignals.every(key=>risk.signals[key]===false)),'设计风险信号有命中或读不出'],
  ['pendingConfirmation',s=>!Object.hasOwn(s,'decisionCard')||s.decisionCard?.pendingConfirmation===0,'有 AI 代定、待你确认的产品取舍'],
  ['openQuestions',s=>prdSaysNone(s.details?.openQuestions),'开放问题不是「无」'],
  ['risks',s=>prdSaysNone(s.details?.risks),'风险不是「无」'],
  ['predecessor',s=>!Object.hasOwn(s,'predecessor'),'前序批次因输入替换而结束，本批需你确认'],
];
export const PRD_STANDING_CHECKS=Object.freeze(CHECKS.map(([name])=>name));

export function prdStandingEligibility(summary){
  if(!record(summary))return {eligible:false,reasons:['摘要读不出']};
  const reasons=[];
  for(const [,holds,reason] of CHECKS){
    let ok=false;try{ok=holds(summary)===true;}catch{ok=false;}
    if(!ok)reasons.push(`${reason}。`);
  }
  return {eligible:reasons.length===0,reasons};
}

// cm-ai's approval snapshot (.cm-specs-approved.json), read only for presence; cm-ai validates it.
const snapshotPresent=specs=>{try{const stat=fs.lstatSync(path.join(specs,'.cm-specs-approved.json'));return stat.isFile()&&!stat.isSymbolicLink();}catch{return false;}};
const reviewsDirSafe=specs=>{const reviews=path.join(specs,'.reviews');return fs.realpathSync(reviews)===reviews;};
// Called after publishPrdAwaitingReview. Writes the marker only when the status on
// disk is this very publication; otherwise (or when ineligible) removes any older
// marker so it cannot outlive its summary. Never throws: the publication stands.
export function recordPrdStandingEligibility({specs,summary,published}){
  let verdict=published?.status==='awaiting_review'?prdStandingEligibility(summary)
    :{eligible:false,reasons:['规格状态没有确认写成待审。']};
  try{
    const status=readSpecsStatus(specs);
    if(verdict.eligible&&!(status.kind==='valid'&&status.value.status==='awaiting_review'&&status.value.approval==null
      &&status.value.summaryDigest===summary.summaryDigest&&Array.isArray(status.value.specFiles)))
      verdict={eligible:false,reasons:['规格状态与本次摘要对不上。']};
    // Same boundary as cm-ai: a change marker with no approval snapshot cannot show old features are untouched.
    if(verdict.eligible&&Object.hasOwn(status.value,'revisionDigest')&&!snapshotPresent(specs))
      verdict={eligible:false,reasons:['状态带变更标记且没有批准快照，无法证明旧功能未改。']};
    try{fs.mkdirSync(path.join(specs,'.reviews'),{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    need(reviewsDirSafe(specs),'prd_standing_eligibility_path_invalid');
    const prior=readPrdSessionFile(specs,PRD_STANDING_ELIGIBILITY_FILE);
    if(verdict.eligible){
      const bytes=JSON.stringify({version:1,summaryDigest:summary.summaryDigest,specFilesDigest:digest(status.value.specFiles),
        checks:[...PRD_STANDING_CHECKS],at:new Date().toISOString()})+'\n';
      replaceSessionFile(specs,PRD_STANDING_ELIGIBILITY_FILE,prior,bytes);
    }else if(prior!==null)fs.unlinkSync(path.join(specs,PRD_STANDING_ELIGIBILITY_FILE));
  }catch{
    try{if(reviewsDirSafe(specs))fs.unlinkSync(path.join(specs,PRD_STANDING_ELIGIBILITY_FILE));}catch{}
    verdict={eligible:false,reasons:[...(verdict.eligible?[]:verdict.reasons),'资格标记写入失败，需你回复「开始」。']};
  }
  return verdict;
}
