// 防回归：规格里必跑检查的写法问题，以前批准后、走查做完了才在 cm-ai 停在 verification_precheck_failed，
// 改一个词要重新批准（Wue 规格 15、19、20，2026-12-11 至 12-16）。自检规则 9（语法 2 用规则 10）写稿时就拦。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkPrdDraftMechanics,matchesPrdDraftMechanics} from '../runtime/js/cm-prd/self-check.mjs';
import {REWRITES,problemWithoutOrigin} from '../runtime/js/cm-prd/contract-check.mjs';
import {recordPrdTaskScopes,prdTaskScopeOptions,approvedScopeExemptions} from '../runtime/js/cm-prd/task-scope-record.mjs';
import {buildTaskAcceptanceContract} from '../runtime/js/cm-ai/specification-material.mjs';

const DIR='1.walk',CHECK='  - 必跑检查: `sh scripts/check-walk.sh`';
const requirements='## 功能需求\n1. [F-001] Walk\n- [ ] [AC-001] Walk it.';
const tasksText=(lines,done=' ')=>['- [x] T-001: Build','  - 范围: `src/a.js`, `scripts/check-walk.sh`',`- [${done}] T-002: Walk（AC-001）`,
  '  - 范围: `docs/qa.md`',...lines,'','## 依赖关系','- T-002 依赖 T-001',''].join('\n');
const cases=(extra={})=>JSON.stringify({schemaVersion:'1.0',feature:'walk',cases:[{id:'TC-001',origin:'user',kind:'browser',blocking:true,
  acIds:['AC-001'],taskIds:['T-002'],title:'Walk',preconditions:[],steps:['打开首页'],expected:['看到列表'],cleanup:[],...extra}]});
const feature=(lines,testCases=cases(),done)=>({directory:DIR,name:'walk',documents:[{path:'requirements.md',content:requirements},
  {path:'design.md',content:'## 方案摘要\nx'},{path:'tasks.md',content:tasksText(lines,done)},{path:'test-cases.json',content:testCases}]});
const draft=(...args)=>({draftDigest:'c'.repeat(64),features:[feature(...args)]});
const found=(value,options)=>checkPrdDraftMechanics(value,options).findings.filter(item=>item.code==='acceptance_contract_unresolved');
const CURRENT=[9,10];

test('the wordings that stopped real specs fail the draft, with the original line and how to rewrite it',()=>{
  for(const [label,value,original,rewrite] of [
    // Specs 15 and 20: a browser case that only mentions 真机.
    ['browser case mentioning 真机',draft([CHECK],cases({steps:['在模拟器走一遍，真机由用户查看']})),/真机由用户查看/,/换成不带这些词的说法/],
    ['browser case mentioning 基线',draft([CHECK],cases({expected:['与基线一致']})),/与基线一致/,/拆成各自单独的条目/],
    // Spec 19: prose or a shell wrapper around the command.
    ['prose around the command',draft([CHECK,'  - 造数用 `node scripts/seed.mjs`，参数里显式传设备']),/（原文：- 造数用 `node scripts\/seed\.mjs`，参数里显式传设备）/,/只写命令本身/],
    ['sh -c wrapper',draft(["  - 必跑检查: `sh -c 'sh scripts/check-walk.sh && ls docs'`"]),null,/不用 `sh -c` 包装/]]){
    for(const rules of CURRENT){
      const findings=found(value,{rules});
      assert.equal(findings.length,1,`${label}, rule ${rules}`);
      assert.deepEqual([findings[0].feature,findings[0].reason.field,findings[0].reason.tasks],[DIR,`${DIR}/tasks.md`,['T-002']],label);
      const text=findings[0].reason.problems.join('\n');
      assert.match(text,rewrite,label);if(original)assert.match(text,original,label);
    }
  }
});
test('the check agrees with the contract cm-ai freezes for the same texts',()=>{
  for(const value of [draft([CHECK]),draft([CHECK],cases({steps:['真机查看']})),draft(['  - 必跑检查: 先运行 `sh scripts/check-walk.sh`'])]){
    const texts=Object.fromEntries(value.features[0].documents.map(doc=>[doc.path,doc.content]));
    const contract=buildTaskAcceptanceContract({texts,taskId:'T-002',grammar:3});
    assert.equal(found(value,{rules:9}).length>0,contract.unresolved.length>0);
  }
});
test('a task cm-ai cannot map to any acceptance item is reported too',()=>{
  const value=draft([CHECK]);value.features[0].documents[2].content=tasksText([CHECK]).replace('（AC-001）','');
  value.features[0].documents.pop();
  assert.match(found(value,{rules:9})[0].reason.problems[0],/no explicit task\/case mapping.*写上它负责的 AC 编号/);
});
test('clean drafts, specs without a mandatory marker and finished tasks pass; earlier rules never report it',()=>{
  const compound=cases({steps:['真机查看']});
  for(const rules of CURRENT){
    assert.deepEqual(found(draft([CHECK]),{rules}),[]);
    assert.deepEqual(found(draft([],compound),{rules}),[],'no marker, no contract');
    assert.deepEqual(found(draft([CHECK],compound,'x'),{rules}),[],'the task has already run');
  }
  for(const rules of [1,2,3,4,5,6,7,8])assert.deepEqual(found(draft([CHECK],compound),{rules}),[],`rule ${rules}`);
});
// 变更不追溯已批准且合同未变的条目；保存后的修正也不能把问题写回来。
test('a change spares an approved unchanged contract only, and later re-checks keep both',t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-contract-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  // Approval rows hash tasks.md with the runtime [x] marks reset.
  const sha=text=>createHash('sha256').update(text.replaceAll('- [x]','- [ ]')).digest('hex');
  const approved=feature([CHECK],cases({steps:['真机查看']})),changed=feature([CHECK],cases({steps:['真机查看一遍']})),clean=feature([CHECK]);
  const snapshot=(item,taskGrammar)=>{const files=Object.fromEntries(item.documents.map(doc=>[`${DIR}/${doc.path}`,doc.content]));
    return {files,status:JSON.stringify({status:'approved',taskGrammar,specFiles:Object.entries(files).map(([name,text])=>({path:name,sha256:sha(text)}))})};};
  for(const [rules,grammar] of [[9,3],[10,2]]){
    const scopes=approvedScopeExemptions(snapshot(approved,grammar),[DIR],grammar);
    const change=item=>found({draftDigest:'c'.repeat(64),features:[item]},{rules,change:true,scopes}).length;
    assert.equal(change(approved),0,`rule ${rules}: approved and unchanged`);
    assert.equal(change(changed),1,`rule ${rules}: the approved id alone exempts nothing`);
    recordPrdTaskScopes(dir,[approved],scopes,{selfCheckRules:rules});
    let options=prdTaskScopeOptions(dir,DIR);
    assert.equal(options.contracts[DIR].grammar,grammar);
    const recheck=item=>found({draftDigest:'c'.repeat(64),features:[item]},options).length;
    assert.deepEqual([recheck(approved),recheck(changed)],[0,1]);
    recordPrdTaskScopes(dir,[clean],{},{selfCheckRules:rules});options=prdTaskScopeOptions(dir,DIR);
    assert.deepEqual([recheck(clean),recheck(approved)],[0,1],'a correction cannot bring the wording back');
    const value={draftDigest:'c'.repeat(64),features:[approved]};
    assert.ok(matchesPrdDraftMechanics(value,checkPrdDraftMechanics(value,{rules}),options));
  }
  // An earlier rule's save never carries the check, and a record claiming otherwise is refused.
  const record=path.join(dir,'.reviews/prd-walk-task-scope.json');
  for(const rules of [6,8]){
    recordPrdTaskScopes(dir,[approved],{},{selfCheckRules:rules});assert.equal(prdTaskScopeOptions(dir,DIR).contracts,undefined);
    fs.writeFileSync(record,JSON.stringify({version:1,enforced:true,exempt:[],selfCheckRules:rules,contractExempt:{'T-002':'a'.repeat(64)}})+'\n',{mode:0o600});
    assert.throws(()=>prdTaskScopeOptions(dir,DIR),/prd_task_scope_record_invalid/);
  }
});
// 修正被拒只报规则码，不带修正稿原文（问题 7）；去掉原文后保留任务、合同原话和改法。
test('a problem line drops only its quoted spec text and keeps the fix',()=>{
  const [,fix]=REWRITES[0],tricky='a）。改法：fake';
  assert.equal(problemWithoutOrigin(`T-002 m（原文：${tricky}）。改法：${fix}`),`T-002 m。改法：${fix}`);
  assert.equal(problemWithoutOrigin(`T-002 m（原文：${tricky}）`),'T-002 m');
  // Quoted text that repeats the marker is cut at the first one.
  assert.equal(problemWithoutOrigin('T-002 m（原文：x（原文：Secret）'),'T-002 m');
  // Quoted text that itself looks like a fix is not the fix.
  assert.equal(problemWithoutOrigin(`T-002 m（原文：a。改法：${fix}）`),'T-002 m');
  assert.equal(problemWithoutOrigin('T-002 m'),'T-002 m');
  const [problem]=found(draft([CHECK,'  - 造数用 `node scripts/seed.mjs`，Secret note']),{rules:9})[0].reason.problems;
  assert.match(problem,/Secret note/);assert.doesNotMatch(problemWithoutOrigin(problem),/Secret note|原文/);
  assert.match(problemWithoutOrigin(problem),/^T-002 .+。改法：/);
});
// 已落盘的规则 9、10 报告带着改法文字，按原文复算；改字会让旧失败回执对不上。
test('the rewrite hints recorded in rule-9/10 reports are pinned',()=>{
  assert.equal(createHash('sha256').update(JSON.stringify(REWRITES.map(([pattern,text])=>[String(pattern),text]))).digest('hex'),'f4beda7ea31fb33d6e43208f192d9fde57aec50b5f94727f2c0c52c2803a2a30',
    '改法文字已写进旧报告：发布后要改，请升自检规则编号或保留旧文案，再更新这里的摘要');
});
// 走查顺序是文字规则：先走查再建运行由会话执行，没有机器信号可查；这里只守住入口指向和不变的判据。
test('the walkthrough order is reachable from the cm-ai entry and names the recorded criterion',()=>{
  const read=file=>fs.readFileSync(new URL(`../${file}`,import.meta.url),'utf8');
  const host=read('skills/cm-ai/references/js-host.md'),order=read('skills/cm-ai/references/js-host-session-task.md');
  assert.equal(host.match(/\(js-host-session-task\.md\)/g).length,2);
  for(const text of ['走查做完再建运行','统一取证一次','空运行直接取消，不问用户','"neverRan":true'])assert.ok(order.includes(text),text);
  assert.match(order,/^## .*走查脚本.*预检/m,'走查脚本一节须写明先用共用库、先预检再全量走');
  for(const text of ['先找共用库','先预检，再试走一条','只重跑该步','每次重走的原因写进走查报告','补回共用库'])assert.ok(order.includes(text),text);
  assert.match(read('docs/cm-control-policy-v2.md'),/`neverRan: true`/);
});
