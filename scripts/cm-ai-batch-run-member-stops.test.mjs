import test from 'node:test';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {batchTaskRunId} from './cm-ai-batch-run.mjs';
import {openControlRun,inspectRunHistory} from './cm-ai-run.mjs';
import {batchSegment} from '../runtime/js/cm-ai/batch-location.mjs';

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
    '这条出口只在同组其他成员都已合并时给出：同组还有成员没合并时（合并按任务顺序，排在前面的成员未确认，后面已审的成员就停在未合并），新批次会以 `handoff_exists` 拒绝那个已审未合并的成员，`reason` 改为说明原因并交维护者'])assert.ok(document.includes(sentence),sentence);
});
// Review 2026-12-26: the redo only reaches a new batch while every other member of the
// group is merged. Merges go in task order, so when the FIRST member is the unknown one
// its reviewed peer is still waiting for its merge; the redo itself works, but the new
// batch refuses that peer (handoff_exists). The stop withholds the exit then, and the
// refusal it names is walked here too.
for(const v2 of [false,true])for(const unknownTask of ['T-002','T-001']){
  const peerUnmerged=unknownTask==='T-001';
  test(`${v2?'v2':'ordinary'} batch parallel member ${unknownTask} left unknown: `+(peerUnmerged
    ?'its reviewed peer is not merged, so the stop withholds the redo; walked, the new batch refuses that peer'
    :'the stop names the redo outside the batch, and that redo finishes the task and the rest'),()=>
    batchFixture('parallel-unknown',{unknownTask,setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},
      exercise:async({root,specsDir,codeProject,feature,config,open,git,executionFor})=>{
        if(v2)config.controlPolicy=V2_POLICY;
        const send=(operation,requestId,batch=open)=>batch().handle({...(v2?{version:2}:{}),operation,requestId});
        const key=`${feature}/${unknownTask}`,worktree=path.join(root,'.cm-worktrees',batchSegment(config.batchId),unknownTask);
        const file=unknownTask==='T-001'?'file0.js':'file1.js';
        let branch=null;
        const redo=v2?/按 docs\/cm-control-policy-v2\.md「卡死任务重开：v2 create supersede」用单任务宿主 cm-ai-host\.mjs 以原策略、以该 worktree 为代码根新建运行重做该任务（--supersede-reviewed-evidence --supersede-reason 原因 --supersede-target FILE，FILE 保存该成员旧运行 cm-ai-run\.mjs inspect-history 返回的 supersedeTarget）/
          :/用单任务宿主 cm-ai-host\.mjs（不加 --external-models、--execution-optimizations）以该 worktree 为代码根、--supersede-reviewed-evidence --supersede-reason 原因 新建运行重做该任务/;
        for(const requestId of ['stop-1','stop-2']){
          const stopped=await send('advance',requestId);
          assert.deepEqual([stopped.code,stopped.currentTask],['batch_parallel_member_unresolved',key],JSON.stringify(stopped));
          branch=git(worktree,['branch','--show-current']);
          for(const text of [stopped.reason,stopped.guidance.nextStep]){
            assert.doesNotMatch(text,/v2 不支持|--allow-/);
            if(peerUnmerged){
              assert.ok(text.includes(`同组成员 ${feature}/T-002 尚未合并进主目录：取消批次、在批次外重做本任务之后，剩余任务另开的新批次接不住它们（已审未合并的成员会让新批次以 handoff_exists 拒绝），所以这里不给批次外重做的出口。保留批次、原运行和 worktree，不要取消批次或手改存档，把 rawState 与本 reason 交给维护者处理${v2?'，不改走旧入口':''}。`),text);
              assert.doesNotMatch(text,/--supersede-reviewed-evidence|取消本批次/);
              continue;
            }
            assert.match(text,/确认旧宿主与该成员的会话或子进程已停止写入后，取消本批次，还原该任务已改动的代码，/);assert.match(text,redo);
            assert.ok(text.includes(`；完成后在该 worktree 提交代码，在主目录 git merge --no-ff ${branch}，再删除该工作树与分支；剩余任务用 cm-ai-batch-plan.mjs 以新的批次 ID 重新生成批次继续。`),text);
            assert.doesNotMatch(text,/交给维护者/);
          }
        }
        // The same walk for both cases: with the peer unmerged it shows what the withheld exit runs into.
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
        assert.deepEqual(unchecked.map(task=>task.taskId),peerUnmerged?['T-002','T-003']:['T-003']);
        const rest=()=>open({configuration:{...serial,batchId:'batch-fixture-rest',tasks:unchecked}});
        if(peerUnmerged){
          await assert.rejects(send('advance','rest',rest),{code:'handoff_exists'});
          return;
        }
        let result;
        for(let count=0;count<4&&result?.state!=='run_done';count++)result=await send('advance',`rest-${count}`,rest);
        assert.equal(result.state,'run_done',JSON.stringify(result));
        assert.doesNotMatch(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),/- \[ \]/);
      }}}));
}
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
