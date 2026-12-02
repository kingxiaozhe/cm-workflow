// Per-operation timing for a cm-fix host, so a run's time can be split into the
// host's own work (tests, reviews), the time it waited inside a call for the
// session (diagnosis, test or code edits, learning), and the gap between calls.
// Observation only, by construction:
// - its own append-only file, never the run log that closeout, METRICS and
//   recovery read, and no lock: a failed or partial write can only lose timing;
// - written off the reply path: the operation's result is returned first and the
//   row is appended asynchronously, so a slow disk never delays a reply or heartbeat;
// - no extra owner reads: the stage comes from the operation's own result;
// - the file is opened without following links and must be a single-link regular
//   file inside the specs root, so it can never append to another file.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const TOKEN=/^[a-z0-9_]{1,80}$/,RUN_ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Pure reads record no work; timing them would only add noise.
const UNTIMED=new Set(['status','completion_evidence']);
export const FIX_STEP_TIMING_DIR='fix-step-timing';
const MAX_BYTES=16*1024*1024;
const diagnostic=()=>{try{process.stderr.write('{"diagnostic":"fix_step_timing_failed"}\n');}catch{}};
const NOFOLLOW=fs.constants.O_NOFOLLOW??0;

// The timing directory must be a real directory exactly at specs/.reviews/fix-step-timing.
function timingDirectory(specsRoot){
  const root=fs.realpathSync(specsRoot),reviews=path.join(root,'.reviews'),dir=path.join(reviews,FIX_STEP_TIMING_DIR);
  for(const entry of [reviews,dir]){
    const stat=fs.lstatSync(entry);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw Object.assign(new Error('fix_step_timing_path'),{code:'fix_step_timing_path'});
  }
  if(fs.realpathSync(dir)!==dir)throw Object.assign(new Error('fix_step_timing_path'),{code:'fix_step_timing_path'});
  return dir;
}
// A regular file with exactly one link, opened without following a final symlink.
function openTimingFile(file,flags){
  const fd=fs.openSync(file,flags|NOFOLLOW,0o600);
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1||stat.size>MAX_BYTES){fs.closeSync(fd);throw Object.assign(new Error('fix_step_timing_path'),{code:'fix_step_timing_path'});}
  return {fd,stat};
}

// specsRoot: the run's specs root (relative paths resolve against the cwd, as the
// owner does). Bare runs have none and are not timed: their archive lives inside
// the code project, where new files would show up.
export function createFixStepTimer({specsRoot,runId,now=Date.now}){
  if(typeof specsRoot!=='string'||!specsRoot||typeof runId!=='string'||!RUN_ID.test(runId))return null;
  let root;try{root=fs.realpathSync(path.resolve(specsRoot));}catch{return null;}
  const file=path.join(root,'.reviews',FIX_STEP_TIMING_DIR,`${runId}.jsonl`);
  const active=[];let queue=Promise.resolve();
  // Fully asynchronous: even a stalled disk only delays this queue, never the
  // host's replies, heartbeats or cancellation.
  const append=async line=>{
    // One level at a time and checked before descending: never create through a link.
    for(const dir of [path.join(root,'.reviews'),path.join(root,'.reviews',FIX_STEP_TIMING_DIR)]){
      try{await fsp.mkdir(dir,{mode:0o700});}catch(error){if(error?.code!=='EEXIST')throw error;}
      const stat=await fsp.lstat(dir);
      if(!stat.isDirectory()||stat.isSymbolicLink())throw Object.assign(new Error('fix_step_timing_path'),{code:'fix_step_timing_path'});
    }
    timingDirectory(root);
    const handle=await fsp.open(file,fs.constants.O_RDWR|fs.constants.O_APPEND|fs.constants.O_CREAT|NOFOLLOW,0o600);
    try{
      const stat=await handle.stat();
      if(!stat.isFile()||stat.nlink!==1||stat.size>MAX_BYTES)throw Object.assign(new Error('fix_step_timing_path'),{code:'fix_step_timing_path'});
      // A partial previous line must not swallow this one.
      let prefix='';
      if(stat.size>0){const last=Buffer.alloc(1);await handle.read(last,0,1,stat.size-1);if(last[0]!==0x0a)prefix='\n';}
      await handle.write(prefix+line+'\n');
    }finally{await handle.close();}
  };
  // Queued after the reply: the row is appended once the result has been handed back.
  const write=row=>{queue=queue.then(()=>append(JSON.stringify(row))).catch(diagnostic);};
  return Object.freeze({
    file,
    // Settles once every queued row has been attempted (tests and orderly exit).
    flush(limitMs=null){
      if(limitMs===null)return queue;
      let timer;
      return Promise.race([queue,new Promise(resolve=>{timer=setTimeout(resolve,limitMs);timer.unref?.();})]).finally(()=>clearTimeout(timer));
    },
    // The owner's only use of the bridge is call(); waits are charged to the
    // earliest still-running operation (the one that issued the request).
    wrapBridge(bridge){
      return Object.freeze({call(kind,...rest){
        const started=now();
        const settle=()=>{
          const step=active[0];if(!step)return;
          const key=typeof kind==='string'&&TOKEN.test(kind)?kind:'other';
          const ms=Math.max(0,now()-started);step.waitMs+=ms;step.waits[key]=(step.waits[key]??0)+ms;
        };
        let result;
        try{result=bridge.call(kind,...rest);}catch(error){settle();throw error;}
        return Promise.resolve(result).finally(settle);
      }});
    },
    async time(operation,run){
      if(typeof operation!=='string'||!TOKEN.test(operation)||UNTIMED.has(operation))return run();
      const step={startedAt:now(),waitMs:0,waits:{}};active.push(step);
      let outcome='failed',stage=null;
      try{
        const result=await run();outcome='returned';
        if(typeof result?.stage==='string'&&TOKEN.test(result.stage))stage=result.stage;
        return result;
      }finally{
        active.splice(active.indexOf(step),1);
        const endedAt=now();
        write({schema:1,run_id:runId,operation,stage_after:stage,outcome,started_at:new Date(step.startedAt).toISOString(),
          ended_at:new Date(endedAt).toISOString(),duration_ms:Math.max(0,endedAt-step.startedAt),
          session_wait_ms:Math.min(step.waitMs,Math.max(0,endedAt-step.startedAt)),session_waits:step.waits});
      }
    },
  });
}

// Read side: one run's timing file, tolerant of partial lines; never follows links.
export function readFixStepTiming(specsRoot,runId){
  if(typeof runId!=='string'||!RUN_ID.test(runId))return {rows:[],invalidLines:0};
  let root,dir;
  try{root=fs.realpathSync(path.resolve(specsRoot));}catch{return {rows:[],invalidLines:0};}
  try{dir=timingDirectory(root);}catch(error){return {rows:[],invalidLines:error?.code==='ENOENT'?0:1};}
  let text;
  try{
    const {fd}=openTimingFile(path.join(dir,`${runId}.jsonl`),fs.constants.O_RDONLY);
    try{text=fs.readFileSync(fd,'utf8');}finally{fs.closeSync(fd);}
  }catch(error){return {rows:[],invalidLines:error?.code==='ENOENT'?0:1};}
  const rows=[];let invalidLines=0;
  for(const line of text.split('\n')){
    if(!line)continue;
    try{const row=JSON.parse(line);if(row&&typeof row==='object'&&!Array.isArray(row))rows.push(row);else invalidLines++;}
    catch{invalidLines++;}
  }
  return {rows,invalidLines};
}
