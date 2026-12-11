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
