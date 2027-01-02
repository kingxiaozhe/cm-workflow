import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {batchMemberRunId} from './cm-ai-batch-drive.mjs';
import {classifyCommit} from './cm-rework-ratio.mjs';

// 启动三个真实驾驶员进程；宿主换成只回一条预设结果的替身，所以这里证明的是驾驶员接线，不证明宿主会走到收尾。
const source=fileURLToPath(new URL('..',import.meta.url));
const temporary=prefix=>fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),prefix)));
const scratch=temporary('cm-rework-drivers-');
after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('GIT_')));

const STAND_IN=`const out=value=>process.stdout.write(JSON.stringify(value)+'\\n');
out({type:'host_ready',sessionId:'fixture',heartbeat:false});
readline.createInterface({input:process.stdin}).on('line',line=>{
  if(JSON.parse(line).requestId==='drive')out({requestId:'drive',result:JSON.parse(process.env.FIXTURE_RESULT)});});`;
function install(name){
  const root=path.join(scratch,name);
  for(const entry of ['scripts','runtime','skills','package.json','VERSION'])fs.cpSync(path.join(source,entry),path.join(root,entry),{recursive:true});
  for(const host of ['cm-ai-host','cm-ai-batch-host','cm-fix-host']){
    const file=path.join(root,'scripts',`${host}.mjs`);
    // 其他模块会引用宿主的导出，所以原文件改名后原样转出，只在作为入口运行时接管。
    fs.renameSync(file,path.join(root,'scripts',`${host}.real.mjs`));
    fs.writeFileSync(file,`import readline from 'node:readline';
import {isEntry} from '../runtime/js/is-entry.mjs';
export * from './${host}.real.mjs';
if(isEntry(import.meta.url)){${STAND_IN}}\n`);
  }
  return root;
}
const wired=install('wired'),plain=install('plain');
// 对照组：同样的驾驶员，提醒函数固定返回零行，等于没有接入。
fs.writeFileSync(path.join(plain,'scripts/cm-rework-ratio.mjs'),'export const reworkReminderLines=()=>[];\n');

const DAY=24*60*60*1000;
// 主线写进 refs/remotes/origin/main：近 7 天 [总数, 返工数]、前 7 天 [总数, 返工数]。
function seedMainline(project,[current,previous]){
  const git=(args,input)=>execFileSync('git',['-C',project,...args],{env:cleanEnv,input,stdio:['pipe','pipe','pipe']});
  if(!fs.existsSync(path.join(project,'.git')))git(['init','-q']);
  const fill=([total,rework],end)=>Array.from({length:total},(_,index)=>({seconds:Math.floor((end-DAY)/1000)-total+index,title:index<rework?'fix: 修':'feat: 加'}));
  const commits=[...fill(previous,Date.now()-7*DAY),...fill(current,Date.now())];
  for(const ref of ['refs/heads/fixture','refs/remotes/origin/main'])
    git(['fast-import','--quiet','--force'],commits.map(({seconds,title})=>
      `commit ${ref}\ncommitter Fixture <fixture@example.invalid> ${seconds} +0000\ndata ${Buffer.byteLength(title)}\n${title}\n`).join(''));
  git(['symbolic-ref','HEAD','refs/heads/fixture']);
}

const learned={application:{status:'no_relevant_lesson',note:null},retrospective:{status:'no_new_lesson',candidates:[],reason:null}};
const develop={status:'succeeded',value:{outcome:'implemented',...learned},edits:{'target.mjs':'target.txt'}};
const json=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};

function specification(root){
  const specsDir=path.join(root,'specs'),codeProject=path.join(root,'app'),feature='1.work';
  fs.mkdirSync(path.join(specsDir,feature),{recursive:true});fs.mkdirSync(codeProject);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,name),'# Fixture\n');
  fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: fixture\n  - 范围: `target.mjs`\n');
  json(path.join(specsDir,'.cm-specs-status'),{status:'approved',features:[feature],specFiles:buildManifest(specsDir)});
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Fixture\n');
  json(path.join(root,'review.json'),{model:'fixture',disabledSkills:[],preflight:{passed:true,cli_model:'fixture',prompt_transport:'stdin',
    config_fingerprint:configFingerprint({cwd:codeProject,model:'fixture'})}});
  return {specsDir,codeProject,feature};
}
const task={scope:['target.mjs'],requirements:['requirements.md']};
const checks=[{id:'syntax',command:[process.execPath,'--check','target.mjs']}];
const DRIVERS={
  'cm-ai':{script:'cm-ai-drive.mjs',prepare(root){
    const {specsDir,codeProject,feature}=specification(root);
    json(path.join(root,'run.json'),{version:1,specsDir,codeProject,feature,...task,
      identity:{repositoryId:'fixture',runId:'fixture-run',taskId:'T-001',attempt:1}});
    json(path.join(root,'answers/develop.json'),develop);fs.writeFileSync(path.join(root,'answers/target.txt'),'export default 1;\n');
    return {codeProject,plan:{config:'run.json',permissions:['--review-config','review.json'],checks}};
  }},
  batch:{script:'cm-ai-batch-drive.mjs',prepare(root,operation){
    const {specsDir,codeProject,feature}=specification(root),key=`${feature}/T-001`,answers=path.join(root,'answers',key);
    json(path.join(root,'batch.json'),{batch:{version:1,repositoryId:'fixture',batchId:'fixture-batch',specsDir,codeProject,
      tasks:[{feature,taskId:'T-001',...task}]},workflows:{[key]:null}});
    json(path.join(answers,'develop.json'),develop);fs.writeFileSync(path.join(answers,'target.txt'),'export default 1;\n');
    // 批次查状态要求成员存档已存在；宿主是替身，放占位内容即可。
    if(operation==='status')json(path.join(specsDir,'.reviews/.execution',batchMemberRunId('fixture-batch',key),'state.json'),{});
    return {codeProject,plan:{config:'batch.json',permissions:['--review-config','review.json'],checks:{[key]:checks}}};
  }},
  'cm-fix':{script:'cm-fix-drive.mjs',prepare(root){
    const codeProject=path.join(root,'app');fs.mkdirSync(codeProject);
    for(const name of ['value.mjs','red.mjs','existing.mjs'])fs.writeFileSync(path.join(codeProject,name),'export default 1;\n');
    const failing={cwd:codeProject,command:[process.execPath,'red.mjs'],expectedFailure:{exitCode:1,outputIncludes:'BUG'},timeoutMs:2000};
    json(path.join(root,'fix.json'),{identity:{repositoryId:'fixture',runId:'fixture-fix',taskId:'T-FIX-fixture',attempt:1},defect:'fixture',
      reproduction:failing,redTest:{...failing,testFiles:['red.mjs']},
      baseline:{cwd:codeProject,testFiles:['existing.mjs'],commands:[{id:'existing',command:[process.execPath,'existing.mjs']}],timeoutMs:2000}});
    json(path.join(root,'answers/learning.json'),{status:'applied',summary:'fixture'});
    json(path.join(root,'answers/diagnosis.json'),{status:'diagnosed',rootCause:'fixture',affectedPaths:['value.mjs'],plan:'fixture',
      crossLayer:false,affectedModules:['value'],investigation:{discardedAlternatives:[],boundaryAnalysis:null}});
    return {codeProject,plan:{config:'fix.json',cwd:codeProject,permissions:[]}};
  }},
};

const OVER=[[52,28],[42,22]];
const REMINDER='[drive] 返工比例提醒（请转告用户）：近 7 天主线 52 次提交里有 28 次是修复或撤回，占 53.8%，超过上限 50%；前 7 天占 52.4%（42 次里 22 次），上升 1.4 个百分点。';

// 同一份输入分别交给接入和未接入的驾驶员，返回两边的退出码与输出。
async function drive({surface,result,operation='advance',history=OVER,searchPath=null}){
  const root=fs.mkdtempSync(path.join(scratch,'case-')),{script,prepare}=DRIVERS[surface];
  const {codeProject,plan}=prepare(root,operation);
  if(history)seedMainline(codeProject,history);
  json(path.join(root,'plan.json'),{mode:'create',hostContext:'fixture-host',answers:'answers',...plan});
  const run=install=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path.join(install,'scripts',script),'--plan',path.join(root,'plan.json'),operation],{stdio:['ignore','pipe','pipe'],
      env:{...cleanEnv,...(searchPath?{PATH:searchPath}:{}),CM_AI_REVIEW_ACCOUNTING:'off',CM_WORKFLOW_HOME:path.join(root,'home'),
        CM_WORKFLOW_LOG_HOME:path.join(root,'logs'),FIXTURE_RESULT:JSON.stringify(result)}});
    let stdout='',stderr='';child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
    const started=performance.now();
    child.once('error',reject);child.once('close',status=>resolve({status,stdout,stderr,elapsed:performance.now()-started}));
  });
  const [connected,original]=[await run(wired),await run(plain)];
  assert.ok(original.stdout,`驾驶员没有输出结果：${original.stderr}`);
  assert.deepEqual(JSON.parse(original.stdout).result,result,`替身结果没有走到最后：${original.stderr}`);
  assert.deepEqual([connected.status,connected.stdout],[original.status,original.stdout],'标准输出和退出码必须与没有接入时相同');
  assert.doesNotMatch(original.stderr,/返工比例/);
  return {...connected,baseline:original.elapsed,reminders:connected.stderr.split('\n').filter(line=>line.includes('返工比例'))};
}

const NEXT={workflow:'cm-ai',state:'fixture_completed',outcome:'refreshed',pendingAction:'start_next_task'};
const DONE={workflow:'cm-ai',state:'run_done',outcome:'completed'};
const FIXED={stage:'completed',completionEligible:true};
const FINISHES=[['单任务做完转下一个任务','cm-ai',NEXT],['单任务走到 run_done','cm-ai',DONE],
  ['批次全部做完','batch',{...NEXT,batchComplete:true}],['批次走到 run_done','batch',DONE],['修 bug 流程完成','cm-fix',FIXED]];
const LAST={'cm-ai':NEXT,batch:DONE,'cm-fix':FIXED};
const cases=(name,list)=>test(name,{concurrency:4},async t=>{await Promise.all(list.map(([title,action])=>t.test(title,action)));});
const quiet=options=>async()=>{assert.deepEqual((await drive(options)).reminders,[]);};

cases('收尾且超过上限时恰好多一行提醒',FINISHES.map(([title,surface,result])=>[title,async()=>{
  assert.deepEqual((await drive({surface,result})).reminders,[REMINDER]);
}]));

test('显示值等于上限时，提醒也写略高于',async()=>{
  const {reminders}=await drive({surface:'cm-fix',result:FIXED,history:[[1001,501],[4,1]]});
  assert.deepEqual(reminders,['[drive] 返工比例提醒（请转告用户）：近 7 天主线 1001 次提交里有 501 次是修复或撤回，占比略高于上限 50%；前 7 天只有 4 次提交，不作比较。']);
});

cases('没到收尾、只查状态、被拒绝时不出声',[
  ['单任务等修改',quiet({surface:'cm-ai',result:{workflow:'cm-ai',state:'changes_requested',outcome:'awaiting',pendingAction:'resume'}})],
  ['批次中途转下一个成员',quiet({surface:'batch',result:NEXT})],
  ['修 bug 还不能完成',quiet({surface:'cm-fix',result:{stage:'completed',completionEligible:false}})],
  ...Object.entries(LAST).flatMap(([surface,result])=>[
    [`${surface} 对已完成的运行查状态`,quiet({surface,result,operation:'status'})],
    [`${surface} 请求被拒绝`,quiet({surface,result:{...result,outcome:'rejected'}})]]),
]);

const empty=path.join(scratch,'no-git');fs.mkdirSync(empty);
const sleeping=path.join(scratch,'slow-git');fs.mkdirSync(sleeping);
// 驾驶员自己也会调用 git，只让本功能独有的那次读取睡住，其余照常。
const realGit=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
fs.writeFileSync(path.join(sleeping,'git'),`#!/bin/sh
case "$*" in *--max-count=2001*) exec /bin/sleep 30;; esac
exec '${realGit}' "$@"\n`,{mode:0o755});
const finished=surface=>({surface,result:LAST[surface]});
cases('收尾但不该提醒时不出声',[
  ['正好 50%',quiet({...finished('cm-ai'),history:[[10,5],[8,2]]})],
  ['近 7 天只有 4 次',quiet({...finished('batch'),history:[[4,4],[8,2]]})],
  ['目录不是 Git 仓库',quiet({...finished('cm-fix'),history:null})],
  ['找不到 git',quiet({...finished('cm-ai'),searchPath:empty})],
  ['git 睡住',async()=>{
    const {reminders,elapsed,baseline}=await drive({...finished('batch'),searchPath:`${sleeping}${path.delimiter}${process.env.PATH}`});
    assert.deepEqual(reminders,[]);
    // 假 git 会睡 30 秒；只多等约 2 秒说明是按预算停下的，不是等它睡醒。
    assert.ok(elapsed>=1900&&elapsed-baseline<15000,`${elapsed} ${baseline}`);
  }],
]);

test('使用手册的九种样例都判为返工，并写明两条局限',()=>{
  const guide=fs.readFileSync(path.join(source,'docs/user-guide.md'),'utf8');
  const section=guide.split('\n### ').find(part=>part.startsWith('看最近一周是不是修得比做得多'));
  assert.ok(section,'使用手册缺少返工比例一节');
  const samples=[...section.matchAll(/^\| ([①-⑨]) \|.*\| `([^`]+)` \|$/gm)];
  assert.equal(samples.map(([,number])=>number).join(''),'①②③④⑤⑥⑦⑧⑨');
  for(const [,number,title] of samples)assert.equal(classifyCommit(title),'rework',`${number} ${title}`);
  assert.match(section,/撤回一次撤回[^\n]*仍算返工/);
  assert.match(section,/主线改过名而 `origin\/HEAD` 没更新时，自动提醒不会出声/);
});
