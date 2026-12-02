// Step timing for cm-fix, recorded by the driver after the host has closed, so a
// run's time can be split into each step's own time (tests, reviews, the host's
// work) and the gap before it (the session preparing answers, or waiting for a
// person). Observation only:
// - written after the host exited: it can never delay a host reply, heartbeat or
//   cancellation;
// - into its own per-run file, {specs}/.reviews/cm-fix-step-timing/{runId}.jsonl,
//   never the shared run log or its mirror: a concurrent finish/METRICS read of the
//   run log is never disturbed, and no mirror outside the specs is ever followed;
// - every path part must be a real directory/file inside the specs (no symlink);
// - any failure prints one stderr line and never changes the driver's result.
import fs from 'node:fs';
import path from 'node:path';
import {fixArchiveRoot} from './layout.mjs';

const TOKEN=/^[a-z0-9_]{1,80}$/;
export const FIX_RUN_ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const FIX_STEP_TIMING_DIR=path.join('.reviews','cm-fix-step-timing');
// Pure reads record no work; timing them would only add noise.
export const FIX_UNTIMED_OPERATIONS=new Set(['status','completion_evidence','final_review_package','cause_review_package']);
const token=value=>typeof value==='string'&&TOKEN.test(value)?value:null;

// The row for one step the driver sent, or null when there is nothing to record.
// A step without a final result (host exited, timed out, refused an answer) still
// gets a row ending when the host closed, so its time is never counted as a gap.
export function fixStepTimingRow({operation,sentAt,finalAt=null,closedAt=null,row=null,answered=[],failureCode=null}){
  if(typeof operation!=='string'||!TOKEN.test(operation)||FIX_UNTIMED_OPERATIONS.has(operation))return null;
  const final=row&&typeof row==='object'&&Number.isSafeInteger(finalAt);
  const end=final?finalAt:closedAt;
  if(!Number.isSafeInteger(sentAt)||!Number.isSafeInteger(end)||end<sentAt)return null;
  const result=final&&row.result&&typeof row.result==='object'?row.result:null;
  // Any known failure (refused answer, unanswered request) wins over a final result.
  return {operation,outcome:!final||failureCode?'failed':row.error?'error':'returned',failure:token(failureCode),
    stage_after:token(result?.stage),state_after:token(result?.state),
    started_at:new Date(sentAt).toISOString(),ended_at:new Date(end).toISOString(),duration_ms:end-sentAt,
    answered:(Array.isArray(answered)?answered:[]).filter(kind=>typeof kind==='string'&&TOKEN.test(kind)).slice(0,20)};
}

// The specs root the host itself uses, resolved by the driver BEFORE it starts the
// host: the host runs in PLAN.cwd, so a relative specsRoot is resolved there, and a
// symlinked specsRoot retargeted during the step cannot move the timing elsewhere.
// Bare projects (no specsRoot) are not timed: cm-run-analysis cannot read their
// mirror run log, so their timing could never be shown.
export function fixTimingSpecsRoot(config,planCwd){
  if(config?.specsRoot==null)return null;
  return fixArchiveRoot(path.resolve(path.resolve(planCwd),config.specsRoot),path.resolve(planCwd));
}

const realDirectory=dir=>{const stat=fs.lstatSync(dir);return stat.isDirectory()&&!stat.isSymbolicLink();};
function timingDirectory(specsRoot){
  let dir=specsRoot;
  for(const part of FIX_STEP_TIMING_DIR.split(path.sep)){
    dir=path.join(dir,part);
    if(!realDirectory(dir))throw Error('step_timing_path_unsafe');
  }
  if(fs.realpathSync(dir)!==dir)throw Error('step_timing_path_unsafe');
  return dir;
}
const isLink=file=>{try{return fs.lstatSync(file).isSymbolicLink();}catch{return false;}};

// Appends one line, asynchronously: a slow or hung file system never blocks the
// driver's event loop (notices keep retrying). The target is bound to the host's
// own store for this run ({specs}/.reviews/.execution/{runId}/writer.sqlite must be
// there), so a specs link retargeted while the host ran cannot move the timing.
// The file is opened without creating first; a new one is created exclusively and
// removed again if it did not land at the checked path.
const fsp=fs.promises,{O_WRONLY,O_APPEND,O_CREAT,O_EXCL,O_NOFOLLOW,O_NONBLOCK}=fs.constants;
async function realDirectoryAsync(dir,create){
  let stat;
  try{stat=await fsp.lstat(dir);}
  catch(error){if(!create||error?.code!=='ENOENT')throw error;await fsp.mkdir(dir,{mode:0o700});stat=await fsp.lstat(dir);}
  if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('step_timing_path_unsafe');
}
export async function appendFixStepTiming(specsRoot,runId,data){
  if(typeof runId!=='string'||!FIX_RUN_ID.test(runId))throw Error('step_timing_run_invalid');
  const root=await fsp.realpath(specsRoot);if(root!==specsRoot)throw Error('step_timing_path_unsafe');
  const store=await fsp.lstat(path.join(root,'.reviews','.execution',runId,'writer.sqlite'));
  if(!store.isFile())throw Error('step_timing_run_not_here');
  let dir=root;
  for(const part of FIX_STEP_TIMING_DIR.split(path.sep)){dir=path.join(dir,part);await realDirectoryAsync(dir,true);}
  if(await fsp.realpath(dir)!==dir)throw Error('step_timing_path_unsafe');
  const file=path.join(dir,`${runId}.jsonl`);
  const line=JSON.stringify({run_id:runId,workflow:'cm-fix',event:'step_timing',diagnostic:true,schema:2,...data})+'\n';
  // A FIFO/device must never block or be written: refuse it before opening, and
  // open non-blocking so one swapped in meanwhile fails instead of waiting.
  let existing=null;try{existing=await fsp.lstat(file);}catch(error){if(error?.code!=='ENOENT')throw error;}
  if(existing&&!existing.isFile())throw Error('step_timing_path_unsafe');
  let handle,created=false;
  try{handle=await fsp.open(file,O_WRONLY|O_APPEND|O_NOFOLLOW|O_NONBLOCK);}
  catch(error){if(error?.code!=='ENOENT')throw error;handle=await fsp.open(file,O_WRONLY|O_APPEND|O_CREAT|O_EXCL|O_NOFOLLOW|O_NONBLOCK,0o600);created=true;}
  try{
    const opened=await handle.stat(),there=await fsp.lstat(file);
    const here=opened.isFile()&&opened.nlink===1&&opened.ino===there.ino&&opened.dev===there.dev&&await fsp.realpath(path.dirname(file))===dir;
    if(!here){
      // Only a file this call just created (exclusively, still empty) is removed.
      if(created&&opened.size===0&&opened.ino===there.ino&&opened.dev===there.dev)await fsp.unlink(file).catch(()=>{});
      throw Error('step_timing_path_unsafe');
    }
    await handle.write(line);
  }finally{await handle.close();}
  return file;
}

// Read side for cm-run-analysis: the timing files of the given runs (or all), never
// following a symlink; a file that cannot be read safely is reported, not guessed.
export function readFixStepTimingFiles(specsRoot,runIds=null,{maxFiles=2000,maxBytes=8*1024*1024,maxTotalBytes=32*1024*1024,readRows}){
  const rows=[];let unreadable=0;
  let dir;
  try{dir=timingDirectory(fs.realpathSync(specsRoot));}
  catch(error){return {rows,unreadable:error?.code==='ENOENT'?0:1,present:false};}
  let names;
  try{
    if(runIds===null){
      const all=fs.readdirSync(dir).filter(name=>name.endsWith('.jsonl'));
      unreadable+=Math.max(0,all.length-maxFiles);names=all.slice(0,maxFiles); // beyond the cap: counted, never silently dropped
    }else names=[...runIds].filter(id=>FIX_RUN_ID.test(id)).map(id=>`${id}.jsonl`).filter(name=>fs.existsSync(path.join(dir,name))||isLink(path.join(dir,name)));
  }catch{return {rows,unreadable:unreadable+1,present:true};}
  // One total budget across files, so many large files cannot exhaust memory:
  // files past it are counted unreadable, never read.
  let budget=maxTotalBytes;
  for(const name of names){
    try{
      const size=fs.lstatSync(path.join(dir,name)).size;
      if(size>budget){unreadable++;continue;}budget-=size;
      rows.push(...readRows(path.join(dir,name),{maxBytes}));
    }catch{unreadable++;}
  }
  return {rows,unreadable,present:true};
}

// specsRoot: from fixTimingSpecsRoot before the host started; null = not timed.
// Resolves true/false; never rejects.
export async function recordFixStepTiming({config,specsRoot,timing,stderr=line=>process.stderr.write(line+'\n')}){
  try{
    if(specsRoot===null)return false;
    const data=fixStepTimingRow(timing??{});
    const runId=config?.identity?.runId;
    if(!data||typeof runId!=='string')return false;
    await appendFixStepTiming(specsRoot,runId,{phase:'complete',...data});
    return true;
  }catch{
    try{stderr('[drive] 步骤计时没有记上；修复结果不受影响');}catch{}
    return false;
  }
}
