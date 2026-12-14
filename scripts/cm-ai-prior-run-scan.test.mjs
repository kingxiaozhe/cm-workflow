// 新运行创建时核对「本任务旧运行开工后改过的代码」。2026-12-14 Wue 实例：同一 specs 下一份
// cm-fix 旧运行存有两条超过 1 MiB 的压缩记录，完整读取以 limit_exceeded 失败，结果所有新运行
// （与那份修复毫无关系的功能任务）都建不起来。别的任务的存档只看第一条记录就跳过；
// 本任务的旧运行仍整份读取，读不了照旧报错。
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {assertNoUnrecordedPriorCode} from '../runtime/js/cm-ai/reviewed-evidence-supersede.mjs';
import {isSupportedExecutionPlatform} from '../runtime/js/cm-ai/execution-platform.mjs';

const test=(name,fn)=>nodeTest(name,{skip:!isSupportedExecutionPlatform()},fn);
const FEATURE='18.daily-brief';

function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prior-scan-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs'),codeProject=path.join(root,'code');
  fs.mkdirSync(path.join(specsDir,FEATURE),{recursive:true});fs.mkdirSync(codeProject);
  const tasksPath=path.join(specsDir,FEATURE,'tasks.md');fs.writeFileSync(tasksPath,'- [ ] T-001: fixture\n');
  fs.mkdirSync(path.join(specsDir,'.reviews','.execution'),{recursive:true,mode:0o700});
  const task={specsDir,codeProject,feature:FEATURE,tasksPath,identity:{repositoryId:'wue',runId:'db-T001-new',taskId:'T-001',attempt:1}};
  // 一份完整读取必失败的存档：storageEncoding 指向的第 2 条记录并不是合法压缩载荷。
  const unreadable=(runId,first)=>{
    const dir=path.join(specsDir,'.reviews','.execution',runId);fs.mkdirSync(dir,{mode:0o700});
    const state={version:2,identity:{repositoryId:'wue',runId},fingerprints:{workflow:'0'.repeat(64),config:'0'.repeat(64),inputs:'0'.repeat(64)},
      createdBy:{version:1,release:'0.27.2'},records:[{seq:1,kind:'intent',id:'r1',payload:first},{seq:2,kind:'intent',id:'r2',payload:{kind:'broken'}}],
      revision:'0'.repeat(64),storageEncoding:{version:1,kind:'cm-fix-review-payloads-v1',records:[2]}};
    fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state)+'\n',{mode:0o600});
  };
  return {task,unreadable};
}

test('读不了的别家旧存档（cm-fix 运行）不挡本任务新运行的创建',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('fix-notify-complete-bg3',{workflow:'cm-fix-stages-v1'});
  assert.doesNotThrow(()=>assertNoUnrecordedPriorCode(task));
});

test('读不了的别的任务旧运行同样跳过',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('db-T002',{version:3,config:{identity:{taskId:'T-002'},taskLearning:{feature:FEATURE},root:task.codeProject,
    completion:{owner:{tasksPath:task.tasksPath}}}});
  assert.doesNotThrow(()=>assertNoUnrecordedPriorCode(task));
});

test('本任务的旧运行读不了时照旧报错，不放松核对',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('db-T001-old',{version:3,config:{identity:{taskId:'T-001'},taskLearning:{feature:FEATURE},root:task.codeProject,
    completion:{owner:{tasksPath:task.tasksPath}}}});
  assert.throws(()=>assertNoUnrecordedPriorCode(task));
});

test('第一条记录看不出归属（不是对象、整份不是 JSON）时照旧完整读取并报错',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('odd-first',null);
  assert.throws(()=>assertNoUnrecordedPriorCode(task));
  fs.rmSync(path.join(task.specsDir,'.reviews','.execution','odd-first'),{recursive:true});
  const dir=path.join(task.specsDir,'.reviews','.execution','not-json');fs.mkdirSync(dir,{mode:0o700});
  fs.writeFileSync(path.join(dir,'state.json'),'{not json',{mode:0o600});
  assert.throws(()=>assertNoUnrecordedPriorCode(task));
});
