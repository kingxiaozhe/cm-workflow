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

// 外部模型串行守卫（acquireExternalRunGuard）同理：它只管同一代码根，别的代码根的旧运行
// 只看第一条记录就跳过——不整份解码，也不对已删掉的旧工作区路径取真实路径（以前抛 ENOENT，
// 只报 host_launch_failed，2026-12-14 Wue 实例：旧运行的工作区 wue-repeat 已删）。
import {acquireExternalRunGuard} from '../runtime/js/cm-ai/external-run-guard.mjs';
const fixFirst=cwd=>({workflow:'cm-fix-stages-v1',configuration:{reproduction:{cwd}}});
const aiFirst=root=>({version:3,config:{root,identity:{taskId:'T-009'}}});
const guard=task=>acquireExternalRunGuard({specsDir:task.specsDir,codeProject:task.codeProject,identity:task.identity,feature:FEATURE});

test('串行守卫：别的代码根的旧运行读不了、或旧工作区已删，都不挡新运行',t=>{
  const {task,unreadable}=fixture(t);
  const other=path.join(path.dirname(task.codeProject),'other');fs.mkdirSync(other);
  unreadable('fix-deleted-worktree',fixFirst(path.join(path.dirname(task.codeProject),'deleted-worktree')));
  unreadable('fix-other-root',fixFirst(other));
  unreadable('ai-other-root',aiFirst(other));
  const lease=guard(task);lease.close();
});

test('串行守卫：本代码根的旧运行读不了照旧报错',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('fix-same-root',fixFirst(task.codeProject));
  assert.throws(()=>guard(task));
});

test('串行守卫：本代码根的 cm-ai 旧运行、看不出代码根的旧运行读不了照旧报错',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('ai-same-root',aiFirst(task.codeProject));
  assert.throws(()=>guard(task));
  fs.rmSync(path.join(task.specsDir,'.reviews','.execution','ai-same-root'),{recursive:true});
  unreadable('no-root',{version:3,config:{}});
  assert.throws(()=>guard(task));
});

test('第一条记录是数字、或存档是符号链接时，两处都照旧完整读取并报错',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('number-first',42);
  assert.throws(()=>assertNoUnrecordedPriorCode(task));
  assert.throws(()=>guard(task));
  fs.rmSync(path.join(task.specsDir,'.reviews','.execution','number-first'),{recursive:true});
  unreadable('real',{workflow:'cm-fix-stages-v1'});
  const dir=path.join(task.specsDir,'.reviews','.execution','linked');fs.mkdirSync(dir,{mode:0o700});
  fs.symlinkSync(path.join(task.specsDir,'.reviews','.execution','real','state.json'),path.join(dir,'state.json'));
  assert.throws(()=>assertNoUnrecordedPriorCode(task));
  assert.throws(()=>guard(task));
});

// 重开（supersede）找旧运行时同理：2026-12-14 Wue 规格 18 T-006 重开实例，上面那份读不了的
// cm-fix 存档让 --supersede-reviewed-evidence 的新运行以 limit_exceeded 建不起来。
// 别的任务、别的功能的存档只看第一条记录就跳过；本任务的旧运行仍整份读取。
import {prepareReviewedEvidenceSupersession} from '../runtime/js/cm-ai/reviewed-evidence-supersede.mjs';
const supersede=task=>prepareReviewedEvidenceSupersession({...task,reason:'fixture'});

test('重开：读不了的别家旧存档不挡路，照常报「没有同 feature、task 的旧运行」',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('fix-notify-complete-bg3',{workflow:'cm-fix-stages-v1'});
  unreadable('db-T002',{version:3,config:{identity:{taskId:'T-002'},taskLearning:{feature:FEATURE}}});
  unreadable('other-feature',{version:3,config:{identity:{taskId:'T-001'},taskLearning:{feature:'17.other'}}});
  assert.throws(()=>supersede(task),error=>/没有同 feature、task 的旧运行/.test(error.reason));
});

test('重开：本任务的旧运行、看不出归属的存档读不了时照旧报错',t=>{
  const {task,unreadable}=fixture(t);
  unreadable('db-T001-old',{version:3,config:{identity:{taskId:'T-001'},taskLearning:{feature:FEATURE}}});
  assert.throws(()=>supersede(task),error=>!/没有同 feature、task 的旧运行/.test(error.reason??''));
  fs.rmSync(path.join(task.specsDir,'.reviews','.execution','db-T001-old'),{recursive:true});
  unreadable('odd-first',null);
  assert.throws(()=>supersede(task),error=>!/没有同 feature、task 的旧运行/.test(error.reason??''));
});
