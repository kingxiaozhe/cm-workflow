// A terminal history record, never a revision or an approval transfer.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {need,json,digest} from '../cm-ai/effect-contract.mjs';
import {readCmInitSource,readCmWorkflowRecord} from '../cm-init/draft-inspection.mjs';
import {replaceSessionFile,readPrdSessionFile} from './session.mjs';
import {inspectCmPrdSources} from '../../../scripts/cm-prd-entry.mjs';
import {loadConfig} from '../../../scripts/cm-workflow-config.mjs';
import {inspectPrdReview} from '../../../scripts/cm-prd-review-gate.mjs';
// Cyclic with change.mjs; used only at call time.
import {assertPrdReviewsSettled} from './change.mjs';
const limit=16*1024*1024;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const validId=id=>typeof id==='string'&&/^prd-[a-zA-Z0-9-]{1,80}$/.test(id);
const directory=(specs,id)=>{
  need(validId(id),'prd_session_id_invalid');return path.join(specs,'.reviews/prd-sessions',id);
};
const inputs=entry=>({sourceDigest:digest(inspectCmPrdSources(entry)),configDigest:digest(loadConfig({projectRoot:entry.project}))});
export function readPrdInputsReplacement(specs,sessionId){
  const dir=directory(specs,sessionId);
  if(!fs.existsSync(dir))return null;
  need(fs.realpathSync(dir)===dir,'prd_session_path_invalid');
  const bytes=readPrdSessionFile(dir,'inputs-replaced.json');if(bytes===null)return null;
  const value=JSON.parse(bytes),{receiptDigest,...body}=value;
  need(value.version===1&&value.status==='inputs_replaced'&&value.sessionId===sessionId
    &&value.sessionState.identity.entry.specs===specs&&digest(body)===receiptDigest,'prd_replacement_changed');
  return value;
}
export function assertPrdBatchActive(specs,features){
  const base=path.join(specs,'.reviews/prd-sessions');if(!fs.existsSync(base))return;
  need(fs.realpathSync(base)===base,'prd_session_path_invalid');
  for(const id of fs.readdirSync(base).filter(validId)){
    const receipt=readPrdInputsReplacement(specs,id);
    need(!receipt||features&&features.every(f=>!receipt.features.includes(f)),'prd_batch_inputs_replaced');
  }
}
function fresh(specs,allowEmptyReviews=false){
  need(path.isAbsolute(specs)&&fs.realpathSync(specs)===specs,'prd_successor_not_fresh');
  need(!fs.readdirSync(specs).some(name=>/^\d+\./.test(name)||name==='.cm-specs-status'||name==='.reviews'&&!(allowEmptyReviews&&fs.realpathSync(path.join(specs,name))===path.join(specs,name)&&fs.readdirSync(path.join(specs,name)).length===0)),
    'prd_successor_not_fresh');
}
export function replacePrdInputs({session,sessionId,approved,reason,successorSpecs,successorSessionId}){
  need(approved===true&&typeof reason==='string'&&reason.trim(),'prd_replacement_authorization_required');
  need(validId(successorSessionId)&&successorSessionId.length>=8&&successorSessionId!==sessionId,'prd_predecessor_binding');
  const sessionState=session.state,{entry,runtime}=sessionState.identity;
  const request={approved:true,reason,successorSpecs,successorSessionId};
  const existing=readPrdInputsReplacement(entry.specs,sessionId);
  if(existing){need(digest(existing.request)===digest(request),'prd_replacement_conflict');return existing;}
  // Unknown calls remain archived as unknown; this does not resolve or replay them.
  const checkpoint=sessionState.active?.before??sessionState.checkpoint,analysis=checkpoint?.analysis;
  need(analysis&&checkpoint.change===null&&!checkpoint.publishedSummary&&analysis.stage!=='cancelled'
    &&!sessionState.checkpoint?.publishedSummary&&sessionState.checkpoint?.analysis?.stage!=='cancelled',
    'prd_replacement_not_ready');
  const oldInputs={sourceDigest:analysis.sourceDigest,configDigest:analysis.configDigest},replacementInputs=inputs(entry);
  need(digest(oldInputs)!==digest(replacementInputs),'prd_inputs_not_changed');
  need(successorSpecs!==entry.specs&&!successorSpecs.startsWith(entry.specs+path.sep)
    &&!entry.specs.startsWith(successorSpecs+path.sep),'prd_successor_not_fresh');fresh(successorSpecs);
  const nextEntry={...entry,specs:successorSpecs};
  need(inspectCmPrdSources(nextEntry).status==='ready','prd_successor_inputs_invalid');
  need(digest(inspectCmPrdSources(nextEntry).sourceInspection)===digest(inspectCmPrdSources(entry).sourceInspection),
    'prd_successor_inputs_changed');
  const features=(analysis.draft??analysis.designDraft)?.features.map(f=>f.directory)??[];
  const published=readCmWorkflowRecord(entry.specs,'.cm-specs-status');
  if(published!==null){
    const status=JSON.parse(published);
    need(Array.isArray(status.features)&&!status.features.some(feature=>features.includes(feature)),
      'prd_replacement_not_ready');
  }
  const reviewRecords=[],unreviewed=[];
  for(const feature of features){
    const slug=feature.replace(/^\d+\./,'');
    for(const stage of ['design','split']){
      const prefix=`prd-${slug}-${stage}`,base=path.join(entry.specs,'.reviews');
      const names=fs.existsSync(base)?fs.readdirSync(base).filter(n=>n.startsWith(prefix+'-')).sort():[];
      for(const name of names){const relative=`.reviews/${name}`,bytes=readCmInitSource(entry.specs,relative);
        reviewRecords.push({path:relative,sha256:sha(bytes),bytes:bytes.toString('base64')});}
      const required=stage==='split'||names.length>0||analysis.designDraft&&!analysis.designRiskSelection||analysis.designRiskSelection?.risks?.some(r=>r.feature===feature&&Object.values(r.signals).some(Boolean));
      if(required){const gate=inspectPrdReview({stage,feature:slug,evidence:path.join(base,prefix+'-r1.md'),receipt:path.join(base,prefix+'-disposition.json')});
        if(gate.outcome!=='completed')unreviewed.push({feature,stage,outcome:gate.outcome});}
    }
    // The save's task-scope record decides how later re-checks run; keep it with the reviews.
    const scopeRecord=`.reviews/prd-${slug}-task-scope.json`,scopeBytes=readCmInitSource(entry.specs,scopeRecord);
    if(scopeBytes!==null)reviewRecords.push({path:scopeRecord,sha256:sha(scopeBytes),bytes:scopeBytes.toString('base64')});
  }
  const body=json({version:1,status:'inputs_replaced',sessionId,reason,request,oldInputs,replacementInputs,
    successor:{sessionId:successorSessionId,entry:nextEntry,runtime,inputs:inputs(nextEntry)},features,reviewRecords,unreviewed,sessionState},limit);
  const receipt={...body,receiptDigest:digest(body)};
  // Compare again before the exclusive durable append. No old file is rewritten.
  need(digest(JSON.parse(readPrdSessionFile(directory(entry.specs,sessionId),'state.json')))===digest(sessionState)
    &&digest(session.state)===digest(sessionState)&&digest(inputs(entry))===digest(replacementInputs)
    &&digest(inputs(nextEntry))===digest(body.successor.inputs),'prd_replacement_inputs_changed');
  for(const item of reviewRecords)need(sha(readCmInitSource(entry.specs,item.path))===item.sha256,'prd_replacement_review_changed');
  replaceSessionFile(directory(entry.specs,sessionId),'inputs-replaced.json',null,JSON.stringify(receipt));
  return receipt;
}
export function readPrdPredecessor(specs){
  const bytes=readCmInitSource(specs,'.reviews/prd-predecessor.json');if(bytes===null)return null;
  const link=JSON.parse(bytes),file=link.path;
  need(path.isAbsolute(file)&&path.basename(file)==='inputs-replaced.json','prd_predecessor_binding');
  const oldSpecs=path.resolve(path.dirname(file),'../../..'),id=path.basename(path.dirname(file));
  const receipt=readPrdInputsReplacement(oldSpecs,id);
  need(receipt&&receipt.receiptDigest===link.receiptDigest&&receipt.successor.entry.specs===specs
    &&digest(link)===digest({sessionId:id,path:file,receiptDigest:receipt.receiptDigest,reason:receipt.reason}),
    'prd_predecessor_binding');return link;
}
// rev-parse/worktree list only, with a Git executable outside the given roots and no inherited Git
// environment (same approach as cm-ai reviewed integration). Returns the common dir only for a registered
// worktree root; anything else, or any failure, is null.
function worktreeCommonDir(root,excludedRoots){
  try{
    need(fs.realpathSync(root)===root,'prd_predecessor_binding');
    const inside=(dir,file)=>file===dir||file.startsWith(dir+path.sep),untrusted=file=>excludedRoots.some(dir=>inside(dir,file));
    let bin=null;const safe=[];
    for(const directory of (process.env.PATH??'').split(path.delimiter)){
      if(!directory||!path.isAbsolute(directory))continue;
      try{
        const dir=fs.realpathSync(directory);if(untrusted(dir))continue;safe.push(dir);
        const candidate=fs.realpathSync(path.join(dir,process.platform==='win32'?'git.exe':'git'));
        if(!bin&&!untrusted(candidate)&&fs.statSync(candidate).isFile()){fs.accessSync(candidate,fs.constants.X_OK);bin=candidate;}
      }catch{}
    }
    if(!bin)return null;
    const run=args=>spawnSync(bin,['--no-optional-locks','-c','core.fsmonitor=false','-C',root,...args],{
      env:{PATH:safe.join(path.delimiter),HOME:os.tmpdir(),USERPROFILE:os.tmpdir(),LANG:'C',LC_ALL:'C',
        GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull,GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',
        ...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})},timeout:5000,maxBuffer:65536});
    const result=run(['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir']);
    if(result.error||result.status!==0)return null;
    const lines=result.stdout.toString('utf8').trim().split('\n');
    if(lines.length!==2||fs.realpathSync(lines[0])!==root)return null;
    const listing=run(['worktree','list','--porcelain','-z']);
    if(listing.error||listing.status!==0||listing.stdout.toString('utf8').split('\0').filter(line=>line==='worktree '+root).length!==1)return null;
    return fs.realpathSync(lines[1]);
  }catch{return null;}
}
// The same code root, or another registered worktree root of the same Git repository.
const sameProject=(a,b,specs)=>{
  let x,y;try{x=fs.realpathSync(a);y=fs.realpathSync(b);}catch{return false;}
  if(x===y)return true;
  const excluded=[x,y,specs],common=worktreeCommonDir(x,excluded);
  return common!==null&&common===worktreeCommonDir(y,excluded);
};
// The successor specs carries a publication (summary or controlled revision); whether the owed reviews were done
// is decided from the review receipts, never from the status itself.
function published(specs){
  const bytes=readCmWorkflowRecord(specs,'.cm-specs-status');if(bytes===null)return false;
  // A revision first writes awaiting_review with empty specFiles to revoke approval; only a finished write lists them.
  const status=JSON.parse(bytes);return status!==null&&typeof status==='object'&&['awaiting_review','approved'].includes(status.status)
    &&Array.isArray(status.specFiles)&&status.specFiles.length>0;
}
// A batch feature missing from disk counts only when a saved revision removed it into its archive.
function removedByRevision(specs,dir){
  const base=path.join(specs,'.reviews');
  for(const name of fs.existsSync(base)?fs.readdirSync(base):[]){
    const hex=name.match(/^prd-change-([a-f0-9]{64})\.json$/)?.[1];if(!hex)continue;
    try{
      const value=JSON.parse(readCmWorkflowRecord(specs,`.reviews/${name}`));
      if(value.proposal?.proposalDigest!==hex||!Array.isArray(value.proposal.removed)||!value.proposal.removed.includes(dir))continue;
      const target=path.join(base,`prd-change-${hex}-removed`,dir);
      if(fs.existsSync(target)&&fs.realpathSync(target)===target&&fs.statSync(target).isDirectory())return true;
    }catch{}
  }
  return false;
}
// Read-only: the terminal receipt a --predecessor path names (null when that batch has none).
// The driver uses it to name the successor session/specs before launching the host.
export function readPrdPredecessorReceipt(file){
  need(typeof file==='string'&&path.isAbsolute(file)&&path.basename(file)==='inputs-replaced.json'&&fs.realpathSync(file)===file,'prd_predecessor_binding');
  const oldSpecs=path.resolve(path.dirname(file),'../../..'),oldId=path.basename(path.dirname(file));
  return {oldSpecs,oldId,receipt:readPrdInputsReplacement(oldSpecs,oldId)};
}
export function bindPrdPredecessor({entry,runtime,sessionId,predecessor}){
  // Omitted means "use the stored link"; an explicit value must name a receipt (an empty string is not "none").
  need(predecessor===undefined||typeof predecessor==='string'&&predecessor.length>0,'prd_predecessor_binding');
  const existing=readPrdPredecessor(entry.specs);
  if(existing){need(!predecessor||predecessor===existing.path,'prd_predecessor_binding');}
  const file=predecessor??existing?.path;if(!file)return null;
  const {oldId,receipt}=readPrdPredecessorReceipt(file);
  if(existing&&receipt&&receipt.successor.sessionId!==sessionId){
    // Only the first successor is bound to the receipt; later sessions (such as a change) reuse the verified
    // link once that successor has durably started on it and its batch was published with settled reviews. Neither the link nor the receipt is rewritten.
    // Reopening a later session that was admitted here: openPrdSession re-checks its stored identity (with this link).
    if(readPrdSessionFile(directory(entry.specs,sessionId),'state.json')!==null)return existing;
    const first=directory(entry.specs,receipt.successor.sessionId);
    need(fs.existsSync(first)&&fs.realpathSync(first)===first,'prd_predecessor_binding');
    const bytes=readPrdSessionFile(first,'state.json');need(bytes!==null,'prd_predecessor_binding');
    // The first successor must have started with the receipt's exact identity and inputs.
    const state=JSON.parse(bytes),analysis=(state.active?.before??state.checkpoint)?.analysis;
    need(digest(state.identity)===digest({entry:receipt.successor.entry,runtime:receipt.successor.runtime,predecessor:existing})
      &&analysis&&digest({sourceDigest:analysis.sourceDigest,configDigest:analysis.configDigest})===digest(receipt.successor.inputs),
      'prd_predecessor_binding');
    need(published(entry.specs)&&sameProject(entry.project,receipt.successor.entry.project,entry.specs),'prd_predecessor_binding');
    // A status alone is not proof: every feature of the first successor's own batch that is still present must have
    // review receipts settled exactly as a revision requires (features a later change added are not owed here).
    const batch=(analysis.draft??analysis.designDraft)?.features?.map(feature=>feature.directory)??[];
    need(batch.length>0&&batch.every(dir=>typeof dir==='string'&&/^[1-9]\d*\.[^/\\]+$/.test(dir)&&!dir.includes('..')),'prd_predecessor_binding');
    const present=batch.filter(dir=>fs.existsSync(path.join(entry.specs,dir)));
    need(batch.every(dir=>present.includes(dir)||removedByRevision(entry.specs,dir)),'prd_predecessor_binding');
    assertPrdReviewsSettled(entry.specs,present,{requireSplit:true});
    return existing;
  }
  need(receipt&&receipt.successor.sessionId===sessionId&&receipt.successor.runtime===runtime
    &&digest(receipt.successor.entry)===digest(entry),'prd_predecessor_binding');
  const link={sessionId:oldId,path:file,receiptDigest:receipt.receiptDigest,reason:receipt.reason};
  if(existing){
    need(digest(existing)===digest(link),'prd_predecessor_binding');
    if(!fs.existsSync(path.join(directory(entry.specs,sessionId),'state.json')))
      need(digest(inputs(entry))===digest(receipt.successor.inputs),'prd_predecessor_inputs_changed');
    return existing;
  }
  need(digest(inputs(entry))===digest(receipt.successor.inputs),'prd_predecessor_inputs_changed');fresh(entry.specs,true);
  try{fs.mkdirSync(path.join(entry.specs,'.reviews'),{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  replaceSessionFile(path.join(entry.specs,'.reviews'),'prd-predecessor.json',null,JSON.stringify(link));
  return link;
}
