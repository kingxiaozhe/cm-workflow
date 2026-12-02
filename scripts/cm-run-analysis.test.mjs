import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {withHostProgress,startHostProgress,recordCheckReuse} from '../runtime/js/cm-ai/host-progress.mjs';
import {recordCmAiQaDecision,recordCmAiQaRun} from '../runtime/js/cm-ai/cm-ai-qa-log.mjs';
import {analyzeRunRows,inspectRunAnalysis,runAnalysisLines} from '../runtime/js/run-analysis.mjs';
const cli=fileURLToPath(new URL('./cm-run-analysis.mjs',import.meta.url));
const base={run_id:'run-1',workflow:'cm-ai',runtime:'codex',stage:'develop',role:'developer',adapter:'codex-cli',requested_model:'configured',source:'native-cli-terminal',purpose:'workflow-execution'};
const claim=(id,extra={})=>({...base,event:'model_call',phase:'claimed',call_id:id,...extra});
const usage=(id,extra={})=>({...base,event:'model_usage',phase:'complete',call_id:id,usage_state:'observed',outcome:'success',input_tokens:10,output_tokens:5,...extra});
const progress=(phase,time,extra={})=>({run_id:'run-1',workflow:'cm-prd',event:'progress',phase,operation_id:'prd-design',phase_name:'design_generation',segment:1,at:`2026-01-01T00:${time}Z`,...(phase==='complete'?{outcome:'completed'}:{}),...extra});
function fixture(t,rows){const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-analysis-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.writeFileSync(path.join(dir,'运行日志.jsonl'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n');return dir;}

test('reuses native usage identity, reasoning subset and unavailable semantics',()=>{
  const report=analyzeRunRows([claim('a'),usage('a',{outcome:'error',cache_write_tokens:3,reasoning_tokens:4}),claim('b'),usage('b',{usage_state:'unavailable',input_tokens:undefined,output_tokens:undefined}),claim('c')]);
  assert.equal(report.usage.status,'partial');assert.equal(report.usage.summary.observed_calls,1);
  assert.equal(report.usage.summary.outcomes.error,1);assert.equal(report.usage.summary.unavailable_calls,1);
  assert.equal(report.usage.summary.unresolved_claims,1);assert.equal(report.usage.summary.output_tokens,5);
  assert.equal(report.usage.native_components.fields.reasoning_tokens.tokens,4);
  assert.equal(report.usage.native_components.fields.cache_read_tokens.tokens,null);
  assert.equal(report.repetitions.groups[0].count,3);
});
test('claim mismatch, missing prior claim, duplicate call and invalid reasoning are never counted',()=>{
  const report=analyzeRunRows([usage('missing'),claim('a'),usage('a',{stage:'review'}),claim('b'),usage('b',{reasoning_tokens:6}),claim('c'),usage('c'),usage('c')]);
  assert.equal(report.usage.summary.observed_calls,1);assert.equal(report.usage.summary.invalid_calls,4);
  assert.equal(report.usage.summary.unresolved_claims,2);assert.equal(report.usage.status,'partial');
});
test('paired phase segments exclude waiting gaps and union combined call overlaps',()=>{
  const rows=[progress('start','00:00'),progress('complete','00:10',{outcome:'awaiting_input'}),
    progress('start','05:00',{segment:2,timing_scope:'combined_host_call'}),
    progress('start','05:00',{operation_id:'prd-task',phase_name:'task_split',timing_scope:'combined_host_call'}),
    progress('complete','05:20',{segment:2,timing_scope:'combined_host_call'}),
    progress('complete','05:20',{operation_id:'prd-task',phase_name:'task_split',timing_scope:'combined_host_call'})];
  const r=analyzeRunRows(rows).timing;assert.equal(r.activeIntervalUnionMs,30000);assert.equal(r.closedForInput,1);
  assert.equal(r.combinedSegments,2);assert.equal(r.waitingMs,null);assert.equal(r.stages[0].durationMs,30000);
});
test('timing never pairs across run, workflow, operation, duplicate or inverted order',()=>{
  const r=analyzeRunRows([progress('start','00:00'),progress('complete','00:10',{run_id:'run-2'}),
    progress('complete','00:10',{workflow:'cm-ai'}),progress('start','00:00',{operation_id:'duplicate'}),progress('start','00:00',{operation_id:'duplicate'}),progress('complete','00:10',{operation_id:'duplicate'}),
    progress('complete','00:10',{operation_id:'inverted'}),progress('start','00:00',{operation_id:'inverted'})]).timing;
  assert.equal(r.pairedSegments,0);assert.equal(r.activeIntervalUnionMs,null);assert.equal(r.incompleteSegments,4);assert.equal(r.unrecognizedEvents,1);
});
test('selects original run, deduplicates exact events, rejects conflicting identity and preserves legacy unknown',()=>{
  const a=claim('a',{event_id:'event-1'});const r=analyzeRunRows([a,a,usage('a'),claim('other',{run_id:'run-2'}),{event:'legacy'}],{runId:'run-1'});
  assert.deepEqual(r.runs,['run-1']);assert.equal(r.deduplicatedEvents,1);assert.equal(r.ignoredHistoricalRows,1);
  assert.equal(r.usage.summary.observed_calls,1);
  assert.throws(()=>analyzeRunRows([a,{...a,stage:'review'}]),/log_invalid/);
  assert.throws(()=>analyzeRunRows([a],{runId:'absent'}),/run_not_found/);
});
test('QA repetitions are unique operation starts, command execution remains unknown',()=>{
  const start={run_id:'run-1',workflow:'cm-ai',event:'test_run',phase:'start',feature:'1.login',task:'T-001',operation_id:'qa-1'};
  const r=analyzeRunRows([start,start,{...start,operation_id:'qa-2'}]).repetitions;
  assert.equal(r.groups[0].count,2);assert.equal(r.commandReexecution,'unavailable');
});
test('actual CLI reads one stable log and does not modify logs or state',t=>{
  const dir=fixture(t,[claim('a'),usage('a'),progress('start','00:00'),progress('complete','00:10')]);
  const state=path.join(dir,'.cm-run.json');fs.writeFileSync(state,'{"run_id":"do-not-use-pointer"}');
  const before=fs.readdirSync(dir).map(name=>[name,fs.readFileSync(path.join(dir,name)),fs.statSync(path.join(dir,name)).mtimeMs]);
  const result=spawnSync(process.execPath,[cli,'--specs',dir,'--run-id','run-1','--json'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).usage.summary.observed_calls,1);
  for(const [name,bytes,mtime] of before){assert.deepEqual(fs.readFileSync(path.join(dir,name)),bytes);assert.equal(fs.statSync(path.join(dir,name)).mtimeMs,mtime);}
  assert.equal(fs.readdirSync(dir).length,before.length);
});
test('malformed, symlink and oversized authoritative logs fail closed without raw input',t=>{
  const dir=fixture(t,[]),file=path.join(dir,'运行日志.jsonl');fs.writeFileSync(file,'SECRET-BAD-JSON');
  let r=spawnSync(process.execPath,[cli,'--specs',dir,'--json'],{encoding:'utf8'});assert.equal(r.status,2);assert.doesNotMatch(r.stderr,/SECRET/);
  fs.unlinkSync(file);fs.writeFileSync(path.join(dir,'other'),'{}');fs.symlinkSync('other',file);assert.throws(()=>inspectRunAnalysis({specs:dir}),/unavailable/);
  fs.unlinkSync(file);fs.writeFileSync(file,'');fs.truncateSync(file,32*1024*1024+1);assert.throws(()=>inspectRunAnalysis({specs:dir}),/unavailable/);
});
test('missing Python is explicit unavailable and malicious labels never reach human output',()=>{
  const old=process.env.PATH;try{process.env.PATH='';const r=analyzeRunRows([claim('a'),usage('a')]);assert.equal(r.usage.status,'unavailable');assert.equal(r.usage.reason,'usage_reader_unavailable');}finally{process.env.PATH=old;}
  const r=analyzeRunRows([claim('a',{stage:'\u001b[31mSECRET'}),usage('a',{stage:'\u001b[31mSECRET'})]);
  assert.equal(r.usage.summary.observed_calls,0);assert.equal(r.usage.summary.invalid_claims,1);
  assert.doesNotMatch(runAnalysisLines(r).join('\n'),/SECRET|\u001b/);
});


test('actual AI progress producer: returned, failed, aborted and unfinished operations remain distinct',async t=>{
  const dir=fixture(t,[]),specsDir=dir,codeProject=path.join(dir,'code');fs.mkdirSync(codeProject);
  const definition={specsDir,codeProject,feature:'1.example'},identity={repositoryId:'analysis-fixture',runId:'run-ai-native',taskId:'T-001',attempt:1};
  const options={definition,identity,stage:'checking'};
  await withHostProgress({...options,signal:new AbortController().signal},async()=>({outcome:'failed'}));
  await assert.rejects(withHostProgress({...options,signal:new AbortController().signal},async()=>{throw Error('fixture failure');}),/fixture failure/);
  const controller=new AbortController(),p=startHostProgress({...options,signal:controller.signal});controller.abort();p.complete('returned');
  startHostProgress({...options,signal:new AbortController().signal});
  const rows=fs.readFileSync(path.join(dir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert(rows.filter(x=>x.event==='progress').every(x=>!Object.hasOwn(x,'segment')));
  const report=inspectRunAnalysis({specs:dir}),timing=report.timing;
  assert.equal(timing.pairedSegments,3);assert.equal(timing.incompleteSegments,1);assert.equal(timing.unrecognizedEvents,0);
  assert.equal(timing.status,'partial');assert.deepEqual(timing.stages[0].outcomes,{returned:1,failed:1,aborted:1});
  assert.equal(timing.waitingMs,null);assert.equal(timing.closedForInput,0);
  assert.match(runAnalysisLines(report).join('\n'),/returned=1, failed=1, aborted=1/);
  const start=rows.find(x=>x.phase==='start');
  const wrong={...rows.find(x=>x.phase==='complete'),event_id:'wrong-task',task:'T-002'};
  assert.equal(analyzeRunRows([start,wrong]).timing.pairedSegments,0);
  assert.equal(analyzeRunRows([{...start,workflow:'cm-prd'}]).timing.unrecognizedEvents,1);
});

test('actual QA writer provides identity and operation fields consumed by repetition analysis',t=>{
  const dir=fixture(t,[]),codeProject=path.join(dir,'code');fs.mkdirSync(codeProject);
  const identity={repositoryId:'analysis-fixture',runId:'run-qa-native',taskId:'T-001',attempt:1},packageDigest='a'.repeat(64);
  const binding={specsDir:dir,codeProject,feature:'1.example',identity,packageDigest,logHome:path.join(dir,'mirror')};
  recordCmAiQaDecision({...binding,decision:{decisionId:'qa-decision',identity,packageDigest,status:'triggered',score:null,reason:'api',at:'2026-01-01T00:00:00Z'}});
  recordCmAiQaRun({...binding,testRunId:'qa-operation-native',mode:'commands',caseCount:1,phase:'start'});
  const row=fs.readFileSync(path.join(dir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse).find(x=>x.event==='test_run');
  assert.equal(row.operation_id,'qa-operation-native');assert.equal(row.feature,'1.example');assert.equal(row.task,'T-001');
  // A second distinct start follows the exact producer shape; does not simulate a QA verdict or retry authorization.
  const report=analyzeRunRows([row,{...row,event_id:'second-observed-start',operation_id:'qa-operation-2'}]);
  assert.equal(report.repetitions.groups[0].count,2);assert.equal(report.repetitions.groups[0].kind,'qa_invocation_start');
});

test('global event identity collisions across runs are rejected before usage deduplication',()=>{
  const a=usage('a',{event_id:'same-event'}),b=usage('b',{run_id:'run-2',event_id:'same-event'});
  assert.throws(()=>analyzeRunRows([a,b]),/log_invalid/);
  assert.throws(()=>analyzeRunRows([a,b],{runId:'run-1'}),/log_invalid/);
});
// Process facts behind the 2026-11-28 speedup plan: spec time, approval wait,
// executed vs reused checks, and why runs were restarted.
test('reports spec time, approval waits, executed vs reused checks and restart causes',()=>{
  const ai={workflow:'cm-ai',run_id:'run-ai',feature:'1.f',task:'T-001',attempt:1};
  const check=(id,phase,time)=>({...ai,event:'progress',phase,operation_id:id,phase_name:'checking',at:`2026-01-01T01:${time}Z`,...(phase==='complete'?{outcome:'returned'}:{})});
  const report=analyzeRunRows([
    progress('start','00:00'),progress('complete','10:00'),
    {run_id:'run-1',workflow:'cm-prd',event:'spec_approval',phase:'written',approval_kind:'response',wait_ms:3000},
    {run_id:'run-1',workflow:'cm-prd',event:'spec_approval',phase:'written',approval_kind:'standing',wait_ms:1000},
    check('c1','start','00:00'),check('c1','complete','01:00'),check('c2','start','02:00'),check('c2','complete','03:00'),
    {...ai,event:'check_reuse',phase:'reused',check_count:2},
    check('c3','start','04:00'),{...check('c3','complete','05:00'),outcome:'failed'},
    {...ai,event:'supersede',reason:'free text',record_digest:'d1'},
    {...ai,event:'supersede_cause',diagnostic:true,record_digest:'d1',causes:{'blocked/review_limit_reached':1}},
    {...ai,event:'supersede_cause',diagnostic:true,record_digest:'d1',causes:{unreadable:1}},
    {...ai,event:'supersede',reason:'restart'},
  ]);
  assert.equal(report.timing.specActiveMs,600000);assert.equal(report.timing.specRuns,1);
  assert.deepEqual(report.process.approvals,{status:'observed',count:2,kinds:{response:1,standing:1},observedWaits:2,
    totalWaitMs:4000,medianWaitMs:1000,maxWaitMs:3000});
  assert.deepEqual(report.process.checks,{status:'observed',returnedCheckCalls:2,reusedBatches:1});
  assert.deepEqual(report.process.reopens,{status:'observed',count:2,recordedCauses:1,causes:{'blocked/review_limit_reached':1}});
  const lines=runAnalysisLines(report).join('\n');
  assert.match(lines,/检查：调用正常返回 2 次.*完成前复用 1 批/);assert.match(lines,/blocked\/review_limit_reached=1/);
  assert.match(lines,/规格审批：2 次/);
  // A log without these facts reads as not recorded, never as zero.
  const empty=runAnalysisLines(analyzeRunRows([{run_id:'run-old',workflow:'cm-ai',event:'run_start'}])).join('\n');
  assert.match(empty,/检查：未记录/);assert.match(empty,/规格审批：未记录/);assert.match(empty,/重开：未记录/);
});

test('actual check reuse producer writes the row the analysis counts',async t=>{
  const dir=fixture(t,[]),codeProject=path.join(dir,'code');fs.mkdirSync(codeProject);
  const definition={specsDir:dir,codeProject,feature:'1.example'},identity={repositoryId:'analysis-fixture',runId:'run-ai-reuse',taskId:'T-001',attempt:2};
  await withHostProgress({definition,identity,stage:'checking',signal:new AbortController().signal},async()=>({}));
  recordCheckReuse({definition,identity,checkCount:3});
  const row=fs.readFileSync(path.join(dir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse).find(x=>x.event==='check_reuse');
  assert.equal(row.task,'T-001');assert.equal(row.attempt,2);assert.equal(row.check_count,3);assert.equal(row.feature,'1.example');
  assert.deepEqual(inspectRunAnalysis({specs:dir}).process.checks,{status:'observed',returnedCheckCalls:1,reusedBatches:1});
});

const fixRun={run_id:'run-fix',workflow:'cm-fix',event:'run_start'};
const fixStep=(operation,start,end,extra={})=>{
  const started=`2026-01-01T00:${start}.000Z`,ended=`2026-01-01T00:${end}.000Z`;
  return {schema:1,run_id:'run-fix',operation,stage_after:null,outcome:'returned',started_at:started,ended_at:ended,
    duration_ms:Date.parse(ended)-Date.parse(started),session_wait_ms:0,session_waits:{},...extra};
};
const fixReport=(steps,invalidLines=0)=>analyzeRunRows([fixRun],{fixTiming:{'run-fix':{rows:steps,invalidLines}}}).fixSteps;
test('cm-fix step timing separates host work, session waits inside calls and gaps between calls',()=>{
  const f=fixReport([fixStep('advance','00:00','04:00',{session_wait_ms:180000,session_waits:{fix_diagnose:150000,fix_learning:30000}}),
    fixStep('repair','09:00','12:00',{session_wait_ms:120000,session_waits:{fix_repair:120000}}),
    fixStep('final_review','13:00','20:00',{outcome:'failed'}),fixStep('final_review','21:00','27:00')]);
  assert.equal(f.status,'observed');assert.equal(f.runs,1);
  assert.equal(f.hostMs,(60+60+420+360)*1000);assert.equal(f.sessionInCallMs,300000);assert.equal(f.gapMs,(300+60+60)*1000);
  const repair=f.operations.find(x=>x.operation==='repair');assert.deepEqual([repair.hostMs,repair.sessionMs,repair.gapMs],[60000,120000,300000]);
  const review=f.operations.find(x=>x.operation==='final_review');assert.deepEqual([review.calls,review.failed,review.gapMs],[2,1,120000]);
  const lines=runAnalysisLines(analyzeRunRows([fixRun],{fixTiming:{'run-fix':{rows:[fixStep('repair','09:00','12:00',
    {session_wait_ms:120000,session_waits:{fix_repair:120000}})],invalidLines:0}}}));
  assert.ok(lines.includes('cm-fix 步骤耗时：observed；宿主执行 1.0 分钟，调用中等会话 2.0 分钟，调用之间（会话自己干活或等人）0.0 分钟'));
});
test('cm-fix step timing rejects malformed rows, reports them and never counts an overlap as a negative gap',()=>{
  const f=fixReport([fixStep('repair','00:00','05:00'),fixStep('regression','03:00','04:00'),
    fixStep('bad op','00:00','01:00'),fixStep('repair','02:00','01:00'),fixStep('repair','00:00','01:00',{duration_ms:5}),
    fixStep('repair','00:00','01:00',{session_wait_ms:70000,session_waits:{fix_repair:70000}}),
    fixStep('repair','00:00','01:00',{session_wait_ms:10,session_waits:{fix_repair:9}}),
    fixStep('repair','00:00','01:00',{run_id:'other'}),fixStep('repair','00:00','01:00',{schema:2}),
    fixStep('repair','00:00','01:00',{stage_after:'Bad Stage'}),fixStep('repair','00:00','01:00',{started_at:'2026-02-30T00:00:00.000Z'}),
    fixStep('repair','00:00','01:00',{started_at:'2026-01-01T00:00:00Z'})],2);
  assert.equal(f.status,'partial');assert.equal(f.invalidRows,12);assert.equal(f.overlappingCalls,1);assert.equal(f.gapMs,0);
  const onlyBad=fixReport([],1);assert.equal(onlyBad.status,'invalid');
  assert.ok(runAnalysisLines(analyzeRunRows([fixRun],{fixTiming:{'run-fix':{rows:[],invalidLines:1}}})).some(line=>line.includes('无效记录 1 条')));
  assert.equal(analyzeRunRows([]).fixSteps.status,'unavailable');
  assert.ok(!runAnalysisLines(analyzeRunRows([])).some(line=>line.startsWith('cm-fix')));
});
test('actual cm-fix host timing writes its own file, never the run log, and never changes results',async t=>{
  const dir=fixture(t,[{...fixRun,run_id:'run-fix-host',at:'2026-01-01T00:00:00Z'}]);
  const {createFixHost}=await import('../runtime/js/cm-fix/host.mjs');
  const {createFixStepTimer}=await import('../runtime/js/cm-fix/step-timing.mjs');
  let clock=Date.parse('2026-01-01T00:01:00Z');const now=()=>clock;
  const timer=createFixStepTimer({specsRoot:dir,runId:'run-fix-host',now});
  const bridge=timer.wrapBridge({call:async kind=>{clock+=120000;return {kind};}});
  const failure=Object.assign(Error('regression failed'),{code:'fix_regression_failed'});
  let stage='repair_required';
  const owner={status:()=>{throw Error('timing must not read status');},
    repair:async()=>{clock+=30000;await bridge.call('fix_repair');clock+=30000;stage='regression_required';return {stage};},
    runRegression:()=>{clock+=5000;throw failure;}};
  const host=createFixHost({owner,config:{},permissions:['--allow-reproduction','--allow-repair','--allow-regression'],stepTimer:timer});
  assert.deepEqual(await host.handle({requestId:'r1',operation:'repair'}),{stage:'regression_required'});
  // The row is appended after the reply, off the host's reply path.
  assert.equal(fs.existsSync(timer.file),false);await timer.flush();assert.equal(fs.existsSync(timer.file),true);
  clock+=60000;
  await assert.rejects(host.handle({requestId:'r2',operation:'regression'}),error=>error===failure);
  await timer.flush();
  const log=fs.readFileSync(path.join(dir,'运行日志.jsonl'),'utf8');
  assert.ok(!log.includes('fix_repair')&&log.trim().split('\n').length===1);
  const rows=fs.readFileSync(timer.file,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(x=>[x.operation,x.stage_after,x.outcome,x.duration_ms,x.session_wait_ms,x.session_waits]),
    [['repair','regression_required','returned',180000,120000,{fix_repair:120000}],['regression',null,'failed',5000,0,{}]]);
  const f=inspectRunAnalysis({specs:dir}).fixSteps;
  assert.deepEqual([f.status,f.hostMs,f.sessionInCallMs,f.gapMs],['observed',65000,120000,60000]);
  // A partial last line only loses that line; a broken timing dir never changes a result.
  fs.appendFileSync(timer.file,'{"schema":1,"run_');
  assert.equal(inspectRunAnalysis({specs:dir}).fixSteps.invalidRows,1);
  // The next append starts on its own line, so the partial line never swallows it.
  clock+=1000;await host.handle({requestId:'r2b',operation:'repair'}).catch(()=>{});await timer.flush();
  const after=inspectRunAnalysis({specs:dir}).fixSteps;assert.equal(after.invalidRows,1);
  assert.equal(after.operations.reduce((n,x)=>n+x.calls,0),3);
  const blocked=path.join(dir,'blocked');fs.writeFileSync(blocked,'');
  const broken=createFixStepTimer({specsRoot:path.join(blocked,'missing'),runId:'run-fix-host'});
  assert.equal(broken,null);
  const hostBroken=createFixHost({owner:{repair:()=>({stage:'x'})},config:{},permissions:['--allow-reproduction','--allow-repair'],stepTimer:broken});
  assert.deepEqual(await hostBroken.handle({requestId:'r3',operation:'repair'}),{stage:'x'});
});
test('cm-fix step timing never writes through links and keeps legacy logs readable',async t=>{
  const dir=fixture(t,[{...fixRun,run_id:'run-a',at:'2026-01-01T00:00:00Z'},{workflow:'cm-fix',run_id:{toString:null},event:'legacy'}]);
  const {createFixStepTimer}=await import('../runtime/js/cm-fix/step-timing.mjs');
  const log=path.join(dir,'运行日志.jsonl'),original=fs.readFileSync(log,'utf8');
  const step=async timer=>{await timer.time('repair',async()=>({stage:'x'}));await timer.flush();};
  // A hard link to the authoritative log is refused; the log keeps its bytes.
  const a=createFixStepTimer({specsRoot:dir,runId:'run-a'});fs.mkdirSync(path.dirname(a.file),{recursive:true});
  fs.linkSync(log,a.file);await step(a);assert.equal(fs.readFileSync(log,'utf8'),original);fs.rmSync(a.file);
  // A dangling symlink is never followed to create its target.
  const target=path.join(dir,'outside.jsonl');fs.symlinkSync(target,a.file);await step(a);
  assert.equal(fs.existsSync(target),false);fs.rmSync(a.file);
  // A redirected timing directory creates nothing at its target.
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'cm-timing-out-'));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.rmSync(path.dirname(a.file),{recursive:true});fs.symlinkSync(outside,path.dirname(a.file));await step(a);
  assert.deepEqual(fs.readdirSync(outside),[]);
  assert.equal(inspectRunAnalysis({specs:dir}).fixSteps.invalidRows,1);
  // A malformed legacy run id is skipped, as before, not a crash.
  assert.deepEqual(inspectRunAnalysis({specs:dir,runId:'run-a'}).runs,['run-a']);
  // Relative specs roots resolve like the owner's.
  const cwd=process.cwd();t.after(()=>process.chdir(cwd));process.chdir(path.dirname(dir));
  assert.equal(createFixStepTimer({specsRoot:path.basename(dir),runId:'run-b'})?.file,path.join(dir,'.reviews','fix-step-timing','run-b.jsonl'));
});
