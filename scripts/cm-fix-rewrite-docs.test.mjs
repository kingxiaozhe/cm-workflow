// The cm-fix skill and manual must describe the in-run rewrite the code really offers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {MAX_FIX_REWRITES} from '../runtime/js/cm-fix/execution.mjs';

const read=file=>fs.readFileSync(new URL(`../${file}`,import.meta.url),'utf8');
const section=(text,title)=>{
  const start=text.indexOf(`### ${title}`);assert.notEqual(start,-1,`missing section: ${title}`);
  const end=text.indexOf('\n### ',start+1);return text.slice(start,end===-1?undefined:end);
};

test('TC-014 the skill sends a proven cause straight to the formal run',()=>{
  const skill=read('skills/cm-fix/SKILL.md'),rule=section(skill,'找到原因就建正式运行');
  assert(skill.trimEnd().split('\n').length<=400,'SKILL.md 超过 400 行，把少见分支移到 references/');
  assert(skill.indexOf('### 2. 定位')<skill.indexOf(rule)&&skill.indexOf(rule)<skill.indexOf('### 2.5 '),'这一节要放在定位之后、根因审查之前');
  for(const text of ['下一步就是建正式运行','临时副本只用来回答一个问题','不把实验补成完整修复','也不在副本里跑全套测试、类型检查和代码规范检查','建之前核对四项','不为它先写测试或修复','不退回副本重做','rewrite_step'])
    assert(rule.includes(text),`SKILL.md「找到原因就建正式运行」缺少：${text}`);
  assert.equal(rule.match(/^\| [①②③④] /gm)?.length,4);
  // Each outcome has its own way out; the rewrite is never unconditional.
  const wayOut=when=>rule.split('\n').find(line=>line.startsWith('| ')&&line.includes(when))?.split('|')[2]??'';
  for(const [when,out] of [['错在测试本身','`rewrite_step`'],['错在修复本身','`rewrite_step`'],['红灯测试没跑成或没按预期失败，错在环境','再用 `rewrite_step` 交回同一份测试重跑'],['回归无法判断','`rerun_blocked_step` 重跑回归'],['红灯确认后才发现测试写错','取消重开；不为迎合错误的测试去改产品代码。只差回调参数类型的，走[测试类型更正]'],['次数用满','交人判断']])
    assert(wayOut(when).includes(out),`SKILL.md 出路表「${when}」应写明：${out}`);
  const link=/\]\(references\/js-host\.md#([^)]+)\)/.exec(rule)?.[1];assert(read('skills/cm-fix/references/js-host.md').includes(`### ${link}\n`),'链接指向的小节不存在');
});

test('TC-014 the manual states conditions, count, order and limits, and no longer sends an unreviewed run to prepare_revision',()=>{
  const manual=read('skills/cm-fix/references/js-host.md'),rule=section(manual,'审查前原地重写');
  for(const text of ['`red_test_not_confirmed`','`red_test_blocked`','`regression_blocked`','`defect_remaining`','`regressed`','`--allow-rewrite-step`','`fix_rewrite_limit`','`fix_rewrite_unavailable`','`fix_protected_residue`','红灯已经确认','QA 修复子运行'])
    assert(rule.includes(text),`js-host.md「审查前原地重写」缺少：${text}`);
  assert(rule.includes(`各最多 ${MAX_FIX_REWRITES} 次`),'次数要与 MAX_FIX_REWRITES 一致');
  const order=['先发 `rewrite_step`','更新 `test-edits.json`','这时才还原'].map(text=>rule.indexOf(text));
  assert(order.every((at,index)=>at>(order[index-1]??-1)),'顺序应为：先重写、再更新答案、最后按需还原');
  assert(!manual.includes('`defect_remaining`/`regressed` 仍走 `prepare_revision`'),'审查前回归没过不能走 prepare_revision，代码只在审查后接受它');
  assert(read('docs/js-workflow-control.md').includes('## cm-fix 审查前原地重写'));
});
