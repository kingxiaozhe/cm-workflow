// Pure storage representation only. The runner still validates every restored
// checkpoint transition, package link, receipt and completion prerequisite.
import path from 'node:path';
import {readReviewPackage} from './review-package.mjs';
import {requirementsExcerptBytes} from './specification-material.mjs';
import {digest,json,shape,need,hex,id,validIdentity,freeze,JOURNAL_PAYLOAD_LIMIT} from './effect-contract.mjs';

const INVALID='checkpoint_package_material_invalid',STATE_LIMIT=16*1024*1024;
const MARKER_ALLOWANCE=1024,REFERENCE_ALLOWANCE=512;
// The record budget before it was raised to 4 MiB; see checkpointPackageBudget.
export const INLINE_PACKAGE_LIMIT=1024*1024;
const must=condition=>need(condition,INVALID);
const guarded=run=>{try{return run();}catch(error){if(error?.code===INVALID)throw error;throw Object.assign(new Error(INVALID),{code:INVALID});}};
const size=value=>Buffer.byteLength(JSON.stringify(value));
const same=(left,right)=>digest(left)===digest(right);
const sameRun=(left,right)=>same({...left,attempt:right.attempt},right);
// Representation eligibility is derived from durable execution mode only.
// It is not scope authority, a recovery grant, or a requirement to revise scope.
export function packageMaterialEligible(rawConfig,version=3){
  try{const config=json(rawConfig,STATE_LIMIT),policy=config.controlPolicy;
    // verification 是 control policy 的合法可选项（取值规则同 readControlPolicy）：漏掉它会让开了验证闸门的运行
    // 永远不能存档审查包，审查包稍大就卡在开工前（实跑实拦）。验证闸门与存储表示正交，这里只放行这一项
    const verifies=policy!==null&&typeof policy==='object'&&Object.hasOwn(policy,'verification');
    validIdentity(config.identity);shape(policy,['version','development','bootstrap','qa','qaFix',...(verifies?['verification']:[])]);
    must(!verifies||['disabled','precheck','auto'].includes(policy.verification));
    must(['disabled','run'].includes(policy.qa)&&['disabled','manual','auto'].includes(policy.qaFix)
      &&(policy.qaFix==='disabled'||policy.qa==='run'));
    return version===3&&typeof config.root==='string'&&path.isAbsolute(config.root)
      &&path.resolve(config.root)===config.root&&!config.root.includes('\0')
      &&policy?.version===2&&policy.development==='conversation'&&policy.bootstrap==='disabled'
      &&['bootstrap','providerDevelopment','parallelSelection','parallelMember','batchWorkflowsDigest','codeProjectPaths','codeProjects']
        .every(key=>!Object.hasOwn(config,key));
  }catch{return false;}
}
const referenceTypes=['effect-checkpoint','review-invocation-reconciled'];
const reconciliationKeys=['invocationId','registeredDigest','startedDigest','resultDigest','receiptDigest'];
function bindingValue(type,raw={}){
  must(referenceTypes.includes(type));const binding=json(raw);
  shape(binding,type==='effect-checkpoint'?[]:reconciliationKeys);
  if(type==='review-invocation-reconciled'){
    id(binding.invocationId);for(const key of reconciliationKeys.slice(1)){
      if(key==='startedDigest'&&binding[key]===null)continue;hex(binding[key]);}
  }
  return binding;
}
function storageHeader(payload){
  const common=['effectId','checkpoint','version','protocol','type'];
  shape(payload,[...common,...(payload.type==='review-invocation-reconciled'?reconciliationKeys:[]),
    ...['packageMaterial','packageRef'].filter(key=>Object.hasOwn(payload,key))]);
  bindingValue(payload.type,Object.fromEntries(reconciliationKeys.filter(key=>Object.hasOwn(payload,key)).map(key=>[key,payload[key]])));
}
function packageValue(raw,identity){
  const value=json(raw,STATE_LIMIT);validIdentity(identity);validIdentity(value?.identity);
  must([1,2].includes(value.version)&&value.kind==='cm-review-package'&&sameRun(value.identity,identity));hex(value.packageDigest);
  const {packageDigest,...body}=value;must(digest(body)===packageDigest);return value.version===2?readReviewPackage(value):value;
}
function history(raw,identity){
  validIdentity(identity);const records=json(raw,STATE_LIMIT);must(Array.isArray(records)&&records.length<=1024);
  let previous=null;
  for(const [index,record] of records.entries()){
    shape(record,['version','seq','id','kind','payload','previousDigest','digest']);hex(record.digest);
    const {digest:hash,...body}=record;
    must(record.version===1&&record.seq===index+1&&record.id===`runner.${String(index+1).padStart(6,'0')}`
      &&record.previousDigest===previous&&digest(body)===hash&&size(record.payload)<=JOURNAL_PAYLOAD_LIMIT);
    previous=hash;
  }
  if(records.length){const initial=records[0]?.payload?.config?.identity;validIdentity(initial);
    must(sameRun(initial,identity));}
  return records;
}
function checkpointValue(checkpoint,effectId,pkg,identity){
  must(checkpoint&&typeof checkpoint==='object'&&!Array.isArray(checkpoint)&&[1,2].includes(checkpoint.attempt));
  const current=checkpoint.cache?.at(-1);must(current?.effect?.id===effectId);
  validIdentity(current.effect.identity);validIdentity(current.result?.identity);
  must(sameRun(current.effect.identity,identity)&&sameRun(current.result.identity,identity)
    &&current.result.identity.attempt===checkpoint.attempt&&current.result.packageDigest===pkg.packageDigest);
  return current.effect;
}
function materialRecord(record,records,index,identity){
  const p=record.payload;must(record.kind==='result'&&p.version===3&&p.protocol==='cm-task-runner'&&p.type==='effect-checkpoint'
    &&p.packageMaterial===true&&!Object.hasOwn(p,'packageRef'));
  const pkg=packageValue(p.checkpoint?.reviewPackage,identity),effect=checkpointValue(p.checkpoint,p.effectId,pkg,identity);
  must(p.checkpoint.state==='awaiting_review'&&effect.kind==='develop'
    &&same(pkg.identity,identity)&&p.checkpoint.attempt===pkg.identity.attempt
    &&same(effect.identity,pkg.identity)&&same(p.checkpoint.cache.at(-1).result.identity,pkg.identity));
  const intent=records.slice(0,index).findLast(row=>row.payload.type==='effect-intent'&&row.payload.effect?.id===p.effectId);
  must(intent?.kind==='intent'&&same(intent.payload.effect,effect));
  return pkg;
}
function referenceValue(raw){const ref=json(raw);shape(ref,['recordId','recordDigest','packageDigest']);
  must(typeof ref.recordId==='string'&&/^runner\.[0-9]{6}$/.test(ref.recordId));hex(ref.recordDigest);hex(ref.packageDigest);return ref;}
function findReference(records,pkg,identity){
  let found=null;
  for(const [index,record] of records.entries())if(Object.hasOwn(record.payload,'packageMaterial')){
    const who=record.payload.checkpoint?.reviewPackage?.identity;validIdentity(who);
    must(sameRun(who,identity));
    const material=materialRecord(record,records,index,who);
    if(material.packageDigest===pkg.packageDigest){must(same(material,pkg));
      found={recordId:record.id,recordDigest:record.digest,packageDigest:material.packageDigest};}
  }
  return found;
}
export function packageMaterialReference(rawRecords,rawPackage,identity){return guarded(()=>{
  const records=history(rawRecords,identity),pkg=packageValue(rawPackage,identity);
  return freeze(findReference(records,pkg,identity));
});}

export function resolveCheckpointPackage(rawPayload,rawRecords,identity){return guarded(()=>{
  const payload=json(rawPayload,STATE_LIMIT),material=Object.hasOwn(payload,'packageMaterial'),referenced=Object.hasOwn(payload,'packageRef');
  must(!(material&&referenced));
  // Historic inline payloads retain their exact logical shape and old validator.
  if(!material&&!referenced)return json(payload.checkpoint,STATE_LIMIT);
  const records=history(rawRecords,identity);
  must(payload.version===3&&payload.protocol==='cm-task-runner'&&referenceTypes.includes(payload.type)
    &&size(payload)<=JOURNAL_PAYLOAD_LIMIT);storageHeader(payload);
  if(material){
    must(payload.type==='effect-checkpoint');
    const body={version:1,seq:records.length+1,id:`runner.${String(records.length+1).padStart(6,'0')}`,kind:'result',payload,
      previousDigest:records.at(-1)?.digest??null};
    materialRecord({...body,digest:digest(body)},records,records.length,identity);
    return json(payload.checkpoint,STATE_LIMIT);
  }
  const ref=referenceValue(payload.packageRef);
  must(payload.checkpoint?.reviewPackage===null);
  const index=records.findIndex(record=>record.id===ref.recordId);must(index>=0);
  const record=records[index];must(record.digest===ref.recordDigest);
  const who=record.payload.checkpoint?.reviewPackage?.identity;validIdentity(who);must(sameRun(who,identity));
  const pkg=materialRecord(record,records,index,who);must(pkg.packageDigest===ref.packageDigest);
  const effect=checkpointValue(payload.checkpoint,payload.effectId,pkg,identity);
  if(payload.type==='review-invocation-reconciled')must(effect.kind==='review');
  return json({...payload.checkpoint,reviewPackage:pkg},STATE_LIMIT);
});}

// Conservative driver preflight. Real append validation additionally measures
// the exact payload/envelope; this does not change any journal or review limit.
export function checkpointPackageBudget({inlineBytes,packageBytes,reserve,enabled,referenced=false,excerptBytes=0}){return guarded(()=>{
  must([inlineBytes,packageBytes,reserve,excerptBytes].every(v=>Number.isSafeInteger(v)&&v>=0)
    &&excerptBytes<=packageBytes&&packageBytes<=inlineBytes&&reserve<JOURNAL_PAYLOAD_LIMIT&&typeof enabled==='boolean'&&typeof referenced==='boolean');
  const budget=JOURNAL_PAYLOAD_LIMIT-reserve;
  // A package repeats in every later checkpoint unless archived once. The whole
  // state stays 16 MiB, so packages above the original 1 MiB record budget go to
  // a material archive however large the record limit is (a 3.6 MB package
  // repeated through two review rounds overflows the state after the task
  // commit). Runs without archives keep that original inline budget and are
  // refused before develop is accepted, as before the record limit was raised.
  // excerptBytes (the package's requirements excerpt, at most ~64 KiB escaped)
  // is not charged to that original budget, so a package that fit inline before
  // the excerpt existed still does; the real record limit always applies.
  const inline=Math.max(0,Math.min(JOURNAL_PAYLOAD_LIMIT,INLINE_PACKAGE_LIMIT+excerptBytes)-reserve);
  if(!enabled||!referenced&&inlineBytes<=inline)return freeze({fits:inlineBytes<=inline,material:false,bytes:inlineBytes,budget:inline});
  const bytes=inlineBytes-packageBytes+REFERENCE_ALLOWANCE,material=!referenced;
  return freeze({fits:bytes<=budget&&(!material||inlineBytes+MARKER_ALLOWANCE<=JOURNAL_PAYLOAD_LIMIT),material,bytes,budget});
});}
export function checkpointStoragePlan({records:rawRecords,effectId,checkpoint:rawCheckpoint,identity,enabled,reserve,type='effect-checkpoint',binding:rawBinding={}}){return guarded(()=>{
  must(typeof enabled==='boolean');const checkpoint=json(rawCheckpoint,STATE_LIMIT),records=history(rawRecords,identity);
  must(typeof effectId==='string'&&effectId.length>0);
  const binding=bindingValue(type,rawBinding);
  const payload={effectId,checkpoint,version:3,protocol:'cm-task-runner',type,...binding};
  // Invalid budgets are rejected even for legacy/small packages.
  checkpointPackageBudget({inlineBytes:size(payload),packageBytes:checkpoint.reviewPackage?size(checkpoint.reviewPackage):0,reserve,enabled,
    excerptBytes:requirementsExcerptBytes(checkpoint.reviewPackage)});
  if(!enabled||checkpoint.reviewPackage===null)return freeze({checkpoint,payloadFields:{}});
  const pkg=packageValue(checkpoint.reviewPackage,identity),effect=checkpointValue(checkpoint,effectId,pkg,identity);
  const ref=findReference(records,pkg,identity);
  // Develop reserved the later checkpoints before accepting its inline package.
  // Those later records enforce their actual limit, not that future reserve again;
  // a review or completion (including a reconciled review invocation) cannot
  // introduce a first material archive.
  // 同理，不是合法存档来源的开发检查点（不在待审、或包不属于本轮，如第二轮失败仍保留的第一轮内联包）也不能
  // 开第一份存档：资格可能在运行中途翻转（升级后放行 verification），这时照旧内联，按记录上限落盘（Codex 审查实拦）
  const source=effect.kind==='develop'&&checkpoint.state==='awaiting_review'&&same(pkg.identity,identity)&&checkpoint.attempt===pkg.identity.attempt;
  if(!ref&&!source){
    must(size(payload)<=JOURNAL_PAYLOAD_LIMIT);return freeze({checkpoint,payloadFields:{}});
  }
  const budget=checkpointPackageBudget({inlineBytes:size(payload),packageBytes:size(pkg),reserve,enabled,referenced:ref!==null,
    excerptBytes:requirementsExcerptBytes(pkg)});
  must(budget.fits);
  if(ref){
    const stored={...checkpoint,reviewPackage:null},fields={packageRef:ref};
    const final={...payload,checkpoint:stored,...fields};must(size(final)<=JOURNAL_PAYLOAD_LIMIT);
    resolveCheckpointPackage(final,records,identity);return freeze({checkpoint:stored,payloadFields:fields});
  }
  if(!budget.material)return freeze({checkpoint,payloadFields:{}});
  const fields={packageMaterial:true},final={...payload,...fields};must(size(final)<=JOURNAL_PAYLOAD_LIMIT);
  resolveCheckpointPackage(final,records,identity);return freeze({checkpoint,payloadFields:fields});
});}
