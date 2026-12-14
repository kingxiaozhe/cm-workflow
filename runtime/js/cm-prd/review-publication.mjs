// Publish unchanged r1 source declarations. They do not prove reviewer identity or execution.
import fs from 'node:fs';
import {assertPrdBatchActive} from './inputs-replaced.mjs';
import path from 'node:path';
import {inspectPrdReview} from '../../../scripts/cm-prd-review-gate.mjs';
import {writeReviewEvidence} from '../cm-ai/review-evidence-file.mjs';
import {reviewResultForPaths} from '../cm-ai/review-runner.mjs';
import {need,shape,json,digest,id} from '../cm-ai/effect-contract.mjs';
import {needPrd} from './validation-reason.mjs';
import {tagDiagnosticReason,diagnosticReason} from '../cm-ai/diagnostic-reason.mjs';
import {PRD_INDEPENDENT_REVIEWERS} from './review-channels.mjs';

export function inspectPrdReviewResponse({reviewPackage,packageDigest,authorContextId,response}){
  reviewPackage=json(reviewPackage,256*1024);response=json(response,64*1024);id(authorContextId);
  need(digest(reviewPackage)===packageDigest&&reviewPackage.workflow==='cm-prd'
    &&['design','split'].includes(reviewPackage.stage),'prd_review_package_invalid');
  need(typeof reviewPackage.feature==='string'&&/^[1-9]\d*\.[a-z0-9]+(?:-[a-z0-9]+)*$/.test(reviewPackage.feature),'prd_review_feature_invalid');
  const degraded=response.reviewer==='self-degraded';
  shape(response,['reviewer','contextId','independent','at','result',...(degraded?['degradedReason']:[])]);
  // Declared subagent context IDs use canonical spelling, not filesystem paths.
  // Validate declaration format and consistency only, not the actual reviewer identity.
  const context=response.contextId;
  need(typeof context==='string'&&context.length<=128&&!/\s/.test(context));
  if(response.reviewer==='codex-subagent'&&context.startsWith('/')){
    need(/^\/root(?:\/[a-z0-9_]+)+$/.test(context));
  }else id(context);
  need(degraded?response.independent===false&&response.contextId===authorContextId
    &&typeof response.degradedReason==='string'&&response.degradedReason.trim().length>0
    &&!/[\r\n\v\f\x1c-\x1e\x85\u2028\u2029\0]/.test(response.degradedReason):
    PRD_INDEPENDENT_REVIEWERS.includes(response.reviewer)&&response.independent===true&&response.contextId!==authorContextId,
    'prd_review_independence_invalid');
  needPrd(typeof response.at==='string'&&Number.isFinite(Date.parse(response.at))
    &&new Date(response.at).toISOString()===response.at,'prd_review_timestamp_invalid',
    {field:'response.at',expected:'new Date().toISOString() form, e.g. 2026-09-08T00:00:00.000Z',
      actual:typeof response.at==='string'?response.at.slice(0,64):`(${typeof response.at})`});
  const files=reviewPackage.stage==='design'?['requirements.md','design.md']:['requirements.md','design.md','tasks.md'];
  const examinedPaths=files.map(file=>`${reviewPackage.feature}/${file}`).sort();
  let result;
  try{result=reviewResultForPaths(response.result,{packageDigest},examinedPaths);}
  catch(error){
    const reason=diagnosticReason(error)===null?prdReviewResultReason(error.code,response.result,packageDigest,examinedPaths):null;
    throw reason===null?error:tagDiagnosticReason(error,reason);
  }
  return {response,result,examinedPaths,degraded};
}

// Operator guidance for a refused r1 result: which field, what the validator expects, what was sent.
// The gate itself is reviewResultForPaths above and is not changed. `actual` carries key names,
// types and short enum-like values only, never finding or summary text. (MGT user report 2026-12:
// a reviewer answered in the narrow-review finding format and only got `invalid_finding_shape`.)
const RESULT_KEYS=['verdict','packageDigest','examinedPaths','findings','summary'];
const FINDING_KEYS=['id','severity','path','message','evidence'];
const FINDING_ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FINDING_EXPECTED='exactly id (unique; ASCII letters, digits, dot, underscore, hyphen; starts with a letter or digit; at most 128 characters), severity (P0|P1|P2|P3), path (one of examinedPaths), message, evidence (both non-empty text). '
  +'The narrow-review finding format (severity blocker|major|minor, scenario, security/dataLoss/silentFailure/violatesWrittenRule) is a different contract and is refused here';
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const kind=value=>value===null?'null':Array.isArray(value)?'array':typeof value;
const keysOf=value=>plain(value)?Object.keys(value).slice(0,16).map(key=>key.slice(0,40)):`(${kind(value)})`;
const short=value=>typeof value==='string'?value.slice(0,64):`(${kind(value)})`;
function prdReviewResultReason(code,result,packageDigest,examinedPaths){
  try{
    if(!plain(result))return {field:'response.result',expected:`object with exactly ${RESULT_KEYS.join(', ')}`,actual:`(${kind(result)})`};
    if(code==='review_package_mismatch')return {field:'response.result.packageDigest',expected:packageDigest,actual:short(result.packageDigest)};
    if(code==='missing_material')return {field:'response.result.examinedPaths',expected:examinedPaths,
      actual:Array.isArray(result.examinedPaths)?result.examinedPaths.slice(0,8).map(short):`(${kind(result.examinedPaths)})`};
    if(code==='contradictory_verdict')return {field:'response.result.verdict',
      expected:'approved with no P0-P2 finding; changes_requested with at least one P0-P2 finding',
      actual:{verdict:short(result.verdict),severities:Array.isArray(result.findings)?result.findings.slice(0,100).map(item=>short(item?.severity)):`(${kind(result.findings)})`}};
    if(['invalid_finding_shape','invalid_finding_id','invalid_finding_severity','invalid_finding_path'].includes(code)){
      if(!Array.isArray(result.findings))return {field:'response.result.findings',expected:'array of at most 100 findings',actual:`(${kind(result.findings)})`};
      if(result.findings.length>100)return {field:'response.result.findings',expected:'array of at most 100 findings',actual:`${result.findings.length} findings`};
      const seen=new Set();
      const index=result.findings.findIndex(item=>{
        const bad=!plain(item)||Object.keys(item).length!==FINDING_KEYS.length||!FINDING_KEYS.every(key=>Object.hasOwn(item,key))
          ||!['P0','P1','P2','P3'].includes(item.severity)||![...examinedPaths].includes(item.path)
          ||typeof item.id!=='string'||!FINDING_ID.test(item.id)||seen.has(item.id)||!['message','evidence'].every(key=>typeof item[key]==='string'&&item[key].trim());
        if(plain(item)&&typeof item.id==='string')seen.add(item.id);
        return bad;
      });
      const item=result.findings[index];
      return index<0?{field:'response.result.findings',expected:`each finding: ${FINDING_EXPECTED}; ids unique`,actual:`${result.findings.length} findings`}
        :{field:`response.result.findings[${index}]`,expected:FINDING_EXPECTED,
          actual:plain(item)?{keys:keysOf(item),id:short(item.id),severity:short(item.severity),path:short(item.path)}:`(${kind(item)})`};
    }
    return {field:'response.result',expected:`exactly ${RESULT_KEYS.join(', ')}; verdict approved|changes_requested|blocked; summary non-empty text`,
      actual:{keys:keysOf(result),verdict:short(result.verdict)}};
  }catch{return null;}
}

export function publishPrdReview({specs,reviewPackage,packageDigest,authorContextId,response,inspectOnly=false,pendingSplit=null,approvedBaseline=null}){
  need(approvedBaseline===null||inspectOnly,'prd_review_approved_baseline_inspect_only');
  inspectPrdReviewResponse({reviewPackage,packageDigest,authorContextId,response});
  if(!inspectOnly)assertPrdBatchActive(specs,[reviewPackage.feature]);
  reviewPackage=json(reviewPackage,256*1024);response=json(response,64*1024);id(authorContextId);
  need(digest(reviewPackage)===packageDigest&&reviewPackage.workflow==='cm-prd'
    &&['design','split'].includes(reviewPackage.stage),'prd_review_package_invalid');
  const match=typeof reviewPackage.feature==='string'&&reviewPackage.feature.match(/^([1-9]\d*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  need(match,'prd_review_feature_invalid');
  need(path.isAbsolute(specs)&&fs.realpathSync(specs)===specs,'prd_review_root_invalid');
  const reviews=path.join(specs,'.reviews');
  need(fs.realpathSync(reviews)===reviews&&fs.lstatSync(reviews).isDirectory(),'prd_review_path_invalid');
  const stage=reviewPackage.stage,feature=match[2],prefix=`prd-${feature}-${stage}`;
  const args={stage,feature,pendingSplit,approvedBaseline,evidence:path.join(reviews,`${prefix}-r1.md`),receipt:path.join(reviews,`${prefix}-disposition.json`)};
  const gate=inspectPrdReview(args);
  need(gate.package_sha256===packageDigest&&['dispatch_unknown','resume_disposition','completed'].includes(gate.outcome),
    'prd_review_unclaimed');
  const {result,examinedPaths,degraded}=inspectPrdReviewResponse({reviewPackage,packageDigest,authorContextId,response});
  // Preserve legacy rendered labels for exact archive-byte compatibility.
  // Their attestation wording does not prove reviewer identity or execution.
  const bytes=Buffer.from(['---',`at: ${response.at}`,`reviewer: ${response.reviewer}`,`independent: ${response.independent}`,
    ...(degraded?[`degraded_reason: ${JSON.stringify(response.degradedReason)}`]:[]),`package_sha256: ${packageDigest}`,
    `verdict: ${result.verdict}`,'scope:',...examinedPaths.map(file=>`  - ${file}`),'---','',
    'Current-host-attested review result; context identity and tool execution require host verification.',
    'Not a V3 invocation receipt, disposition, specification approval or task completion.',
    'Private review material; do not publish or transmit without separate authorization.',
    '```json',JSON.stringify({version:1,authorContextId,reviewPackage,response}),'```',''].join('\n'));
  const validate=file=>need((fs.lstatSync(file).mode&0o777)===0o600,'prd_review_permissions');
  const published=writeReviewEvidence({reviewsDir:reviews,name:path.basename(args.evidence),bytes,validate,inspectOnly});
  writeReviewEvidence({reviewsDir:reviews,name:path.basename(args.evidence),bytes,validate,inspectOnly:true});
  const after=inspectPrdReview(args);
  need(after.package_sha256===packageDigest&&['resume_disposition','completed'].includes(after.outcome),'prd_review_publication_unknown');
  return json({outcome:'r1_published',path:published.path,packageDigest,verdict:result.verdict,gate:after,
    source:'current_host_review_attestation',independent:response.independent,completionAuthorized:false});
}
