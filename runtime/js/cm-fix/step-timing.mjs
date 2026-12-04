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
// - written by a short-lived child process: a hung file system holds that child,
//   never the driver, which stops waiting after a bound and exits normally;
// - any failure prints one stderr line and never changes the driver's result.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixArchiveRoot} from './layout.mjs';
import {isEntry} from '../is-entry.mjs';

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
export async function appendFixStepTiming(specsRoot,runId,data,{afterOpen=null}={}){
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
    if(afterOpen)await afterOpen(); // test hook: a swap between opening and checking
    // Checked again after opening: a file created while the directory was swapped is
    // somewhere this call can no longer find, so it is reported, never removed by path.
    const opened=await handle.stat(),there=await fsp.lstat(file).catch(()=>null);
    const sameDir=await fsp.realpath(dir).catch(()=>null)===dir;
    const sameFile=there!==null&&opened.ino===there.ino&&opened.dev===there.dev;
    if(!(opened.isFile()&&opened.nlink===1&&sameFile&&sameDir)){
      // Only a file this call just created (exclusively, still empty) is removed, and
      // only while the checked directory still holds it; otherwise it may be left behind.
      if(created&&sameDir&&sameFile&&opened.size===0)await fsp.unlink(file).catch(()=>{});
      else if(created)throw Object.assign(Error('step_timing_path_unsafe'),{leftover:true});
      throw Error('step_timing_path_unsafe');
    }
    await handle.write(line);
  }finally{await handle.close();}
  return file;
}

// Read side for cm-run-analysis: the timing files of the given runs (or all), never
// following a symlink; a file that cannot be read safely is reported, not guessed.
// Each line is checked as it is read (toStep returns a small step or null) and only
// valid steps are kept, so many junk lines cannot exhaust memory; a row whose
// run_id is not its file's run is invalid, never counted twice. A file whose lines
// would pass maxRows (all files read so far together) is unreadable.
// readRows(file,{maxBytes,select}) must call select for each row and throw on a bad file.
export function readFixStepTimingFiles(specsRoot,runIds=null,{maxFiles=2000,maxBytes=8*1024*1024,maxTotalBytes=32*1024*1024,maxRows=100000,readRows,toStep}){
  const steps=[];let unreadable=0,invalid=0,rowsRead=0;
  let dir;
  try{dir=timingDirectory(fs.realpathSync(specsRoot));}
  catch(error){return {steps,invalid,unreadable:error?.code==='ENOENT'?0:1,present:false};}
  let names;
  try{
    if(runIds===null){
      const all=fs.readdirSync(dir).filter(name=>name.endsWith('.jsonl'));
      unreadable+=Math.max(0,all.length-maxFiles);names=all.slice(0,maxFiles); // beyond the cap: counted, never silently dropped
    }else{
      // Opened by name (no listing: only this run's file, search permission is enough).
      const ids=[...new Set(runIds)].filter(id=>FIX_RUN_ID.test(id));
      unreadable+=Math.max(0,ids.length-maxFiles);names=ids.slice(0,maxFiles).map(id=>`${id}.jsonl`);
    }
  }catch{return {steps,invalid,unreadable:unreadable+1,present:true};}
  // One total budget across files, so many large files cannot exhaust memory:
  // files past it are counted unreadable, never read.
  let budget=maxTotalBytes;const seen=new Set();
  for(const name of names){
    let stat;
    try{stat=fs.lstatSync(path.join(dir,name));}
    catch(error){if(runIds===null||error?.code!=='ENOENT')unreadable++;continue;} // a run without a timing file is simply not timed
    try{
      // Rows are checked against the name on disk, exactly as in the full listing: a
      // case-insensitive disk serves run-a.jsonl for Run-A.jsonl (a link is refused by readRows).
      // A link's own name is looked up in the listing (it is refused anyway); without listing permission it stays as asked.
      // An exact entry wins: on a case-sensitive disk run-a.jsonl and run-a.JSONL are two files.
      const linkName=()=>{try{const entries=fs.readdirSync(dir);
        return entries.includes(name)?name:entries.find(entry=>entry.toLowerCase()===name.toLowerCase())??name;}catch{return name;}};
      const onDisk=runIds===null?name:stat.isSymbolicLink()?linkName():path.basename(fs.realpathSync.native(path.join(dir,name)));
      // The full listing reads only *.jsonl, each file once; ids naming the same file are read once.
      if(!onDisk.endsWith('.jsonl')||seen.has(onDisk))continue;seen.add(onDisk);
      const size=stat.size;
      if(size>budget){unreadable++;continue;}budget-=size;
      // A file that fails is dropped whole and uses none of the row budget.
      const fileRun=onDisk.slice(0,-'.jsonl'.length),kept=[];let bad=0,lines=0;
      readRows(path.join(dir,name),{maxBytes,select:row=>{
        if(rowsRead+ ++lines>maxRows)throw Error('step_timing_rows_exceeded');
        const step=toStep(row);
        if(step&&step.runId===fileRun)kept.push(step);else bad++;
        return false;
      }});
      rowsRead+=lines;invalid+=bad;for(const step of kept)steps.push(step);
    }catch{unreadable++;}
  }
  return {steps,invalid,unreadable,present:true};
}

// The write runs in a child process (this module, with WRITER_MARK): its exit code
// is 0 written, 3 failed and may have left an empty file, anything else failed.
const SELF=fileURLToPath(import.meta.url),WRITER_MARK='--cm-fix-step-timing-writer';
export const FIX_STEP_TIMING_WRITE_MS=10000;
function writeInChild(input,{timeoutMs,writer}){
  return new Promise(resolve=>{
    let child,timer=null,settled=false;
    const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolve(value);};
    try{child=spawn(process.execPath,[writer,WRITER_MARK],{stdio:['pipe','ignore','ignore'],windowsHide:true});}
    catch{finish('failed');return;}
    // Past the bound the child is let go (it may still finish later); the driver exits.
    timer=setTimeout(()=>{try{child.stdin.destroy();child.unref();}catch{}finish('timeout');},timeoutMs);
    child.on('error',()=>finish('failed'));
    child.on('exit',code=>finish(code===0?'written':code===3?'leftover':'failed'));
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(input));
  });
}
if(process.argv[2]===WRITER_MARK&&isEntry(import.meta.url)){
  let input='';process.stdin.setEncoding('utf8');
  process.stdin.on('data',chunk=>{input+=chunk;if(input.length>1024*1024)process.exit(1);});
  process.stdin.on('end',()=>{
    let value;try{value=JSON.parse(input);}catch{process.exit(1);}
    // Re-resolved here, not in the driver: a hung specs path must hold this child, never the driver.
    Promise.resolve().then(()=>{if(fixTimingSpecsRoot({specsRoot:value?.configSpecsRoot},value?.planCwd)!==value?.specsRoot)throw Error('step_timing_root_moved');})
      .then(()=>appendFixStepTiming(value?.specsRoot,value?.runId,value?.data)).then(()=>process.exit(0),error=>process.exit(error?.leftover?3:1));
  });
}

// specsRoot: from fixTimingSpecsRoot before the host started; null = not timed.
// planCwd: where the host ran; the specs root is resolved again and must not have
// moved during the step (two specs folders can both hold a run with this id).
// Everything that touches the file system runs in the writer child, under the bound.
// Resolves true/false; never rejects. writer is a test hook.
export async function recordFixStepTiming({config,specsRoot,planCwd,timing,stderr=line=>process.stderr.write(line+'\n'),
  timeoutMs=FIX_STEP_TIMING_WRITE_MS,writer=SELF}){
  const say=line=>{try{stderr(line);}catch{}};
  try{
    if(specsRoot===null)return false;
    const data=fixStepTimingRow(timing??{});
    const runId=config?.identity?.runId;
    if(!data||typeof runId!=='string')return false;
    if(typeof specsRoot!=='string'||typeof planCwd!=='string'||typeof config?.specsRoot!=='string')return false;
    const outcome=await writeInChild({specsRoot,configSpecsRoot:config.specsRoot,planCwd,runId,data:{phase:'complete',...data}},{timeoutMs,writer});
    if(outcome==='written')return true;
    if(outcome==='timeout')say(`[drive] 步骤计时 ${Math.ceil(timeoutMs/1000)} 秒内没写完（规格目录所在磁盘可能卡住），已不再等待；修复结果不受影响`);
    else if(outcome==='leftover')say('[drive] 步骤计时没有记上：计时目录在写入时被换过，换走的目录里可能留下一个空计时文件；修复结果不受影响');
    else say('[drive] 步骤计时没有记上；修复结果不受影响');
    return false;
  }catch{
    say('[drive] 步骤计时没有记上；修复结果不受影响');
    return false;
  }
}
