// Per-operation timing for a cm-fix host, so a run's time can be split into the
// host's own work (tests, reviews), the time it waited inside a call for the
// session (diagnosis, test or code edits, learning), and the gap between calls.
// Observation only, by construction:
// - its own append-only file, never the run log that closeout, METRICS and
//   recovery read, and no lock: a failed or partial write can only lose timing;
// - no extra owner reads: the stage comes from the operation's own result;
// - every write failure is swallowed after one stderr diagnostic line.
import fs from 'node:fs';
import path from 'node:path';

const TOKEN=/^[a-z0-9_]{1,80}$/;
// Pure reads record no work; timing them would only add noise.
const UNTIMED=new Set(['status','completion_evidence']);
export const FIX_STEP_TIMING_DIR='fix-step-timing';
const diagnostic=()=>{try{process.stderr.write('{"diagnostic":"fix_step_timing_failed"}\n');}catch{}};

// specsRoot: the canonical specs root (bare runs have none and are not timed:
// their archive lives inside the code project, where new files would show up).
export function createFixStepTimer({specsRoot,runId,now=Date.now}){
  if(typeof specsRoot!=='string'||!path.isAbsolute(specsRoot)||typeof runId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId))return null;
  const file=path.join(specsRoot,'.reviews',FIX_STEP_TIMING_DIR,`${runId}.jsonl`);
  const active=[];
  const write=row=>{
    try{
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      // Never follow a redirected directory or file out of the specs root.
      if(fs.realpathSync(path.dirname(file))!==path.join(fs.realpathSync(specsRoot),'.reviews',FIX_STEP_TIMING_DIR)
        ||fs.existsSync(file)&&!fs.lstatSync(file).isFile()){diagnostic();return;}
      fs.appendFileSync(file,JSON.stringify(row)+'\n',{mode:0o600});
    }catch{diagnostic();}
  };
  return Object.freeze({
    file,
    // The owner's only use of the bridge is call(); waits are charged to the
    // earliest still-running operation (the one that issued the request).
    wrapBridge(bridge){
      return Object.freeze({async call(kind,...rest){
        const started=now();
        try{return await bridge.call(kind,...rest);}
        finally{
          const step=active[0];
          if(step){
            const key=typeof kind==='string'&&TOKEN.test(kind)?kind:'other';
            const ms=Math.max(0,now()-started);step.waitMs+=ms;step.waits[key]=(step.waits[key]??0)+ms;
          }
        }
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
          session_wait_ms:step.waitMs,session_waits:step.waits});
      }
    },
  });
}

// Read side: one run's timing file, tolerant of a partial last line.
export function readFixStepTiming(specsRoot,runId){
  const timer=createFixStepTimer({specsRoot,runId});
  if(!timer)return {rows:[],invalidLines:0};
  let text;
  try{
    const stat=fs.lstatSync(timer.file);
    if(!stat.isFile()||stat.size>16*1024*1024)return {rows:[],invalidLines:1};
    text=fs.readFileSync(timer.file,'utf8');
  }catch(error){if(error?.code==='ENOENT')return {rows:[],invalidLines:0};return {rows:[],invalidLines:1};}
  const rows=[];let invalidLines=0;
  for(const line of text.split('\n')){
    if(!line)continue;
    try{const row=JSON.parse(line);if(row&&typeof row==='object'&&!Array.isArray(row))rows.push(row);else invalidLines++;}
    catch{invalidLines++;}
  }
  return {rows,invalidLines};
}
