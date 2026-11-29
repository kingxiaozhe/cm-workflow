// Immutable archive of review source declarations, not proof of reviewer identity or execution.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readCmInitSource,inspectCmInitDraft} from './draft-inspection.mjs';
import {digest,need} from '../cm-ai/effect-contract.mjs';
import {reviewResultForPaths} from '../cm-ai/review-runner.mjs';
import {writeReviewEvidence} from '../cm-ai/review-evidence-file.mjs';
import {createdByRecord,checkCreatedBy,assertResumable} from '../executor-version.mjs';

// createdBy (archive version 2) names the CM release that wrote the archive; version 1
// archives predate it. 0.21.7 and earlier accept only version 1, so they refuse a 2.
function archiveBytes({project,reviewPackage,review,createdBy=null}){
  const {packageDigest,...body}=reviewPackage;
  need(packageDigest===digest(body)&&body.project===project,'review_package_mismatch');
  // Legacy source/channel/independent labels are checked as declarations only.
  need(review.source==='current_host_review_attestation'&&review.packageDigest===packageDigest
    &&review.independent===true&&['codex-subagent','codex-cli','claude-cli'].includes(review.reviewer),
  'init_review_evidence_invalid');
  need(typeof review.at==='string'&&Number.isFinite(Date.parse(review.at))
    &&new Date(review.at).toISOString()===review.at,'init_review_evidence_invalid');
  const checked=reviewResultForPaths(review.result,reviewPackage,body.examinedPaths);
  need(checked.verdict==='approved','init_review_not_approved');
  need(path.isAbsolute(project)&&fs.realpathSync(project)===project,'unsupported_path');
  // Retain legacy rendered labels to preserve existing archive bytes and recovery.
  const bytes=Buffer.from(['---','workflow: cm-init',`at: ${review.at}`,`reviewer: ${review.reviewer}`,
    'independent: true','verdict: approved',`package_sha256: ${packageDigest}`,'scope:',
    ...body.examinedPaths.map(file=>`  - ${file}`),'---','',
    'Host-attested independent draft review. Not a V3 receipt, write result or task completion.',
    'Contains private project material. Do not publish or transmit without separate authorization.',
    '```json',JSON.stringify(createdBy===null?{version:1,reviewPackage,review}:{version:2,createdBy,reviewPackage,review}),'```',''].join('\n'));
  need(bytes.length<=256*1024,'limit_exceeded');
  return bytes;
}

export function publishCmInitReviewEvidence({project,reviewPackage,review}){
  const bytes=archiveBytes({project,reviewPackage,review,createdBy:createdByRecord()});
  const {packageDigest}=reviewPackage;
  const reviewsDir=path.join(project,'.reviews');
  try{fs.mkdirSync(reviewsDir,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  need(fs.lstatSync(reviewsDir).isDirectory()&&!fs.lstatSync(reviewsDir).isSymbolicLink()
    &&fs.realpathSync(reviewsDir)===reviewsDir,'unsupported_path');
  const name=`cm-init-${packageDigest}.md`;
  const validate=file=>need((fs.lstatSync(file).mode&0o777)===0o600,'init_review_evidence_permissions');
  const published=writeReviewEvidence({reviewsDir,name,bytes,validate});
  writeReviewEvidence({reviewsDir,name,bytes,validate,inspectOnly:true});
  return {...published,packageDigest,kind:'cm-init-review-archive',completionAuthorized:false};
}

// Read-only current-state comparison. Archive contents never reauthorize a write.
// Read-only: a version-2 archive's createdBy is checked for damage, never compared.
export function inspectCmInitRecovery({project,packageDigest}){
  return loadCmInitRecoveryDraft({project,packageDigest,resume:false}).report;
}

// Host-only draft input; neither the archived verdict nor confirmation is restored.
// resume (the --resume-draft host): an older executor never continues an archive a
// newer release wrote. The host calls assertCmInitArchiveResumable before any write.
export function assertCmInitArchiveResumable({project,packageDigest}){
  loadCmInitRecoveryDraft({project,packageDigest,resume:true});
}
export function loadCmInitRecoveryDraft({project,packageDigest,resume=true}){
  need(typeof packageDigest==='string'&&/^[a-f0-9]{64}$/.test(packageDigest),'init_archive_digest_invalid');
  need(path.isAbsolute(project)&&fs.realpathSync(project)===project,'unsupported_path');
  const relative=`.reviews/cm-init-${packageDigest}.md`;
  const bytes=readCmInitSource(project,relative);
  need(bytes!==null&&bytes.length<=256*1024,'init_archive_invalid');
  need((fs.lstatSync(path.join(project,relative)).mode&0o777)===0o600,'init_review_evidence_permissions');
  let saved;
  try{saved=JSON.parse(bytes.toString('utf8').split('\n').at(-3));}catch{need(false,'init_archive_invalid');}
  need([1,2].includes(saved?.version)&&saved.reviewPackage?.packageDigest===packageDigest,'init_archive_invalid');
  // A createdBy on version 1, or a missing/bad one on version 2, is damage, never a legacy archive.
  const createdBy=saved.version===2?checkCreatedBy(Object.hasOwn(saved,'createdBy')?saved.createdBy:null)
    :Object.hasOwn(saved,'createdBy')?checkCreatedBy(null):null;
  if(resume&&createdBy)assertResumable(createdBy);
  need(archiveBytes({project,reviewPackage:saved.reviewPackage,review:saved.review,createdBy}).equals(bytes),'init_archive_invalid');
  const pkg=saved.reviewPackage;
  need(pkg.kind==='cm-init-draft-review-package'&&pkg.version===1,'init_archive_invalid');
  const inspection=inspectCmInitDraft({project,documents:pkg.documents,selection:pkg.selection});
  need(Array.isArray(pkg.originals)&&pkg.originals.length===pkg.documents.length,'init_archive_invalid');
  const sha=value=>createHash('sha256').update(value).digest('hex');
  const files=inspection.changes.map((change,index)=>{
    const original=pkg.originals[index];
    need(original?.path===change.path&&(original.content===null||typeof original.content==='string'), 'init_archive_invalid');
    const before=original.content===null?null:sha(Buffer.from(original.content));
    need(before===original.sha256,'init_archive_invalid');
    return {path:change.path,status:change.beforeSha256===change.afterSha256?'written':
      change.beforeSha256===before?'not_written':'conflict',sha256:change.beforeSha256};
  });
  const report={version:1,workflow:'cm-init',phase:'recovery_inspection',packageDigest,files,
    status:files.some(file=>file.status==='conflict')?'conflict':files.every(file=>file.status==='written')?'matches_reviewed_draft':'incomplete',
    source:'archive_and_current_disk',writeAuthorized:false,completionAuthorized:false,
    next:'host_review_current_state_before_any_new_authorization'};
  return {report,documents:pkg.documents,selection:pkg.selection,inspection};
}
