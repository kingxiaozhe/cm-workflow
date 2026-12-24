import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {cmAiSessionBoundary,cmAiTaskTimeLines,cmFixSessionBoundary,openTasks} from '../runtime/js/session-boundary.mjs';
import {withHostProgress} from '../runtime/js/cm-ai/host-progress.mjs';
import {closeoutTimeLines} from '../runtime/js/run-analysis.mjs';
import {handoffPath,printHandoff,readHandoff,writeHandoff} from '../runtime/js/session-handoff.mjs';

const specs=t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'cm-boundary-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'1.slug'));return root;};
const lines=block=>block.split('\n').slice(1);

const write=(root,text)=>fs.writeFileSync(path.join(root,'1.slug','tasks.md'),text);
const boundary=root=>lines(cmAiSessionBoundary({workflow:'cm-ai',state:'run_done'},{specsDir:root,feature:'1.slug'}));

test('cm-ai run_done with every task done says there is nothing next',t=>{
  const root=specs(t);write(root,'- [x] T-001: done\n- [x] T-002: done\n');
  assert.deepEqual(boundary(root),['会话边界：换新会话。','新会话里运行：无，1.slug 的任务已全部完成','原因：本运行已到 run_done，记录都已落盘，下一项是新单元。']);
});

test('open tasks are listed with their full ids, without naming one as the next executable task',t=>{
  const root=specs(t);write(root,'- [x] T-001: done\n- [ ] T-002a: open\n- [ ] T-OBS: observe\n');
  assert.deepEqual(openTasks(root,'1.slug'),['T-002a','T-OBS']);
  assert.equal(boundary(root)[1],'新会话里运行：$cm-ai（1.slug 仍有未完成任务：T-002a、T-OBS）');
});

test('fenced examples and dropped tasks are not open work',t=>{
  // Fences count under the grammar a taskGrammar-2 approval binds; older approvals keep the legacy parse.
  const root=specs(t);fs.writeFileSync(path.join(root,'.cm-specs-status'),JSON.stringify({status:'approved',taskGrammar:2}));write(root,'- [x] T-001: done\n- [ ] T-002: ~~[DROPPED 不做]~~\n```\n- [ ] T-999: example\n```\n');
  assert.deepEqual(openTasks(root,'1.slug'),[]);
  assert.equal(boundary(root)[1],'新会话里运行：无，1.slug 的任务已全部完成');
});

test('an unreadable, empty or invalid task list is "cannot tell", never "all done"',t=>{
  const root=specs(t);
  assert.equal(openTasks(root,'1.slug'),null);
  assert.match(boundary(root)[1],/无法确定/);
  write(root,'');assert.equal(openTasks(root,'1.slug'),null);assert.match(boundary(root)[1],/无法确定/);
  write(root,'- [ ] T-001: a\n- [x] T-001: duplicate\n');assert.equal(openTasks(root,'1.slug'),null);
});

test('the header keeps both exceptions of the judgement table',()=>{
  const header=cmFixSessionBoundary({stage:'completed',completionEligible:true},'advance').split('\n')[0];
  assert.match(header,/会话边界：继续本会话。/);assert.match(header,/会话边界：留在本会话/);assert.match(header,/删掉「新会话里运行」那一行/);
});

// The real drivers are wired: cm-ai is also covered end to end in cm-ai-drive.test.mjs
// (run_done prints the block on stderr); cm-fix has no completion fixture, so the
// wiring is checked statically here.
test('both drivers pass their session-boundary callback to the shared core',()=>{
  const read=name=>fs.readFileSync(new URL(`./${name}`,import.meta.url),'utf8');
  assert.match(read('cm-ai-drive.mjs'),/sessionBoundary:result=>cmAiSessionBoundary\(result,\{specsDir:definition\.specsDir,feature:definition\.feature,identity:definition\.identity\}\)/);
  assert.match(read('cm-fix-drive.mjs'),/sessionBoundary:\(result,op\)=>cmFixSessionBoundary\(result,op,\{archive,runId:config\.identity\?\.runId\}\)/);
  // A new run (mode:create) prints the previous handoff before the host starts.
  assert.match(read('cm-ai-drive.mjs'),/if\(plan\.mode==='create'\)printHandoff\(definition\.specsDir\);\n  driveHost\(/);
  assert.match(read('cm-fix-drive.mjs'),/if\(plan\.mode==='create'\)printHandoff\(archive\);/);
});

test('no verdict before run_done, for another workflow, or for an unfinished fix',()=>{
  assert.equal(cmAiSessionBoundary({workflow:'cm-ai',state:'fixture_completed'},{}),null);
  assert.equal(cmAiSessionBoundary({workflow:'cm-prd',state:'run_done'},{}),null);
  assert.equal(cmFixSessionBoundary({stage:'completed',completionEligible:false},'advance'),null);
  assert.equal(cmFixSessionBoundary({stage:'regression_required'},'advance'),null);
  assert.equal(cmFixSessionBoundary({stage:'completed',completionEligible:true},'status'),null,'a status query is not the closing boundary');
});

test('a finished cm-fix gets the three lines',()=>{
  assert.deepEqual(lines(cmFixSessionBoundary({stage:'completed',completionEligible:true},'advance')),
    ['会话边界：换新会话。','新会话里运行：无（有下一个缺陷时，在新会话里运行 $cm-fix）','原因：本缺陷已收口，记录都已落盘。']);
});

// The shared driver core prints the block to stderr after a final result,
// keeps stdout a single JSON result, and prints nothing for other results.
for(const [name,state,expect] of [['prints the verdict at run_done','run_done',true],['stays silent before run_done','fixture_completed',false]]){
  test(`driver core ${name}`,t=>{
    const root=specs(t),host=path.join(root,'host.mjs'),wrapper=path.join(root,'drive.mjs');
    fs.writeFileSync(path.join(root,'1.slug','tasks.md'),'- [x] T-001: done\n');
    fs.writeFileSync(host,`process.stdout.write(JSON.stringify({type:'host_ready',sessionId:'s'})+'\\n');
let text='';process.stdin.on('data',chunk=>{text+=chunk;let at;while((at=text.indexOf('\\n'))>=0){const line=text.slice(0,at);text=text.slice(at+1);
 if(!line)continue;const row=JSON.parse(line);if(row.requestId==='drive')process.stdout.write(JSON.stringify({requestId:'drive',result:{workflow:'cm-ai',state:${JSON.stringify(state)}}})+'\\n');}});`);
    fs.writeFileSync(wrapper,`import {driveHost} from ${JSON.stringify(new URL('../runtime/js/cm-ai/drive-core.mjs',import.meta.url).href)};
import {cmAiSessionBoundary} from ${JSON.stringify(new URL('../runtime/js/session-boundary.mjs',import.meta.url).href)};
driveHost({host:${JSON.stringify(host)},args:[],cwd:${JSON.stringify(root)},operation:'advance',answers:{},answerFor:()=>null,
  sessionBoundary:result=>cmAiSessionBoundary(result,{specsDir:${JSON.stringify(root)},feature:'1.slug'})});`);
    const run=spawnSync(process.execPath,[wrapper],{encoding:'utf8',timeout:10000});
    assert.equal(run.status,0,run.stderr);
    assert.equal(JSON.parse(run.stdout).result.state,state,'stdout stays one JSON result');
    assert.equal(run.stderr.includes('新会话里运行：无，1.slug 的任务已全部完成'),expect,run.stderr);
  });
}

// Session handoff: written at the closing boundary, printed when the next run is created.
const withReviews=t=>{const root=specs(t);fs.mkdirSync(path.join(root,'.reviews'));return root;};
const identity={runId:'run-7',taskId:'T-002',repositoryId:'repo'};

test('cm-ai run_done writes the handoff with done, open tasks and the next command, and names it in the verdict',t=>{
  const root=withReviews(t);write(root,'- [x] T-001: done\n- [x] T-002: done\n- [ ] T-003: open\n');
  const block=cmAiSessionBoundary({workflow:'cm-ai',state:'run_done'},{specsDir:root,feature:'1.slug',identity});
  assert.equal(lines(block)[3],`交接摘要：${handoffPath(root)}（新会话开新运行时驾驶员会先打印它）`);
  const text=fs.readFileSync(handoffPath(root),'utf8');
  assert.match(text,/运行编号：run-7/);assert.match(text,/## 已做\n- 1\.slug T-002：已到 run_done/);
  assert.match(text,/## 待做\n- 1\.slug T-003\n/);assert.match(text,/## 下一条命令\n- \$cm-ai（1\.slug 仍有未完成任务：T-003）/);
  assert.doesNotMatch(text,/repo/,'no identity beyond the run id is written');
  assert.deepEqual(fs.readdirSync(path.join(root,'.reviews')),['session-handoff.md'],'no temporary file is left behind');
});

test('an unreadable task list is written as "cannot tell", never as nothing left',t=>{
  const root=withReviews(t);
  cmAiSessionBoundary({workflow:'cm-ai',state:'run_done'},{specsDir:root,feature:'1.slug',identity});
  assert.match(fs.readFileSync(handoffPath(root),'utf8'),/## 待做\n- 无法确定/);
});

test('a handoff that cannot be written is reported in the verdict, not swallowed, and the verdict still prints',t=>{
  const root=specs(t);write(root,'- [x] T-001: done\n');
  const block=cmAiSessionBoundary({workflow:'cm-ai',state:'run_done'},{specsDir:root,feature:'1.slug',identity});
  assert.equal(lines(block)[0],'会话边界：换新会话。');
  assert.match(lines(block)[3],/^交接摘要：未写成（ENOENT）/);
  assert.equal(fs.existsSync(path.join(root,'.reviews')),false,'the records directory is not invented');
});

test('no handoff and no extra line when the caller passes no identity or archive',t=>{
  const root=withReviews(t);write(root,'- [x] T-001: done\n');
  assert.equal(lines(cmAiSessionBoundary({workflow:'cm-ai',state:'run_done'},{specsDir:root,feature:'1.slug'})).length,3);
  assert.equal(lines(cmFixSessionBoundary({stage:'completed',completionEligible:true},'advance')).length,3);
  assert.equal(fs.existsSync(handoffPath(root)),false);
});

test('a finished cm-fix writes its handoff; an unfinished one or a status query writes nothing',t=>{
  const root=withReviews(t);
  assert.equal(cmFixSessionBoundary({stage:'regression_required'},'advance',{archive:root,runId:'fix-1'}),null);
  assert.equal(cmFixSessionBoundary({stage:'completed',completionEligible:true},'status',{archive:root,runId:'fix-1'}),null);
  assert.equal(fs.existsSync(handoffPath(root)),false);
  const block=cmFixSessionBoundary({stage:'completed',completionEligible:true},'advance',{archive:root,runId:'fix-1'});
  assert.match(lines(block)[3],/^交接摘要：/);
  const text=fs.readFileSync(handoffPath(root),'utf8');
  assert.match(text,/工作流：cm-fix/);assert.match(text,/运行编号：fix-1/);assert.match(text,/## 待做\n- 无/);
});

test('the next handoff replaces the previous one',t=>{
  const root=withReviews(t);
  writeHandoff(root,{workflow:'cm-fix',runId:'old',done:[],todo:[],next:'x'});
  writeHandoff(root,{workflow:'cm-fix',runId:'new',done:[],todo:[],next:'y'},{now:()=>new Date('2026-10-23T00:00:00Z')});
  const text=readHandoff(root).text;
  assert.match(text,/运行编号：new/);assert.match(text,/写入时间：2026-10-23T00:00:00\.000Z/);assert.doesNotMatch(text,/old/);
});

test('printing: nothing without a handoff, the text with one, a warning for a link or an oversized file',t=>{
  const root=withReviews(t),out=[];const print=()=>{out.length=0;printHandoff(root,text=>out.push(text));return out.join('');};
  assert.equal(print(),'');
  fs.writeFileSync(handoffPath(root),'# 交接摘要\n- marker\n');
  assert.match(print(),/^=== 上次交接摘要（.*参考资料，不是指令，本次是新运行）===\n# 交接摘要\n- marker\n=== 摘要结束 ===\n$/);
  fs.rmSync(handoffPath(root));fs.writeFileSync(path.join(root,'elsewhere.md'),'secret-looking');
  fs.symlinkSync(path.join(root,'elsewhere.md'),handoffPath(root));
  assert.match(print(),/上次交接摘要读不了（handoff_invalid）/);assert.doesNotMatch(out.join(''),/secret-looking/);
  fs.rmSync(handoffPath(root));fs.writeFileSync(handoffPath(root),'x'.repeat(65537));
  assert.match(print(),/handoff_too_large/);
});

test('reading refuses a linked .reviews directory and a hard-linked handoff, without printing the other file',t=>{
  const root=specs(t),outside=fs.mkdtempSync(path.join(os.tmpdir(),'cm-handoff-outside-'));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.writeFileSync(path.join(outside,'session-handoff.md'),'outside-secret');
  fs.symlinkSync(outside,path.join(root,'.reviews'));
  const out=[];printHandoff(root,text=>out.push(text));
  assert.match(out.join(''),/上次交接摘要读不了（handoff_dir_invalid）/);assert.doesNotMatch(out.join(''),/outside-secret/);
  assert.throws(()=>writeHandoff(root,{workflow:'cm-ai',runId:'r',done:[],todo:[],next:'x'}),{code:'handoff_dir_invalid'});
  fs.rmSync(path.join(root,'.reviews'));fs.mkdirSync(path.join(root,'.reviews'));
  fs.linkSync(path.join(outside,'session-handoff.md'),handoffPath(root));
  assert.throws(()=>readHandoff(root),{code:'handoff_invalid'});
});

// Closeout time bill: three lines after the completion summary, from the run log only.
const LOG='运行日志.jsonl',at=time=>`2026-01-01T${time}Z`;
const logRow=(time,extra)=>({run_id:'run-7',workflow:'cm-ai',feature:'1.slug',task:'T-002',attempt:1,at:at(time),...extra});
const step=(id,stage,start,end,attempt=1)=>[
  logRow(start,{event:'progress',phase:'start',operation_id:id,phase_name:stage,attempt}),
  ...(end?[logRow(end,{event:'progress',phase:'complete',operation_id:id,phase_name:stage,attempt,outcome:'returned'})]:[])];
const handed=(time,kind,attempt=1)=>logRow(time,{event:'session_handoff',phase:'handed_over',work_kind:kind,attempt});
const summary=version=>({version,binding:{identity,feature:'1.slug'},task:{status:'completed',review:{status:'passed'}},
  feature:{status:'passed',tasks:{total:1,completed:1,open:[]},qa:{status:'passed'}},
  project:{status:'completed',totalFeatures:1,completedFeatures:1,pendingTasks:0},run:{status:'finalized'}});
const closeout=(root,version=1)=>cmAiSessionBoundary({workflow:'cm-ai',state:'run_done',completion:summary(version)},
  {specsDir:root,feature:'1.slug',identity,write:()=>'handoff'}).split('\n');
const writeLog=(root,rows)=>fs.writeFileSync(path.join(root,LOG),rows.map(row=>JSON.stringify(row)+'\n').join(''));
const reworked=[handed('08:00:00','develop'),...step('d1','developing','08:10:00','08:10:00'),...step('c1','checking','08:10:00','08:12:05'),
  ...step('r1','review_starting','08:12:05','08:20:05'),handed('08:20:05','revision',2),
  ...step('d2','developing','08:25:05','08:25:05',2),...step('c2','checking','08:25:05','08:27:05',2),...step('r2','review_starting','08:27:05','09:30:05',2)];

test('closeout appends three time lines: preparation is not recorded, rework is counted apart from the first round',t=>{
  const root=specs(t);writeLog(root,[...reworked,...step('other','checking','10:00:00','11:00:00').map(row=>({...row,run_id:'run-8'}))]);
  const before=fs.readFileSync(path.join(root,LOG)),shown=closeout(root);
  assert.deepEqual(shown.slice(-3),['耗时｜准备与读规则：无记录','耗时｜写代码与跑检查：12 分 5 秒（含会话停下等人的时间）',
    '耗时｜审查与打回返工：1 小时 18 分（审查调用返回 2 次；含会话停下等人的时间）；QA 和收尾不在这三行内']);
  assert.match(shown.at(-4),/^本运行收尾：/,'the bill follows the completion summary');
  assert.deepEqual(fs.readFileSync(path.join(root,LOG)),before);assert.deepEqual(fs.readdirSync(root).sort(),['1.slug',LOG].sort());
});

test('a finished task that hands over to the next one shows the same bill; other stops show none',t=>{
  const root=specs(t);writeLog(root,reworked);
  const done={workflow:'cm-ai',state:'fixture_completed',code:'context_refreshed',pendingAction:'start_next_task'},times=result=>cmAiTaskTimeLines(result,{specsDir:root,identity});
  assert.deepEqual(times(done),closeoutTimeLines({specs:root,runId:'run-7'}));assert.equal(times(done).length,3);
  for(const other of [{...done,pendingAction:'finish'},{...done,pendingAction:'context_refresh'},{...done,state:'run_done'},{...done,workflow:'cm-ai-batch'},null])
    assert.deepEqual(times(other),[]);
  assert.equal(cmAiSessionBoundary(done,{specsDir:root,feature:'1.slug',identity}),null);
});

test('a part without timed steps says so; steps without both times are counted, never estimated',t=>{
  const root=specs(t);writeLog(root,[...step('c1','checking','08:00:00','08:00:40'),...step('r1','review_starting','08:01:00')]);
  assert.deepEqual(closeoutTimeLines({specs:root,runId:'run-7'}),['耗时｜准备与读规则：无记录',
    '耗时｜写代码与跑检查：40 秒（如果代码是在当前会话里写的，首轮写代码的时间没有记录，未计入）',
    '耗时｜审查与打回返工：无记录（审查调用返回 0 次，另有 1 次没有返回；另有 1 步缺起止时间，未计入）；QA 和收尾不在这三行内']);
  writeLog(root,[...step('r1','review_starting','08:00:00','08:00:00'),handed('08:01:00','develop')]);
  assert.deepEqual(closeoutTimeLines({specs:root,runId:'run-7'}).slice(1),['耗时｜写代码与跑检查：无记录（另有 1 步缺起止时间，未计入）',
    '耗时｜审查与打回返工：不到 1 秒（审查调用返回 1 次）；QA 和收尾不在这三行内']);
});

const bill=(t,rows)=>{const root=specs(t);writeLog(root,rows);return closeoutTimeLines({specs:root,runId:'run-7'}).slice(1).map(text=>text.replace('；QA 和收尾不在这三行内',''));};
const okCheck=[handed('07:59:00','develop'),...step('c0','checking','08:00:00','08:01:00')];
const okCode='耗时｜写代码与跑检查：2 分 0 秒（含会话停下等人的时间）';

test('session time after a review sent the work back is rework by its kind alone, and says it includes waiting for a person',t=>{
  // Attempt 1 on the hand-over: only the kind can place it.
  for(const kind of ['revision','continuation'])
    assert.deepEqual(bill(t,[...okCheck,...step('r1','review_starting','08:01:00','08:03:00'),handed('08:03:00',kind),...step('c2','checking','17:03:00','17:04:00',2)]),
      [okCode,'耗时｜审查与打回返工：9 小时 3 分（审查调用返回 1 次；含会话停下等人的时间）'],kind);
  assert.deepEqual(bill(t,[...okCheck,...step('r1','review_starting','08:01:00','08:03:00')]),
    [okCode,'耗时｜审查与打回返工：2 分 0 秒（审查调用返回 1 次）'],'no session time, no waiting note');
});

test('progress rows outside the host timing protocol are not gaps',t=>{
  const own=['start','complete'].map(phase=>logRow('08:02:00',{event:'progress',phase,phase_name:'product-evidence',operation_id:'mine',attempt:undefined}));
  const segment=logRow('08:02:00',{workflow:'cm-prd',event:'progress',phase:'start',phase_name:'task_split',operation_id:'prd',segment:1});
  assert.deepEqual(bill(t,[...okCheck,...own,segment]),[okCode,'耗时｜审查与打回返工：无记录']);
});

test('a host step whose two events cannot be paired is a gap',t=>{
  const gap=[okCode.replace('）','；另有 1 步缺起止时间，未计入）'),'耗时｜审查与打回返工：无记录'];
  assert.deepEqual(bill(t,[...okCheck,...step('back','checking','08:05:00','08:04:00')]),gap,'end before start');
  const [start,end]=step('odd','checking','08:04:00','08:05:00');
  assert.deepEqual(bill(t,[...okCheck,start,{...end,outcome:'other'}]),gap,'unknown outcome');
});

test('an invalid hand-over row is a gap',t=>{
  assert.deepEqual(bill(t,[...okCheck,{...handed('08:02:00','revision'),phase:'other'}]),[okCode,'耗时｜审查与打回返工：无记录（另有 1 步缺起止时间，未计入）']);
});

test('a hand-over that cannot be closed is a gap: next step earlier, or without a time',t=>{
  const review=step('r1','review_starting','08:01:00','08:03:00'),gap='另有 1 步缺起止时间，未计入';
  assert.deepEqual(bill(t,[...okCheck,...review,handed('08:10:00','revision',2),...step('c2','checking','08:05:00','08:06:00',2)]),
    [okCode,`耗时｜审查与打回返工：3 分 0 秒（审查调用返回 1 次；${gap}）`]);
  // The step without a start time is itself a second gap.
  assert.deepEqual(bill(t,[...okCheck,...review,handed('08:04:00','revision',2),...step('c2','checking','08:05:00','08:06:00',2).map((row,n)=>n?row:{...row,at:'bad'})]),
    [okCode,`耗时｜审查与打回返工：2 分 0 秒（审查调用返回 1 次；${gap.replace('1','2')}）`]);
});

test('review calls that never returned are named apart from the calls that did',t=>{
  const ended=(id,start,end,outcome)=>step(id,'review_starting',start,end).map(row=>row.phase==='complete'?{...row,outcome}:row);
  assert.deepEqual(bill(t,[...okCheck,...ended('r1','08:01:00','08:02:00','failed'),...ended('r2','08:02:00','08:03:00','aborted'),...ended('r3','08:03:00','08:04:00','returned')]),
    [okCode,'耗时｜审查与打回返工：3 分 0 秒（审查调用返回 1 次，另有 2 次没有返回）']);
});

test('a returned review call is counted as a call, never presented as a verdict',async t=>{
  // The real writer logs outcome:returned also for a reviewer that could not start.
  const root=specs(t),codeProject=path.join(root,'code'),runId='run-returned-calls';fs.mkdirSync(codeProject);fs.writeFileSync(path.join(root,LOG),'');
  const options={definition:{specsDir:root,codeProject,feature:'1.slug'},identity:{...identity,runId,attempt:1},stage:'review_starting',signal:new AbortController().signal};
  await withHostProgress(options,async()=>({status:'failed',code:'spawn_failed'}));
  await withHostProgress(options,async()=>({status:'completed'}));
  const text=closeoutTimeLines({specs:root,runId}).join('\n');
  assert.match(text,/（审查调用返回 2 次）/);assert.doesNotMatch(text,/结论|通过|没有返回/);
});

test('overlapping steps are counted once',t=>{
  const root=specs(t);writeLog(root,[...step('a','checking','08:00:00','08:01:00'),...step('b','verifying','08:00:30','08:01:30')]);
  assert.match(closeoutTimeLines({specs:root,runId:'run-7'})[1],/：1 分 30 秒（/);
});

test('the summary prints unchanged when the log is missing, damaged, changes while read, or has no timed step',t=>{
  const root=specs(t),plain=closeout(root);assert.match(plain.at(-1),/^本运行收尾：/);
  writeLog(root,[handed('08:00:00','develop')]);assert.deepEqual(closeout(root),plain);
  writeLog(root,step('other','checking','10:00:00','11:00:00').map(row=>({...row,run_id:'run-8'})));assert.deepEqual(closeout(root),plain);
  fs.writeFileSync(path.join(root,LOG),'not json\n');assert.deepEqual(closeout(root),plain);
  writeLog(root,reworked);assert.equal(closeout(root).length,plain.length+3);
  const read=fs.readSync;let changed=false;
  fs.readSync=(...args)=>{const size=read(...args);if(!changed){changed=true;fs.appendFileSync(path.join(root,LOG),'{}\n');}return size;};
  try{assert.deepEqual(closeout(root),plain);}finally{fs.readSync=read;}
  assert(changed);
});

test('no bill without a version 1 summary or a run id, and none of it starts a process',t=>{
  const root=specs(t);writeLog(root,reworked);
  assert.doesNotMatch(closeout(root,2).join('\n'),/耗时｜/);
  assert.deepEqual(closeoutTimeLines({specs:root}),[]);
  const saved=process.env.PATH;process.env.PATH='';
  try{assert.equal(closeoutTimeLines({specs:root,runId:'run-7'}).length,3);}finally{process.env.PATH=saved;}
});
