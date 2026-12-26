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
test('the documents state that a member whose handoff a review consumed is not rescheduled',()=>{
  const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
  assert.ok(read('../skills/cm-ai/references/js-host-recovery.md').includes('交接已被审查用掉的成员也不改排：审过一轮被要求修改、之后停在 `blocked` 的成员（含两轮审查用尽的 `blocked/review_limit`）同样返回 `batch_parallel_member_unresolved`、留在原运行'));
  assert.ok(read('../skills/cm-ai/references/js-host.md').includes('交接已被审查用掉的成员不改排，留在原运行并返回 `batch_parallel_member_unresolved`'));
  const help=read('./cm-ai-batch-host.mjs');
  for(const sentence of ['结果未确认、或交接已被审查用掉时返回 batch_parallel_member_unresolved 并留在原运行','and whose handoff no review has consumed, preserves WIP on its retained branch'])assert.ok(help.includes(sentence),sentence);
  assert.ok(read('../docs/js-workflow-control.md').includes('交接已被审查用掉的成员不改排，留在原运行并返回 `batch_parallel_member_unresolved`'));
});
test('the recovery reference states the walked redo of an unresolved parallel member for both batch kinds',()=>{
  const document=fs.readFileSync(new URL('../skills/cm-ai/references/js-host-recovery.md',import.meta.url),'utf8');
  for(const sentence of ['v2 批次在同样条件下也走得通，改按 `docs/cm-control-policy-v2.md`「卡死任务重开：v2 create supersede」带 `--supersede-target`',
    '两种批次的 `reason` 都写明重做完成后在该 worktree 提交代码、回主目录合并成员分支、删除工作树与分支，剩余任务用新的批次 ID 重新生成批次',
    '这条出口只在同组其他成员都已进入主目录时给出（只在这个前提下实走过）；同组还有成员没进入主目录时，`reason` 列出它们并要求先再 `advance`：它们都进入主目录后才给出重做步骤，`advance` 返回别的结果或报错时以那次结果为准，再次返回同一提示且没有进展时交维护者'])assert.ok(document.includes(sentence),sentence);
});
// Review 2026-12-26 (four rounds): the redo is offered under the one condition it is
// walked in, every other member of the group already in the main checkout. With any
// unmerged member the stop predicts nothing and asks for one more advance:
// - merged: the stop names the redo and it finishes;
// - reviewed: merges go in task order, so when the FIRST member is the unknown one its
//   reviewed peer waits for its merge and never gets it; the stop repeats. Walked
//   anyway, the redo dead-ends: the new batch refuses that peer (handoff_exists);
// - laterBlocked: a later peer that ended blocked; the stop repeats as well. (The redo
//   would work for one never reviewed, but one reviewed once and then blocked looks
//   the same here and dead-ends, review round 4: no finer rule is attempted.)
// - earlierWaiting, earlierBlocked, threeEarlier: members before the unknown one (a
//   retrying one, one redone as its serial second generation, a reviewed one waiting
//   behind a retrying one in a group of three) reach the main checkout on the next
//   advance, and only then does the stop name the redo.
const UNKNOWN_CASES={
  merged:{unknownTask:'T-002',v2:[false,true],rest:['T-003']},
  reviewed:{unknownTask:'T-001',v2:[false,true],rest:['T-002','T-003'],withheld:true,deadEnd:true},
  laterBlocked:{unknownTask:'T-001',v2:[false],options:{blockedPeer:'T-002'},withheld:true},
  earlierWaiting:{unknownTask:'T-002',v2:[false],rest:['T-003'],options:{rateLimitPeer:true},withheld:true,resolves:true},
  earlierBlocked:{unknownTask:'T-002',v2:[false],rest:['T-003'],options:{blockedPeer:'T-001'},withheld:true,resolves:true},
  threeEarlier:{unknownTask:'T-003',v2:[false],rest:['T-004'],options:{rateLimitPeer:true},withheld:true,resolves:true,three:true},
  // A member whose first review asked for changes and whose second develop ended blocked
  // is a checkpointed blocked terminal, but a review consumed its handoff: a second
  // generation would be refused (handoff_exists), and on main the rescheduled batch
  // threw that from every advance and status. It now stays in its run with the same
  // stop and exits as an unknown member (reviewedBlocked: walked for both batch kinds;
  // reviewedBlockedFirst: its reviewed peer waits behind it, so the exit is withheld).
  reviewedBlocked:{unknownTask:'T-002',v2:[false,true],rest:['T-003'],mode:'parallel',options:{reviewedThenBlocked:'T-002'},reviewed:true},
  reviewedBlockedFirst:{unknownTask:'T-001',v2:[false],mode:'parallel',options:{reviewedThenBlocked:'T-001'},withheld:true,reviewed:true},
  // Both review rounds asked for changes: the same stop for blocked/review_limit.
  reviewLimit:{unknownTask:'T-002',v2:[false,true],rest:['T-003'],mode:'parallel',options:{reviewLimit:'T-002'},reviewed:true,state:'blocked/review_limit'}};
for(const [name,{unknownTask,v2:kinds,rest:remaining,options={},withheld=false,resolves=false,deadEnd=false,three=false,mode='parallel-unknown',reviewed=false,state='blocked/failed'}] of Object.entries(UNKNOWN_CASES))for(const v2 of kinds)
  test(`${v2?'v2':'ordinary'} batch parallel member ${unknownTask} ${reviewed?'blocked after a review':'left unknown'}, ${reviewed?'case':'other member'} ${name}: `
    +(deadEnd?'the stop withholds the redo on every advance; walked anyway, the new batch refuses the reviewed peer'
      :withheld&&!resolves?'the stop withholds the redo on every advance'
      :`${resolves?'the redo is named once the others are in the main checkout':'the stop names the redo outside the batch'}, and that redo finishes the task and the rest`),()=>
    batchFixture(mode,{unknownTask,...options,setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},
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
          if(reviewed)assert.ok(stopped.reason.includes(`停在 ${state}（原始存档状态 ${state}），它的交接已被审查用掉，不改排串行（第二代是新运行，重做要先作废已审证据，这一步由人决定，批次不自动做）。出口：`),stopped.reason);
          else assert.match(stopped.reason,/结果尚未确认、写入方未证明已停或审查尚未终结，不改排串行/);
          assert.equal(stopped.guidance.summary,reviewed?'并行成员的交接已被审查用掉，批次不会自动改排或重派。':'并行成员结果未确认，批次不会自动改排或重派。');
          branch=git(worktree,['branch','--show-current']);
          for(const text of [stopped.reason,stopped.guidance.nextStep]){
            assert.doesNotMatch(text,/v2 不支持|--allow-/);
            if(!expected){
              assert.match(text,/确认旧宿主与该成员的会话或子进程已停止写入后，取消本批次，还原该任务已改动的代码，/);assert.match(text,redo);
              assert.ok(text.includes(`；完成后在该 worktree 提交代码，在主目录 git merge --no-ff ${branch}，再删除该工作树与分支；剩余任务用 cm-ai-batch-plan.mjs 以新的批次 ID 重新生成批次继续。`),text);
              assert.doesNotMatch(text,/交给维护者/);
              continue;
            }
            assert.ok(text.includes(`同组成员 ${peer} 还没进入主目录。批次外重做的步骤只在同组其他成员都已进入主目录时实走过，现在不给：先从批次入口再 advance 一次，它们都进入主目录后本提示会给出重做步骤；advance 返回别的结果或报错时以那次结果为准；再次返回本提示且它们没有进展时，${keep}`),text);
            assert.doesNotMatch(text,/--supersede-reviewed-evidence|取消本批次/);
          }
        };
        await stop('stop-1',withheld);await stop('stop-2',withheld&&!resolves);
        if(reviewed){
          // Kept in its run: status answers, nothing was rescheduled, the worktree stays.
          assert.equal((await send('status','status')).outcome,'reported');
          const phases=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line).phase);
          assert.equal(phases.includes('batch_member_blocked'),false);assert.ok(fs.existsSync(worktree));
        }
        if(withheld&&!resolves&&!deadEnd)return;
        // The same walk for the dead end: it shows what the withheld exit runs into there.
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
        if(deadEnd){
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
