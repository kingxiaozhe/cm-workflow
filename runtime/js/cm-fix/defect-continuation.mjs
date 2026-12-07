import fs from 'node:fs';
import path from 'node:path';
import {id,json,need,shape,text} from '../cm-ai/effect-contract.mjs';
import {MiB,STATE_LIMIT} from '../cm-ai/execution-store-limits.mjs';
import {validFindingRule} from '../cm-ai/review-accounting.mjs';

const MAX_RUNS=64, MAX_REVIEWS=5, MAX_BYTES=64*1024;
const BLOCKED='rediagnosis_review_limit_reached';
const invalid='fix_continuation_invalid';
export const FIX_DEFECT_LINKS_VERSION=1;
export const FIX_CONTINUATION_ERRORS=new Set([invalid,'fix_prior_defect_unlinked']);

function refuse(reason,code=invalid){
  throw Object.assign(new Error(`${code}: ${reason}`),{code,reason});
}

export function readPriorDefectReviews(raw,runId,priorRunId){
  const value=json(raw,MAX_BYTES);
  const hasOmitted=Object.hasOwn(value,'omitted');
  shape(value,['runs','causeReviews','reviews',...(hasOmitted?['omitted']:[])]);
  need(Number.isInteger(value.runs)&&value.runs>=1&&value.runs<=MAX_RUNS
    &&Number.isSafeInteger(value.causeReviews)&&value.causeReviews>=value.runs
    &&Array.isArray(value.reviews),'invalid_package');
  const omitted=hasOmitted?value.omitted:0;
  need((!hasOmitted||Number.isInteger(omitted)&&omitted>0)
    &&value.reviews.length+omitted===Math.min(value.runs,MAX_REVIEWS),'invalid_package');
  if(priorRunId!==undefined&&value.reviews.length)need(value.reviews[0].runId===priorRunId,'invalid_package');
  const seen=new Set([runId]);
  let rounds=0;
  for(const review of value.reviews){
    shape(review,['runId','round','verdict','findings']);id(review.runId);
    need(!seen.has(review.runId)&&[1,2].includes(review.round)
      &&['approved','changes_requested','blocked'].includes(review.verdict)
      &&Array.isArray(review.findings)&&review.findings.length<=100,'invalid_package');
    seen.add(review.runId);rounds+=review.round;
    const ids=new Set();let blocking=false;
    for(const finding of review.findings){
      const rule=Object.hasOwn(finding,'rule');
      shape(finding,['id','severity','message',...(rule?['rule']:[])]);id(finding.id);text(finding.message);
      need(!ids.has(finding.id)&&['P0','P1','P2','P3'].includes(finding.severity)
        &&(!rule||validFindingRule(finding)),'invalid_package');
      ids.add(finding.id);blocking||=finding.severity!=='P3';
    }
    need((review.verdict!=='approved'||!blocking)&&(review.verdict!=='changes_requested'||blocking),'invalid_package');
  }
  const hidden=value.runs-value.reviews.length;
  need(value.causeReviews>=rounds+hidden&&value.causeReviews<=rounds+2*hidden,'invalid_package');
  return value;
}

function readLinks(configuration){
  const {continues,independentOf=[]}=configuration;
  if(Object.hasOwn(configuration,'continues')){
    try{shape(continues,['runId']);id(continues.runId);}
    catch{refuse('continues 必须是 {runId: "原运行 ID"}，请填写同一规格目录的 cm-fix 运行 ID。');}
  }
  try{need(Array.isArray(independentOf)&&new Set(independentOf).size===independentOf.length);independentOf.forEach(id);}
  catch{refuse('independentOf 必须是运行 ID 数组，每个 ID 只填一次。');}
  return {head:continues?.runId,independentOf};
}

function runDirectories(specsRoot){
  const directory=path.join(specsRoot,'.reviews','.execution');
  try{
    if(fs.realpathSync(directory)!==directory)return [];
    return fs.readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>entry.name).sort();
  }
  catch(error){if(['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code))return [];throw error;}
}

function firstRecordEnd(prefix,start){
  if(prefix[start]!=='{')return -1;
  let depth=0,quoted=false;
  for(let i=start;i<prefix.length;i++){
    const char=prefix[i];
    if(quoted&&char==='\\'){i++;continue;}
    if(char==='"')quoted=!quoted;
    if(quoted)continue;
    if(char==='{')depth++;
    if(char==='}'&&--depth===0)return i+1;
  }
  return -1;
}

// Store JSON begins with the header and the first, uncompressed record.
// Read only enough prefix to identify it. Every candidate still needs the
// normal snapshot reader and owner replay before it can supply a link or block.
export function probeFixRun(specsRoot,runId){
  id(runId);
  const dir=path.join(specsRoot,'.reviews','.execution',runId);
  need(fs.realpathSync(dir)===dir,'unsupported_path');
  const fd=fs.openSync(path.join(dir,'state.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const stat=fs.fstatSync(fd);
    need(stat.isFile()&&stat.nlink===1&&(stat.mode&0o077)===0&&stat.size<=STATE_LIMIT,'unsupported_file');
    const limit=Math.min(stat.size,MiB+4096),recordsKey=',"records":[';
    for(let size=Math.min(4096,limit);size>0;size=Math.min(2*size,limit)){
      const bytes=Buffer.alloc(size);
      need(fs.readSync(fd,bytes,0,size,0)===size,'snapshot_changed');
      const prefix=bytes.toString('utf8'),offset=prefix.indexOf(recordsKey);
      const end=offset<0?-1:firstRecordEnd(prefix,offset+recordsKey.length);
      if(end!==-1){
        const {identity,records:[first]}=JSON.parse(prefix.slice(0,end)+']}');
        shape(identity,['repositoryId','runId']);id(identity.repositoryId);
        need(identity.runId===runId,'identity_mismatch');
        need(first.id==='fix-configuration'&&first.kind==='intent'&&first.payload?.workflow==='cm-fix-stages-v1','fix_history_invalid');
        return {identity,defectLinks:first.payload.defectLinks};
      }
      if(size===limit||offset>=0&&prefix[offset+recordsKey.length]===']')break;
    }
    need(false,'fix_history_invalid');
  }finally{fs.closeSync(fd);}
}

// Only consulted at creation. The caller supplies read-only owner replay, so
// a damaged neighbor cannot add a link or a blocker to a different run.
export function prepareFixDefectContinuation({specsRoot,identity,configuration,readRun}){
  const {head,independentOf}=readLinks(configuration),runsById=new Map();
  const lookup=(runId,probedIdentity)=>{
    if(!runsById.has(runId)){
      let run=null;try{run=readRun(runId,probedIdentity);}catch{}
      runsById.set(runId,run);
    }
    return runsById.get(runId);
  };
  const visited=new Set([identity.runId]),reviews=[];
  let causeReviews=0;
  for(let runId=head;runId!=null;){
    if(runId===identity.runId)refuse('continues 不能接续本运行。请使用一个新的 runId，并指向更早的运行。');
    if(visited.has(runId))refuse(`continues 链在 ${runId} 成环。请核对旧运行链接，选择有效的接续目标。`);
    if(visited.size>MAX_RUNS)refuse(`continues 链最多接续 ${MAX_RUNS} 个旧运行。请先收敛修复方案或转 cm-prd 改设计。`);
    visited.add(runId);
    const run=lookup(runId);
    if(!run)refuse(`找不到可读取的 cm-fix 运行 ${runId}。请核对 runId、规格目录和 repositoryId。`);
    if(run.repositoryId!==identity.repositoryId)refuse(`运行 ${runId} 的 repositoryId 与本运行不同。请填写同一仓库、更早的 cm-fix 运行 ID。`);
    if(runId===head&&run.stage==='completed')refuse(`运行 ${runId} 已完成。请填写同一缺陷尚未完成的旧运行 ID。`);
    if(!run.latestReview)refuse(`运行 ${runId} 没有根因审查结论。请填写已取得结论的旧运行 ID。`);
    causeReviews+=run.causeReviews;
    if(reviews.length<MAX_REVIEWS)reviews.push(run.latestReview);
    runId=run.continues;
  }
  const existing=runDirectories(specsRoot).filter(runId=>runId!==identity.runId);
  const blocked=[],linked=new Set(),legacy=new Set();
  for(const runId of existing){
    let header;
    try{header=probeFixRun(specsRoot,runId);}catch{continue;}
    if(header.defectLinks===undefined)legacy.add(runId);
    if(header.defectLinks!==FIX_DEFECT_LINKS_VERSION)continue;
    const run=lookup(runId,header.identity);
    if(run?.defectLinks!==FIX_DEFECT_LINKS_VERSION)continue;
    if(run.continues)linked.add(run.continues);
    if(run.stage===BLOCKED)blocked.push(runId);
  }
  for(const runId of independentOf){
    if(legacy.has(runId))refuse(`independentOf 中的 ${runId} 是旧版运行，无需声明。请移除此 ID。`);
    if(!blocked.includes(runId)||runId===head)refuse(`independentOf 中的 ${runId} 必须是可读取且停在 ${BLOCKED} 的无关运行。请更正或移除此 ID。`);
  }
  const unlinked=blocked.filter(runId=>!linked.has(runId));
  if(unlinked.length&&!unlinked.includes(head)&&!unlinked.every(runId=>independentOf.includes(runId)))
    refuse(`以下运行的根因审查已达上限，且尚无接续运行：${unlinked.join('、')}。同一缺陷请填写 continues: {runId: "原运行 ID"}。无关缺陷请在 independentOf 中逐个列出这些 ID。已决定放弃的运行可先执行 cancel。`,'fix_prior_defect_unlinked');

  if(!head)return null;
  const value={runs:visited.size-1,causeReviews,reviews};
  while(Buffer.byteLength(JSON.stringify(value),'utf8')>MAX_BYTES){
    reviews.pop();value.omitted=(value.omitted??0)+1;
  }
  return readPriorDefectReviews(value,identity.runId,head);
}
