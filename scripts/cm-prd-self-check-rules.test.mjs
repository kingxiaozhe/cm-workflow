// Which self-check rule a draft is judged under. A reply registered by an
// operation that began before rules were recorded is replayed under rule 1.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createCmPrdAnalysis} from '../runtime/js/cm-prd/analysis.mjs';
import {openPrdSession,prdSessionVersions} from '../runtime/js/cm-prd/session.mjs';
import {PRD_SELF_CHECK_RULES,PRD_SELF_CHECK_RULE_VERSIONS,checkPrdDraftMechanics,matchesPrdDraftMechanics,sessionTaskDigest} from '../runtime/js/cm-prd/self-check.mjs';
import {createHash} from 'node:crypto';
import {recordPrdTaskScopes,prdTaskScopeOptions,approvedScopeExemptions} from '../runtime/js/cm-prd/task-scope-record.mjs';
import {TASK_GRAMMAR} from '../runtime/js/spec-task-line.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-rules-home-'));
process.env.CM_WORKFLOW_HOME=path.join(isolatedHome,'user');
after(()=>fs.rmSync(isolatedHome,{recursive:true,force:true}));
function specs(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-rules-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'docs'));fs.writeFileSync(path.join(dir,'docs/input.md'),'Synthetic requirement');
  return {dir,entry:{skillDir:path.join(root,'skills/cm-prd'),project:dir,specs:dir}};
}
// A legal T-001 plus a line rule 1 skips and rule 2 rejects.
const reply={status:'draft',summary:'Synthetic',features:[{name:'guide',testCasesReason:'no_observable_behavior',documents:[
  {path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Explain setup.'},
  {path:'design.md',content:'## 方案摘要\nDocumentation'},
  {path:'tasks.md',content:'- [ ] T-001: Explain setup\n- [ ] T-002/a: Hidden task'}]}]};
async function planned(t,options={}){
  const {entry}=specs(t);
  const analysis=createCmPrdAnalysis({input:entry,runtime:'codex',record:()=>{},
    analyze:async()=>({status:'analyzed',summary:'Synthetic',sourcePaths:['docs/input.md'],openQuestions:[]}),
    generate:async()=>structuredClone(reply),...options});
  await analysis.advance('Analyze');return analysis.plan('Draft');
}
test('a fresh draft round is judged under rule 2 by default',async t=>{
  const status=await planned(t);
  assert.equal(status.stage,'draft_self_check_failed');
  assert.ok(status.draft.mechanicalSelfCheck.findings.some(item=>item.code==='tasks_invalid'));
});
test('a draft replayed for an operation begun under rule 1 is judged as then',async t=>{
  const status=await planned(t,{selfCheckRules:()=>1});
  assert.equal(status.stage,'draft_ready');
});
test('an operation records its rule; one recorded before rules existed reports rule 1',t=>{
  const {dir,entry}=specs(t);const sessionId='prd-rules-fixture',identity={entry,runtime:'codex'};
  const open=()=>openPrdSession({specs:dir,sessionId,identity});
  let session=open();
  try{assert.equal(session.selfCheckRules(),1);
    session.begin({requestId:'r1',operation:'plan'},null,{selfCheckRules:PRD_SELF_CHECK_RULES});
    assert.equal(session.selfCheckRules(),PRD_SELF_CHECK_RULES);}finally{session.close();}
  session=open();try{assert.equal(session.selfCheckRules(),PRD_SELF_CHECK_RULES);
    assert.equal(session.replay().selfCheckRules,PRD_SELF_CHECK_RULES);}finally{session.close();}
  // The state an older host left: the same operation without the field.
  const file=path.join(dir,'.reviews/prd-sessions',sessionId,'state.json');
  const state=JSON.parse(fs.readFileSync(file,'utf8'));delete state.active.selfCheckRules;
  fs.writeFileSync(file,JSON.stringify(state));
  session=open();try{assert.equal(session.selfCheckRules(),1);assert.equal(session.replay().request.requestId,'r1');}
  finally{session.close();}
});
test('the host binds both draft entries to the operation rule',()=>{
  const host=fs.readFileSync(path.join(root,'scripts/cm-prd-host.mjs'),'utf8');
  assert.match(host,/session\.begin\(request,checkpoint\(\),\{selfCheckRules:session\.versions\(\)\.selfCheckRules\}\)/);
  assert.doesNotMatch(host,/PRD_SELF_CHECK_RULES/,'a new operation never re-reads the current rule');
  assert.match(host,/publishPrdAwaitingReview\(\{[^}]*taskGrammar:session\.versions\(\)\.taskGrammar\}\)/);
  const drive=fs.readFileSync(path.join(root,'scripts/cm-prd-drive.mjs'),'utf8');
  assert.match(drive,/ctx\.state\.active\?\.selfCheckRules\?\?1:prdSessionVersions\(ctx\.state,ctx\.specs\)\.selfCheckRules/);
  assert.equal([...host.matchAll(/selfCheckRules:\(\)=>session\.selfCheckRules\(\)/g)].length,2);
  const change=fs.readFileSync(path.join(root,'runtime/js/cm-prd/change.mjs'),'utf8');
  assert.match(change,/inspectPrdChangeProposal\(state\.before,response,state\.selected,config,\{rules:selfCheckRules\(\),parts:state\.parts\}\)/);
});

// Design 3.7: a session binds the task grammar and self-check rule when it is created;
// they govern only operations it starts later.
const stateFile=(dir,sessionId)=>path.join(dir,'.reviews/prd-sessions',sessionId,'state.json');
const created=open=>{const session=open();try{session.segment('context_load');}finally{session.close();}};
const edit=(file,change)=>{const state=JSON.parse(fs.readFileSync(file,'utf8'));change(state);fs.writeFileSync(file,JSON.stringify(state),{mode:0o600});};
test('a new session records the current task grammar and self-check rule',t=>{
  const {dir,entry}=specs(t),sessionId='prd-bound-fixture',session=openPrdSession({specs:dir,sessionId,identity:{entry,runtime:'codex'}});
  // Written with the first saved state (nothing is persisted before that).
  try{assert.deepEqual(session.versions(),{taskGrammar:TASK_GRAMMAR,selfCheckRules:PRD_SELF_CHECK_RULES});session.segment('context_load');}
  finally{session.close();}
  const state=JSON.parse(fs.readFileSync(stateFile(dir,sessionId),'utf8'));
  assert.equal(state.taskGrammar,TASK_GRAMMAR);assert.equal(state.selfCheckRules,PRD_SELF_CHECK_RULES);
  assert.deepEqual(prdSessionVersions(null),{taskGrammar:TASK_GRAMMAR,selfCheckRules:PRD_SELF_CHECK_RULES});
});
test('a session created before the fields existed keeps the literal grammar 2 and rule 3, unrewritten',t=>{
  const {dir,entry}=specs(t),sessionId='prd-legacy-fixture',open=()=>openPrdSession({specs:dir,sessionId,identity:{entry,runtime:'codex'}});
  created(open);edit(stateFile(dir,sessionId),state=>{delete state.taskGrammar;delete state.selfCheckRules;});
  const session=open();
  try{assert.deepEqual(session.versions(),{taskGrammar:2,selfCheckRules:3});
    session.begin({requestId:'r1',operation:'plan'},null,{selfCheckRules:session.versions().selfCheckRules});
    assert.equal(session.selfCheckRules(),3);}finally{session.close();}
  const state=JSON.parse(fs.readFileSync(stateFile(dir,sessionId),'utf8'));
  assert.equal(Object.hasOwn(state,'taskGrammar')||Object.hasOwn(state,'selfCheckRules'),false,'an old session is not upgraded');
  assert.deepEqual(prdSessionVersions(state),{taskGrammar:2,selfCheckRules:3});
});
test('an active operation keeps its own rule over the session binding; one without a rule replays rule 1',t=>{
  const {dir,entry}=specs(t),sessionId='prd-active-fixture',open=()=>openPrdSession({specs:dir,sessionId,identity:{entry,runtime:'codex'}});
  let session=open();
  try{session.begin({requestId:'r1',operation:'plan'},null,{selfCheckRules:2});}finally{session.close();}
  session=open();try{assert.equal(session.selfCheckRules(),2);assert.equal(session.versions().selfCheckRules,PRD_SELF_CHECK_RULES);}
  finally{session.close();}
  edit(stateFile(dir,sessionId),state=>{delete state.active.selfCheckRules;});
  session=open();try{assert.equal(session.selfCheckRules(),1);}finally{session.close();}
});
test('a session binding outside the known versions is refused',t=>{
  const {dir,entry}=specs(t),sessionId='prd-invalid-fixture',open=()=>openPrdSession({specs:dir,sessionId,identity:{entry,runtime:'codex'}});
  created(open);
  for(const change of [state=>{delete state.taskGrammar;},state=>{state.taskGrammar=1;},state=>{state.taskGrammar=TASK_GRAMMAR+1;},
    state=>{state.selfCheckRules=8;},state=>{state.selfCheckRules='3';},state=>{state.selfCheckRules=6;}]){
    const file=stateFile(dir,sessionId),bytes=fs.readFileSync(file);edit(file,change);
    assert.throws(open,/prd_session_versions_invalid/);fs.writeFileSync(file,bytes,{mode:0o600});
  }
  open().close();
});
test('the historical rule set lists rule 3 explicitly, so raising the current rule keeps it',()=>{
  for(const rules of [3,2,1,PRD_SELF_CHECK_RULES])assert.ok(PRD_SELF_CHECK_RULE_VERSIONS.includes(rules));
  assert.equal(new Set(PRD_SELF_CHECK_RULE_VERSIONS).size,PRD_SELF_CHECK_RULE_VERSIONS.length);
  const source=fs.readFileSync(path.join(root,'runtime/js/cm-prd/self-check.mjs'),'utf8');
  assert.match(source,/new Set\(\[PRD_SELF_CHECK_RULES,PRD_SELF_CHECK_LEGACY_GRAMMAR_RULES,5,4,3,2,1\]\)/);
  assert.doesNotMatch(source,/\[PRD_SELF_CHECK_RULES,2,1\]|\[1,2,PRD_SELF_CHECK_RULES\]/);
});

test('a new session binds grammar 3 only where the specs directory has none or grammar 3; earlier grammars keep 2 with rule 6',t=>{
  const write=(dir,status)=>fs.writeFileSync(path.join(dir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[],specFiles:[],approval:{response:'开始',at:'2026-10-27T00:00:00.000Z'},...status})+'\n');
  const fresh=specs(t).dir;
  assert.deepEqual(prdSessionVersions(null,fresh),{taskGrammar:TASK_GRAMMAR,selfCheckRules:PRD_SELF_CHECK_RULES});
  const g3=specs(t).dir;write(g3,{taskGrammar:3});
  assert.deepEqual(prdSessionVersions(null,g3),{taskGrammar:3,selfCheckRules:PRD_SELF_CHECK_RULES});
  const g2=specs(t).dir;write(g2,{taskGrammar:2});
  assert.deepEqual(prdSessionVersions(null,g2),{taskGrammar:2,selfCheckRules:6});
  const g1=specs(t).dir;write(g1,{});
  assert.deepEqual(prdSessionVersions(null,g1),{taskGrammar:2,selfCheckRules:6});
  const {dir,entry}=specs(t);write(dir,{taskGrammar:2});
  const session=openPrdSession({specs:dir,sessionId:'prd-g2-fixture',identity:{entry,runtime:'codex'}});
  session.checkpoint(null);
  const state=JSON.parse(fs.readFileSync(path.join(dir,'.reviews/prd-sessions/prd-g2-fixture/state.json'),'utf8'));
  assert.deepEqual([state.taskGrammar,state.selfCheckRules],[2,6]);
  // A state recorded before rule 6 keeps rule 3 (no exemption) and still opens.
});
test('rule 4 refuses a task that waits for the session task, directly or transitively',()=>{
  const draft=deps=>({draftDigest:'d'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},
    {path:'design.md',content:'## 方案摘要\nx'},
    {path:'tasks.md',content:['- [ ] T-001: Build','  - 范围: `src/a.js`','- [ ] T-002: Wire','  - 范围: `src/b.js`',
      '- [ ] T-003: Walk','  - 范围: `docs/qa.md`','  - 开发: 会话','','## 依赖关系',...deps,''].join('\n')}]}]});
  const session=(deps,rules=4)=>checkPrdDraftMechanics(draft(deps),{rules}).findings.filter(item=>item.code.startsWith('session_task'));
  // The reviewed counterexample: dependencies are legal and T-003 is declared last, yet it would run first.
  const direct=session(['- T-001 依赖 T-003']);
  assert.deepEqual(direct.map(item=>[item.code,item.reason.dependents]),[['session_task_depended_on',['T-001']]]);
  const transitive=session(['- T-001 依赖 T-002','- T-002 依赖 T-003']);
  assert.deepEqual(transitive.map(item=>[item.code,item.reason.dependents]),[['session_task_depended_on',['T-001','T-002']]]);
  // The session task waiting for the others, last of all, is the intended shape.
  assert.deepEqual(session(['- T-002 依赖 T-001','- T-003 依赖 T-002']),[]);
  assert.deepEqual(session(['- T-001 依赖 T-003'],3),[],'rule 3 keeps 开发: as prose');
});
test('rule 4 reads the developer mark and checks session tasks; rules 1-3 keep it as prose',()=>{
  const tasks=['- [ ] T-001: Build','  - 范围: `src/a.js`','  - 开发: 会话','- [ ] T-002: Walk','  - 范围: `docs/qa.md`','','## 依赖关系','- T-002 依赖 T-001',''].join('\n');
  const draft={draftDigest:'d'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},
    {path:'design.md',content:'## 方案摘要\nx'},{path:'tasks.md',content:tasks}]}]};
  const codes=rules=>checkPrdDraftMechanics(draft,{rules}).findings.map(item=>item.code);
  assert.ok(codes(4).includes('session_task_not_final'),'grammar 3 sees a session task that is not last');
  for(const rules of [3,2])assert.ok(!codes(rules).some(code=>code.startsWith('session_task')),`rule ${rules} keeps 开发: as prose`);
  assert.ok(!codes(3).includes('task_scope_invalid'),'rule 3 does not reject the line it predates');
  const bad=structuredClone(draft);bad.features[0].documents[2].content=tasks.replace('开发: 会话','开发: 外包');
  const badCodes=rules=>checkPrdDraftMechanics(bad,{rules}).findings.map(item=>item.code);
  assert.ok(badCodes(4).includes('task_scope_invalid'),'grammar 3 rejects an unknown developer value');
  assert.ok(!badCodes(3).includes('task_scope_invalid'),'rule 3 reads tasks.md as grammar 2, where the line is prose');
});

// R2-03: a re-check that carries only `sessionTasks` (no scope record) still rejects the
// 开发 line's own grammar errors, without the rest of rule 3's scope check.
test('a sessionTasks-only re-check reports a bad, repeated or stray developer line',()=>{
  const draft=lines=>({draftDigest:'d'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},
    {path:'design.md',content:'## 方案摘要\nx'},{path:'tasks.md',content:[...lines,''].join('\n')}]}]});
  const invalid=(lines,options)=>checkPrdDraftMechanics(draft(lines),options).findings.filter(item=>item.code==='task_scope_invalid');
  const only={rules:1,sessionTasks:['1.walk']};
  // T-001 has no scope at all: the scope check stays off, so only the 开发 line can fail.
  const valid=['- [ ] T-001: Build','- [ ] T-002: Walk','  - 开发: 会话'];
  assert.deepEqual(invalid(valid,only),[]);
  for(const [lines,message] of [
    [['- [ ] T-001: Build','- [ ] T-002: Walk','  - 开发: 外包'],'开发只能写'],
    [['- [ ] T-001: Build','- [ ] T-002: Walk','  - 开发: 会话','  - 开发: 会话'],'重复'],
    [['- 开发: 会话','- [ ] T-001: Build'],'不在任何任务行下面']]){
    for(const options of [only,{...only,rules:2}]){
      const found=invalid(lines,options);
      assert.equal(found.length,1,`${lines.join(' / ')} rules ${options.rules}`);
      assert.match(found[0].reason.problems.join('\n'),new RegExp(message));
    }
    assert.deepEqual(invalid(lines,{rules:1}),[],'without the rule-4 record the line stays prose');
  }
  // With the scope record too, the scope check reports it once, not twice.
  const both=invalid(['- [ ] T-001: Build','  - 范围: `src/a.js`','- [ ] T-002: Walk','  - 范围: `docs/qa.md`','  - 开发: 外包'],
    {...only,scopes:{'1.walk':{exempt:[]}}});
  assert.equal(both.length,1);
  assert.equal(both[0].reason.problems.length,1);
});

// R1-03: re-checks of saved files (correction, disposition, summary, driver) run
// outside the saving operation; the task-scope record carries a rule-4 save's rule.
test('a save records the session rule (4 or later) for the re-checks; an earlier rule or an operation without a rule keeps the old record',t=>{
  const {dir,entry}=specs(t),sessionId='prd-record-fixture',open=()=>openPrdSession({specs:dir,sessionId,identity:{entry,runtime:'codex'}});
  const tasks=['- [ ] T-001: Build','  - 范围: `src/a.js`','- [ ] T-002: Walk','  - 范围: `docs/qa.md`','  - 开发: 会话','  - 必跑检查: `sh scripts/check-walk.sh`',''].join('\n');
  const feature=content=>({directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},
    {path:'design.md',content:'## 方案摘要\nx'},{path:'tasks.md',content}]});
  const moved=tasks.replace('\n  - 开发: 会话','').replace('`src/a.js`','`src/a.js`\n  - 开发: 会话');
  const second=tasks.replace('`src/a.js`','`src/a.js`\n  - 开发: 会话');
  const record=path.join(dir,'.reviews/prd-walk-task-scope.json');
  const recheck=content=>checkPrdDraftMechanics({draftDigest:'d'.repeat(64),features:[feature(content)]},prdTaskScopeOptions(dir,'1.walk'))
    .findings.map(item=>item.code);
  const save=()=>{const session=open();try{recordPrdTaskScopes(dir,[feature(tasks)],{},{selfCheckRules:session.selfCheckRules()});}finally{session.close();}};
  let session=open();
  try{session.begin({requestId:'r1',operation:'save_draft'},null,{selfCheckRules:session.versions().selfCheckRules});}finally{session.close();}
  save();
  assert.deepEqual(JSON.parse(fs.readFileSync(record,'utf8')),{version:1,enforced:true,exempt:[],selfCheckRules:PRD_SELF_CHECK_RULES});
  assert.deepEqual(prdTaskScopeOptions(dir,'1.walk'),{scopes:{'1.walk':{exempt:[]}},sessionTasks:['1.walk'],inapplicableAcceptance:['1.walk'],sessionEvidence:['1.walk']});
  assert.deepEqual(recheck(tasks),[]);
  // Rule 7's evidence check rides along: the newly marked T-001 declares no 必跑检查.
  assert.deepEqual(recheck(moved),['session_task_not_final','session_task_evidence_missing']);
  assert.deepEqual(recheck(second),['session_task_multiple','session_task_evidence_missing']);
  // A report recorded under the session's rule matches its own record's options.
  const draft={draftDigest:'d'.repeat(64),features:[feature(moved)]};
  assert.ok(matchesPrdDraftMechanics(draft,checkPrdDraftMechanics(draft,{rules:PRD_SELF_CHECK_RULES}),prdTaskScopeOptions(dir,'1.walk')));
  // A rule-5 record's options add nothing to a rule-4 report, so reports recorded before rule 7 still match.
  const saved=fs.readFileSync(record);
  fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:[],selfCheckRules:5})+'\n',{mode:0o600});
  assert.ok(matchesPrdDraftMechanics(draft,checkPrdDraftMechanics(draft,{rules:4}),prdTaskScopeOptions(dir,'1.walk')));
  fs.writeFileSync(record,saved,{mode:0o600});
  // The state an older host left: the active operation without a rule saves as rule 1, the old record.
  edit(stateFile(dir,sessionId),state=>{delete state.active.selfCheckRules;});
  save();
  assert.equal(fs.readFileSync(record,'utf8'),JSON.stringify({version:1,enforced:true,exempt:[]})+'\n');
  assert.deepEqual(prdTaskScopeOptions(dir,'1.walk'),{scopes:{'1.walk':{exempt:[]}}});
  for(const content of [moved,second])assert.deepEqual(recheck(content),[]);
  // Rule 3 adds nothing beyond the scope record, so its save keeps the old bytes too.
  recordPrdTaskScopes(dir,[feature(tasks)],{},{selfCheckRules:3});
  assert.equal(fs.readFileSync(record,'utf8'),JSON.stringify({version:1,enforced:true,exempt:[]})+'\n');
  for(const value of [3,8,'4']){
    fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:[],selfCheckRules:value})+'\n',{mode:0o600});
    assert.throws(()=>prdTaskScopeOptions(dir,'1.walk'),/prd_task_scope_record_invalid/);
  }
});
// Rule 6 is rule 3 plus the NOT_APPLICABLE exemption only: a `开发:` line stays prose, exactly as under rule 3
// (Codex review a9babbb, minor: a rule-6 grammar-3 reading would otherwise pass every other test).
test('rule 6 keeps 开发 lines as prose and otherwise reports exactly what rule 3 reports',()=>{
  const docs=tasks=>({draftDigest:'e'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},{path:'design.md',content:'## 方案摘要\nx'},{path:'tasks.md',content:tasks}]}]});
  const misplaced=['- [ ] T-001: Build','  - 范围: `src/a.js`','  - 开发: 会话','- [ ] T-002: Walk','  - 范围: `docs/qa.md`',''].join('\n');
  const codes=rules=>checkPrdDraftMechanics(docs(misplaced),{rules}).findings.map(item=>item.code).sort();
  assert.deepEqual(codes(6),codes(3));
  assert.ok(!codes(6).includes('session_task_not_final'));
  assert.ok(codes(5).includes('session_task_not_final'));
});

// 防回归（aihot specs12 T-002，2026-12-01）：会话走查任务唯一的检查是 `test -f 走查文件`，审查方只能凭文字判断。
// 规则 7 要求新写的会话任务声明一条可执行、核对走查内容的必跑检查；规则 1–6 与已批准的任务不受影响。
const walkDraft=lines=>({draftDigest:'f'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
  {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},{path:'design.md',content:'## 方案摘要\nx'},
  {path:'tasks.md',content:['- [ ] T-001: Build','  - 范围: `src/a.js`, `scripts/check-walk.sh`','- [ ] T-002: Walk','  - 范围: `docs/qa.md`',
    '  - 开发: 会话',...lines,'','## 依赖关系','- T-002 依赖 T-001',''].join('\n')}]}]});
const evidence=(lines,options={rules:PRD_SELF_CHECK_RULES})=>checkPrdDraftMechanics(walkDraft(lines),options).findings
  .filter(item=>item.code==='session_task_evidence_missing');
test('session task with only a file-existence check fails rule 7 and says how to write an evidence check',()=>{
  for(const lines of [[],['  - 验证要求: 走查文件存在'],['  - 必跑检查: `test -f docs/qa.md`'],['  - 必跑检查: `ls docs/qa.md`'],
    ['  - 必跑检查: `sh -c test -f docs/qa.md`'],['  - 验证要求: 运行 `sh scripts/check-walk.sh`']]){
    const found=evidence(lines);
    assert.equal(found.length,1,lines.join(' / ')||'(no check)');
    assert.deepEqual(found[0].reason.tasks,['T-002']);
    assert.equal(found[0].reason.field,'1.walk/tasks.md');
    assert.match(found[0].reason.expected,/必跑检查: `sh scripts\/check-\{功能\}-walkthrough\.sh`/);
    assert.match(found[0].reason.expected,/AC 编号/);
    assert.match(found[0].reason.expected,/`test -f`/);
  }
});
test('session task declaring a runnable walkthrough evidence check passes rule 7',()=>{
  for(const line of ['  - 必跑检查: `sh scripts/check-walk.sh`','  - 必跑检查: `node scripts/check-walk.mjs docs/qa.md`'])
    assert.equal(checkPrdDraftMechanics(walkDraft([line]),{rules:PRD_SELF_CHECK_RULES}).status,'mechanical_subset_passed',line);
});
test('rule 7 evidence check spares earlier rules and only unchanged approved session tasks',()=>{
  for(const rules of [1,2,3,4,5,6])assert.deepEqual(evidence([],{rules}),[],`rule ${rules}`);
  const text=walkDraft([]).features[0].documents[2].content,held={'T-002':sessionTaskDigest(text,'T-002')};
  // A change keeps an approved, unchanged session task as it was; only newly written ones are held to rule 7.
  assert.deepEqual(evidence([],{rules:PRD_SELF_CHECK_RULES,change:true,scopes:{'1.walk':{exempt:['T-001','T-002'],evidence:held}}}),[]);
  // A re-check outside the session (record saved under rule 7) keeps the check and the same exemption.
  assert.equal(evidence([],{rules:1,sessionTasks:['1.walk'],sessionEvidence:['1.walk']}).length,1);
  assert.deepEqual(evidence([],{rules:1,sessionTasks:['1.walk'],sessionEvidence:['1.walk'],sessionEvidenceExempt:{'1.walk':held}}),[]);
});
// 防回归（审查 r1 B2）：只写「运行:」时 cm-ai 不启用必验合同，cm-prd 自检也不能算通过。
test('rule 7 accepts only declarations that enable the cm-ai mandatory contract, not a bare 运行 line',()=>{
  // 必跑命令/运行/执行/验证命令 are command labels, but cm-ai's explicitOnly contract stays off without a 必验/必跑检查 marker.
  for(const line of ['  - 运行: `sh scripts/check-walk.sh`','  - 执行: `sh scripts/check-walk.sh`','  - 验证命令: `sh scripts/check-walk.sh`',
    '  - 必跑命令: `sh scripts/check-walk.sh`'])assert.equal(evidence([line]).length,1,line);
  assert.deepEqual(evidence(['  - 必验: 走查核对','  - 运行: `sh scripts/check-walk.sh`']),[],'a 必验 marker enables the contract, as in cm-ai');
});
// 防回归（审查 r1 B3）：只列目录、只查语法或 -c/-ec 包装的命令承担不了走查核对。
test('rule 7 requires running a script file; listing, syntax-only and shell -c wrappers fail',()=>{
  for(const command of ['sh -ec ls','bash -c ls docs','node --check scripts/check-walk.js','node -c scripts/check-walk.js',
    'sh -n scripts/check-walk.sh','node scripts/check-walk.sh','python3 -m pytest','./','sh /tmp/check.sh','sh ../check.sh'])
    assert.equal(evidence([`  - 必跑检查: \`${command}\``]).length,1,command);
  for(const command of ['bash scripts/check-walk.sh docs/qa.md','python3 scripts/check_walk.py','./scripts/check-walk.sh'])
    assert.deepEqual(evidence([`  - 必跑检查: \`${command}\``]),[],command);
});
// 防回归（审查 r1 B4）：变更里把已批准的开发任务改标会话、保留编号，旧编号不能豁免新写的会话任务；
// 已批准的会话任务只要内容改了也要补检查。
test('a change exempts only approved session tasks left unchanged, never a task newly marked as session',()=>{
  const sha=text=>createHash('sha256').update(text).digest('hex');
  const approved=['- [ ] T-001: Build','  - 范围: `src/a.js`','- [ ] T-002: Walk','  - 范围: `docs/qa.md`','  - 开发: 会话',''].join('\n');
  const exemptions=text=>approvedScopeExemptions({files:{'1.walk/tasks.md':text},
    status:JSON.stringify({status:'approved',specFiles:[{path:'1.walk/tasks.md',sha256:sha(text)}]})},['1.walk'],TASK_GRAMMAR);
  const check=(before,after)=>checkPrdDraftMechanics({draftDigest:'f'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},{path:'design.md',content:'## 方案摘要\nx'},
    {path:'tasks.md',content:after}]}]},{rules:PRD_SELF_CHECK_RULES,change:true,previous:{'1.walk':before},scopes:exemptions(before)})
    .findings.filter(item=>item.code==='session_task_evidence_missing').flatMap(item=>item.reason.tasks);
  assert.deepEqual(check(approved,approved),[],'unchanged approved session task stays exempt');
  assert.deepEqual(check(approved,approved.replace('- [ ] T-002: Walk','- [ ] T-002: Walk again [CHANGED v2]')),['T-002']);
  const devOnly=['- [ ] T-001: Build','  - 范围: `src/a.js`','- [ ] T-002: Wire','  - 范围: `src/b.js`',''].join('\n');
  const marked=devOnly.replace('- [ ] T-002: Wire','- [ ] T-002: Walk [CHANGED v2]').replace('`src/b.js`','`docs/qa.md`\n  - 开发: 会话');
  assert.deepEqual(check(devOnly,marked),['T-002'],'an approved task id never exempts a newly marked session task');
});
// 防回归（审查 r1 B4）：变更保存后的复查（修正、处置、汇总）沿用同一豁免，只认原样保留的已批准会话任务。
test('a rule-7 change save records the unchanged approved session tasks for later re-checks',t=>{
  const {dir}=specs(t),sha=text=>createHash('sha256').update(text).digest('hex');
  const approved=['- [ ] T-001: Build','  - 范围: `src/a.js`','- [ ] T-002: Walk','  - 范围: `docs/qa.md`','  - 开发: 会话',''].join('\n');
  const exemptions=approvedScopeExemptions({files:{'1.walk/tasks.md':approved},
    status:JSON.stringify({status:'approved',specFiles:[{path:'1.walk/tasks.md',sha256:sha(approved)}]})},['1.walk'],TASK_GRAMMAR);
  const feature=content=>({directory:'1.walk',name:'walk',documents:[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'},
    {path:'design.md',content:'## 方案摘要\nx'},{path:'tasks.md',content}]});
  recordPrdTaskScopes(dir,[feature(approved)],exemptions,{selfCheckRules:PRD_SELF_CHECK_RULES});
  const options=prdTaskScopeOptions(dir,'1.walk');
  assert.deepEqual(options.sessionEvidenceExempt,{'1.walk':{'T-002':sessionTaskDigest(approved,'T-002')}});
  const recheck=content=>checkPrdDraftMechanics({draftDigest:'d'.repeat(64),features:[feature(content)]},options)
    .findings.filter(item=>item.code==='session_task_evidence_missing').length;
  assert.equal(recheck(approved),0);
  assert.equal(recheck(approved.replace('T-002: Walk','T-002: Walk faster')),1);
  // Earlier rules never write the field, and a record carrying it under another rule is refused.
  recordPrdTaskScopes(dir,[feature(approved)],exemptions,{selfCheckRules:5});
  assert.equal(prdTaskScopeOptions(dir,'1.walk').sessionEvidenceExempt,undefined);
  fs.writeFileSync(path.join(dir,'.reviews/prd-walk-task-scope.json'),JSON.stringify({version:1,enforced:true,exempt:[],selfCheckRules:5,
    sessionEvidenceExempt:{'T-002':'a'.repeat(64)}})+'\n',{mode:0o600});
  assert.throws(()=>prdTaskScopeOptions(dir,'1.walk'),/prd_task_scope_record_invalid/);
});
// 防回归（审查 r2 B2）：任务引用的 AC 在 requirements.md 声明「必验:」时，cm-ai 启用合同并收录任务里的脚本，
// cm-prd 也要把需求文本交给同一函数，不能再报缺检查。
test('rule 7 reads requirements like cm-ai: a 必验 on the linked AC enables the task 运行 script',()=>{
  const draft=requirements=>({draftDigest:'f'.repeat(64),features:[{directory:'1.walk',name:'walk',documents:[
    {path:'requirements.md',content:requirements},{path:'design.md',content:'## 方案摘要\nx'},
    {path:'tasks.md',content:['- [ ] T-001: Build','  - 范围: `src/a.js`, `scripts/check-walk.sh`','- [ ] T-002: Walk（AC-001）','  - 范围: `docs/qa.md`',
      '  - 开发: 会话','  - 运行: `sh scripts/check-walk.sh`','','## 依赖关系','- T-002 依赖 T-001',''].join('\n')}]}]});
  const missing=requirements=>checkPrdDraftMechanics(draft(requirements),{rules:PRD_SELF_CHECK_RULES}).findings
    .filter(item=>item.code==='session_task_evidence_missing').length;
  assert.equal(missing('## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.\n  - 必验: 走查核对'),0);
  assert.equal(missing('## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.'),1,'without the marker the 运行 line stays off, as in cm-ai');
});
// 防回归（审查 r2 阻断 2）：规则 7 首版（40806f2，未发布）文案落盘的报告，换了文案后仍能复验。
test('a rule-7 report recorded with the first hint wording still matches; any other wording does not',()=>{
  const report=checkPrdDraftMechanics(walkDraft([]),{rules:PRD_SELF_CHECK_RULES});
  const reword=text=>({...report,findings:report.findings.map(item=>item.code==='session_task_evidence_missing'
    ?{...item,reason:{...item.reason,expected:text}}:item)});
  const first='在会话任务下写一行 - 必跑检查: `sh scripts/check-{功能}-walkthrough.sh`（脚本列入本任务或更早任务的范围）。'
    +'脚本核对走查文件里本任务的每个 AC 编号都有观察记录，且记录引用的截图或日志路径真实存在，缺一项就非零退出；'
    +'`test -f`、`ls` 这类只看走查文件在不在的命令不算';
  assert.ok(matchesPrdDraftMechanics(walkDraft([]),report));
  assert.ok(matchesPrdDraftMechanics(walkDraft([]),reword(first)));
  assert.ok(!matchesPrdDraftMechanics(walkDraft([]),reword(`${first}。`)));
});
