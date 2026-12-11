import test from 'node:test';
import {batchMemberRunId} from './cm-ai-batch-drive.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {createCmAiBatch,batchTaskRunId} from './cm-ai-batch-run.mjs';
import {main,redactConfigMessage} from './cm-ai-batch-plan.mjs';
import {planCmAiBatch,parallelSettings} from '../runtime/js/cm-ai/batch-plan.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {createdByRecord} from '../runtime/js/executor-version.mjs';

const scope=file=>`\n  - 范围: \`${file}\``;
function project(t,tasks,{feature='1.work',emptyCode=false,caseKinds=null,taskGrammar=null}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-batch-plan-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs'),codeProject=path.join(root,'code');
  fs.mkdirSync(path.join(specsDir,feature),{recursive:true});fs.mkdirSync(codeProject);
  if(!emptyCode)fs.writeFileSync(path.join(codeProject,'README.md'),'# Existing project\n');
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,name),'# Fixture\n');
  fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),tasks);
  // caseKinds: a test contract with one blocking case per kind (browser = interactive QA).
  if(caseKinds){
    fs.writeFileSync(path.join(specsDir,feature,'requirements.md'),'- [AC-001]: fixture\n');
    fs.writeFileSync(path.join(specsDir,feature,'test-cases.json'),JSON.stringify({schemaVersion:'1.0',feature:feature.replace(/^\d+\./,''),
      cases:caseKinds.map((kind,index)=>({id:`TC-${String(index+1).padStart(3,'0')}`,origin:'user',kind,blocking:true,acIds:['AC-001'],
        taskIds:['T-001'],title:`${kind} fixture`,preconditions:[],steps:['Observe fixture'],expected:['Fixture evidence'],cleanup:[]}))}));
  }
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir),...(taskGrammar?{taskGrammar}:{})}));
  return {root,specsDir,codeProject,plan:(settings,workflow,controlPolicy)=>planCmAiBatch({specsDir,codeProject,repositoryId:'r',batchId:'plan-batch-1',
    ...(settings?{settings}:{}),...(workflow?{workflow}:{}),...(controlPolicy?{controlPolicy}:{})})};
}
// worktree_all:false keeps the earlier planner: only groups of two or more.
const legacy=Object.freeze({enabled:true,max:2,worktree_all:false});
// T-001 first; T-002 and T-003 each need only T-001; T-004 needs both.
const diamond=(extra={})=>`- [ ] T-001: contract${scope('a.js')}\n- [ ] T-002: left${scope(extra.left??'b.js')}${extra.leftDevice?'\n  - 设备: 需要':''}\n`
  +`- [ ] T-003: right${scope(extra.right??'c.js')}\n- [ ] T-004: final${scope('d.js')}\n\n`
  +'- T-002 依赖 T-001\n- T-003 依赖 T-001\n- T-004 依赖 T-002, T-003\n';

test('legacy (worktree_all:false): the diamond groups its two independent middle tasks, and the batch host accepts the config',t=>{
  const f=project(t,diamond()),plan=f.plan(legacy);
  assert.equal(plan.mode,'batch');assert.equal(plan.feature,'1.work');
  assert.deepEqual(plan.groups,[['T-002','T-003']]);
  assert.deepEqual(plan.config.batch.parallel,[['1.work/T-002','1.work/T-003']]);
  assert.deepEqual(plan.config.batch.tasks.map(task=>[task.taskId,task.scope]),[['T-001',['a.js']],['T-002',['b.js']],['T-003',['c.js']],['T-004',['d.js']]]);
  assert.deepEqual(Object.keys(plan.config.workflows),['1.work/T-001','1.work/T-002','1.work/T-003','1.work/T-004']);
  // The same validation the batch host runs: dependencies, final task, overlap, declared scope, device.
  assert.ok(createCmAiBatch({configuration:plan.config.batch,executionFor:async()=>({}),logHome:path.join(f.root,'log')}));
});

test('legacy: no group when a task is undeclared, overlapping, needs a device, chains, or parallelism is off',t=>{
  assert.deepEqual(project(t,diamond().replace(scope('b.js'),'')).plan(legacy),{mode:'serial',feature:'1.work',reason:'scope_undeclared'});
  assert.equal(project(t,diamond().replace(scope('b.js'),'\n  - 范围: `src/*`')).plan(legacy).reason,'scope_invalid');
  assert.deepEqual(project(t,diamond({right:'b.js'})).plan(legacy).groups,[]);
  assert.deepEqual(project(t,diamond({leftDevice:true})).plan(legacy).groups,[]);
  const chain=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n\n- T-002 依赖 T-001\n- T-003 依赖 T-002\n`;
  assert.deepEqual(project(t,chain).plan(legacy).groups,[]);
  const off=project(t,diamond()).plan({enabled:false,max:2});
  assert.equal(off.mode,'batch');assert.deepEqual(off.groups,[]);assert.equal(Object.hasOwn(off.config.batch,'parallel'),false);
  assert.deepEqual(project(t,diamond()).plan({...legacy,max:1}).groups,[]);
});

test('legacy: max bounds the group; a member needing a task still to run is not pulled ahead of it',t=>{
  const four=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n- [ ] T-004: d${scope('d.js')}\n- [ ] T-005: final${scope('e.js')}\n\n- T-005 依赖 T-001, T-002, T-003, T-004\n`;
  assert.deepEqual(project(t,four).plan(legacy).groups,[['T-001','T-002'],['T-003','T-004']]);
  assert.deepEqual(project(t,four).plan({...legacy,max:3}).groups,[['T-001','T-002','T-003']]);
  // T-003 needs T-001, which is in the group T-002 would start: it starts its own.
  const pulled=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n- [ ] T-004: final${scope('d.js')}\n\n- T-003 依赖 T-001\n`;
  assert.deepEqual(project(t,pulled).plan({...legacy,max:3}).groups,[['T-001','T-002']]);
  // The feature's last task never joins, even when nothing ties it to the others.
  const loose=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: final${scope('b.js')}\n`;
  assert.deepEqual(project(t,loose).plan(legacy).groups,[]);
  // A task waiting on a later task runs after it: the batch order is the one admission
  // follows (its first task is admission's next task), and the host accepts it.
  const forward=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n- [ ] T-004: final${scope('d.js')}\n\n- T-001 依赖 T-003\n`;
  const ahead=project(t,forward),forwardPlan=ahead.plan({...legacy,max:3});
  assert.deepEqual(forwardPlan.config.batch.tasks.map(task=>task.taskId),['T-002','T-003','T-001','T-004']);
  assert.deepEqual(forwardPlan.groups,[['T-002','T-003']]);
  assert.ok(createCmAiBatch({configuration:forwardPlan.config.batch,executionFor:async()=>({}),logHome:path.join(ahead.root,'log')}));
  assert.deepEqual(project(t,forward).plan({enabled:false,max:2}).config.batch.tasks.map(task=>task.taskId),['T-002','T-003','T-001','T-004']);
  // A member whose prerequisite runs later never joins an earlier group.
  const later=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n- [ ] T-004: d${scope('d.js')}\n- [ ] T-005: final${scope('e.js')}\n\n- T-002 依赖 T-004\n`;
  const laterPlan=project(t,later).plan(legacy);
  assert.deepEqual(laterPlan.config.batch.tasks.map(task=>task.taskId),['T-001','T-003','T-004','T-002','T-005']);
  assert.deepEqual(laterPlan.groups,[['T-001','T-003']]);
  // A cycle has no order; admission already refuses it, and so does the plan.
  assert.throws(()=>project(t,`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: final${scope('c.js')}\n\n- T-001 依赖 T-002\n- T-002 依赖 T-001\n`).plan(legacy),
    {code:'batch_plan_not_ready'});
  // The feature's last task already done: the host would refuse any group, so none is planned.
  const lastDone=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n- [x] T-004: final${scope('d.js')}\n`;
  const donePlan=project(t,lastDone).plan(legacy);
  assert.equal(donePlan.mode,'batch');assert.deepEqual(donePlan.groups,[]);
  // T-003 runs first, so T-002 runs last: it collects the deferred QA and cannot be a
  // member, and the host refuses a hand-written tail group for a new batch.
  const tail=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n\n- T-001 依赖 T-003\n- T-002 依赖 T-003\n`;
  const tailProject=project(t,tail),tailPlan=tailProject.plan({...legacy,max:3});
  assert.deepEqual(tailPlan.config.batch.tasks.map(task=>task.taskId),['T-003','T-001','T-002']);assert.deepEqual(tailPlan.groups,[]);
  assert.throws(()=>createCmAiBatch({configuration:{...tailPlan.config.batch,parallel:[['1.work/T-001','1.work/T-002']]},
    executionFor:async()=>({}),logHome:path.join(tailProject.root,'log')}),{code:'parallel_final_task_excluded'});
  // Completed tasks are satisfied prerequisites, not batch members.
  const done=diamond().replace('- [ ] T-001','- [x] T-001');
  const plan=project(t,done).plan(legacy);
  assert.deepEqual(plan.config.batch.tasks.map(task=>task.taskId),['T-002','T-003','T-004']);assert.deepEqual(plan.groups,[['T-002','T-003']]);
});

test('worktree_all (default): every task except the last ones and device tasks runs in its own worktree',t=>{
  // Diamond: T-001 alone in a worktree, then T-002 + T-003 together; T-004 (the last) in the main checkout.
  const f=project(t,diamond()),plan=f.plan();
  assert.deepEqual(plan.groups,[['T-001'],['T-002','T-003']]);
  assert.deepEqual(plan.config.batch.parallel,[['1.work/T-001'],['1.work/T-002','1.work/T-003']]);
  assert.ok(createCmAiBatch({configuration:plan.config.batch,executionFor:async()=>({}),logHome:path.join(f.root,'log')}));
  // A chain cannot pair, but each task before the last still gets a one-member group.
  const chain=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n\n- T-002 依赖 T-001\n- T-003 依赖 T-002\n`;
  const chained=project(t,chain),chainPlan=chained.plan();
  assert.deepEqual(chainPlan.groups,[['T-001'],['T-002']]);
  assert.ok(createCmAiBatch({configuration:chainPlan.config.batch,executionFor:async()=>({}),logHome:path.join(chained.root,'log')}));
  // max:1 never pairs; every candidate is still alone in a worktree.
  assert.deepEqual(project(t,diamond()).plan({enabled:true,max:1}).groups,[['T-001'],['T-002'],['T-003']]);
  // Overlapping scopes cannot share a group; they run one after another, each in its own worktree.
  assert.deepEqual(project(t,diamond({right:'b.js'})).plan().groups,[['T-001'],['T-002'],['T-003']]);
  // A device task stays in the main checkout; the tasks around it still get worktrees.
  const device=project(t,diamond({leftDevice:true})),devicePlan=device.plan();
  assert.deepEqual(devicePlan.groups,[['T-001'],['T-003']]);
  assert.throws(()=>createCmAiBatch({configuration:{...devicePlan.config.batch,parallel:[['1.work/T-002']]},
    executionFor:async()=>({}),logHome:path.join(device.root,'log')}),{code:'parallel_device_task'});
  // The feature's last task never gets a worktree, not even alone.
  assert.throws(()=>createCmAiBatch({configuration:{...plan.config.batch,parallel:[['1.work/T-004']]},
    executionFor:async()=>({}),logHome:path.join(f.root,'log-final')}),{code:'parallel_final_task_excluded'});
  // Two tasks: only the first gets a worktree. One task left: nothing to group.
  assert.deepEqual(project(t,`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: final${scope('b.js')}\n`).plan().groups,[['T-001']]);
  assert.deepEqual(project(t,`- [x] T-001: a${scope('a.js')}\n- [ ] T-002: final${scope('b.js')}\n`).plan().groups,[]);
  // T-003 runs first, so T-002 runs last: neither the feature's last task (T-003) nor the
  // last one to run (T-002) gets a worktree; the host refuses a hand-written one for T-002.
  const tail=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n\n- T-001 依赖 T-003\n- T-002 依赖 T-003\n`;
  const tailProject=project(t,tail),tailPlan=tailProject.plan();
  assert.deepEqual(tailPlan.config.batch.tasks.map(task=>task.taskId),['T-003','T-001','T-002']);assert.deepEqual(tailPlan.groups,[['T-001']]);
  assert.throws(()=>createCmAiBatch({configuration:{...tailPlan.config.batch,parallel:[['1.work/T-002']]},
    executionFor:async()=>({}),logHome:path.join(tailProject.root,'log')}),{code:'parallel_final_task_excluded'});
  // The feature's last task already done: no group at all, as before.
  assert.deepEqual(project(t,`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [x] T-003: final${scope('c.js')}\n`).plan().groups,[]);
  // Off switches: worktree_all:false keeps only real pairs; enabled:false plans no worktree at all.
  assert.deepEqual(project(t,diamond()).plan({enabled:true,max:2,worktree_all:false}).groups,[['T-002','T-003']]);
  assert.deepEqual(project(t,chain).plan({enabled:true,max:2,worktree_all:false}).groups,[]);
  const off=project(t,diamond()).plan({enabled:false,max:2,worktree_all:true});
  assert.deepEqual(off.groups,[]);assert.equal(Object.hasOwn(off.config.batch,'parallel'),false);
  // Serial modes are unchanged: undeclared scope and the scaffold feature.
  assert.equal(project(t,diamond().replace(scope('b.js'),'')).plan().mode,'serial');
});

test('a feature with interactive QA cases keeps its unpaired tasks in the main checkout; real groups are unchanged',t=>{
  // Interactive QA (browser, simulator) may target a server or app built from the main
  // checkout, so a task alone in a worktree would be checked against unmerged code.
  const f=project(t,diamond(),{caseKinds:['logic','browser']}),plan=f.plan();
  assert.deepEqual(plan.groups,[['T-002','T-003']]);
  assert.ok(createCmAiBatch({configuration:plan.config.batch,executionFor:async()=>({}),logHome:path.join(f.root,'log')}));
  const chain=`- [ ] T-001: a${scope('a.js')}\n- [ ] T-002: b${scope('b.js')}\n- [ ] T-003: c${scope('c.js')}\n\n- T-002 依赖 T-001\n- T-003 依赖 T-002\n`;
  assert.deepEqual(project(t,chain,{caseKinds:['browser']}).plan().groups,[]);
  // The batch host refuses a hand-written one-member group in such a feature.
  assert.throws(()=>createCmAiBatch({configuration:{...plan.config.batch,parallel:[['1.work/T-001'],['1.work/T-002','1.work/T-003']]},
    executionFor:async()=>({}),logHome:path.join(f.root,'log-solo')}),{code:'parallel_solo_interactive_qa'});
  // Logic-only cases do not stop one-member groups.
  assert.deepEqual(project(t,diamond(),{caseKinds:['logic']}).plan().groups,[['T-001'],['T-002','T-003']]);
});

// A task alone in a worktree should not hit a fixed N6 checkpoint there: the batch has no
// QA repair path. The planner predicts it with the same N6 rules (host-qa-policy.mjs) and
// keeps such a task in the main checkout; the batch host refuses a hand-written one.
const chainOf=(count,done=0)=>Array.from({length:count},(_,index)=>`- [${index<done?'x':' '}] T-00${index+1}: t${index+1}${scope(`f${index+1}.js`)}\n`).join('')
  +'\n'+Array.from({length:count-1},(_,index)=>`- T-00${index+2} 依赖 T-00${index+1}\n`).join('');
const host=(f,batch,workflows={})=>createCmAiBatch({configuration:batch,workflows,executionFor:async()=>({}),logHome:path.join(f.root,`log-${Math.random()}`)});
test('one-member groups stop before a task could be the fifth without QA',t=>{
  // Nothing assessed yet: tasks 1-4 may run alone; task 5 could trigger five_tasks_without_qa.
  const f=project(t,chainOf(7)),plan=f.plan();
  assert.deepEqual(plan.groups,[['T-001'],['T-002'],['T-003'],['T-004']]);
  assert.ok(host(f,plan.config.batch));
  assert.throws(()=>host(f,{...plan.config.batch,parallel:[['1.work/T-005']]}),{code:'parallel_solo_qa_checkpoint'});
  // Policy qa:"external" executes no QA: the checkpoint is only recorded as skipped by policy,
  // so the host does not refuse the member (disabled and run keep the rule).
  const control=qa=>({version:2,development:'conversation',bootstrap:'disabled',qa,qaFix:'disabled'});
  assert.ok(host(f,{...plan.config.batch,parallel:[['1.work/T-005']],controlPolicy:control('external')}));
  for(const qa of ['disabled','run'])
    assert.throws(()=>host(f,{...plan.config.batch,parallel:[['1.work/T-005']],controlPolicy:control(qa)}),{code:'parallel_solo_qa_checkpoint'},qa);
  // Two tasks already completed without a QA row count, as the decision counts them.
  assert.deepEqual(project(t,chainOf(7,2)).plan().groups,[['T-003'],['T-004']]);
  // Codex review (qa:"external" follow-up): given the policy the batch host will run with, the planner
  // waives the fixed checkpoint as the host does; disabled and run keep the old prediction.
  const policyOf=qa=>({version:2,development:'conversation',bootstrap:'disabled',qa,qaFix:'disabled'});
  const external=f.plan(undefined,undefined,policyOf('external'));
  assert.deepEqual(external.groups,[['T-001'],['T-002'],['T-003'],['T-004'],['T-005'],['T-006']]);
  assert.ok(host(f,{...external.config.batch,controlPolicy:policyOf('external')}));
  // disabled and run keep the checkpoint; given the policy, the planner counts as the host does
  // (any v2 policy has the host decide QA, cm-ai-batch-run.mjs checkSoloQaCheckpoints), so the
  // fifth task stays in the main checkout, its decision resets the count, and the host accepts the plan.
  for(const qa of ['disabled','run']){
    const planned=f.plan(undefined,undefined,policyOf(qa));
    assert.deepEqual(planned.groups,[['T-001'],['T-002'],['T-003'],['T-004'],['T-006']],qa);
    assert.ok(host(f,{...planned.config.batch,controlPolicy:policyOf(qa)}),qa);
    assert.throws(()=>host(f,{...planned.config.batch,parallel:[...planned.config.batch.parallel,['1.work/T-005']],controlPolicy:policyOf(qa)}),
      {code:'parallel_solo_qa_checkpoint'},qa);
  }
  // The CLI reads the same policy file.
  const policyFile=path.join(f.root,'policy.json');fs.writeFileSync(policyFile,JSON.stringify(policyOf('external')));
  const writes=[];const original=process.stdout.write.bind(process.stdout);
  process.stdout.write=chunk=>{writes.push(String(chunk));return true;};
  const quiet=process.stderr.write.bind(process.stderr);process.stderr.write=()=>true;
  let code;try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1','--control-config',policyFile]);}
  finally{process.stdout.write=original;process.stderr.write=quiet;}
  assert.equal(code,1,'qa:"external" without --workflow-config cannot be launched, so it is not planned');
  assert.match(writes.join(''),/^$/);
  const workflowFile=path.join(f.root,'workflow.json');
  fs.writeFileSync(workflowFile,JSON.stringify({qa:null,documentationPaths:[],applicableAgentFiles:[]}));
  writes.length=0;process.stdout.write=chunk=>{writes.push(String(chunk));return true;};
  const errors=[];const originalError=process.stderr.write.bind(process.stderr);process.stderr.write=chunk=>{errors.push(String(chunk));return true;};
  try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1','--control-config',policyFile,'--workflow-config',workflowFile]);}
  finally{process.stdout.write=original;process.stderr.write=originalError;}
  assert.equal(code,0,errors.join(''));assert.deepEqual(JSON.parse(writes.join('')).groups,external.groups);
  // A conversation-mode batch plan hands every member's first round to the session:
  // one batch-level row lists the member runs the batch driver will create.
  const handed=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
    .filter(row=>row.event==='session_handoff');
  const plannedTasks=JSON.parse(writes.join('')).config.batch.tasks;
  // Plans without a conversation policy hand nothing to the session: no row.
  for(const other of [null,{...policyOf('external'),development:'provider'}]){
    const otherSpecs=fs.mkdtempSync(path.join(f.root,'other-'));fs.cpSync(f.specsDir,otherSpecs,{recursive:true});
    fs.rmSync(path.join(otherSpecs,'运行日志.jsonl'),{force:true});
    const otherPolicy=path.join(f.root,'other-policy.json');if(other)fs.writeFileSync(otherPolicy,JSON.stringify(other));
    writes.length=0;process.stdout.write=chunk=>{writes.push(String(chunk));return true;};process.stderr.write=()=>true;
    try{code=main(['--specs-dir',otherSpecs,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-2',
      ...(other?['--control-config',otherPolicy]:[]),'--workflow-config',workflowFile]);}
    finally{process.stdout.write=original;process.stderr.write=originalError;}
    assert.equal(code,0,JSON.stringify(other));assert.equal(JSON.parse(writes.join('')).mode,'batch');
    const file=path.join(otherSpecs,'运行日志.jsonl');
    assert(!fs.existsSync(file)||!fs.readFileSync(file,'utf8').includes('session_handoff'),JSON.stringify(other));
  }
  assert.deepEqual(handed.map(row=>[row.run_id,row.scope,row.work_kind,row.feature,row.member_runs]),
    [['plan-batch-1','batch','develop',plannedTasks[0].feature,plannedTasks.map(task=>batchMemberRunId('plan-batch-1',`${task.feature}/${task.taskId}`))]]);
  // qa:"run" needs a workflow configuration with qa, like its launch.
  fs.writeFileSync(policyFile,JSON.stringify(policyOf('run')));errors.length=0;process.stderr.write=chunk=>{errors.push(String(chunk));return true;};
  try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1','--control-config',policyFile,'--workflow-config',workflowFile]);}
  finally{process.stderr.write=originalError;}
  assert.equal(code,1);assert.match(errors.join(''),/batch_workflow_missing/);
  // Real groups defer their QA and are unaffected.
  assert.deepEqual(project(t,chainOf(7)).plan({enabled:true,max:2,worktree_all:false}).groups,[]);
});
// Review q4: the count is read again under batch.lock. An older host's status call (or a
// legacy batch_start) written after this host was built refuses before anything runs.
// An older host's row lacks created_by too; the QA count is checked first so its restart reason is kept.
test('a batch QA count changed after the host was built refuses under the lock',async t=>{
  const f=project(t,chainOf(7)),plan=f.plan(),batch=host(f,plan.config.batch);
  const unchanged=await batch.handle({operation:'status',requestId:'s1'}).then(value=>value,error=>error);
  assert.notEqual(unchanged?.code,'batch_qa_cadence_changed');
  fs.appendFileSync(path.join(f.specsDir,'运行日志.jsonl'),JSON.stringify({schema_version:1,workflow:'cm-ai',event:'decision',
    phase:'batch_start',run_id:plan.config.batch.batchId,repository_id:'r',plan_digest:digest(plan.config.batch),from_key:'1.work/T-001'})+'\n');
  await assert.rejects(batch.handle({operation:'status',requestId:'s2'}),{code:'batch_qa_cadence_changed',reason:/重启|重新/});
  // A newer release's row on the old count keeps its upgrade refusal, not the restart one.
  const n=project(t,chainOf(7)),newer=n.plan(),late=host(n,newer.config.batch);
  fs.appendFileSync(path.join(n.specsDir,'运行日志.jsonl'),JSON.stringify({schema_version:1,workflow:'cm-ai',event:'decision',
    phase:'batch_start',run_id:newer.config.batch.batchId,repository_id:'r',plan_digest:digest(newer.config.batch),from_key:'1.work/T-001',
    created_by:createdByRecord('99.0.0')})+'\n');
  await assert.rejects(late.handle({operation:'status',requestId:'s3'}),{code:'run_created_by_newer_executor'});
  // Review q5: every member open re-reads it, outside batch.lock too (controlTarget of a
  // serial batch opens its current member).
  const g=project(t,chainOf(3)),serial=g.plan(legacy),other=host(g,serial.config.batch);
  assert.deepEqual(serial.groups,[]);
  fs.appendFileSync(path.join(g.specsDir,'运行日志.jsonl'),JSON.stringify({schema_version:1,workflow:'cm-ai',event:'decision',
    phase:'batch_start',run_id:serial.config.batch.batchId,repository_id:'r',plan_digest:digest({config:serial.config.batch,createdBy:createdByRecord()}),from_key:'1.work/T-001',created_by:createdByRecord()})+'\n');
  await assert.rejects(other.controlTarget(),{code:'batch_qa_cadence_changed'});
  // Outside the lock too: a member store a newer release opened on the old count after
  // this host was built keeps its upgrade refusal (review r3).
  const m=project(t,chainOf(3)),mplan=m.plan(legacy),built=host(m,mplan.config.batch);
  const memberId={repositoryId:'r',runId:batchTaskRunId(mplan.config.batch.batchId,'1.work/T-001')};
  const dir=path.join(m.specsDir,'.reviews','.execution',memberId.runId);fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.chmodSync(path.join(m.specsDir,'.reviews','.execution'),0o700);
  const record={version:1,seq:1,id:'init',kind:'intent',payload:{config:{}},previousDigest:null};
  const state={version:2,identity:memberId,fingerprints:{workflow:'a'.repeat(64),config:'b'.repeat(64),inputs:'c'.repeat(64)},
    createdBy:createdByRecord('99.0.0'),records:[{...record,digest:digest(record)}]};
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify({...state,revision:digest(state)})+'\n',{mode:0o600});
  await assert.rejects(built.controlTarget(),{code:'run_created_by_newer_executor'});
});
// Reviews reg2/reg3: an unreadable member store leaves the batch QA count unknown.
// Guessing either count could freeze the other beside it, so every operation refuses
// until the store reads again (then the count differs from launch: restart).
test('an unreadable member store leaves the batch QA count unknown and refuses',async t=>{
  const f=project(t,chainOf(3)),plan=f.plan(legacy);
  const dir=path.join(f.specsDir,'.reviews','.execution',batchTaskRunId(plan.config.batch.batchId,'1.work/T-001'));
  fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(dir,'state.json'),'{}',{mode:0o600});
  const batch=host(f,plan.config.batch);
  await assert.rejects(batch.handle({operation:'status',requestId:'u1'}),{code:'batch_member_store_unreadable',reason:/读不了/});
  await assert.rejects(batch.controlTarget(),{code:'batch_member_store_unreadable'});
  assert.equal(fs.existsSync(path.join(f.specsDir,'运行日志.jsonl')),false,'nothing is written while the count is unknown');
  fs.rmSync(dir,{recursive:true,force:true});
  await assert.rejects(batch.handle({operation:'status',requestId:'u2'}),{code:'batch_qa_cadence_changed'});
});
// Review reg4: every member is read before deciding (an older readable member first
// never hides a damaged one after it), and a run directory whose store vanished is
// unknown, not absent.
test('the batch QA count reads every member and treats a vanished store as unknown',async t=>{
  const f=project(t,chainOf(3)),plan=f.plan(legacy),execution=path.join(f.specsDir,'.reviews','.execution');
  const store=(taskKey,state)=>{const dir=path.join(execution,batchTaskRunId(plan.config.batch.batchId,taskKey));
    fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.chmodSync(execution,0o700);
    if(state!==undefined)fs.writeFileSync(path.join(dir,'state.json'),state,{mode:0o600});return dir;};
  const identity={repositoryId:'r',runId:batchTaskRunId(plan.config.batch.batchId,'1.work/T-001')};
  const record={version:1,seq:1,id:'init',kind:'intent',payload:{config:{}},previousDigest:null};
  const older={version:2,identity,fingerprints:{workflow:'a'.repeat(64),config:'b'.repeat(64),inputs:'c'.repeat(64)},
    createdBy:createdByRecord(),records:[{...record,digest:digest(record)}]};
  store('1.work/T-001',JSON.stringify({...older,revision:digest(older)})+'\n');
  const damaged=store('1.work/T-002','{}');
  await assert.rejects(host(f,plan.config.batch).handle({operation:'status',requestId:'v1'}),{code:'batch_member_store_unreadable'});
  fs.rmSync(path.join(damaged,'state.json'));
  await assert.rejects(host(f,plan.config.batch).handle({operation:'status',requestId:'v2'}),{code:'batch_member_store_unreadable'});
  fs.rmSync(damaged,{recursive:true,force:true});
  assert.notEqual(await host(f,plan.config.batch).handle({operation:'status',requestId:'v3'}).then(()=>null,error=>error.code),'batch_member_store_unreadable');
});
test('a fifth task kept in the main checkout resets the count when the host policy decides QA',t=>{
  // Ticket 05: T-005 stays in the main checkout as the fifth without QA, so its QA
  // triggers for certain and T-006 starts from zero again. That holds only where the
  // host policy decides QA: a workflow configuration, or the batch's control policy.
  const none={qa:{criticalPaths:{}},applicableAgentFiles:[]};
  const keys=ids=>ids.map(id=>[`T-00${id}`]);
  const f=project(t,chainOf(9)),plan=f.plan(undefined,none);
  assert.deepEqual(plan.groups,keys([1,2,3,4,6,7,8]));
  const every=workflow=>Object.fromEntries(plan.config.batch.tasks.map(task=>[`1.work/${task.taskId}`,workflow]));
  assert.ok(host(f,plan.config.batch,every(none)));
  assert.ok(host(f,{...plan.config.batch,controlPolicy:{version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'}}));
  // Without either the session supplies the decision, which may skip: no certain reset.
  assert.deepEqual(f.plan().groups,keys([1,2,3,4]));
  assert.throws(()=>host(f,plan.config.batch),{code:'parallel_solo_qa_checkpoint',reason:/^1\.work\/T-006: /});
  // A task kept in the main checkout for a registered path may or may not trigger (the
  // decision sees the files actually changed), so both counts stay possible after it.
  const auth={qa:{criticalPaths:{authentication:['f2.js']}},applicableAgentFiles:[]};
  assert.deepEqual(f.plan(undefined,auth).groups,keys([1,3,4,6,8]));
  assert.throws(()=>host(f,{...plan.config.batch,parallel:[1,3,4,6,7].map(id=>[`1.work/T-00${id}`])},every(auth)),{code:'parallel_solo_qa_checkpoint',reason:/T-007/});
  // Tasks completed with no QA row at all stay counted after a triggered QA (feature-v1
  // member runs as well).
  const done=project(t,chainOf(9,2)),walked=done.plan(undefined,none);
  assert.deepEqual(walked.groups,keys([3,4,6,7]));
  assert.ok(host(done,walked.config.batch,Object.fromEntries(walked.config.batch.tasks.map(task=>[`1.work/${task.taskId}`,none]))));
});
test('the count walk keeps every reset a group, qa:null or several features may hide',t=>{
  // Review r1 (ticket 05). Each case once let a one-member group reach five in its worktree.
  const none={qa:{criticalPaths:{}},applicableAgentFiles:[]};
  const solo=ids=>ids.map(id=>[`1.work/T-00${id}`]);
  const every=(batch,workflow)=>Object.fromEntries(batch.tasks.map(task=>[`1.work/${task.taskId}`,workflow]));
  // 1. A workflow with qa:null keeps the session-supplied QA decision: no certain reset.
  const f=project(t,chainOf(9)),reset=f.plan(undefined,none);
  assert.deepEqual(f.plan(undefined,{qa:null,applicableAgentFiles:[]}).groups,solo([1,2,3,4]).map(([key])=>[key.slice(7)]));
  assert.throws(()=>host(f,reset.config.batch,every(reset.config.batch,{qa:null,applicableAgentFiles:[]})),
    {code:'parallel_solo_qa_checkpoint',reason:/^1\.work\/T-006: /});
  // 2. A blocked member of a real group reruns in the main checkout and may trigger QA
  // there, after the other members' rows: the count after the group may be low.
  const grouped=`- [ ] T-001: t1${scope('f1.js')}\n- [ ] T-002: t2${scope('f2.js')}\n`
    +Array.from({length:7},(_,index)=>`- [ ] T-00${index+3}: t${index+3}${scope(`f${index+3}.js`)}\n`).join('')
    +'\n- T-003 依赖 T-001, T-002\n'+Array.from({length:6},(_,index)=>`- T-00${index+4} 依赖 T-00${index+3}\n`).join('');
  const g=project(t,grouped),plan=g.plan(undefined,none);
  assert.deepEqual(plan.groups,[['T-001','T-002'],['T-003'],['T-004'],['T-008']]);
  assert.ok(host(g,plan.config.batch,every(plan.config.batch,none)));
  assert.throws(()=>host(g,{...plan.config.batch,parallel:[['1.work/T-001','1.work/T-002'],...solo([3,4,6,7,8])]},every(plan.config.batch,none)),
    {code:'parallel_solo_qa_checkpoint',reason:/^1\.work\/T-006: /});
  // 3. A hand-written group out of task order starts at its first member (T-001 and T-005
  // run first), and a blocked later member reruns only once it is the first unfinished
  // task, after the outside tasks before it (review r2: T-003 rerun after T-002 reset the
  // count, T-008 reached five). With one-member groups, groups must be contiguous.
  const free=Array.from({length:9},(_,index)=>`- [ ] T-00${index+1}: t${index+1}${scope(`f${index+1}.js`)}\n`).join('');
  const h=project(t,free),batch=h.plan(undefined,none).config.batch;
  assert.throws(()=>host(h,{...batch,parallel:[['1.work/T-001','1.work/T-005'],...solo([7,8])]},every(batch,none)),
    {code:'parallel_solo_split_group',reason:/^1\.work\/T-001,1\.work\/T-005: /});
  assert.throws(()=>host(h,{...batch,parallel:[['1.work/T-001','1.work/T-003'],...solo([8])]},every(batch,none)),
    {code:'parallel_solo_split_group',reason:/^1\.work\/T-001,1\.work\/T-003: /});
  // Codex review r3: policy qa:"external" waives only the fixed QA checkpoint, never the
  // grouping rules (a later member merged ahead of the serial task between).
  const external={version:2,development:'conversation',bootstrap:'disabled',qa:'external',qaFix:'disabled'};
  assert.throws(()=>host(h,{...batch,parallel:[['1.work/T-001','1.work/T-003'],...solo([4])],controlPolicy:external},every(batch,none)),
    {code:'parallel_solo_split_group'});
  // Contiguous in task order is enough, whatever the order inside the group; and with no
  // one-member group there is no count to protect.
  assert.ok(host(h,{...batch,parallel:[['1.work/T-002','1.work/T-001'],...solo([8])]},every(batch,none)));
  assert.ok(host(h,{...batch,parallel:[['1.work/T-001','1.work/T-005']]},every(batch,none)));
  // 4. The walk predicts one feature's count: no one-member group in a batch of several
  // features.
  const more=path.join(h.specsDir,'2.more');fs.mkdirSync(more);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(more,name),'# Fixture\n');
  fs.writeFileSync(path.join(more,'tasks.md'),`- [ ] T-001: g1${scope('g1.js')}\n`);
  fs.writeFileSync(path.join(h.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work','2.more'],specFiles:buildManifest(h.specsDir)}));
  assert.throws(()=>host(h,{...batch,tasks:[...batch.tasks,{feature:'2.more',taskId:'T-001',scope:['g1.js'],requirements:[]}],
    parallel:solo([1])},{...every(batch,none),'2.more/T-001':none}),{code:'parallel_solo_multi_feature'});
  assert.throws(()=>host(h,{...batch,tasks:[...batch.tasks,{feature:'2.more',taskId:'T-001',scope:['g1.js'],requirements:[]}],
    parallel:solo([1]),controlPolicy:external},{...every(batch,none),'2.more/T-001':none}),{code:'parallel_solo_multi_feature'});
});
test('one-member groups skip a task whose scope hits a registered QA critical path',t=>{
  const workflow={qa:{criticalPaths:{authentication:['a.js']}},applicableAgentFiles:[]};
  const f=project(t,diamond());
  // T-001 changes a.js (authentication): it stays in the main checkout.
  assert.deepEqual(f.plan(undefined,workflow).groups,[['T-002','T-003']]);
  // A registered path a real group member changes does not matter: that QA is deferred.
  assert.deepEqual(f.plan(undefined,{qa:{criticalPaths:{payment:['b.js']}},applicableAgentFiles:[]}).groups,[['T-001'],['T-002','T-003']]);
  // The batch host checks the workflows it is launched with, whatever the plan said.
  const plan=f.plan();
  assert.deepEqual(plan.groups,[['T-001'],['T-002','T-003']]);
  assert.throws(()=>host(f,plan.config.batch,{'1.work/T-001':workflow}),{code:'parallel_solo_qa_checkpoint'});
  // Learning writes AGENTS.md, so a registered AGENTS.md path counts as well.
  assert.throws(()=>host(f,plan.config.batch,{'1.work/T-001':{qa:{criticalPaths:{api:['AGENTS.md']}},applicableAgentFiles:[]}}),
    {code:'parallel_solo_qa_checkpoint'});
  assert.ok(host(f,plan.config.batch,{'1.work/T-001':{qa:{criticalPaths:{api:['other.js']}},applicableAgentFiles:[]}}));
});
test('one-member groups need the project configuration a worktree gets from Git',t=>{
  // Review r2: a Git-ignored local .cm-workflow.yml does not reach the worktree, where QA
  // reloads the configuration. Here it narrows tests to commands, so the main checkout sees
  // no applicable browser case while the worktree (defaults) would plan one.
  const f=project(t,diamond(),{caseKinds:['logic','browser']});
  const cases=path.join(f.specsDir,'1.work','test-cases.json'),contract=JSON.parse(fs.readFileSync(cases,'utf8'));
  contract.cases.find(item=>item.kind==='browser').blocking=false;fs.writeFileSync(cases,JSON.stringify(contract));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const git=(...args)=>{const result=spawnSync('git',['-C',f.codeProject,...args],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout;};
  git('init','-q','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  fs.writeFileSync(path.join(f.codeProject,'.gitignore'),'.cm-workflow.yml\n');
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\npolicies:\n  tests: [commands]\n');
  git('add','-A');git('commit','-qm','base');assert.equal(git('status','--porcelain'),'');
  const plan=f.plan();
  assert.deepEqual(plan.groups,[['T-002','T-003']]);
  assert.throws(()=>host(f,{...plan.config.batch,parallel:[['1.work/T-001'],['1.work/T-002','1.work/T-003']]}),{code:'parallel_solo_config_untracked'});
  // Committed as it is, the same bytes reach every worktree: one-member groups are back.
  fs.writeFileSync(path.join(f.codeProject,'.gitignore'),'');git('add','-A');git('commit','-qm','track config');
  assert.deepEqual(f.plan().groups,[['T-001'],['T-002','T-003']]);
  // Review r3: tracked and `git status` clean is not enough. With skip-worktree the main
  // checkout keeps a local override that a worktree (checked out from HEAD) never sees.
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\n');git('commit','-qam','default config in HEAD');
  git('update-index','--skip-worktree','.cm-workflow.yml');
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\npolicies:\n  tests: [commands]\n');
  assert.equal(git('status','--porcelain'),'');
  const diverged=f.plan();
  assert.deepEqual(diverged.groups,[['T-002','T-003']]);
  assert.throws(()=>host(f,{...diverged.config.batch,parallel:[['1.work/T-001'],['1.work/T-002','1.work/T-003']]}),{code:'parallel_solo_config_diverged'});
  // The same holds for assume-unchanged.
  git('update-index','--no-skip-worktree','.cm-workflow.yml');git('checkout','--','.cm-workflow.yml');
  git('update-index','--assume-unchanged','.cm-workflow.yml');
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\npolicies:\n  tests: [commands]\n');
  assert.equal(git('status','--porcelain'),'');
  assert.deepEqual(f.plan().groups,[['T-002','T-003']]);
});

test('a scaffold feature is serial; a finished project is complete; settings are validated',t=>{
  assert.deepEqual(project(t,`- [ ] T-001: scaffold\n  - 范围: 串行\n`,{feature:'0.bootstrap',emptyCode:true}).plan(),{mode:'serial',feature:'0.bootstrap',reason:'bootstrap_feature'});
  assert.deepEqual(project(t,diamond().replaceAll('- [ ]','- [x]')).plan(),{mode:'complete'});
  assert.deepEqual(parallelSettings({}),{enabled:true,max:2,worktree_all:true});
  assert.deepEqual(parallelSettings({parallel:{max:3}}),{enabled:true,max:3,worktree_all:true});
  assert.deepEqual(parallelSettings({parallel:{worktree_all:false}}),{enabled:true,max:2,worktree_all:false});
  for(const parallel of [{max:5},{max:0},{enabled:'yes'},{max:2.5},{worktree_all:'no'},{worktree_all:1}])assert.throws(()=>parallelSettings({parallel}),{code:'invalid_parallel_settings'});
});

test('the CLI reads the project parallel settings and prints the plan',t=>{
  const f=project(t,diamond());
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\nparallel:\n  enabled: false\n');
  const writes=[];const original=process.stdout.write.bind(process.stdout);
  process.stdout.write=chunk=>{writes.push(String(chunk));return true;};
  let code;try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
  finally{process.stdout.write=original;}
  assert.equal(code,0);assert.deepEqual(JSON.parse(writes.join('')).groups,[]);
});

test('the planner snapshots worktree setup only for grouped batches with non-empty options',t=>{
  const f=project(t,diamond());
  const settings={...legacy},worktree={copy:['.env'],setup:['true'],timeout_seconds:32};
  const input={specsDir:f.specsDir,codeProject:f.codeProject,repositoryId:'r',batchId:'plan-batch-1',settings};
  const plan=planCmAiBatch({...input,worktree});
  assert.deepEqual(plan.groups,[['T-002','T-003']]);
  worktree.copy.push('other');worktree.setup[0]='false';worktree.timeout_seconds=5;
  assert.deepEqual(plan.config.batch.worktreeSetup,{version:1,copy:['.env'],setup:['true'],timeoutSeconds:32});
  assert.ok(createCmAiBatch({configuration:plan.config.batch,executionFor:async()=>({}),logHome:path.join(f.root,'log')}));
  for(const candidate of [planCmAiBatch(input),planCmAiBatch({...input,worktree:{copy:[],setup:[],timeout_seconds:32}}),
    planCmAiBatch({...input,worktree,settings:{...settings,enabled:false}})])
    assert.equal(Object.hasOwn(candidate.config.batch,'worktreeSetup'),false);
});

test('the batch planner CLI carries project worktree setup and its default timeout into the plan',t=>{
  const f=project(t,diamond());
  const configPath=path.join(f.codeProject,'.cm-workflow.yaml');
  fs.writeFileSync(configPath,'version: 1\nparallel: {worktree_all: false}\nworktree: {copy: [".env"], setup: ["true"]}\n');
  const entry=fileURLToPath(new URL('./cm-ai-batch-plan.mjs',import.meta.url));
  const run=spawnSync(process.execPath,[entry,'--specs-dir',f.specsDir,'--code-project',f.codeProject,
    '--repository-id','r','--batch-id','plan-batch-1'],{encoding:'utf8',env:{...process.env,CM_WORKFLOW_HOME:path.join(f.root,'home')}});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).config.batch.worktreeSetup,{version:1,copy:['.env'],setup:['true'],timeoutSeconds:600});
});

test('the CLI reads parallel.worktree_all; the default gives every task before the last its own worktree',t=>{
  const run=f=>{
    const writes=[];const original=process.stdout.write.bind(process.stdout);
    process.stdout.write=chunk=>{writes.push(String(chunk));return true;};
    let code;try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
    finally{process.stdout.write=original;}
    assert.equal(code,0);return JSON.parse(writes.join('')).groups;
  };
  assert.deepEqual(run(project(t,diamond())),[['T-001'],['T-002','T-003']]);
  const legacyProject=project(t,diamond());
  fs.writeFileSync(path.join(legacyProject.codeProject,'.cm-workflow.yml'),'version: 1\nparallel:\n  worktree_all: false\n');
  assert.deepEqual(run(legacyProject),[['T-002','T-003']]);
});

test('the CLI reads --workflow-config and keeps a task hitting a registered QA path in the main checkout',t=>{
  const f=project(t,diamond()),workflow=path.join(f.root,'workflow.json');
  fs.writeFileSync(workflow,JSON.stringify({qa:{commands:[],environment:{kind:'web',carrier:'browser',target:'fixture',scope:'local'},
    criticalPaths:{authentication:['a.js']}},documentationPaths:[],applicableAgentFiles:[]}));
  const writes=[];const original=process.stdout.write.bind(process.stdout);
  process.stdout.write=chunk=>{writes.push(String(chunk));return true;};
  let code;try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1','--workflow-config',workflow]);}
  finally{process.stdout.write=original;}
  assert.equal(code,0);assert.deepEqual(JSON.parse(writes.join('')).groups,[['T-002','T-003']]);
});

// Grammar 3 (design 3.3/3.5): the session's walkthrough stays in the batch as the
// serial last task; the plan lists it in batch.memberDevelopment and fills workflows.
const workflowConfig=Object.freeze({qa:null,documentationPaths:[],applicableAgentFiles:[]});
const walkthrough='\n  - 开发: 会话';
test('grammar 3: the session last task stays serial in the batch and is listed in memberDevelopment',t=>{
  const tasks=diamond().replace(`- [ ] T-004: final${scope('d.js')}`,`- [ ] T-004: final${scope('d.js')}${walkthrough}`);
  const f=project(t,tasks,{taskGrammar:3}),plan=f.plan(legacy,workflowConfig);
  assert.deepEqual(plan.groups,[['T-002','T-003']]);
  assert.deepEqual(plan.config.batch.tasks.map(task=>task.taskId),['T-001','T-002','T-003','T-004']);
  assert.deepEqual(plan.config.batch.memberDevelopment,{'1.work/T-004':'session'});
  assert.deepEqual(Object.keys(plan.config.batch),['version','repositoryId','batchId','specsDir','codeProject','tasks','parallel','memberDevelopment']);
  assert.deepEqual(Object.values(plan.config.workflows),[workflowConfig,workflowConfig,workflowConfig,workflowConfig]);
  // Under grammar 2 the same bytes have no session task: the field is absent.
  const two=project(t,tasks,{taskGrammar:2}).plan(legacy,workflowConfig);
  assert.equal(Object.hasOwn(two.config.batch,'memberDevelopment'),false);
});
test('without a session task the plan has the exact pre-grammar-3 shape; a workflow config fills workflows',t=>{
  for(const taskGrammar of [null,2,3]){
    const f=project(t,diamond(),{taskGrammar}),plan=f.plan(legacy);
    assert.deepEqual(plan.config,{batch:{version:1,repositoryId:'r',batchId:'plan-batch-1',specsDir:f.specsDir,codeProject:f.codeProject,
      tasks:[['T-001','a.js'],['T-002','b.js'],['T-003','c.js'],['T-004','d.js']].map(([taskId,file])=>({feature:'1.work',taskId,scope:[file],requirements:[]})),
      parallel:[['1.work/T-002','1.work/T-003']]},
      workflows:{'1.work/T-001':null,'1.work/T-002':null,'1.work/T-003':null,'1.work/T-004':null}});
    assert.deepEqual(f.plan(legacy,workflowConfig).config.workflows,Object.fromEntries(['T-001','T-002','T-003','T-004'].map(id=>[`1.work/${id}`,workflowConfig])));
  }
});
test('the CLI writes --workflow-config into every member workflows entry',t=>{
  const f=project(t,diamond()),file=path.join(f.root,'workflow.json');
  fs.writeFileSync(file,JSON.stringify(workflowConfig));
  const writes=[];const original=process.stdout.write.bind(process.stdout);
  process.stdout.write=chunk=>{writes.push(String(chunk));return true;};
  let code;try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1','--workflow-config',file]);}
  finally{process.stdout.write=original;}
  assert.equal(code,0);
  assert.ok(Object.values(JSON.parse(writes.join('')).config.workflows).every(item=>JSON.stringify(item)===JSON.stringify(workflowConfig)));
});
test('grammar 3: a task waiting for the session task, directly or transitively, is refused by the planner',t=>{
  const text=deps=>[1,2,3].map(n=>`- [ ] T-00${n}: t${n}${scope(`${n}.js`)}${n===3?walkthrough:''}`).join('\n')+'\n\n'+deps.join('\n')+'\n';
  const refused=(deps,dependents)=>assert.throws(()=>project(t,text(deps),{taskGrammar:3}).plan(legacy),
    error=>error.code==='session_task_depended_on'&&error.reason.includes(`任务 ${dependents} 直接或间接依赖`)&&error.reason.includes('T-003'),deps.join(' / '));
  // Declared last, but the dependency order would run T-003 before T-001.
  refused(['- T-001 依赖 T-003'],'T-001');
  refused(['- T-001 依赖 T-002','- T-002 依赖 T-003'],'T-001, T-002');
  // Legal: the session task waits for the others and is the last task the batch runs.
  const plan=project(t,text(['- T-003 依赖 T-001, T-002']),{taskGrammar:3}).plan(legacy);
  assert.equal(plan.mode,'batch');assert.equal(plan.config.batch.tasks.at(-1).taskId,'T-003');
  assert.deepEqual(plan.config.batch.memberDevelopment,{'1.work/T-003':'session'});
});
test('grammar 3 session tasks: not final, several, or (defensively) grouped are refused by code',t=>{
  const chain=(marks)=>[1,2,3].map(n=>`- [ ] T-00${n}: t${n}${scope(`${n}.js`)}${marks.includes(n)?walkthrough:''}`).join('\n')+'\n';
  assert.throws(()=>project(t,chain([2]),{taskGrammar:3}).plan(),{code:'session_task_not_final'});
  assert.throws(()=>project(t,chain([2,3]),{taskGrammar:3}).plan(),{code:'session_task_multiple'});
  assert.equal(project(t,chain([2]),{taskGrammar:2}).plan().mode,'batch','grammar 2 ignores the mark');
  // The final task is never a group member; one marked session is still listed alone.
  const plan=project(t,chain([3]),{taskGrammar:3}).plan();
  assert.ok(plan.groups.every(group=>!group.includes('T-003')));assert.deepEqual(plan.config.batch.memberDevelopment,{'1.work/T-003':'session'});
});

// 2026-12-01 探针实跑：.cm-workflow.yml 读取失败只输出 {"error":{"code":"batch_plan_failed"}}，真实原因丢失。
test('a project config error keeps its message as the reason',t=>{
  const f=project(t,diamond());
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 2\n');
  const writes=[];const original=process.stderr.write.bind(process.stderr);
  process.stderr.write=chunk=>{writes.push(String(chunk));return true;};
  let code;try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
  finally{process.stderr.write=original;}
  assert.equal(code,1);const {error}=JSON.parse(writes.join(''));
  assert.equal(error.code,'batch_plan_failed');
  assert.match(error.reason,/config\.version must equal integer 1/);assert.match(error.reason,/\.cm-workflow\.yml/);
  // A parser error that would quote the file's own text keeps only its fixed prefix.
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\nroles: {fixture-private-value}\n');
  writes.length=0;process.stderr.write=chunk=>{writes.push(String(chunk));return true;};
  try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
  finally{process.stderr.write=original;}
  assert.equal(code,1);const quoted=JSON.parse(writes.join('')).error;
  assert.match(quoted.reason,/项目工作流配置无效：invalid inline mapping item（原文不回显）/);assert.doesNotMatch(quoted.reason,/fixture-private-value/);
  // The user-level runtimes.yml error carries a file prefix; it is cut the same way.
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\n');
  const home=path.join(f.root,'user-home');fs.mkdirSync(home);
  fs.writeFileSync(path.join(home,'runtimes.yml'),'version: 1\nroles: {fixture-private-value}\n');
  const saved=process.env.CM_WORKFLOW_HOME;process.env.CM_WORKFLOW_HOME=home;
  writes.length=0;process.stderr.write=chunk=>{writes.push(String(chunk));return true;};
  try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
  finally{process.stderr.write=original;if(saved===undefined)delete process.env.CM_WORKFLOW_HOME;else process.env.CM_WORKFLOW_HOME=saved;}
  assert.equal(code,1);const user=JSON.parse(writes.join('')).error;
  assert.match(user.reason,/invalid inline mapping item（原文不回显）/,user.reason);assert.doesNotMatch(user.reason,/fixture-private-value/);
  // Codex 第三轮：原文里写上 "invalid JSON near byte 7" 曾让整条消息跳过截断。
  fs.writeFileSync(path.join(home,'runtimes.yml'),'version: 1\nruntimes: {fixture-private-value invalid JSON near byte 7}\n');
  writes.length=0;process.env.CM_WORKFLOW_HOME=home;process.stderr.write=chunk=>{writes.push(String(chunk));return true;};
  try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
  finally{process.stderr.write=original;if(saved===undefined)delete process.env.CM_WORKFLOW_HOME;else process.env.CM_WORKFLOW_HOME=saved;}
  assert.equal(code,1);const tail=JSON.parse(writes.join('')).error;
  assert.match(tail.reason,/（原文不回显）/,tail.reason);assert.doesNotMatch(tail.reason,/fixture-private-value/);
  // A genuine byte-position JSON error keeps its position.
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.json'),'{"version":1} x');
  fs.rmSync(path.join(f.codeProject,'.cm-workflow.yml'));
  writes.length=0;process.stderr.write=chunk=>{writes.push(String(chunk));return true;};
  try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
  finally{process.stderr.write=original;}
  assert.equal(code,1);assert.match(JSON.parse(writes.join('')).error.reason,/invalid JSON near byte \d+。/);
  // Codex 第四轮：键名、字段路径和文件路径也会被拼进报错；只放行已知字段名与固定文案。
  for(const [text,shown] of [
    ['{"version":1,"g\\u0068p_FIXTUREONLY123456":true}',/config has unknown field\(s\)（字段名不回显）/],
    ['{"version":1,"g\\u0068p_FIXTUREONLY123456":1,"g\\u0068p_FIXTUREONLY123456":2}',/有重复的键（键名不回显）/],
    ['{"version":1,"roles":{"g\\u0068p_FIXTUREONLY123456":{"password":"x"}}}',/有凭证字段名或疑似密钥的值（位置不回显）/],
  ]){
    fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.json'),text);
    writes.length=0;process.stderr.write=chunk=>{writes.push(String(chunk));return true;};
    try{code=main(['--specs-dir',f.specsDir,'--code-project',f.codeProject,'--repository-id','r','--batch-id','plan-batch-1']);}
    finally{process.stderr.write=original;}
    assert.equal(code,1);const {reason}=JSON.parse(writes.join('')).error;
    assert.match(reason,shown,reason);assert.doesNotMatch(reason,/FIXTUREONLY|password/,reason);
  }
});

test('a config error message keeps only known field names, fixed wording and line numbers',()=>{
  for(const [message,expected] of [
    ['config.version must equal integer 1','config.version must equal integer 1'],
    ['runtimes.yml: user.preset must be one of: claude-only, codex-only','runtimes.yml: user.preset must be one of: claude-only, codex-only'],
    ["line 3: expected 'key: value'","line 3: expected 'key: value'"],
    ['config.policies.tests must be a non-empty list of logic/commands/browser','config.policies.tests must be a non-empty list of logic/commands/browser'],
    ['/tmp/fixture-proj/.cm-workflow.yml: EACCES: permission denied','配置格式或字段不合法（原文含用户写的内容，不回显）'],
    ['cannot read configuration /tmp/fixture/x.yml: boom','配置格式或字段不合法（原文含用户写的内容，不回显）'],
    ['line 4: duplicate key "ghp_x"','line 4: 有重复的键（键名不回显）'],
    ['config.ghp_FIXTURE.inner: secret-like values are forbidden','有凭证字段名或疑似密钥的值（位置不回显）'],
    ['unknown workflow role: ghp_FIXTURE','配置格式或字段不合法（原文含用户写的内容，不回显）'],
    // Codex 第五轮：截断后引号不闭合、键名含空格或方括号、路径含空格，都曾漏出原文。
    ['line 2: duplicate key "PRIVATE_PART: suffix"','line 2: 有重复的键（键名不回显）'],
    ['duplicate JSON object key "PRIVATE_PART: suffix"','有重复的键（键名不回显）'],
    ['config.roles.private team.password: credential fields are forbidden','有凭证字段名或疑似密钥的值（位置不回显）'],
    ['config.roles[x PRIVATE].a: secret-like values are forbidden','有凭证字段名或疑似密钥的值（位置不回显）'],
    ['user.runtimes: /cm-probe/Private Folder/runtimes.yml: EISDIR','user.runtimes: 用户级 runtimes.yml 读取失败（路径与系统原文不回显）'],
    ['line 5: missing value for "PRIVATE_PART"','line 5: 缺少值（键名不回显）'],
    // 正常诊断保留定位信息。
    ['config.roles.coder.model must be a non-empty string','config.roles.coder.model must be a non-empty string'],
    ['config.project.type must be one of: generic, web','config.project.type must be one of: generic, web'],
    ["invalid JSON: expected ':'","invalid JSON: expected ':'"],
    ['config.roles has unknown field(s): PRIVATE_PART','config.roles has unknown field(s)（字段名不回显）'],
    ['roles.reviewer.adapter claude-cli needs the claude runtime, but runtimes.available declares codex','roles.reviewer.adapter claude-cli needs the claude runtime, but runtimes.available declares codex'],
    ['invalid inline mapping item: PRIVATE_PART','invalid inline mapping item（原文不回显）'],
    // Codex 第六轮：多份配置、超长和带大写的合法选项要能看出该查哪里。
    ['multiple CM workflow configs found: .cm-workflow.json, .cm-workflow.yml','multiple CM workflow configs found: .cm-workflow.json, .cm-workflow.yml'],
    ['configuration file exceeds 65536 bytes: /tmp/x y/.cm-workflow.yml','项目配置文件 configuration file exceeds 65536 bytes（路径不回显）'],
    // Codex 第七轮：用户级文件读取失败时没有 runtimes.yml: 前缀，要能看出是用户级那份。
    ['/tmp/x y/runtimes.yml: configuration exceeds 65536 bytes','用户级 runtimes.yml: configuration exceeds 65536 bytes'],
    ['/tmp/x y/runtimes.yml: configuration must be a regular file','用户级 runtimes.yml: configuration must be a regular file'],
    // Codex 第八轮：根目录下的用户级文件、lstat 阶段的读取失败也要指出用户级 runtimes.yml。
    ['/runtimes.yml: configuration exceeds 65536 bytes','用户级 runtimes.yml: configuration exceeds 65536 bytes'],
    ["user.runtimes: EACCES: permission denied, lstat '/tmp/x y/runtimes.yml'",'user.runtimes: 用户级 runtimes.yml 读取失败（路径与系统原文不回显）'],
    ["/tmp/x y/runtimes.yml: EACCES: permission denied, open '/tmp/x y/runtimes.yml'",'用户级 runtimes.yml 读取失败（路径与系统原文不回显）'],
    // Codex 第七轮：未知键名写成「路径: 安全句」的样子，曾被当成安全诊断显示。
    ['config has unknown field(s): note: config.project.type must be one of: Demo.PrivateTeam','config has unknown field(s)（字段名不回显）'],
    ['runtimes.yml: user has unknown field(s): x: config.version must equal integer 1','runtimes.yml: user has unknown field(s)（字段名不回显）'],
    ['config.roles.external_expert.model_policy must be one of: auto, strict-Pro','config.roles.external_expert.model_policy must be one of: auto, strict-Pro'],
    ['preset must be one of: claude-only, codex-only','preset must be one of: claude-only, codex-only'],
  ])assert.equal(redactConfigMessage(message),expected,message);
});

// 守卫：cm-workflow-config.mjs 里任何报错模板，插值位置填上用户内容都不得回显（Codex 第一至七轮的同类泄露）。
// Each slot gets a strong canary and a plain lowercase word. A slot may show the plain word only
// when it is listed here by its exact template and slot index, with why the parser itself
// produces that value; a new or changed template is checked strictly (Codex round 7: exempting
// by variable name let a user key through).
const CODE_DERIVED=new Map([
  // rejectUnknown/requireMapping/requireString are called with code-written locations only.
  ['${location} has unknown field(s): ${unknown.join(\', \')}',[0]],
  ['${location} must be a mapping',[0]],['${location} must be a non-empty string',[0]],
  ['${location} contains unsupported characters',[0]],
  // Choices are code constants.
  ['${location} must be one of: ${[...choices].sort().join(\', \')}',[0,1]],
  ['preset must be one of: ${Object.keys(RUNTIME_PRESETS).join(\', \')}',[0]],
  // validateRaw/validateEffective iterate roles only after rejectUnknown(ROLE_NAMES); adapter
  // values pass requireString(ADAPTERS) first; runtimes come from CLI_ADAPTER_RUNTIME.
  ['config.roles.${role}.adapter cannot be external-browser; only external_expert may use the external browser',[0]],
  ['config.roles.${role}.adapter browser is reserved for browser_qa',[0]],
  ['config.roles.${role}.source browser is reserved for external_expert',[0]],
  ['config.roles.${role}.enabled must be boolean',[0]],
  ['roles.${role}.adapter cannot be external-browser; only external_expert may use it',[0]],
  ['roles.${role}.adapter browser is reserved for browser_qa',[0]],
  ['roles.${role}.source browser is reserved for external_expert',[0]],
  ['roles.${role}.adapter ${roleData.adapter} needs the ${runtime} runtime, but runtimes.available declares ${available}',[0,1,2,3]],
  ['roles.coder and roles.reviewer both resolve to ${coder}; with runtimes.available both, review must run on the other runtime',[0]],
]);
test('no ConfigError template echoes an interpolated value through the batch plan reason',()=>{
  const source=fs.readFileSync(new URL('./cm-workflow-config.mjs',import.meta.url),'utf8');
  const calls=[...source.matchAll(/\bConfigError\s*\(/g)].length;
  const templates=[...source.matchAll(/new ConfigError\(`([^`]*)`\)/g)].map(match=>match[1]);
  const plain=[...source.matchAll(/new ConfigError\(('[^']*'|"[^"]*")\)/g)].map(match=>match[1].slice(1,-1));
  // 'text'+expr concatenation becomes a template with one slot.
  const joined=[...source.matchAll(/new ConfigError\('([^']*)'\+(.+?)\);/g)].map(match=>`${match[1]}\${${match[2]}}`);
  assert.equal(templates.length+plain.length+joined.length,calls,'ConfigError 有守卫不认识的写法：写成 new ConfigError(`模板`)、纯字符串或 \'文字\'+表达式，或扩展本守卫');
  const strong='CANARY x: "q" /p a]b.c',weak=['canary_private','canaryprivate'],leaks=[];
  for(const template of [...templates,...joined]){
    const slots=template.match(/\$\{[^}]*\}/g)??[];
    for(let target=0;target<slots.length;target++){
      for(const canary of [strong,...(CODE_DERIVED.get(template)?.includes(target)?[]:weak)]){
        let slot=0;const message=template.replace(/\$\{[^}]*\}/g,()=>slot++===target?canary:'config');
        for(const wrapped of [message,`runtimes.yml: ${message}`,`line 3: ${message}`,`/tmp/x y/runtimes.yml: ${message}`])
          if(/canary/i.test(redactConfigMessage(wrapped)))leaks.push(`${template} [${target}] → ${redactConfigMessage(wrapped)}`);
      }
    }
  }
  assert.deepEqual(leaks,[]);
  for(const message of plain)assert.doesNotMatch(redactConfigMessage(message),/canary/i);
});
