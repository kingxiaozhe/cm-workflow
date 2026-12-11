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

// Dogfood 17 (2026-12-01): the analysis showed only a `review_starting` stage total,
// so nobody could see how long each review took. Each review is listed on its own;
// a review whose end event is missing stays unavailable and is never estimated.
test('per-review duration pairs start with result end and keeps missing end unavailable',()=>{
  const ai={workflow:'cm-ai',run_id:'run-ai',feature:'1.f',task:'T-001',attempt:1};
  const review=(id,phase,time,extra={})=>({...ai,event:'progress',phase,operation_id:id,phase_name:'review_starting',
    at:`2026-01-01T02:${time}Z`,...(phase==='complete'?{outcome:'returned'}:{}),...extra});
  const report=analyzeRunRows([review('r1','start','00:00'),review('r1','complete','01:30'),
    review('r2','start','05:00'),review('r2','complete','05:40',{outcome:'failed'}),
    review('r3','start','10:00'),review('r4','complete','12:00',{task:'T-002'})]);
  const r=report.timing.reviews;
  assert.equal(r.status,'partial');assert.equal(r.observed,2);assert.equal(r.unavailable,2);
  assert.deepEqual(r.items.map(x=>[x.task,x.round,x.durationMs,x.outcome,x.reason]),[
    ['T-001',1,90000,'returned',null],['T-001',2,40000,'failed',null],
    ['T-001',3,null,null,'end_event_missing'],['T-002',1,null,'returned','start_event_missing']]);
  const lines=runAnalysisLines(report).join('\n');
  assert.match(lines,/审查耗时（审查调用从开始到结束，含失败或中断）：已配对 2 次，不可用 2 次/);
  assert.match(lines,/run-ai \/ T-001 第 1 次审查：90000 ms（结束事件 returned）/);
  assert.match(lines,/run-ai \/ T-001 第 3 次审查：unavailable（日志缺结束事件，不估算）/);
  assert.match(lines,/run-ai \/ 审查（review_starting）：130000 ms/);
  const none=runAnalysisLines(analyzeRunRows([{run_id:'run-old',workflow:'cm-ai',event:'run_start'}])).join('\n');
  assert.match(none,/审查耗时：未记录/);
});

test('actual review progress producer writes the start and end the review duration pairs',async t=>{
  const dir=fixture(t,[]),codeProject=path.join(dir,'code');fs.mkdirSync(codeProject);
  const definition={specsDir:dir,codeProject,feature:'1.example'},identity={repositoryId:'analysis-fixture',runId:'run-ai-review',taskId:'T-001',attempt:1};
  await withHostProgress({definition,identity,stage:'review_starting',signal:new AbortController().signal},async()=>({}));
  const reviews=inspectRunAnalysis({specs:dir}).timing.reviews;
  assert.equal(reviews.status,'observed');assert.equal(reviews.items.length,1);
  assert.equal(reviews.items[0].outcome,'returned');assert(Number.isSafeInteger(reviews.items[0].durationMs));
});

const checkTimingTask={run_id:'check-run',workflow:'cm-ai',feature:'1.check',task:'T-001',attempt:1};
const checkTiming=(batch,id,ms,extra={})=>({...checkTimingTask,event:'check_command',phase:'complete',node:'N3',diagnostic:true,
  batch_id:batch,check_id:id,duration_ms:ms,outcome:'passed',exit_code:0,...extra});
const checkReview=(phase,at,extra={})=>({...checkTimingTask,event:'progress',phase,phase_name:'review_starting',operation_id:'review-1',
  at:`2026-01-01T00:00:${at}Z`,...(phase==='complete'?{outcome:'returned'}:{}),...extra});

test('check detail groups five batch reasons in log order and isolates review evidence by run and attempt',t=>{
  const dir=fixture(t,[
    checkTiming('a','build',90),checkTiming('a','reuse',0,{same_execution_as:'build'}),checkTiming('a','lint',14),
    checkReview('start','01',{run_id:'unrelated'}),checkReview('complete','02',{run_id:'unrelated'}),
    checkTiming('b','build',40,{outcome:'failed',exit_code:2}),checkTiming('b','lint',12),
    checkReview('start','03'),checkReview('complete','04'),
    checkTiming('c','build',80,{at:'2026-01-01T00:00:05Z'}),checkTiming('c','smoke',9),checkTiming('c','extra',3),
    checkTiming('d','lint',8,{attempt:2}),checkTiming('d','unit',7,{attempt:2}),
    checkReview('start','06',{attempt:2}),
    checkTiming('e','lint',6,{attempt:2,outcome:'unavailable',exit_code:null}),checkTiming('e','types',11,{attempt:2}),
  ]);
  const report=inspectRunAnalysis({specs:dir,runId:'check-run'});
  assert.deepEqual(report.checkCommands,{status:'observed',invalid:0,items:[
    {checkId:'build',count:3,failed:1,totalMs:210,averageMs:70},
    {checkId:'lint',count:4,failed:0,totalMs:40,averageMs:10},
    {checkId:'types',count:1,failed:0,totalMs:11,averageMs:11},
    {checkId:'smoke',count:1,failed:0,totalMs:9,averageMs:9},
    {checkId:'unit',count:1,failed:0,totalMs:7,averageMs:7},
    {checkId:'extra',count:1,failed:0,totalMs:3,averageMs:3},
    {checkId:'reuse',count:1,failed:0,totalMs:0,averageMs:0},
  ],reasons:{after_develop:{batches:1,totalMs:104},after_changes_requested:{batches:1,totalMs:15},
    completion_recheck:{batches:1,totalMs:92},same_attempt_rerun:{batches:1,totalMs:52},unknown:{batches:1,totalMs:17}}});
  const lines=runAnalysisLines(report);
  assert.deepEqual(lines.filter(line=>/：\d+ 次，失败 /.test(line)).map(line=>line.split('：')[0]),['build','lint','types','smoke','unit']);
  for(const reason of ['开发后首轮','审查退回后重跑','完成前复查','同轮重跑','原因未知'])
    assert(lines.some(line=>line.startsWith(`${reason}：1 批`)));
  const all=inspectRunAnalysis({specs:dir}).checkCommands;
  assert.deepEqual(all,report.checkCommands,'an unrelated review must not set this run’s reason');
});

test('check detail counts malformed diagnostic rows without discarding good rows or poisoning other runs',()=>{
  const good=checkTiming('a','good',5,{event_id:'valid-check'});
  const bad=[{duration_ms:-1},{duration_ms:1.5},{attempt:'1'},{exit_code:'0'},{batch_id:[]},
    {same_execution_as:'good',check_id:'alias'},{check_id:'\u001b[31mSENSITIVE'},{node:'N6'},{event_id:4}]
    .map(fields=>({...good,...fields}));
  const report=analyzeRunRows([good,...bad,{...bad[0],run_id:'other-run'}],{runId:'check-run'});
  assert.equal(report.checkCommands.status,'partial');
  assert.equal(report.checkCommands.invalid,bad.length);
  assert.deepEqual(report.checkCommands.items,[{checkId:'good',count:1,failed:0,totalMs:5,averageMs:5}]);
  assert.doesNotMatch(runAnalysisLines(report).join('\n'),/SENSITIVE/);
  const invalidOnly=analyzeRunRows([bad[0]],{runId:'check-run'}).checkCommands;
  assert.equal(invalidOnly.status,'invalid');assert.equal(invalidOnly.invalid,1);
});

test('late check append with an earlier observation stays unknown instead of impersonating a completion recheck',()=>{
  const report=analyzeRunRows([
    checkTiming('a','one',5),checkReview('start','05'),checkReview('complete','06'),
    checkTiming('b','two',10,{at:'2026-01-01T00:00:04Z'}),
    checkTiming('c','two',8,{at:'2026-01-01T00:00:06Z'}),
  ]);
  assert.deepEqual(report.checkCommands.reasons.unknown,{batches:1,totalMs:10});
  assert.deepEqual(report.checkCommands.reasons.completion_recheck,{batches:1,totalMs:8});
});

test('check progress start anchors background rows that land after review or within the same second',()=>{
  const checking=batch=>({...checkTimingTask,event:'progress',phase:'start',phase_name:'checking',operation_id:batch});
  const at='2026-01-01T00:00:05Z';
  const report=analyzeRunRows([
    checking('develop'),checkReview('start','05'),checkReview('complete','05'),checking('completion'),
    checkTiming('completion','test',10,{at}),checkTiming('develop','test',6,{at}),
  ]);
  assert.deepEqual(report.checkCommands.reasons.after_develop,{batches:1,totalMs:6});
  assert.deepEqual(report.checkCommands.reasons.completion_recheck,{batches:1,totalMs:10});
  assert.deepEqual(report.checkCommands.reasons.unknown,{batches:0,totalMs:0});
});

test('legacy logs stay available with the original JSON keys and explicitly unavailable command detail',t=>{
  const dir=fixture(t,[{...checkTimingTask,event:'run_start'}]);
  const result=spawnSync(process.execPath,[cli,'--specs',dir,'--json'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report).sort(),['schemaVersion','source','readOnly','runs','rows','ignoredHistoricalRows',
    'deduplicatedEvents','usage','timing','repetitions','process','fixSteps','authority','checkCommands','sessionWork'].sort());
  assert.equal(report.checkCommands.status,'unavailable');
  assert.equal(report.sessionWork.status,'unavailable');assert.equal(report.sessionWork.totalMs,null);
  assert.deepEqual(report.checkCommands.items,[]);
  assert(runAnalysisLines(report).includes('检查明细：本日志没有逐条检查记录（该功能上线前的运行）'));
});

test('token line explains a log without usage rows instead of estimating',()=>{
  const lines=runAnalysisLines(analyzeRunRows([{run_id:'run-old',workflow:'cm-ai',event:'run_start'}])).join('\n');
  assert.match(lines,/Token：unavailable/);assert.match(lines,/日志里没有模型用量记录，原因未知.*当前会话模式不上报用量.*不估算/);
  const observed=runAnalysisLines(analyzeRunRows([claim('a'),usage('a')])).join('\n');
  assert.doesNotMatch(observed,/当前会话模式不上报用量/);
});

const fixStep=(operation,start,end,extra={})=>{
  const started=`2026-01-01T00:${start}.000Z`,ended=`2026-01-01T00:${end}.000Z`;
  return {run_id:'run-fix',workflow:'cm-fix',event:'step_timing',phase:'complete',diagnostic:true,schema:2,operation,outcome:'returned',failure:null,
    stage_after:null,state_after:null,started_at:started,ended_at:ended,duration_ms:Date.parse(ended)-Date.parse(started),answered:[],...extra};
};
// The run log decides which runs exist; timing rows come from their own files.
const fixRun={run_id:'run-fix',workflow:'cm-fix',event:'run_start'};
const fixSteps=(rows,{log=[fixRun],unreadable=0,runId=null}={})=>analyzeRunRows(log,{runId,fixTiming:{rows,unreadable}});
test('cm-fix step timing splits each step from the gap before it, per operation',()=>{
  const f=fixSteps([fixStep('advance','00:00','01:00',{answered:['fix_learning','fix_diagnose']}),fixStep('repair','06:00','06:30'),
    fixStep('final_review','07:00','15:00',{outcome:'error'}),fixStep('final_review','16:00','22:00'),
    fixStep('regression','30:00','40:00',{outcome:'failed',failure:'host_exited'})]).fixSteps;
  assert.equal(f.status,'observed');assert.equal(f.runs,1);assert.equal(f.stepMs,(60+30+480+360+600)*1000);assert.equal(f.gapMs,(300+30+60+480)*1000);
  const repair=f.operations.find(x=>x.operation==='repair');assert.deepEqual([repair.stepMs,repair.gapMs,repair.calls],[30000,300000,1]);
  const review=f.operations.find(x=>x.operation==='final_review');assert.deepEqual([review.calls,review.errors,review.gapMs],[2,1,90000]);
  // A step that ended without a result keeps its own time out of the gap.
  const regression=f.operations.find(x=>x.operation==='regression');assert.deepEqual([regression.stepMs,regression.gapMs,regression.errors],[600000,480000,1]);
  assert.ok(runAnalysisLines(fixSteps([fixStep('repair','06:00','06:30')]))
    .includes('cm-fix 步骤耗时：observed；各调用耗时合计 0.5 分钟，步骤之间（会话准备答案或等人）0.0 分钟'));
  // Timing of a run that is not in the analysed log is left out, not shown.
  assert.equal(fixSteps([fixStep('repair','00:00','01:00',{run_id:'other-run'})]).fixSteps.status,'unavailable');
  assert.equal(fixSteps([fixStep('repair','00:00','01:00')],{log:[fixRun,{...fixRun,run_id:'run-b'}],runId:'run-b'}).fixSteps.status,'unavailable');
});
test('cm-fix step timing rejects malformed rows and unreadable files, and never counts an overlap as a negative gap',()=>{
  const bad=[fixStep('bad op','00:00','01:00'),fixStep('repair','02:00','01:00'),fixStep('repair','00:00','01:00',{duration_ms:5}),
    fixStep('repair','00:00','01:00',{diagnostic:false}),fixStep('repair','00:00','01:00',{schema:1}),fixStep('repair','00:00','01:00',{phase:'start'}),
    fixStep('repair','00:00','01:00',{stage_after:'Bad Stage'}),fixStep('repair','00:00','01:00',{started_at:'2026-02-30T00:00:00.000Z'}),
    fixStep('repair','00:00','01:00',{started_at:'2026-01-01T00:00:00Z'}),fixStep('repair','00:00','01:00',{answered:'fix_repair'}),
    fixStep('repair','00:00','01:00',{outcome:'lost'}),fixStep('repair','00:00','01:00',{failure:'Bad Code'}),
    fixStep('repair','00:00','01:00',{failure:undefined}),fixStep('repair','00:00','01:00',{run_id:{toString:null}}),
    fixStep('repair','00:00','01:00',{event:'run_start'}),null];
  const f=fixSteps([fixStep('repair','00:00','05:00'),fixStep('regression','03:00','04:00'),...bad]).fixSteps;
  assert.equal(f.status,'partial');assert.equal(f.invalidRows,bad.length);assert.equal(f.overlappingCalls,1);assert.equal(f.gapMs,0);
  // The impossible date alone (end after start) is still rejected by the round trip.
  assert.equal(fixSteps([fixStep('repair','00:00','01:00',{started_at:'2025-12-32T00:00:00.000Z'})]).fixSteps.invalidRows,1);
  assert.equal(fixSteps([bad[0]]).fixSteps.status,'invalid');
  assert.equal(fixSteps([],{unreadable:1}).fixSteps.status,'invalid');
  assert.equal(fixSteps([fixStep('repair','00:00','01:00')],{unreadable:1}).fixSteps.status,'partial');
  assert.ok(runAnalysisLines(fixSteps([bad[0]],{unreadable:2})).some(line=>line.includes('无效记录 1 条，读不了的计时文件 2 个')));
  assert.equal(analyzeRunRows([]).fixSteps.status,'unavailable');
  assert.ok(!runAnalysisLines(analyzeRunRows([])).some(line=>line.startsWith('cm-fix')));
});
test('cm-fix driver timing row: pure reads skipped, failed steps timed to the close, only safe tokens kept',async()=>{
  const {fixStepTimingRow}=await import('../runtime/js/cm-fix/step-timing.mjs');
  const base={operation:'repair',sentAt:Date.parse('2026-01-01T00:00:00Z'),finalAt:Date.parse('2026-01-01T00:02:00Z')};
  assert.equal(fixStepTimingRow({...base,operation:'status',row:{result:{}}}),null);
  assert.equal(fixStepTimingRow({...base,row:null}),null);
  assert.equal(fixStepTimingRow({...base,finalAt:base.sentAt-1,row:{result:{}}}),null);
  assert.deepEqual(fixStepTimingRow({...base,row:{result:{stage:'regression_required',state:'Weird State'}},answered:['fix_repair','Bad Kind',7]}),
    {operation:'repair',outcome:'returned',failure:null,stage_after:'regression_required',state_after:null,started_at:'2026-01-01T00:00:00.000Z',
      ended_at:'2026-01-01T00:02:00.000Z',duration_ms:120000,answered:['fix_repair']});
  assert.equal(fixStepTimingRow({...base,row:{error:{code:'x'}}}).outcome,'error');
  const failed=fixStepTimingRow({operation:'regression',sentAt:base.sentAt,finalAt:null,closedAt:base.sentAt+1800000,row:null,failureCode:'host_exited'});
  assert.deepEqual([failed.outcome,failed.failure,failed.duration_ms],['failed','host_exited',1800000]);
  // A refused answer is a failure even when the host still returned a final result.
  assert.equal(fixStepTimingRow({...base,row:{result:{}},failureCode:'host_response_rejected'}).outcome,'failed');
});
test('actual cm-fix driver timing writes its own per-run file, never the run log, and refuses symlinks',async t=>{
  const dir=fixture(t,[{run_id:'run-fix-drive',workflow:'cm-fix',event:'run_start'}]),code=path.join(dir,'code');fs.mkdirSync(code);
  const {recordFixStepTiming,fixTimingSpecsRoot,readFixStepTimingFiles}=await import('../runtime/js/cm-fix/step-timing.mjs');
  const identity={runId:'run-fix-drive',taskId:'T-FIX-sample',attempt:1};
  const timing={operation:'repair',sentAt:Date.parse('2026-01-01T00:00:00Z'),finalAt:Date.parse('2026-01-01T00:02:00Z'),
    row:{requestId:'drive',result:{stage:'regression_required'}},answered:['fix_repair']};
  const errors=[];const stderr=line=>errors.push(line);
  const log=path.join(dir,'运行日志.jsonl'),before=fs.readFileSync(log,'utf8');
  // A relative specsRoot is resolved where the host runs (PLAN.cwd), not in the driver's directory.
  const config={specsRoot:path.relative(code,dir),identity,reproduction:{cwd:code}};
  const specsRoot=fixTimingSpecsRoot(config,code);assert.equal(specsRoot,dir);
  // Bare projects are not timed (their run log is not readable by the analysis).
  assert.equal(fixTimingSpecsRoot({identity,reproduction:{cwd:code}},code),null);
  assert.equal(await recordFixStepTiming({config,specsRoot:null,planCwd:code,timing,stderr}),false);
  assert.equal(fs.existsSync(path.join(dir,'.reviews')),false);
  // Only where the host keeps this run's own store: a specs root the host did not run in gets nothing.
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:code,timing,stderr}),false);
  assert.equal(fs.existsSync(path.join(dir,'.reviews','cm-fix-step-timing')),false);
  fs.mkdirSync(path.join(dir,'.reviews','.execution','run-fix-drive','writer.sqlite'),{recursive:true});
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:code,timing,stderr}),false);
  fs.rmdirSync(path.join(dir,'.reviews','.execution','run-fix-drive','writer.sqlite'));
  errors.length=0;
  fs.writeFileSync(path.join(dir,'.reviews','.execution','run-fix-drive','writer.sqlite'),'');
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:code,timing,stderr}),true);
  assert.equal(fs.readFileSync(log,'utf8'),before);
  const file=path.join(dir,'.reviews','cm-fix-step-timing','run-fix-drive.jsonl');
  const row=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.deepEqual([row.diagnostic,row.schema,row.run_id,row.operation,row.duration_ms,row.answered,row.stage_after],
    [true,2,'run-fix-drive','repair',120000,['fix_repair'],'regression_required']);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  const f=inspectRunAnalysis({specs:dir}).fixSteps;assert.deepEqual([f.status,f.stepMs],['observed',120000]);
  assert.deepEqual(inspectRunAnalysis({specs:dir,runId:'run-fix-drive'}).fixSteps.stepMs,120000);
  assert.deepEqual(errors,[]);
  // A symlinked timing directory is refused: nothing is written outside the specs.
  const outside=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-timing-outside-')));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.rmSync(path.join(dir,'.reviews','cm-fix-step-timing'),{recursive:true});fs.symlinkSync(outside,path.join(dir,'.reviews','cm-fix-step-timing'));
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:code,timing,stderr}),false);
  assert.deepEqual(fs.readdirSync(outside),[]);
  assert.deepEqual(errors,['[drive] 步骤计时没有记上；修复结果不受影响']);
  assert.equal(inspectRunAnalysis({specs:dir}).fixSteps.status,'invalid');
  // A symlinked timing file is refused too, and counted unreadable by the analysis.
  fs.rmSync(path.join(dir,'.reviews','cm-fix-step-timing'));fs.mkdirSync(path.join(dir,'.reviews','cm-fix-step-timing'));
  fs.symlinkSync(path.join(outside,'target.jsonl'),file);
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:code,timing,stderr}),false);
  assert.deepEqual(fs.readdirSync(outside),[]);
  assert.equal(inspectRunAnalysis({specs:dir}).fixSteps.unreadableFiles,1);
  // A FIFO with no reader is refused at once, never blocking the driver.
  fs.rmSync(file);spawnSync('mkfifo',[file]);
  const began=Date.now();assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:code,timing,stderr}),false);assert.ok(Date.now()-began<2000);
  fs.rmSync(file);
  // An invalid run id is never turned into a file name.
  assert.equal(await recordFixStepTiming({config:{...config,identity:{...identity,runId:'../escape'}},specsRoot,planCwd:code,timing,stderr}),false);
  // Listing problems and files beyond the cap are counted, never fatal or silently dropped.
  const readRows=()=>{};
  for(const id of ['a1','a2','a3'])fs.writeFileSync(path.join(dir,'.reviews','cm-fix-step-timing',`${id}.jsonl`),'');
  assert.equal(readFixStepTimingFiles(dir,null,{maxFiles:2,readRows,toStep:()=>null}).unreadable,1);
  // One total byte budget across files: past it, files are counted, not read.
  fs.writeFileSync(path.join(dir,'.reviews','cm-fix-step-timing','a1.jsonl'),'x'.repeat(40));
  fs.writeFileSync(path.join(dir,'.reviews','cm-fix-step-timing','a2.jsonl'),'x'.repeat(40));
  assert.equal(readFixStepTimingFiles(dir,null,{maxTotalBytes:50,readRows,toStep:()=>null}).unreadable,1);
  fs.chmodSync(path.join(dir,'.reviews','cm-fix-step-timing'),0o300);
  t.after(()=>{try{fs.chmodSync(path.join(dir,'.reviews','cm-fix-step-timing'),0o700);}catch{}});
  if(process.getuid?.()!==0){
    assert.equal(readFixStepTimingFiles(dir,null,{readRows,toStep:()=>null}).unreadable,1);
    assert.equal(inspectRunAnalysis({specs:dir}).fixSteps.status,'invalid');
  }
  fs.chmodSync(path.join(dir,'.reviews','cm-fix-step-timing'),0o700);
});
// Shared setup: a specs folder that holds the store of run-fix-drive, ready to be timed.
async function timedSpecs(t,{runs=['run-fix-drive']}={}){
  const dir=fixture(t,runs.map(run_id=>({run_id,workflow:'cm-fix',event:'run_start'}))),code=path.join(dir,'code');fs.mkdirSync(code);
  for(const run of runs){fs.mkdirSync(path.join(dir,'.reviews','.execution',run),{recursive:true});fs.writeFileSync(path.join(dir,'.reviews','.execution',run,'writer.sqlite'),'');}
  const timing={operation:'repair',sentAt:Date.parse('2026-01-01T00:00:00Z'),finalAt:Date.parse('2026-01-01T00:02:00Z'),row:{requestId:'drive',result:{}},answered:[]};
  const identity={runId:runs[0],taskId:'T-FIX-sample',attempt:1};
  return {dir,code,timing,identity,config:{specsRoot:dir,identity,reproduction:{cwd:code}},timingDir:path.join(dir,'.reviews','cm-fix-step-timing')};
}
test('a hung timing write never holds the driver: it is let go after the bound and the process exits',async t=>{
  const {code,timing,config,dir}=await timedSpecs(t);
  // A writer stuck like a hung file system (it gives up by itself later, so the test leaves nothing running).
  const stuck=path.join(dir,'stuck-writer.mjs');fs.writeFileSync(stuck,'setTimeout(()=>process.exit(0),8000);process.stdin.resume();');
  const module=JSON.stringify(new URL('../runtime/js/cm-fix/step-timing.mjs',import.meta.url).href);
  const wrapper=path.join(dir,'record.mjs');
  fs.writeFileSync(wrapper,`import {recordFixStepTiming} from ${module};
const ok=await recordFixStepTiming({config:${JSON.stringify(config)},specsRoot:${JSON.stringify(dir)},planCwd:${JSON.stringify(code)},
  timing:${JSON.stringify(timing)},timeoutMs:300,writer:${JSON.stringify(stuck)}});process.stderr.write('RESULT '+ok+'\\n');`);
  const began=Date.now(),result=spawnSync(process.execPath,[wrapper],{encoding:'utf8',timeout:6000});
  assert.equal(result.status,0,result.stderr);assert.ok(Date.now()-began<4000,'the driver waited for the hung writer');
  // The driver itself touches no file-system path before the bound starts: a hung specs path in it would hold the driver.
  const hung=path.join(dir,'record-hung.mjs');
  fs.writeFileSync(hung,`import fs from 'node:fs';const block=()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000);throw Error('hung');};
for(const name of ['realpathSync','lstatSync','statSync','existsSync','readdirSync','openSync'])fs[name]=block;
`+fs.readFileSync(wrapper,'utf8'));
  const began2=Date.now(),hungResult=spawnSync(process.execPath,[hung],{encoding:'utf8',timeout:8000});
  assert.equal(hungResult.status,0,hungResult.stderr);assert.ok(Date.now()-began2<4000,'the driver ran a file-system call outside the bound');
  assert.match(hungResult.stderr,/已不再等待/);
  assert.match(result.stderr,/RESULT false/);assert.match(result.stderr,/步骤计时 1 秒内没写完.*已不再等待；修复结果不受影响/);
});
test('timing is not written when the specs link moved during the step, even if both folders hold the run',async t=>{
  const a=await timedSpecs(t),b=await timedSpecs(t);
  const link=path.join(a.code,'specs-link');fs.symlinkSync(a.dir,link);
  const config={...a.config,specsRoot:'specs-link'};
  const {fixTimingSpecsRoot,recordFixStepTiming}=await import('../runtime/js/cm-fix/step-timing.mjs');
  const specsRoot=fixTimingSpecsRoot(config,a.code);assert.equal(specsRoot,a.dir);
  fs.rmSync(link);fs.symlinkSync(b.dir,link);
  const errors=[];
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:a.code,timing:a.timing,stderr:line=>errors.push(line)}),false);
  assert.equal(fs.existsSync(a.timingDir),false);assert.equal(fs.existsSync(b.timingDir),false);
  assert.deepEqual(errors,['[drive] 步骤计时没有记上；修复结果不受影响']);
  // Unmoved, the same call writes.
  fs.rmSync(link);fs.symlinkSync(a.dir,link);
  assert.equal(await recordFixStepTiming({config,specsRoot,planCwd:a.code,timing:a.timing,stderr:line=>errors.push(line)}),true);
});
test('a timing file created while its directory was swapped is reported as possibly left behind, never removed by path',async t=>{
  const {dir,timingDir}=await timedSpecs(t);
  const {appendFixStepTiming}=await import('../runtime/js/cm-fix/step-timing.mjs');
  const moved=path.join(dir,'moved');
  await assert.rejects(appendFixStepTiming(dir,'run-fix-drive',{phase:'complete'},{afterOpen:()=>{fs.renameSync(timingDir,moved);fs.mkdirSync(timingDir);}}),
    error=>error.leftover===true);
  // The created empty file stays where it went; the new directory got nothing.
  assert.deepEqual(fs.readdirSync(moved),['run-fix-drive.jsonl']);assert.deepEqual(fs.readdirSync(timingDir),[]);
  // Swapped for a symlink to the moved directory: the file is still reachable by path, yet never removed through the link.
  fs.rmSync(timingDir,{recursive:true});fs.rmSync(moved,{recursive:true});
  await assert.rejects(appendFixStepTiming(dir,'run-fix-drive',{phase:'complete'},{afterOpen:()=>{fs.renameSync(timingDir,moved);fs.symlinkSync(moved,timingDir);}}),
    error=>error.leftover===true);
  assert.deepEqual(fs.readdirSync(moved),['run-fix-drive.jsonl']);fs.rmSync(timingDir);
  // With the directory in place, a refused new file is removed and nothing is reported as left.
  fs.rmSync(moved,{recursive:true});
  await assert.rejects(appendFixStepTiming(dir,'run-fix-drive',{phase:'complete'},{afterOpen:()=>fs.linkSync(path.join(timingDir,'run-fix-drive.jsonl'),path.join(dir,'extra-link'))}),
    error=>error.message==='step_timing_path_unsafe'&&!error.leftover);
  assert.deepEqual(fs.readdirSync(timingDir),[]);
});
test('timing files are checked line by line: junk lines are counted, not kept, and a row filed under another run is invalid',async t=>{
  const {dir,timingDir}=await timedSpecs(t,{runs:['run-a','run-b']});fs.mkdirSync(timingDir);
  const row=(run,start,end)=>JSON.stringify(fixStep('repair',start,end,{run_id:run}));
  fs.writeFileSync(path.join(timingDir,'run-a.jsonl'),[row('run-a','00:00','01:00'),'{}','{}',row('run-b','05:00','06:00')].join('\n')+'\n');
  fs.writeFileSync(path.join(timingDir,'run-b.jsonl'),row('run-b','05:00','06:00')+'\n');
  const f=inspectRunAnalysis({specs:dir}).fixSteps;
  // The run-b row inside run-a's file is not counted a second time.
  assert.deepEqual([f.status,f.invalidRows,f.stepMs],['partial',3,120000]);
  // Many junk lines stop at the row cap: the file is unreadable, nothing is kept.
  fs.writeFileSync(path.join(timingDir,'run-a.jsonl'),'{}\n'.repeat(200000));
  const {readFixStepTimingFiles}=await import('../runtime/js/cm-fix/step-timing.mjs');
  const kept=[];
  const read=readFixStepTimingFiles(dir,['run-a'],{toStep:row=>{kept.push(row);return null;},
    readRows:(file,{select})=>{for(const line of fs.readFileSync(file,'utf8').split('\n'))if(line)select(JSON.parse(line));}});
  assert.deepEqual([read.unreadable,read.invalid,read.steps.length],[1,0,0]);assert.equal(kept.length,100000);
  // The failed file used none of the budget: the next file is still read.
  const g=inspectRunAnalysis({specs:dir}).fixSteps;assert.deepEqual([g.unreadableFiles,g.invalidRows,g.stepMs],[1,0,60000]);
  // One run asked for by id is checked against the name on disk, exactly as in the full listing.
  fs.rmSync(path.join(timingDir,'run-a.jsonl'));fs.writeFileSync(path.join(timingDir,'Run-A.jsonl'),row('run-a','00:00','01:00')+'\n');
  const only=readFixStepTimingFiles(dir,['run-a'],{toStep:row=>({runId:row.run_id}),readRows:(file,{select})=>{select(JSON.parse(fs.readFileSync(file,'utf8')));}});
  // A case-sensitive disk has no run-a.jsonl at all: that run is simply not timed.
  const insensitive=fs.existsSync(path.join(timingDir,'run-a.jsonl'));
  assert.deepEqual([only.invalid,only.steps.length,only.unreadable],[insensitive?1:0,0,0]);
  fs.rmSync(path.join(timingDir,'Run-A.jsonl'));fs.writeFileSync(path.join(timingDir,'run-a.jsonl'),row('run-a','00:00','01:00')+'\n');
  const exact=readFixStepTimingFiles(dir,['run-a'],{toStep:row=>({runId:row.run_id}),readRows:(file,{select})=>{select(JSON.parse(fs.readFileSync(file,'utf8')));}});
  assert.deepEqual([exact.invalid,exact.steps.length],[0,1]);
  // One run is opened by name: search permission is enough, and other runs' files are never read.
  fs.writeFileSync(path.join(timingDir,'run-b.jsonl'),'{}\n'.repeat(10));
  const byName=(ids,options={})=>readFixStepTimingFiles(dir,ids,{toStep:row=>({runId:row.run_id}),readRows:(file,{select})=>{for(const line of fs.readFileSync(file,'utf8').split('\n'))if(line)select(JSON.parse(line));},...options});
  assert.deepEqual([byName(['run-a'],{maxRows:1}).steps.length,byName(['run-a'],{maxRows:1}).unreadable],[1,0]);
  if(process.getuid?.()!==0){
    fs.chmodSync(timingDir,0o100);t.after(()=>{try{fs.chmodSync(timingDir,0o700);}catch{}});
    const searchOnly=byName(['run-a']);fs.chmodSync(timingDir,0o700);
    assert.deepEqual([searchOnly.steps.length,searchOnly.unreadable],[1,0]);
  }
  // Case aliases of one file are read once; a file found and then gone is counted, not taken as untimed.
  if(insensitive){
    assert.equal(byName(['run-a','RUN-A']).steps.length,1);
    fs.renameSync(path.join(timingDir,'run-a.jsonl'),path.join(timingDir,'run-a.JSONL'));
    assert.deepEqual([byName(['run-a']).steps.length,byName(['run-a']).unreadable],[0,0]); // as the full listing, which skips *.JSONL
    fs.renameSync(path.join(timingDir,'run-a.JSONL'),path.join(timingDir,'run-a.jsonl'));
    // Also a link named *.JSONL: skipped as in the full listing, not counted unreadable.
    fs.symlinkSync(path.join(timingDir,'run-a.jsonl'),path.join(timingDir,'run-c.JSONL'));
    const link=byName(['run-c']);assert.deepEqual([link.steps.length,link.unreadable,link.invalid],[0,0,0]);fs.rmSync(path.join(timingDir,'run-c.JSONL'));
    // A case-sensitive disk listing both names (the other first): the exact name is used, so the link is still read and reported.
    fs.symlinkSync(path.join(timingDir,'run-a.jsonl'),path.join(timingDir,'run-c.jsonl'));
    const readdir=fs.readdirSync;fs.readdirSync=(dirPath,...rest)=>dirPath===timingDir?['run-c.JSONL',...readdir(dirPath,...rest)]:readdir(dirPath,...rest);
    // Read as the real reader does: a link is refused (unreadable), never followed.
    const refuseLinks=(file,{select})=>{if(fs.lstatSync(file).isSymbolicLink())throw Error('link');select(JSON.parse(fs.readFileSync(file,'utf8')));};
    try{const both=byName(['run-c'],{readRows:refuseLinks});assert.deepEqual([both.unreadable,both.invalid,both.steps.length],[1,0,0]);}finally{fs.readdirSync=readdir;fs.rmSync(path.join(timingDir,'run-c.jsonl'));}
  }
  const realpath=fs.realpathSync.native;
  fs.realpathSync.native=file=>{if(file.endsWith('run-a.jsonl'))throw Object.assign(Error('gone'),{code:'ENOENT'});return realpath(file);};
  try{assert.equal(byName(['run-a']).unreadable,1);}finally{fs.realpathSync.native=realpath;}
  // More requested runs than the file cap: the excess is counted, never silently dropped.
  assert.equal(byName(['run-a','run-x','run-y'],{maxFiles:1}).unreadable,2);
});
test('shared driver core reports step timing once, after the host has closed, also when the host exits without a result',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-step-timing-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=mode=>{
    const hostFile=path.join(root,`host-${mode}.mjs`),wrapper=path.join(root,`drive-${mode}.mjs`),closed=path.join(root,`closed-${mode}`);
    fs.writeFileSync(hostFile,`import fsHost from 'node:fs';process.stdout.write(JSON.stringify({type:'host_ready',sessionId:'s'})+'\\n');
let text='',asked=false;process.stdin.on('data',chunk=>{text+=chunk;let at;while((at=text.indexOf('\\n'))>=0){const line=text.slice(0,at);text=text.slice(at+1);
 if(!line)continue;const row=JSON.parse(line);
 if(row.requestId==='drive'&&!asked){asked=true;process.stdout.write(JSON.stringify({type:'host_request',sessionId:'s',callId:'c1',kind:'fix_repair',requestDigest:'d',payload:{}})+'\\n');}
 else if(row.type==='host_result'){
   if(${JSON.stringify(mode)}==='exit'){fsHost.writeFileSync(${JSON.stringify(closed)},'1');process.exit(3);}
   if(${JSON.stringify(mode)}==='reject'){process.stdout.write(JSON.stringify({type:'host_response',accepted:false,code:'host_result_invalid'})+'\\n');return;}
   process.stdout.write(JSON.stringify({requestId:'drive',result:{stage:'regression_required'}})+'\\n');}
 else if(row.type==='host_close'){
   // A forced close still answers the open request with a final (unknown) result, as the real host does.
   if(${JSON.stringify(mode)}==='stuck')return;
   if(${JSON.stringify(mode)}==='unanswered')process.stdout.write(JSON.stringify({requestId:'drive',result:{stage:'unknown'}})+'\\n');
   fsHost.writeFileSync(${JSON.stringify(closed)},'1');process.exit(0);}}});
if(${JSON.stringify(mode)}==='stuck')setInterval(()=>{},1000);
process.stdin.on('end',()=>{if(${JSON.stringify(mode)}==='stuck')return;fsHost.writeFileSync(${JSON.stringify(closed)},'1');process.exit(0);});`);
    const core=JSON.stringify(new URL('../runtime/js/cm-ai/drive-core.mjs',import.meta.url).href);
    fs.writeFileSync(wrapper,`import fs from 'node:fs';import {driveHost} from ${core};
driveHost({host:${JSON.stringify(hostFile)},args:[],cwd:${JSON.stringify(root)},operation:'repair',answers:{},answerFor:()=>(['unanswered','stuck'].includes(${JSON.stringify(mode)})?null:{outcome:'repaired'}),
  liveness:{closeMs:2000,killMs:200},onStepTiming:timing=>{process.stderr.write('TIMING '+JSON.stringify({...timing,hostClosed:fs.existsSync(${JSON.stringify(closed)})})+'\\n');}});`);
    const result=spawnSync(process.execPath,[wrapper],{encoding:'utf8',timeout:20000,env:{...process.env,CM_NOTIFY_OFF:'1',CM_WORKFLOW_HOME:path.join(root,'home')}});
    const lines=result.stderr.split('\n').filter(line=>line.startsWith('TIMING '));assert.equal(lines.length,1,result.stderr);
    return {result,timing:JSON.parse(lines[0].slice(7))};
  };
  const ok=run('ok');
  assert.equal(ok.result.status,0,ok.result.stderr);assert.equal(JSON.parse(ok.result.stdout).result.stage,'regression_required');
  assert.equal(ok.timing.hostClosed,true);assert.equal(ok.timing.operation,'repair');assert.deepEqual(ok.timing.answered,['fix_repair']);
  assert.ok(Number.isSafeInteger(ok.timing.sentAt)&&ok.timing.finalAt>=ok.timing.sentAt&&ok.timing.closedAt>=ok.timing.finalAt);
  assert.equal(ok.timing.row.result.stage,'regression_required');assert.equal(ok.timing.failureCode,null);
  // Host died after the answer: no final row, but the step is still reported, timed to the close.
  const exited=run('exit');
  assert.notEqual(exited.result.status,0);assert.equal(exited.timing.row,null);assert.equal(exited.timing.failureCode,'host_exited');
  assert.ok(exited.timing.closedAt>=exited.timing.sentAt);assert.equal(exited.timing.hostClosed,true);
  // A refused answer is not listed as answered.
  const rejected=run('reject');
  assert.equal(rejected.result.status,1,rejected.result.stderr);assert.deepEqual(rejected.timing.answered,[]);
  assert.equal(rejected.timing.failureCode,'host_response_rejected');
  // An unanswered request is a failure even if the host still sent a final result.
  const unanswered=run('unanswered');
  assert.equal(unanswered.result.status,1,unanswered.result.stderr);assert.equal(unanswered.timing.failureCode,'host_request_unanswered');
  // A host that then also fails to close keeps the first cause: the unanswered request.
  const stuck=run('stuck');
  assert.match(stuck.result.stderr,/host_close_timeout/);assert.equal(stuck.timing.failureCode,'host_request_unanswered');
});
