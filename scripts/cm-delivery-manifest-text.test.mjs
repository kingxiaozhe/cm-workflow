// The text output of cm-delivery.mjs manifest: every unfinished run keeps its line and gets one
// more with the facts its journal records, the runs of the other repository ids follow in a
// section of their own, and no string from a journal can split one of these added lines; the
// lines that were there before print such strings as they always did. The runs of both ids are
// written by the real runner; states no run writes on demand are resealed copies of those
// journals that still pass readExecutionSnapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {openControlRun,inspectRunHistory} from './cm-ai-run.mjs';
import {lines} from './cm-delivery.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {buildDeliveryManifest} from '../runtime/js/cm-ai/delivery-manifest.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

process.env.CM_WORKFLOW_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'cm-manifest-text-home-'));
process.on('exit',()=>fs.rmSync(process.env.CM_WORKFLOW_HOME,{recursive:true,force:true}));
const DELIVERY=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
const APP='app',OTHER='other-app',FEATURE='1.work',REPORT='.reviews/work-T-001-r2.md';
const FACTS='  存档事实：',UNREAD=`${FACTS}代码目录 读不出；范围 读不出；已提交完成 读不出；审查 读不出`;
const OTHERS=count=>`别的仓库编号的未完成运行 ${count} 个：`;
const storeFile=(specsDir,runId)=>path.join(specsDir,'.reviews','.execution',runId,'state.json');

// Everything under a directory, files by content.
function contents(root){
  const seen={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    const file=path.join(entry.parentPath,entry.name);
    seen[path.relative(root,file)]=entry.isFile()?createHash('sha256').update(fs.readFileSync(file)).digest('hex'):'not a file';
  }
  return seen;
}
// Every manifest read in this file goes through here, the first one included; root holds the
// specs root and every code directory.
function readingOnly({root},read){
  const before=contents(root),result=read();
  assert.deepEqual(contents(root),before,'the manifest reads only');
  return result;
}
// The lines the command prints, for one repository id when it is named.
const shown=(place,repositoryId)=>readingOnly(place,()=>{
  const ran=spawnSync(process.execPath,[DELIVERY,'manifest','--specs',place.specsDir,'--code-project',place.codeProject,...repositoryId?['--repository',repositoryId]:[]],{encoding:'utf8'});
  assert.equal(ran.status,0,ran.stderr);assert.ok(ran.stdout.endsWith('\n'));
  return ran.stdout.slice(0,-1).split('\n');
});
// The one line after the only line that starts with `start`.
function factsAfter(output,start){
  const at=output.flatMap((line,index)=>line.startsWith(start)?[index]:[]);
  assert.equal(at.length,1,`${start}\n${output.join('\n')}`);
  return output[at[0]+1];
}

function workspace(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-manifest-text-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const codeProject=path.join(root,'app'),specsDir=path.join(root,'specs');
  for(const directory of [codeProject,path.join(specsDir,FEATURE)])fs.mkdirSync(directory,{recursive:true});
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,FEATURE,name),'# Synthetic fixture\n');
  fs.writeFileSync(path.join(specsDir,FEATURE,'tasks.md'),'- [ ] T-001: synthetic local task\n- [ ] T-002: another synthetic task\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[FEATURE],specFiles:buildManifest(specsDir)}));
  return {root,codeProject,specsDir};
}
// One real task run in a worktree of its own. verdicts: what the reviewer answers per round;
// none: the run stops waiting for its first review, or is cancelled there. supersedes: the
// stopped run this one replaces, in the same worktree.
async function realRun({root,specsDir},{repositoryId,runId,taskId,verdicts,cancelled=false,supersedes=null}){
  const worktree=supersedes?.worktree??path.join(root,`worktree-${runId}`),file='part-a.mjs',identity={repositoryId,runId,taskId,attempt:1};
  fs.mkdirSync(worktree,{recursive:true});
  fs.writeFileSync(path.join(worktree,'requirements.md'),'# Synthetic fixture\n');
  fs.writeFileSync(path.join(worktree,file),'export const value = 0;\n');
  let developed=0;
  const definition={version:1,codeProject:worktree,specsDir,feature:FEATURE,identity,scope:[file],requirements:['requirements.md']};
  const rerun=supersedes?{supersedeReason:'重跑合成任务',supersedeTarget:inspectRunHistory(supersedes.definition).supersedeTarget,acceptSupersededCodeDrift:true}:{};
  const run=await openControlRun(definition,'create',{
    configuration:{kind:'manifest-text-fixture',controlPolicy:{version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'}},
    timeoutMs:10000,excludedContexts:['host'],
    developer:{provider:'codex',requestedModel:'fixture',contextId:'author',run:createCodexDeveloperRun({requestedModel:'fixture',worker:async()=>{
      fs.writeFileSync(path.join(worktree,file),`export const value = ${++developed};\n`);
      return {status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
        retrospective:{status:'no_new_lesson',candidates:[],reason:null}}};}})},
    check:async()=>[{id:'local',command:['fixture'],outcome:'passed',exitCode:0,evidence:'synthetic passed check'}],
    reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-1','review-2'],run:async({identity:{attempt},payload:{reviewPackage}},{onEvent})=>{
        for(const event of [{event:'thread.started',provider_thread:`review-thread-${attempt}`},{event:'turn.started',item_type:null},
          {event:'item.completed',item_type:'agent_message'},{event:'turn.completed',item_type:null},
          {event:'process_closed',exit_code:0,signal:null,timed_out:false}])onEvent(event);
        const verdict=verdicts[attempt-1];
        return {status:'succeeded',value:{verdict,packageDigest:reviewPackage.packageDigest,examinedPaths:reviewPaths(reviewPackage),
          findings:verdict==='approved'?[]:[{id:'F1',severity:'P2',path:file,message:'Synthetic repair',evidence:'First implementation'}],
          summary:'Synthetic independent review'}};}}],
    reviewInvocation:{developerThreadId:'author',excludedThreadIds:['host']}},rerun);
  try{
    let result=await run.controlHost.handle({version:2,operation:'start',requestId:'start',identity});
    if(verdicts.length)result=await run.controlHost.handle({version:2,operation:'advance',requestId:'advance',identity});
    assert.equal(result.state,verdicts.length?'fixture_completed':'awaiting_review',JSON.stringify(result));
    if(cancelled)assert.equal((await run.controlHost.handle({version:2,operation:'cancel',requestId:'cancel',identity})).code,'cancelled');
  }finally{run.close();}
  return {runId,worktree,definition};
}
// A copy of a real journal under another run id with something changed, resealed the way the
// store seals it and still accepted by readExecutionSnapshot.
function resealedCopy({specsDir},from,runId,change){
  const {revision,...store}=JSON.parse(fs.readFileSync(storeFile(specsDir,from),'utf8'));
  store.identity={...store.identity,runId};change(store.records);
  store.records.forEach((record,index)=>{
    const {digest:dropped,...body}=record;body.seq=index+1;body.previousDigest=index?store.records[index-1].digest:null;
    store.records[index]={...body,digest:digest(body)};
  });
  writeStore(specsDir,runId,JSON.stringify({...store,revision:digest(store)})+'\n');
  readExecutionSnapshot({specsRoot:specsDir,identity:store.identity});
}
function writeStore(specsDir,runId,text){
  fs.mkdirSync(path.dirname(storeFile(specsDir,runId)),{recursive:true,mode:0o700});fs.writeFileSync(storeFile(specsDir,runId),text,{mode:0o600});
}

test('TC-019 every unfinished run keeps its line and gets its facts, other repository ids follow in their own section',async t=>{
  const place=workspace(t),{specsDir,codeProject}=place;
  const merged=await realRun(place,{repositoryId:APP,runId:'app-run-1',taskId:'T-001',verdicts:['changes_requested','approved']});
  const open=await realRun(place,{repositoryId:OTHER,runId:'other-run-1',taskId:'T-002',verdicts:[]});
  // Its worktree is gone, so the completed run cannot be replayed and is listed as unfinished.
  fs.rmSync(merged.worktree,{recursive:true});
  writeStore(specsDir,'aa-nameless','{"version":2,"identity":{"repo');

  const appRow='未完成或未计入的运行：T-001 unreadable/root_missing（它的工作区已删除，存档无法回放）';
  const appFacts=`${FACTS}代码目录 ${JSON.stringify(merged.worktree)}；范围 2 个文件，扩充 0 次；已提交完成 有；审查 最后一次是第 2 轮，结论通过，问题原文 "${REPORT}"（在），历史上被打回过`;
  const otherFacts=`${FACTS}代码目录 ${JSON.stringify(open.worktree)}；范围 2 个文件，扩充 0 次；已提交完成 无；审查 没有审查记录`;
  const nameless='未完成或未计入的运行：aa-nameless unreadable';
  // Two files in scope: the task's one and AGENTS.md, where a run writes its lessons back.
  // The whole output: the lines there were before, in their order, and the new ones between them.
  const head=id=>[`交付清单（只读）：${codeProject}`,`仓库编号：${id}`,'已审交付 0 个，审过的文件 0 个'];
  const tail=[`功能 ${FEATURE}：完成 1/2，未完成 T-002`,'规格文件与批准时一致（3 个）',
    '清单不完整，不能当作全貌：有运行存档却没有运行日志（QA 结果、修复运行的收尾、批次合并记录、运行的收尾记录都来自它）；有运行的存档读不了'];
  assert.deepEqual(shown(place,APP),[...head(APP),appRow,appFacts,nameless,UNREAD,
    OTHERS(1),'- 仓库编号 "other-app"："T-002" awaiting_review',otherFacts,...tail]);
  assert.deepEqual(shown(place,OTHER),[...head(OTHER),'未完成或未计入的运行：T-002 awaiting_review',otherFacts,nameless,UNREAD,
    OTHERS(1),'- 仓库编号 "app"："T-001" unreadable/root_missing（它的工作区已删除，存档无法回放）',appFacts,...tail]);

  // Every state a fact can have. Copies of the completed run, listed by their run's task id.
  const last=(records,change)=>{for(const {payload} of records)if(payload.checkpoint?.receipts.length)change(payload.checkpoint.receipts.at(-1));};
  const variant=(taskId,change)=>resealedCopy(place,merged.runId,`copy-${taskId}`,records=>{records[0].payload.config.identity.taskId=taskId;change(records);});
  const append=(records,payload)=>records.push({...records.at(-1),id:`runner.extra.${records.length+1}`,payload});
  variant('T-101',()=>{});
  variant('T-102',records=>append(records,{type:'review-continuation-authorized'}));
  variant('T-103',records=>last(records,receipt=>{receipt.result.verdict='blocked';}));
  variant('T-104',records=>last(records,receipt=>{receipt.result.verdict='changes_requested';}));
  variant('T-105',records=>{append(records,{type:'scope-revised',scope:['part-a.mjs','part-b.mjs']});});
  variant('T-106',records=>last(records,receipt=>{receipt.result.verdict='fine';}));
  variant('T-107',records=>{for(const {payload} of records){if(payload.inspection?.review)payload.inspection.review.verdict='approved';
    for(const receipt of payload.checkpoint?.receipts??[])receipt.result.verdict='approved';}});
  // A cm-fix run: its journal never records a commit, and only its root cause was turned down.
  const fix=(runId,results)=>resealedCopy(place,merged.runId,runId,records=>{
    const row=records[0];
    records.splice(0,records.length,{...row,payload:{workflow:'cm-fix-stages-v1',identity:{repositoryId:APP,runId,taskId:'T-FIX-value',attempt:1},
      configuration:{reproduction:{cwd:'/work/fix'},repair:{scope:['value.mjs']}}}},
    ...results.map(id=>({...row,id,kind:'result',payload:{observation:{result:{status:'succeeded',value:{verdict:'changes_requested'}}}}})));
  });
  fix('fix-open',[]);fix('fix-cause',['fix-cause-result']);
  const output=shown(place,APP),facts=name=>factsAfter(output,`未完成或未计入的运行：${name} `);
  const review=name=>facts(name).split('；审查 ')[1];
  assert.equal(review('T-101'),'最后一次是第 2 轮，结论通过，问题原文 ".reviews/work-T-101-r2.md"（不在），历史上被打回过');
  assert.equal(review('T-102'),'最后一次是第 2 轮，结论通过，问题原文读不出，历史上被打回过');
  assert.match(review('T-103'),/^最后一次是第 2 轮，结论阻断，/);
  assert.match(review('T-104'),/^最后一次是第 2 轮，结论要求修改，/);
  assert.match(facts('T-105'),/；范围 3 个文件，扩充 1 次；/);
  assert.equal(review('T-106'),'读不出');assert.match(facts('T-106'),/；已提交完成 有；/);
  assert.match(review('T-107'),/，历史上没有被打回过$/);
  const fixFacts=`${FACTS}代码目录 "/work/fix"；范围 1 个文件，扩充 0 次；已提交完成 不适用；审查 没有审查记录`;
  assert.equal(facts('fix-open'),fixFacts);
  assert.equal(facts('fix-cause'),`${fixFacts}，但根因审查被打回过`);
  // One fact line per run, and each run once, whichever id is named.
  for(const id of [APP,OTHER]){
    const all=shown(place,id),rows=readingOnly(place,()=>buildDeliveryManifest({specsDir,codeProject,repositoryId:id})).otherRunsAllRepositories;
    assert.equal(rows.length,12);
    assert.equal(all.filter(line=>line.startsWith(FACTS)).length,rows.length);
    assert.equal(all.join('\n').split('aa-nameless').length-1,1);
    assert.ok(all.findIndex(line=>line.includes('aa-nameless'))<all.findIndex(line=>line.startsWith('别的仓库编号的未完成运行')));
  }
});

test('TC-019 a recorded directory with a line break reads as unreadable, one with quotes and backslashes is shown as a JSON string on its line',async t=>{
  const place=workspace(t),{specsDir,codeProject}=place;
  await realRun(place,{repositoryId:APP,runId:'app-run-1',taskId:'T-001',verdicts:['approved']});
  await realRun(place,{repositoryId:OTHER,runId:'other-run-1',taskId:'T-002',verdicts:[]});
  writeStore(specsDir,'aa-nameless','{"version":2,"identity":{"repo');
  // The two runs themselves record these directories; both journals are resealed in place.
  const recordRoot=(runId,root)=>resealedCopy(place,runId,runId,([{payload:{config}}])=>{config.root=root;});
  recordRoot('app-run-1','/work/a\n未完成或未计入的运行：T-999 forged');recordRoot('other-run-1','/work/a"b\\c');
  const gone='unreadable/root_missing（它的工作区已删除，存档无法回放）',nameless=['未完成或未计入的运行：aa-nameless unreadable',UNREAD];
  const appFacts=`${FACTS}代码目录 读不出；范围 2 个文件，扩充 0 次；已提交完成 有；审查 最后一次是第 1 轮，结论通过，问题原文 ".reviews/work-T-001-r1.md"（在），历史上没有被打回过`;
  const otherFacts=String.raw`  存档事实：代码目录 "/work/a\"b\\c"；范围 2 个文件，扩充 0 次；已提交完成 无；审查 没有审查记录`;
  // Everything between the three lines of the head and the three of the tail: no line is added.
  for(const [id,expected] of [
    [APP,[`未完成或未计入的运行：T-001 ${gone}`,appFacts,...nameless,OTHERS(1),`- 仓库编号 "other-app"："T-002" ${gone}`,otherFacts]],
    [OTHER,[`未完成或未计入的运行：T-002 ${gone}`,otherFacts,...nameless,OTHERS(1),`- 仓库编号 "app"："T-001" ${gone}`,appFacts]]]){
    const output=shown(place,id);
    assert.deepEqual(output.slice(3,-3),expected,id);
    assert.equal(output.length,13,id);
    assert.equal(output[0],`交付清单（只读）：${codeProject}`);assert.match(output.at(-3),/^功能 1\.work：/);
  }
});

test('TC-019 a run replaced by a rerun is marked in its own line and in the section on other repositories',async t=>{
  const place=workspace(t);
  const stopped=await realRun(place,{repositoryId:APP,runId:'app-run-1',taskId:'T-001',verdicts:[],cancelled:true});
  await realRun(place,{repositoryId:APP,runId:'app-run-2',taskId:'T-001',verdicts:['approved'],supersedes:stopped});
  await realRun(place,{repositoryId:OTHER,runId:'other-run-1',taskId:'T-002',verdicts:[]});
  const own=shown(place,APP),other=shown(place,OTHER);
  assert.ok(factsAfter(own,'未完成或未计入的运行：T-001 cancelled/cancelled（已被取代）').startsWith(FACTS));
  assert.ok(factsAfter(other,'- 仓库编号 "app"："T-001" cancelled/cancelled（已被取代）').startsWith(FACTS));
  // Only that run carries the mark.
  for(const output of [own,other])assert.equal(output.filter(line=>line.includes('（已被取代）')).length,1);
});

test('TC-019 no string from a journal splits an added line, and the lines from before stay as they were',async t=>{
  const place=workspace(t),{specsDir,codeProject}=place;
  const real=await realRun(place,{repositoryId:APP,runId:'app-run-1',taskId:'T-001',verdicts:['approved']});
  await realRun(place,{repositoryId:OTHER,runId:'other-run-1',taskId:'T-002',verdicts:[]});
  fs.rmSync(real.worktree,{recursive:true});
  const forged='未完成或未计入的运行：T-999 forged',before={[APP]:shown(place,APP).length,[OTHER]:shown(place,OTHER).length};
  const copy=(runId,change)=>resealedCopy(place,real.runId,runId,([{payload:{config}}])=>change(config));
  // A line break makes the recorded directory unreadable; other separators only get escaped.
  copy('root-newline',config=>{config.identity.taskId='T-201';config.root=`/work/a\n${forged}`;});
  copy('root-separator',config=>{config.identity.taskId='T-202';config.root=`/work/a\u2028b\u2029c\u0085d\u009be`;});
  // Each copy adds its own line and one with its facts, and nothing else, in either section.
  for(const [id,start] of [[APP,task=>`未完成或未计入的运行：${task} `],[OTHER,task=>`- 仓库编号 "app"："${task}" `]]){
    const output=shown(place,id);
    assert.equal(output.length,before[id]+4,id);
    assert.match(factsAfter(output,start('T-201')),/^ {2}存档事实：代码目录 读不出；范围 2 个文件/);
    assert.ok(factsAfter(output,start('T-202')).startsWith(`${FACTS}代码目录 "/work/a\\u2028b\\u2029c\\u0085d\\u009be"；`));
    assert.ok(output.every(line=>!line.startsWith(forged)));
    assert.doesNotMatch(output.join(''),/[\p{Cc}\p{Zl}\p{Zp}]/u);
  }
  // A task id and a repository id with a line break, in the section on other repositories.
  copy('task-newline',config=>{config.identity.taskId=`T-203\n${forged}`;});
  writeStore(specsDir,'id-newline',JSON.stringify({version:2,identity:{repositoryId:`x\n${forged}\u2028`}}));
  let output=shown(place,OTHER);
  assert.equal(output.length,before[OTHER]+8);assert.ok(output.includes(OTHERS(5)));
  assert.equal(factsAfter(output,`- 仓库编号 "x\\n${forged}\\u2028"："id-newline" unreadable`),UNREAD);
  assert.ok(factsAfter(output,`- 仓库编号 "app"："T-203\\n${forged}" `).startsWith(FACTS));
  assert.ok(output.every(line=>!line.startsWith(forged)));

  // The lines from before keep printing journal strings raw, line break included: a run's task
  // id, a feature named by a journal, and the repository id when it is the only one.
  copy('feature-newline',config=>{config.identity.taskId='T-204';config.completion.owner.tasksPath=`/work/1.a\nb\u2028/tasks.md`;});
  output=shown(place,APP);
  const at=output.indexOf('未完成或未计入的运行：T-203');
  assert.equal(output[at+1],`${forged} unreadable/root_missing（它的工作区已删除，存档无法回放）`);
  assert.ok(output[at+2].startsWith(FACTS));
  assert.ok(output.join('\n').includes('\n功能 1.a\nb\u2028：任务清单读不了（tasks_unreadable）\n'));
  const alone=workspace(t);
  writeStore(alone.specsDir,'id-newline',JSON.stringify({version:2,identity:{repositoryId:'x\ny'}}));
  assert.deepEqual(shown(alone).slice(1,3),['仓库编号：x','y']);

  // The printing itself never relies on the reader having refused the line break.
  const manifest=readingOnly(place,()=>buildDeliveryManifest({specsDir,codeProject,repositoryId:APP}));
  const [row]=manifest.otherRuns,breaking=`/work/a\n${FACTS}\r\n${forged}`;
  const review={state:'recorded',everRejected:false,last:{verdict:'approved',round:1,findings:{path:breaking,state:'present'}}};
  const told=lines({...manifest,otherRuns:[{...row,codeRoot:{state:'recorded',path:breaking},review}],otherRunsAllRepositories:[],features:[]});
  assert.ok(told.every(line=>!/[\r\n]/.test(line)));
  const [line]=told.filter(item=>item.startsWith(FACTS));
  assert.ok(line.includes(`代码目录 ${JSON.stringify(breaking)}；`));assert.ok(line.includes(`问题原文 ${JSON.stringify(breaking)}（在），`));
});

test('TC-019 without another repository id there is no section for one',async t=>{
  const place=workspace(t);
  await realRun(place,{repositoryId:APP,runId:'app-run-1',taskId:'T-001',verdicts:[]});
  writeStore(place.specsDir,'aa-nameless','{');
  const output=shown(place,APP);
  assert.equal(output.filter(line=>line.startsWith(FACTS)).length,2);
  assert.ok(output.every(line=>!line.startsWith('别的仓库编号')));
});

test('TC-019 the usage text says run may leave --specs out and what otherRunsAllRepositories lists',()=>{
  const help=spawnSync(process.execPath,[DELIVERY,'--help'],{encoding:'utf8'});
  assert.equal(help.status,0,help.stderr);
  assert.match(help.stdout,/cm-delivery\.mjs run \[--specs DIR\] --code-project DIR /);
  assert.match(help.stdout,/cm-delivery\.mjs manifest --specs DIR --code-project DIR /);
  assert.ok(help.stdout.includes('不带 --specs 时请求里的 specsDir 为 null，表示调用方没给规格目录，怎么处理由增强包定'));
  const [manifest,run]=help.stdout.split('cm-delivery.mjs run ');
  assert.match(manifest,/JSON 里的 otherRunsAllRepositories [^\n]*所有仓库编号/);assert.doesNotMatch(run,/otherRunsAllRepositories/);
});
