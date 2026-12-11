// Conversation-mode coding time: the single-task driver records when it hands
// code work back to the session, and run analysis pairs that with the run's next
// host operation. Before this, "developing" logged 0 seconds because the session
// writes the code before the driver call (dogfood 2026-12-10, wue 14.ideas-pond:
// about 15 of 50 hours could not be attributed to any stage).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {cmAiNextStep,cmAiSessionWork} from '../runtime/js/cm-ai/drive-next-step.mjs';
import {recordCmAiSessionHandoff} from './cm-ai-drive.mjs';
import {analyzeRunRows,runAnalysisLines} from '../runtime/js/run-analysis.mjs';

const identity={repositoryId:'fixture',runId:'handoff-run',taskId:'T-001',attempt:1};
const row=(state,code,pendingAction='none',extra={})=>({result:{workflow:'cm-ai',identity,state,code,pendingAction,outcome:'reported',...extra}});
const v2={v2Conversation:true,exitCode:0,operation:'advance'};

test('only verdicts that hand code work to the session carry a kind, and the line is unchanged',()=>{
  for(const [input,options,kind] of [
    [row('ready',null),{...v2,operation:'status',mode:'create'},'develop'],
    [row('changes_requested','revision_answer_required','none',{outcome:'awaiting'}),v2,'revision'],
    [row('changes_requested',null,'none',{reviewContinuationActive:true,reviewContinuationAuto:{granted:true}}),v2,'continuation'],
    [row('blocked','develop_checks_not_passed','resume'),v2,'repair'],
    // Keep-going QA steps, stops for the person and legacy runs are not session coding.
    [row('fixture_completed','qa_triggered','none',{qaExecutor:'attached'}),v2,null],
    [row('blocked','review_limit'),v2,null],
    [row('ready',null),{...v2,operation:'status',mode:'create',v2Conversation:false},null],
    [row('ready',null),{...v2,operation:'status',mode:'create',exitCode:1},null],
  ]){
    assert.equal(cmAiSessionWork(input,options),kind,JSON.stringify(input.result.state));
    const line=cmAiNextStep(input,options);
    assert.equal(typeof line,'string');assert.match(line,/^\[drive\] 下一步：/);
    if(kind)assert.match(line,/继续/);
  }
});

function specsFixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-handoff-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'specs'));fs.mkdirSync(path.join(root,'code'));
  const saved=process.env.CM_WORKFLOW_HOME;process.env.CM_WORKFLOW_HOME=path.join(root,'home');
  t.after(()=>{if(saved===undefined)delete process.env.CM_WORKFLOW_HOME;else process.env.CM_WORKFLOW_HOME=saved;});
  const definition={codeProject:path.join(root,'code'),specsDir:path.join(root,'specs'),feature:'1.work',identity};
  const log=()=>{const file=path.join(root,'specs','运行日志.jsonl');
    return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];};
  return {definition,log};
}

test('the driver records a hand-over only for its own run and only for code work',t=>{
  const {definition,log}=specsFixture(t);
  const options={...v2,operation:'status',mode:'create'};
  assert.equal(recordCmAiSessionHandoff(row('ready',null),options,definition,'claude'),'develop');
  const [written]=log();
  assert.deepEqual({event:written.event,phase:written.phase,run:written.run_id,task:written.task,attempt:written.attempt,
    kind:written.work_kind,feature:written.feature,runtime:written.runtime},
  {event:'session_handoff',phase:'handed_over',run:'handoff-run',task:'T-001',attempt:1,kind:'develop',feature:'1.work',runtime:'claude'});
  // Another run's result, a stop for the person, and a QA step write nothing.
  const other={result:{...row('ready',null).result,identity:{...identity,runId:'someone-else'}}};
  assert.equal(recordCmAiSessionHandoff(other,options,definition,'claude'),null);
  assert.equal(recordCmAiSessionHandoff(row('blocked','review_limit'),v2,definition,'claude'),null);
  assert.equal(recordCmAiSessionHandoff(null,v2,definition,'claude'),null);
  assert.equal(log().length,1);
});

const at=minutes=>new Date(Date.UTC(2026,11,10,8,0)+minutes*60000).toISOString().replace('.000Z','+00:00');
const base={workflow:'cm-ai',feature:'1.work',attempt:1};
const handoff=(run,task,minutes,kind)=>({...base,run_id:run,task,at:at(minutes),event:'session_handoff',phase:'handed_over',work_kind:kind});
const start=(run,task,minutes,stage='developing')=>({...base,run_id:run,task,at:at(minutes),event:'progress',phase:'start',phase_name:stage,operation_id:`${run}-${minutes}`});

test('analysis times each hand-over until the run\'s next host operation',()=>{
  const report=analyzeRunRows([
    handoff('r1','T-001',0,'develop'),handoff('r1','T-001',5,'develop'), // a second status print: the first counts
    start('r1','T-001',40),
    handoff('r1','T-001',60,'revision'),start('r1','T-001',75,'checking'),
    handoff('r2','T-002',10,'repair'),                                     // never came back
    {...handoff('r3','T-003',0,'develop'),work_kind:'guess'},              // unknown kind
    start('r4','T-004',3),                                                  // an operation with no hand-over
  ]);
  const w=report.sessionWork;
  assert.equal(w.status,'partial');assert.equal(w.paired,2);assert.equal(w.unpaired,1);assert.equal(w.invalid,1);
  assert.equal(w.mergedHandoffs,1);assert.equal(w.totalMs,55*60000);assert.equal(w.longestMs,40*60000);
  assert.deepEqual(w.kinds.develop,{count:1,totalMs:40*60000});assert.deepEqual(w.kinds.revision,{count:1,totalMs:15*60000});
  const lines=runAnalysisLines(report).join('\n');
  assert.match(lines,/会话写代码（[^）]*含会话等人的时间）：partial；已配对 2 次，合计 55\.0 分钟，最长 40\.0 分钟；未配对 1 次，无效 1 条/);
  assert.match(lines,/首轮开发：1 次，合计 40\.0 分钟/);assert.match(lines,/审查退回后修改：1 次，合计 15\.0 分钟/);
  // Logs without any hand-over say so instead of showing zero.
  assert.equal(analyzeRunRows([start('r4','T-004',3)]).sessionWork.status,'unavailable');
  assert.match(runAnalysisLines(analyzeRunRows([start('r4','T-004',3)])).join('\n'),/会话写代码：未记录/);
});

// Batches: member stops that need new code, and the batch plan's shared first round.
import {cmAiBatchMemberSessionWork} from '../runtime/js/cm-ai/drive-next-step.mjs';
import {batchMemberRunId,recordBatchMemberHandoff} from './cm-ai-batch-drive.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {batchTaskRunId} from './cm-ai-batch-run.mjs';

test('batch member stops: only a held revision or a session repair in a conversation batch counts',()=>{
  const conversation={exitCode:0,v2Conversation:true};
  assert.equal(cmAiBatchMemberSessionWork(row('changes_requested','revision_answer_required','resume'),conversation),'revision');
  assert.equal(cmAiBatchMemberSessionWork(row('blocked','develop_checks_not_passed','resume'),conversation),'repair');
  for(const [input,options] of [
    [row('changes_requested','revision_answer_required','resume'),{...conversation,v2Conversation:false}],
    [row('changes_requested','revision_answer_required','resume'),{...conversation,exitCode:2}],
    [row('changes_requested','revision_answer_required','resume',{outcome:'rejected'}),conversation],
    [row('blocked','review_limit','resume'),conversation],
    [row('blocked','develop_checks_not_passed','none'),conversation],
    [{result:{state:'run_done',batchComplete:true}},conversation],
    [null,conversation],
  ])assert.equal(cmAiBatchMemberSessionWork(input,options),null,JSON.stringify(input));
});

test('the batch run id helper is the one the batch host has always derived',()=>{
  assert.equal(batchMemberRunId('b-1','1.work/T-001'),`task-${digest({batchId:'b-1',task:'1.work/T-001'}).slice(0,48)}`);
  assert.equal(batchMemberRunId('b-1','1.work/T-001'),batchTaskRunId('b-1','1.work/T-001'),'the batch host tells new from resumed members by this id');
  assert.equal(batchMemberRunId('b-1','1.work/T-001',2),`task-${digest({batchId:'b-1',task:'1.work/T-001',generation:2}).slice(0,48)}`);
});

test('the batch driver records only its own member runs',t=>{
  const {definition,log}=specsFixture(t);
  const member={...definition,identity:{...identity,runId:batchMemberRunId('b-1','1.work/T-001')}};
  const loaded={runs:new Map([[member.identity.runId,{key:'1.work/T-001',generation:1}]]),definitions:new Map([['1.work/T-001',member]]),runtime:'claude'};
  const stop=(runId,taskId='T-001')=>({result:{...row('changes_requested','revision_answer_required','resume').result,identity:{...identity,runId,taskId,attempt:2}}});
  const conversation={exitCode:0,v2Conversation:true};
  assert.equal(recordBatchMemberHandoff(stop(member.identity.runId),conversation,loaded),'revision');
  assert.equal(recordBatchMemberHandoff(stop('task-not-in-this-batch'),conversation,loaded),null);
  assert.equal(recordBatchMemberHandoff(stop(member.identity.runId,'T-999'),conversation,loaded),null);
  const rows=log();
  assert.deepEqual(rows.map(r=>[r.run_id,r.task,r.attempt,r.work_kind,r.runtime]),[[member.identity.runId,'T-001',2,'revision','claude']]);
});

test('a batch first round is shared by its members and ends at the first member operation',()=>{
  const batchRow=(minutes,extra={})=>({workflow:'cm-ai',run_id:'b-1',at:at(minutes),event:'session_handoff',phase:'handed_over',
    scope:'batch',work_kind:'develop',feature:'1.work',member_runs:['m1','m2'],...extra});
  const report=analyzeRunRows([
    batchRow(0),batchRow(3),                                  // a re-plan of the same batch: the first counts
    start('other','T-009',10),                                // another run does not close it
    start('m2','T-002',30),start('m1','T-001',50),            // the first member operation closes it once
    batchRow(0,{run_id:'b-2',member_runs:[]}),                // malformed
  ]).sessionWork;
  assert.equal(report.paired,1);assert.equal(report.mergedHandoffs,1);assert.equal(report.invalid,1);assert.equal(report.unpaired,0);
  assert.deepEqual(report.kinds.develop,{count:1,totalMs:30*60000});
});
