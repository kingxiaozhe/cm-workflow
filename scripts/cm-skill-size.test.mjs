// Codex cuts one command's output at about 10,000 tokens (roughly 40,000 bytes), so a longer SKILL.md can lose
// its middle when the model opens it. Fix a failure by moving a step's detail into that skill's references/.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const skills=fileURLToPath(new URL('../skills',import.meta.url));
const MAX_SKILL_BYTES=36_000;

test('每个技能的 SKILL.md 都不超过 36,000 字节',()=>{
  const files=fs.readdirSync(skills).map(name=>path.join(skills,name,'SKILL.md')).filter(file=>fs.existsSync(file));
  assert.ok(files.length>0,'没有找到任何 SKILL.md');
  const over=files.map(file=>[path.relative(skills,file),fs.statSync(file).size]).filter(([,size])=>size>MAX_SKILL_BYTES);
  assert.deepEqual(over,[],`SKILL.md 超过 ${MAX_SKILL_BYTES} 字节：把某一步的细则移到该技能的 references/，原处写明何时必须读取`);
});

test('cm-prd 搬出的细则仍在，主文件在用到它的步骤和变更模式里都要求读取',()=>{
  const text=fs.readFileSync(path.join(skills,'cm-prd/SKILL.md'),'utf8');
  const between=(from,to)=>{
    const start=text.indexOf(from),end=text.indexOf(to,start+1);
    assert.ok(start>=0&&end>start,`cm-prd/SKILL.md 缺少「${from}」到「${to}」`);
    return text.slice(start,end);
  };
  for(const [from,to,file] of [
    ['## 模式判断','## 新建模式','ui-baseline.md'],['## 模式判断','## 新建模式','task-breakdown.md'],
    ['### Step 1:','### Step 2:','ui-baseline.md'],['### Step 8.5:','### Step 9:','ui-baseline.md'],
    ['### Step 10:','### Step 10.4:','task-breakdown.md'],
  ]){
    assert.ok(between(from,to).includes(`references/${file}`),`「${from}」没有要求读取 references/${file}`);
    assert.ok(fs.statSync(path.join(skills,'cm-prd/references',file)).size>0);
  }
});
