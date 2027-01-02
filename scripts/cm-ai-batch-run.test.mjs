import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createCmAiBatch,taskCommitArgs,memberRescheduleAllowed,memberRunHistory,manualCleanupCommands,gitFailure,gitFailureLog,stageAllArgs,reasonWithSteps} from './cm-ai-batch-run.mjs';
import {execFileSync,spawnSync} from 'node:child_process';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';

for(const mode of ['continuous','qa-resume','failed-qa','cancel','learning','policy','executor','next-feature'])
test(`real multi-task runner keeps QA and recovery authoritative: ${mode}`,()=>batchFixture(mode));

// Q24/Q25: a strict-batch parallel member that can still recover in its own run stops
// with the batch operation named; the batch forwards develop_redo to it and continues.
// Review round 1 (blocker): an unresolved unknown member of a strict batch is never
// rescheduled into a second generation; it stays in its run with an explicit stop.
// Round-2 review: the host projects a raw unknown whose redo budget is spent as
// blocked/develop_redo_limit with pendingAction none. The reschedule decision reads
// the raw journal, so that member stays in its original run.
test('reschedule needs a raw checkpointed blocked state, never a projection over a raw unknown',()=>{
  const projected={state:'blocked',code:'develop_redo_limit',pendingAction:'none'};
  assert.equal(memberRescheduleAllowed(projected,{state:{state:'unknown',code:'call_timeout'},pending:null}),false);
  assert.equal(memberRescheduleAllowed(projected,null),false);
  assert.equal(memberRescheduleAllowed({state:'blocked',code:'failed',pendingAction:'none'},{state:{state:'blocked',code:'failed'},pending:{id:'develop-1'}}),false);
  assert.equal(memberRescheduleAllowed({state:'blocked',code:'review_transport_timeout',pendingAction:'abandon_review',reviewRedispatchStopRequired:true},
    {state:{state:'blocked',code:'review_transport_timeout'},pending:null}),false);
  assert.equal(memberRescheduleAllowed({state:'unknown',code:'reconciliation_required',pendingAction:'reconcile'},{state:{state:'unknown'},pending:null}),false);
  assert.equal(memberRescheduleAllowed({state:'blocked',code:'failed',pendingAction:'none'},{state:{state:'blocked',code:'failed'},pending:null}),true);
  const missing=fs.mkdtempSync(path.join(os.tmpdir(),'cm-batch-history-'));
  try{assert.equal(memberRunHistory(missing,'no-such-run'),null);}finally{fs.rmSync(missing,{recursive:true,force:true});}
});

test('a member merge refused by a hook is reported as that failure, not as a conflict, and can be retried',
  ()=>batchFixture('worktree-each',{mergeHook:true}));
test('a hook that edits files before refusing still reports its words and the way back',
  ()=>batchFixture('worktree-each',{mergeHook:'edits'}));
test('a merge killed part-way names the staged files it left and how to clear them',
  ()=>batchFixture('worktree-each',{mergeHook:'killed'}));
test('a hook that edits files and is then killed leaves steps that really clear the checkout',
  ()=>batchFixture('worktree-each',{mergeHook:'formatted-killed'}));
test('a merge killed before the index holds its files still names what it left',
  ()=>batchFixture('worktree-each',{mergeHook:'unstaged-killed'}));
test('dirty batch entry lists files and creates no member worktrees',()=>batchFixture('parallel-dirty'));
test('parallel members that edit files already on HEAD run, merge both edits and finish',()=>batchFixture('parallel-existing'));
test('parallel members merge in task order even when the later task finishes first',()=>batchFixture('parallel-existing',{slowFirst:true}));

test('parallel groups reject transitive prerequisites, not just direct edges',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-batch-transitive-')));
  const specs=path.join(root,'specs'),code=path.join(root,'code'),feature='1.work';
  fs.mkdirSync(path.join(specs,feature),{recursive:true});fs.mkdirSync(code);
  fs.writeFileSync(path.join(code,'req.md'),'# r\n');
  // T-009 <- T-005 <- T-003 <- T-001; T-007 is unrelated.
  fs.writeFileSync(path.join(specs,feature,'tasks.md'),
    '- [ ] T-001: a\n  - 范围: `a.js`\n- [ ] T-003: b\n  - 范围: `b.js`\n- [ ] T-005: c\n  - 范围: `c.js`\n- [ ] T-007: d\n  - 范围: `e.js`\n- [ ] T-009: final\n  - 范围: `d.js`\n\n'+
    '- T-003 依赖 T-001\n- T-005 依赖 T-003\n- T-009 依赖 T-005\n');
  const task=(taskId,scope)=>({feature,taskId,scope:[scope],requirements:['req.md']});
  const tasks=[task('T-001','a.js'),task('T-003','b.js'),task('T-005','c.js'),task('T-007','e.js'),task('T-009','d.js')];
  let batchId=0;
  const build=group=>createCmAiBatch({configuration:{version:1,repositoryId:'r',batchId:`transitive-${++batchId}`,
    specsDir:specs,codeProject:code,parallel:[group],tasks},executionFor:async()=>({}),logHome:path.join(root,'log')});
  for(const group of [[`${feature}/T-003`,`${feature}/T-001`],   // direct edge
                      [`${feature}/T-005`,`${feature}/T-001`],   // one hop away
                      [`${feature}/T-009`,`${feature}/T-001`]]){ // two hops away
    assert.throws(()=>build(group),error=>error.code==='parallel_dependency_conflict',group.join(' + '));
  }
  // An unrelated pair still forms a group.
  assert.ok(build([`${feature}/T-007`,`${feature}/T-001`]));
  fs.rmSync(root,{recursive:true,force:true});
});

test('task commit subjects are single-line and bounded while bodies preserve descriptions',()=>{
  const cases=[
    ['简短任务','T-001: 简短任务'],
    ['完成 `接口` **实现** ~15min；保留后续。\n完整正文','T-001: 完成 `接口` **实现**'],
    ['首句。后续 ~20min','T-001: 首句'],
    ['首行\n第二行 ~10min','T-001: 首行'],
    ['~20min 开头估算','T-001: 开头估算'],
    ['~20min','T-001: T-001'],
    ['ASCII task ~5min','T-001: ASCII task'],
    ['x'.repeat(65),'T-001: '+'x'.repeat(65)],
    ['x'.repeat(66),'T-001: '+'x'.repeat(63)+'…'],
    ['中文任务'.repeat(30)+' ~25min',null],
    ['A'.repeat(100)+' ~30min',null],
  ];
  for(const [description,expected] of cases){
    const args=taskCommitArgs('T-001',description);
    assert.equal(args.length,4);assert.equal(args[0],'-m');assert.equal(args[2],'-m');
    assert.doesNotMatch(args[1],/[\r\n\u2028\u2029]/u);
    assert(Array.from(args[1]).reduce((sum,char)=>sum+(char.codePointAt(0)<=127?1:2),0)<=72);
    assert.doesNotMatch(args[1],/~\d+min/u);assert.equal(args[3],description);
    if(expected!==null)assert.equal(args[1],expected);else assert(args[1].endsWith('…'));
    assert.deepEqual(taskCommitArgs('T-001',description,'failed'),['-m','WIP T-001: blocked (failed)','-m',description]);
  }
});

// Review r7: the cleanup commands a diverged one-member worktree prints must work when
// pasted into a shell, also for a project path with spaces and a single quote.
test('manual cleanup commands for a kept worktree run as printed, spaces and quotes included',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"cm cleanup it's ")));
  try{
    const repo=path.join(root,'my project'),worktree=path.join(root,'.cm-worktrees','seg x','T-001'),branch='cm/seg/feature/T-001';
    fs.mkdirSync(repo,{recursive:true});
    const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
    git('init','-q');fs.writeFileSync(path.join(repo,'a.txt'),'a\n');git('add','-A');
    git('-c','user.email=t@t','-c','user.name=t','commit','-qm','init');
    fs.mkdirSync(path.dirname(worktree),{recursive:true});git('worktree','add','-q','-b',branch,worktree,'HEAD');
    for(const command of manualCleanupCommands({repo,worktree,branch}))execFileSync('/bin/sh',['-c',command],{cwd:os.tmpdir(),stdio:'pipe'});
    assert.equal(fs.existsSync(worktree),false);
    assert.equal(git('branch','--list',branch).trim(),'');
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('staging excludes only the CM files git would add, and commits neither',()=>{
  const files=['.cm-external-models-v1.json','.cm-model-config.lock'];
  for(const ignored of [[],[files[0]],files]){
    const repo=fs.mkdtempSync(path.join(os.tmpdir(),'cm-batch-stage-'));
    const run=(...args)=>{const result=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout;};
    try{
      run('init','-q');fs.writeFileSync(path.join(repo,'.gitignore'),ignored.map(file=>file+'\n').join(''));
      for(const file of [...files,'work.txt'])fs.writeFileSync(path.join(repo,file),'x\n');
      run(...stageAllArgs(repo));
      assert.equal(run('diff','--cached','--name-only'),'.gitignore\nwork.txt\n',`ignored: ${ignored}`);
    }finally{fs.rmSync(repo,{recursive:true,force:true});}
  }
});

test('a git failure names its step, exit state and last output on one bounded line',()=>{
  const failure=(args,result,code)=>{const error=gitFailure(args,{status:1,signal:null,stderr:'',stdout:'',...result},code);return [error.code,error.reason];};
  assert.deepEqual(failure(['rev-parse','HEAD'],{status:128,stderr:'fatal: bad\r\n\u2028object\0\n'}),
    ['batch_git_rev_parse_failed','git rev-parse HEAD 失败：退出码 128；git 输出：fatal: bad / object']);
  assert.deepEqual(failure(['commit','-m','T-001: private text'],{status:null,error:{code:'ETIMEDOUT'}}),
    ['batch_git_commit_failed','git commit 失败：超过 60 秒被中止；git 没有输出']);
  assert.deepEqual(failure(['commit','-m','x'],{stdout:'nothing to commit\n'},'batch_merge_commit_failed'),
    ['batch_merge_commit_failed','git commit 失败：退出码 1；git 输出：nothing to commit']);
  assert.equal(failure(['--literal-pathspecs','ls-tree','-z','HEAD'],{})[0],'batch_git_ls_tree_failed');
  // Commit, merge and worktree steps run project hooks: their output is returned, never logged.
  const logged=(...args)=>gitFailureLog(gitFailure(args,{status:1,signal:null,stderr:'hook says X\n',stdout:''})).output;
  assert.equal(logged('add','-A'),'hook says X');
  for(const args of [['commit','-m','x'],['merge','--no-ff','abc'],['worktree','add','w']])assert.doesNotMatch(logged(...args),/hook says X/);
  assert.equal(gitFailureLog(new Error('x')),null);
  const long=failure(['add','路'.repeat(5000)],{stderr:`${'错'.repeat(5000)}\n`.repeat(50)})[1];
  assert(Buffer.byteLength(long)<=8192&&!/[\r\n\0]/.test(long),`${Buffer.byteLength(long)} bytes`);
  // Hosts drop a reason over the limit whole, so Git's words give way and the steps stay.
  const steps='步'.repeat(1500),joined=reasonWithSteps(long,steps);
  assert(Buffer.byteLength(joined)<=8192&&joined.startsWith('git add')&&joined.endsWith(`；${steps}`),`${Buffer.byteLength(joined)} bytes`);
  assert.equal(reasonWithSteps('a','b'),'a；b');
  // A hook's real error comes last, so the cut falls on the start of Git's output.
  const said=failure(['merge','--no-ff','abc'],{stderr:`${`${'错'.repeat(200)}\n`.repeat(9)}缺少工单号\n`})[1];
  const cut=reasonWithSteps(said,'步'.repeat(1500));
  assert(Buffer.byteLength(cut)<=8192&&cut.startsWith('git merge --no-ff abc 失败：退出码 1；git 输出：…')
    &&cut.includes('缺少工单号；步'),cut.slice(0,200));
});
