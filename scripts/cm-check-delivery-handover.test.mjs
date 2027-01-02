// Guards runtime/delivery-handover.md: its text by one fingerprint, its callers and command options by breaking a copy
// and running the real consistency check on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url));
const DOC='runtime/delivery-handover.md',SKILL='skills/cm-fix/SKILL.md';
// 改了正文才更新：先对照规则（谁能推送、什么时候停下、清单不许收窄）从头通读一遍，再填失败信息给出的新值。
const DOC_SHA256='194f1ccc6ca49bde1428f2b8c7a26d3fd56362619650ecd274786be33df9363b';

test('正文指纹：交付转交说明没有被悄悄删改',()=>{
  const text=fs.readFileSync(path.join(root,DOC),'utf8').replaceAll('\r\n','\n');
  const actual=createHash('sha256').update(text).digest('hex');
  assert.equal(actual,DOC_SHA256,`${DOC} 的正文变了：先对照规则通读，再更新指纹。新值 ${actual}`);
});

test('改坏一次：少一个入口指针、多一个不认识的参数，一致性检查都指名报出来',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cm-handover-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  // --others：还没提交的新文件也要进副本。
  const listed=execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard'],{cwd:root,encoding:'utf8'});
  for(const file of listed.split('\0').filter(file=>file&&fs.existsSync(path.join(root,file)))){
    fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});
    fs.cpSync(path.join(root,file),path.join(dir,file),{verbatimSymlinks:true});
  }
  const breakFile=(file,change)=>{
    const target=path.join(dir,file),before=fs.readFileSync(target,'utf8'),after=change(before);
    assert.notEqual(after,before,`没有改到 ${file}`);
    fs.writeFileSync(target,after);
  };
  breakFile(SKILL,text=>text.split('\n').filter(line=>!line.includes(DOC)).join('\n'));
  breakFile(DOC,text=>text.replace('--unresolved "{清单文件}"','--unresolved "{清单文件}" --bogus x'));
  const result=spawnSync('bash',['scripts/cm-check-runtime.sh'],{cwd:dir,encoding:'utf8',stdio:['ignore','ignore','pipe']});
  assert.equal(result.status,1,result.stderr);
  const lines=result.stderr.split('\n');
  for(const failure of [`FAIL: ${SKILL} no longer points to ${DOC}`,
    'FAIL: cm-delivery.mjs run does not take --bogus, which the hand-over reference passes'])
    assert.ok(lines.includes(failure),`${failure}\n实际输出：\n${result.stderr}`);
});
