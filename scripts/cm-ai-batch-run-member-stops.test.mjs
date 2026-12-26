import test from 'node:test';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {batchTaskRunId} from './cm-ai-batch-run.mjs';
import {openControlRun,inspectRunHistory} from './cm-ai-run.mjs';
import {batchSegment} from '../runtime/js/cm-ai/batch-location.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';

test('a strict-batch parallel member left unknown stays in its original run and is not rescheduled',async()=>{
  await batchFixture('parallel-unknown',{executionPolicy:true});
});
test('Q24 a strict-batch parallel member stopped at develop_redo recovers through the batch entry and merges',async()=>{
  await batchFixture('parallel-redo',{executionPolicy:true});
});
// Ordinary (non-strict) batches follow the same rules: an unconfirmed member stays in
// its original run with an explicit code and a member that can recover in its own run
// is not rescheduled past its stop confirmation (both used to get a new gen-2 runId).
test('an ordinary-batch parallel member left unknown stays in its original run and is not rescheduled',async()=>{
  await batchFixture('parallel-unknown');
});
test('Q24 an ordinary-batch parallel member stopped at develop_redo recovers through the batch entry and merges',async()=>{
  await batchFixture('parallel-redo');
});
// The redo exit of batch_parallel_member_unresolved, walked end to end for an ordinary
// and a v2 batch (the v2 stop used to say no such exit exists; nobody had walked it):
// cancel the batch, restore the member's worktree, redo the task there with the
// single-task host (v2: with the old run's supersedeTarget), commit, merge the member
// branch, remove the worktree and plan the rest as a new batch.
const V2_POLICY={version:2,development:'provider',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'};
test('the recovery reference states the walked redo of an unresolved parallel member for both batch kinds',()=>{
  const document=fs.readFileSync(new URL('../skills/cm-ai/references/js-host-recovery.md',import.meta.url),'utf8');
  for(const sentence of ['v2 批次在同样条件下也走得通，改按 `docs/cm-control-policy-v2.md`「卡死任务重开：v2 create supersede」带 `--supersede-target`',
    '两种批次的 `reason` 都写明重做完成后在该 worktree 提交代码、回主目录合并成员分支、删除工作树与分支，剩余任务用新的批次 ID 重新生成批次',
    '同组有两种成员会让 `reason` 不给这条出口：排在本任务后面、已通过审查但尚未合并的成员（合并按任务顺序，它被本任务挡住），新批次会以 `handoff_exists` 拒绝它，`reason` 说明原因并交维护者；排在本任务前面、还没进入主目录的成员（不论是否已审），`reason` 要求先再 `advance`，它进入主目录后才给出重做步骤，没有进展时交维护者；排在后面、没审过的成员（如已改排的）不影响这条出口，它随剩余任务进新批次'])assert.ok(document.includes(sentence),sentence);
});
// Review 2026-12-26 (two rounds): whether the redo reaches a new batch depends on the
// other members of the group, so each case is walked on a real batch:
// - merged: every other member is merged; the stop names the redo and it finishes;
// - reviewed: merges go in task order, so when the FIRST member is the unknown one its
//   reviewed peer still waits for its merge. The redo itself works, but the new batch
//   refuses that peer (handoff_exists): the stop withholds the exit and says why;
// - laterBlocked: a later peer that ended blocked was never reviewed; it is simply part
//   of the new batch, so the exit stays;
// - earlierWaiting: an earlier peer that is only retrying merges on the next advance,
//   and only then does the stop name the redo;
// - earlierBlocked: an earlier peer that ended blocked is redone by the next advance as
//   its serial second generation; the stop names the redo after that as well;
// - threeEarlier (review round 3): in a group of three, a reviewed member BEFORE the
//   unknown one only waits for the retrying first member; both merge on the next
//   advance, so it is "advance first" too, never the handoff_exists dead end.
const UNKNOWN_CASES={
  merged:{unknownTask:'T-002',v2:[false,true],rest:['T-003']},
  reviewed:{unknownTask:'T-001',v2:[false,true],rest:['T-002','T-003'],withheld:'reviewed'},
  laterBlocked:{unknownTask:'T-001',v2:[false],rest:['T-002','T-003'],options:{blockedPeer:'T-002'}},
  earlierWaiting:{unknownTask:'T-002',v2:[false],rest:['T-003'],options:{rateLimitPeer:true},withheld:'earlier',resolves:true},
  earlierBlocked:{unknownTask:'T-002',v2:[false],rest:['T-003'],options:{blockedPeer:'T-001'},withheld:'earlier',resolves:true},
  threeEarlier:{unknownTask:'T-003',v2:[false],rest:['T-004'],options:{rateLimitPeer:true},withheld:'earlier',resolves:true,three:true}};
for(const [name,{unknownTask,v2:kinds,rest:remaining,options={},withheld=null,resolves=false,three=false}] of Object.entries(UNKNOWN_CASES))for(const v2 of kinds)
  test(`${v2?'v2':'ordinary'} batch parallel member ${unknownTask} left unknown, other member ${name}: `
    +(withheld==='reviewed'?'the stop withholds the redo; walked, the new batch refuses the reviewed peer'
      :`${resolves?'the redo is named once the peer has finished':'the stop names the redo outside the batch'}, and that redo finishes the task and the rest`),()=>
    batchFixture('parallel-unknown',{unknownTask,...options,setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},
      exercise:async({root,specsDir,codeProject,feature,config,open,git,executionFor})=>{
        if(v2)config.controlPolicy=V2_POLICY;
        if(three){
          // One group of the first three tasks; a new last task T-004 depends on them
          // (a feature's final task never joins a group). Re-approved before the batch starts.
          const tasks=path.join(specsDir,feature,'tasks.md'),status=path.join(specsDir,'.cm-specs-status');
          const text=fs.readFileSync(tasks,'utf8'),dependency='\n- T-003 依赖 T-001, T-002\n';assert.ok(text.includes(dependency));
          fs.writeFileSync(tasks,text.replace(dependency,'- [ ] T-004: last\n  - 范围: `file3.js`\n\n- T-004 依赖 T-001, T-002, T-003\n'));
          fs.writeFileSync(status,JSON.stringify({...JSON.parse(fs.readFileSync(status,'utf8')),specFiles:buildManifest(specsDir)}));
          config.parallel=[config.tasks.map(task=>`${feature}/${task.taskId}`)];
          config.tasks.push({feature,taskId:'T-004',scope:['file3.js'],requirements:['requirements.md']});
        }
        const send=(operation,requestId,batch=open)=>batch().handle({...(v2?{version:2}:{}),operation,requestId});
        const key=`${feature}/${unknownTask}`,worktree=path.join(root,'.cm-worktrees',batchSegment(config.batchId),unknownTask);
        const peer=(three?['T-001','T-002']:[unknownTask==='T-001'?'T-002':'T-001']).map(id=>`${feature}/${id}`).join('、');
        const file=`file${config.tasks.findIndex(task=>task.taskId===unknownTask)}.js`;
        const keep=`保留批次、原运行和 worktree，不要取消批次或手改存档，把 rawState 与本 reason 交给维护者处理${v2?'，不改走旧入口':''}。`;
        const redo=v2?/按 docs\/cm-control-policy-v2\.md「卡死任务重开：v2 create supersede」用单任务宿主 cm-ai-host\.mjs 以原策略、以该 worktree 为代码根新建运行重做该任务（--supersede-reviewed-evidence --supersede-reason 原因 --supersede-target FILE，FILE 保存该成员旧运行 cm-ai-run\.mjs inspect-history 返回的 supersedeTarget）/
          :/用单任务宿主 cm-ai-host\.mjs（不加 --external-models、--execution-optimizations）以该 worktree 为代码根、--supersede-reviewed-evidence --supersede-reason 原因 新建运行重做该任务/;
        let branch=null;
        const stop=async(requestId,expected)=>{
          const stopped=await send('advance',requestId);
          assert.deepEqual([stopped.code,stopped.currentTask],['batch_parallel_member_unresolved',key],JSON.stringify(stopped));
          branch=git(worktree,['branch','--show-current']);
          for(const text of [stopped.reason,stopped.guidance.nextStep]){
            assert.doesNotMatch(text,/v2 不支持|--allow-/);
            if(expected===null){
              assert.match(text,/确认旧宿主与该成员的会话或子进程已停止写入后，取消本批次，还原该任务已改动的代码，/);assert.match(text,redo);
              assert.ok(text.includes(`；完成后在该 worktree 提交代码，在主目录 git merge --no-ff ${branch}，再删除该工作树与分支；剩余任务用 cm-ai-batch-plan.mjs 以新的批次 ID 重新生成批次继续。`),text);
              assert.doesNotMatch(text,/交给维护者/);
              continue;
            }
            assert.ok(text.includes(expected==='reviewed'
              ?`同组成员 ${peer} 已通过审查、尚未合并进主目录：取消批次、在批次外重做本任务之后，剩余任务另开的新批次会以 handoff_exists 拒绝它，所以这里不给批次外重做的出口。${keep}`
              :`排在本任务前面的同组成员 ${peer} 还没进入主目录，现在不给批次外重做的出口：先从批次入口再 advance 一次，它进入主目录后（合并，或改排后重做完成），本提示会给出重做步骤；再次返回本提示且它没有进展时，${keep}`),text);
            assert.doesNotMatch(text,/--supersede-reviewed-evidence|取消本批次/);
          }
        };
        await stop('stop-1',withheld);await stop('stop-2',resolves?null:withheld);
        // The same walk for the reviewed peer: it shows what the withheld exit runs into.
        assert.equal((await send('cancel','cancel')).code,'cancelled');
        git(worktree,['checkout','--','.']);git(worktree,['clean','-fdq']);
        const definition=runId=>({specsDir,codeProject:worktree,feature,scope:[file],requirements:['requirements.md'],
          identity:{repositoryId:config.repositoryId,runId,taskId:unknownTask,attempt:1}});
        const fixture=await executionFor(definition('member-redo'));
        const execution=v2?{...fixture,configuration:{...fixture.configuration,controlPolicy:V2_POLICY}}:fixture;
        const target=v2?inspectRunHistory(definition(batchTaskRunId(config.batchId,key))).supersedeTarget:null;
        if(v2)assert.ok(target);
        const opened=await openControlRun(definition('member-redo'),'create',execution,{supersedeReason:'并行成员结果未确认，批次外重做',...(v2?{supersedeTarget:target}:{})});
        try{
          const done=await (v2?opened.controlHost:opened.host).handle({version:v2?2:1,operation:'advance',requestId:'redo',identity:definition('member-redo').identity});
          assert.equal(done.state,'fixture_completed',JSON.stringify(done));
        }finally{opened.close();}
        assert.match(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),new RegExp(`- \\[x\\] ${unknownTask}`));
        git(worktree,['add','-A']);git(worktree,['commit','-qm',`${unknownTask}: redone`]);
        git(codeProject,['merge','-q','--no-ff','-m',`merge ${unknownTask}`,branch]);
        git(codeProject,['worktree','remove',worktree]);git(codeProject,['branch','-d',branch]);
        assert.equal(fs.readFileSync(path.join(codeProject,file),'utf8'),'implemented\n');
        const {parallel,...serial}=config;assert.ok(parallel);
        const unchecked=config.tasks.filter(task=>new RegExp(`- \\[ \\] ${task.taskId}`).test(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8')));
        assert.deepEqual(unchecked.map(task=>task.taskId),remaining);
        const rest=()=>open({configuration:{...serial,batchId:'batch-fixture-rest',tasks:unchecked}});
        if(withheld==='reviewed'){
          await assert.rejects(send('advance','rest',rest),{code:'handoff_exists'});
          return;
        }
        let result;
        for(let count=0;count<4&&result?.state!=='run_done';count++)result=await send('advance',`rest-${count}`,rest);
        assert.equal(result.state,'run_done',JSON.stringify(result));
        assert.doesNotMatch(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),/- \[ \]/);
      }}}));
// Q26: the batch handoff check closes a cleanup_failed QA command resource whose
// process group the host proves gone; one it cannot prove stops the batch with
// batch_resources_open naming the resource and the exit (not a bare code).
test('Q26 batch handoff releases a proven-gone QA resource and names one it cannot prove',
  {skip:process.platform==='win32'},()=>batchFixture('resources-open'));

test('a batch member whose reviewer failed without a verdict resumes its one review retry',()=>batchFixture('review-provider-retry'));
test('a parallel member whose reviewer failed without a verdict resumes its one review retry',()=>batchFixture('parallel-review-provider-retry'));

// A driver's timed rate-limit retry (retry_review) redispatches only the frozen member
// review: serial, one-member worktree group and multi-member group; stale targets and a
// round's second failure dispatch nothing more.
test('retry_review redispatches only the frozen rate-limited review of a serial member',()=>batchFixture('bound-review-provider-retry'));
test('retry_review redispatches only the frozen review of a one-member worktree group',()=>batchFixture('worktree-each-bound-review-provider-retry'));
test('retry_review redispatches only the frozen review of a multi-member group member',()=>batchFixture('parallel-bound-review-provider-retry'));
test('retry_review is stale once another driver moved the batch on',()=>batchFixture('bound-review-provider-retry',{staleByAdvance:true}));
test('retry_review stops at the round\'s second rate limit without another dispatch',()=>batchFixture('bound-review-provider-retry',{reviewFailures:2}));
test('retry_review cancelled while it opens the member run dispatches no review and logs batch_cancel',()=>batchFixture('bound-review-provider-retry',{cancelAt:'open'}));
test('retry_review cancelled while its review runs forwards the cancel and logs batch_cancel',()=>batchFixture('bound-review-provider-retry',{cancelAt:'review'}));
test('two group members rate limited together: retry_review redispatches the first, the next advance the second',
  ()=>batchFixture('parallel-bound-review-provider-retry',{rateLimitedTasks:['T-001','T-002']}));
test('a parallel member stopped at develop_redo by a provider rate limit keeps developFailure in the batch stop',async()=>{
  await batchFixture('parallel-redo',{redoCode:'developer_rate_limited'});
});
