// A parallel batch member that stops on spec_drift in a terminal state before its
// merge is the batch's to resolve: the next advance reschedules it as a serial second
// generation (bound to the re-approved spec), so the member's own text only lands in
// the batch_member_blocked log row and the WIP commit, and must not name a single-task
// exit there either. A member already in its merge is never rescheduled: its text is
// the batch result. Serial and v2 members: cm-ai-spec-rebind.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';

const SINGLE_TASK_ONLY=/--rebind-spec-material|cancel 本运行|本运行可继续|apply 换绑|--supersede-reviewed-evidence/;
// Re-approval as the approval gate records it: the manifest follows the files.
function reapprove(specsDir){
  const file=path.join(specsDir,'.cm-specs-status'),status=JSON.parse(fs.readFileSync(file,'utf8'));
  status.specFiles=buildManifest(specsDir);fs.writeFileSync(file,JSON.stringify(status));
}
const rows=specsDir=>fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
const scenario=(mode,fixture)=>batchFixture(mode,{setupFixture:{config:{version:1,copy:[],setup:[],timeoutSeconds:600},...fixture}});
async function finishes({specsDir,feature,open,codeProject,git},rescheduled){
  const key=`${feature}/T-002`;
  assert.equal(rescheduled.code,'batch_member_rescheduled',JSON.stringify(rescheduled));assert.ok(rescheduled.rescheduled.includes(key));
  const blocked=rows(specsDir).find(row=>row.phase==='batch_member_blocked'&&row.from_key===key);
  assert.equal(blocked.code,'spec_drift');assert.equal(blocked.generation,2);
  assert.match(blocked.reason,/尚未进入合并的并行成员，下一次 advance 由批次按原始存档改排为串行第二代重做/);assert.doesNotMatch(blocked.reason,SINGLE_TASK_ONLY);
  assert.doesNotMatch(git(codeProject,['log','-1','--format=%B',blocked.branch]),SINGLE_TASK_ONLY);
  let result=rescheduled;
  for(let count=0;count<4&&result.state!=='run_done';count++)result=await open().handle({operation:'advance',requestId:`finish-${count}`});
  assert.equal(result.state,'run_done',JSON.stringify(result));
  assert.doesNotMatch(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),/- \[ \]/);
}

test('parallel member stopped on a check, then its spec changes: the batch reschedules it and finishes on the new spec',()=>
  scenario('parallel-develop-check-retry',{exercise:async context=>{
    const {specsDir,feature,open}=context;
    const first=await open().handle({operation:'advance',requestId:'first'});
    assert.equal(first.code,'develop_checks_not_passed',JSON.stringify(first));
    fs.writeFileSync(path.join(specsDir,feature,'design.md'),'# Fixture\nchanged design\n');reapprove(specsDir);
    await finishes(context,await open().handle({operation:'advance',requestId:'second'}));
  }}));

test('parallel member halted by a spec change mid-develop: the batch reschedules it and finishes on the new spec',()=>{
  let changed=false,target=null;
  return scenario('parallel',{
    duringDevelop:definition=>{
      if(changed||definition.identity.taskId!=='T-002')return;changed=true;
      fs.writeFileSync(path.join(target.specsDir,target.feature,'design.md'),'# Fixture\nchanged mid-develop\n');reapprove(target.specsDir);
    },
    exercise:async context=>{
      target=context;
      await finishes(context,await context.open().handle({operation:'advance',requestId:'first'}));
    }});
});

// Review 2026-12-23: a member already in its merge is never rescheduled, so its own
// text is the batch result and must still name the exit that works.
test('parallel member stopped after its merge, then its spec changes: it is not rescheduled; reverting the spec finishes the batch',()=>
  scenario('parallel-completion-retry',{exercise:async ({specsDir,feature,open})=>{
    const design=path.join(specsDir,feature,'design.md'),approved=fs.readFileSync(design,'utf8');
    const advance=requestId=>open().handle({operation:'advance',requestId});
    assert.equal((await advance('first')).code,'completion_checks_changed');
    assert.ok(rows(specsDir).some(row=>row.phase==='batch_merge_verified'&&row.from_key===`${feature}/T-002`));
    fs.writeFileSync(design,'# Fixture\nchanged design\n');reapprove(specsDir);
    for(const requestId of ['drift-1','drift-2']){
      const stopped=await advance(requestId);
      assert.equal(stopped.code,'spec_drift',JSON.stringify(stopped));assert.equal(stopped.pendingAction,'none');
      assert.match(stopped.reason,/不能换绑。出口：还原这些规格改动并重新批准后继续本批次。.*已进入合并的成员不会改排，仍停在这里。$/);
      assert.doesNotMatch(stopped.reason,SINGLE_TASK_ONLY);
    }
    assert.equal(rows(specsDir).some(row=>row.phase==='batch_member_blocked'),false);
    fs.writeFileSync(design,approved);reapprove(specsDir);
    let result;
    for(let count=0;count<4&&result?.state!=='run_done';count++)result=await advance(`finish-${count}`);
    assert.equal(result.state,'run_done',JSON.stringify(result));
  }}));

// Review 2026-12-23 round 2: halted inside its completion, after the merge. Nothing in
// the batch continues it, and the text says so instead of naming an unwalked redo.
test('parallel member halted by a spec change during its completion, after its merge: no reschedule, no revert, handed to the maintainer',()=>{
  let changed=false,target=null;
  return scenario('parallel',{
    duringCheck:(definition,count)=>{
      if(changed||definition.identity.taskId!=='T-002'||count!==2)return;changed=true;
      fs.writeFileSync(path.join(target.specsDir,target.feature,'design.md'),'# Fixture\nchanged during completion\n');reapprove(target.specsDir);
    },
    exercise:async context=>{
      target=context;
      const {specsDir,feature,open}=context,design=path.join(specsDir,feature,'design.md');
      const stop=/执行中途变化.*还原规格也不能让它继续.*已进入合并的成员不会改排，批次也没有能让它继续的操作：保留原批次、运行与记录，交维护者处理。$/;
      const check=result=>{assert.equal(result.code,'spec_drift',JSON.stringify(result));assert.match(result.reason,stop);assert.doesNotMatch(result.reason,SINGLE_TASK_ONLY);};
      check(await open().handle({operation:'advance',requestId:'first'}));
      assert.ok(changed);assert.ok(rows(specsDir).some(row=>row.phase==='batch_merge_verified'&&row.from_key===`${feature}/T-002`));
      fs.writeFileSync(design,'# Fixture\n');reapprove(specsDir);
      check(await open().handle({operation:'advance',requestId:'after-revert'}));
      assert.equal(rows(specsDir).some(row=>row.phase==='batch_member_blocked'),false);
    }});
});
