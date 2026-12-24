// What cm-prd-drive prints for a --change session. The host replies with its whole state
// (every feature's originals, the accepted parts and the proposal twice), so one edited
// line came back as hundreds of KB that the author then re-read to check it. Display only:
// the host reply, the session record and the proposal digest are untouched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';

export const PRD_CHANGE_RESULT_FILE='change-result.json';
const sha=value=>createHash('sha256').update(value).digest('hex');

// Every changed line, one line of context; the caller falls back to the full reply on failure.
function lineDiff(before,after){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-change-diff-'));
  try{
    for(const [name,content] of [['before',before],['after',after]])fs.writeFileSync(path.join(dir,name),content,{mode:0o600});
    const result=spawnSync('git',['diff','--no-index','--text','--unified=1','--no-color','--no-ext-diff','--no-textconv','--','before','after'],
      {cwd:dir,encoding:'utf8',timeout:30000,maxBuffer:16*1024*1024});
    const start=result.stdout?.indexOf('\n@@ ')??-1;
    if(result.error||result.status!==1||start<0)throw new Error('prd_change_diff_failed');
    return result.stdout.slice(start+1).replace(/\n$/,'').split('\n');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
}

export function prdChangedFiles(before,after,removed){
  const gone=Object.keys(before).filter(file=>!Object.hasOwn(after,file)&&removed(file))
    .map(file=>({path:file,change:'removed',sha256:null}));
  return [...Object.entries(after).filter(([file,content])=>before[file]!==content)
    .map(([file,content])=>({path:file,change:Object.hasOwn(before,file)?'changed':'added',sha256:sha(content),
      diff:lineDiff(before[file]??'',content)})),...gone].sort((a,b)=>a.path<b.path?-1:1);
}

export function summarizePrdChange(result){
  const {before,parts,proposal,contextCheck:recorded,messages,userCases,...rest}=result;
  // A resubmitted draft keeps the previous draft's check in the state until its own check runs.
  const contextCheck=result.stage!=='change_check'&&recorded?.draftDigest===proposal?.draftDigest?recorded:null;
  const current=proposal?.files??Object.fromEntries((parts?.features??[]).flatMap(feature=>
    feature.documents.map(doc=>[`${feature.directory}/${doc.path}`,doc.content])));
  const removed=proposal?.removed??parts?.removed??[];
  // Before the tasks stage only the accepted documents exist; a file not drafted yet is not removed.
  const files=prdChangedFiles(before.files,current,file=>removed.includes(file.split('/')[0])
    ||Boolean(proposal)&&result.selected.includes(file.split('/')[0]));
  const checks=(contextCheck?.features??[]).flatMap(feature=>feature.checks.map(check=>({directory:feature.directory,...check})));
  return {...rest,removed,changedFiles:files,
    ...(result.stage==='change_check'?{pendingChecks:proposal.mechanicalSelfCheck.pending}:{}),
    ...(proposal?{proposal:{proposalDigest:proposal.proposalDigest,summary:proposal.summary,counts:proposal.counts,
      testCasesReasons:proposal.features.filter(feature=>feature.testCasesReason!==null)
        .map(feature=>({directory:feature.directory,reason:feature.testCasesReason})),
      changedUserCases:proposal.changedUserCases}}:{}),
    selfCheck:{status:!contextCheck?'not_run':contextCheck.status==='failed'?'fail':'pass',
      checked:checks.length,failed:checks.filter(check=>check.status==='failed')}};
}

// The host row as printed: change-mode replies are summarized and the untouched reply goes to
// `directory` (cm-autonomy.mjs check-proposal reads it there); any other reply is returned as is.
export function presentPrdChange(row,directory){
  const result=row?.result;
  if(result?.mode!=='change'||!result.before?.files)return row;
  const target=path.join(directory,PRD_CHANGE_RESULT_FILE),temporary=`${target}.${randomUUID()}`;
  const summary=summarizePrdChange(result);
  try{fs.writeFileSync(temporary,JSON.stringify(row)+'\n',{flag:'wx',mode:0o600});fs.renameSync(temporary,target);}
  finally{fs.rmSync(temporary,{force:true});}
  return {...row,result:{...summary,fullResult:target}};
}
