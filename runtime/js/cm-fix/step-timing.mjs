// One diagnostic log row per handled cm-fix operation, so a run's time can be
// split into host work (tests, reviews) and the gap before each call (the
// session's own diagnosis/coding, or waiting for a person). Observation only:
// a write failure never changes the operation's result, and the row is a
// diagnostic row, so it never opens, ends or re-points a run.
import {logFixEvent} from './start.mjs';
import {fixArchiveRoot} from './layout.mjs';

// Pure reads: they record no work, so timing them would only add noise.
const UNTIMED=new Set(['status','completion_evidence']);
const diagnostic=()=>{try{process.stderr.write('{"diagnostic":"fix_step_timing_failed"}\n');}catch{}};
const stageOf=owner=>{
  try{const stage=owner.status()?.stage;return typeof stage==='string'&&/^[a-z0-9_]{1,80}$/.test(stage)?stage:'unknown';}
  catch{return 'unknown';}
};

export async function withFixStepTiming({owner,config,runtime,reviewRuntime,operation},run){
  const reproduction=config?.reproduction;
  // Mock or partial hosts carry no run identity: there is no run log to time.
  if(typeof operation!=='string'||!/^[a-z0-9_]{1,80}$/.test(operation)||UNTIMED.has(operation)||!config?.identity?.runId||typeof reproduction?.cwd!=='string')return run();
  const stageBefore=stageOf(owner),startedAt=Date.now();
  let outcome='failed';
  try{const result=await run();outcome='returned';return result;}
  finally{
    // Before the first advance writes run_start there is no run to attach to.
    if(outcome==='returned'||stageBefore!=='reproduce')try{
      const endedAt=Date.now();
      logFixEvent({specsRoot:fixArchiveRoot(config.specsRoot,reproduction.cwd),identity:config.identity,
        configuration:{reproduction,...(config.specsRoot==null?{archiveMode:'bare'}:{}),...(runtime==='claude'?{runtime}:{}),
          ...(reviewRuntime!==undefined?{reviewRuntime}:{})},
        event:'step_timing',phase:'complete',detail:'cm-fix 步骤计时',
        data:{diagnostic:true,operation,stage_before:stageBefore,stage_after:stageOf(owner),outcome,
          started_at:new Date(startedAt).toISOString(),ended_at:new Date(endedAt).toISOString(),duration_ms:endedAt-startedAt}});
    }catch{diagnostic();}
  }
}
