import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openControlRun,controlLaunchTarget} from './cm-ai-run.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';
import {createHostCheck} from '../runtime/js/cm-ai/host-check.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';

// What a parked task relies on (skills/cm-ai/references/autonomy-parking.md): while its
// stopped run stays on record another task of the feature may open a run, and afterwards
// the parked task reopens through the unchanged supersede gate, where the other task's
// files are the only drift once its own edits are back at the baseline.
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-parked-reopen-home-'));
const savedHome={CM_WORKFLOW_HOME:process.env.CM_WORKFLOW_HOME,CM_WORKFLOW_LOG_HOME:process.env.CM_WORKFLOW_LOG_HOME};
process.env.CM_WORKFLOW_HOME=path.join(isolatedHome,'home');process.env.CM_WORKFLOW_LOG_HOME=path.join(isolatedHome,'logs');
after(()=>{
  for(const [key,value] of Object.entries(savedHome)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  fs.rmSync(isolatedHome,{recursive:true,force:true});
});

const policy={version:2,development:'conversation',bootstrap:'disabled',qa:'disabled',qaFix:'disabled'};
function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-parked-reopen-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const codeProject=path.join(root,'code'),specsDir=path.join(root,'specs'),feature='1.work';
  fs.mkdirSync(codeProject);fs.mkdirSync(path.join(specsDir,feature),{recursive:true});
  for(const name of ['a','b'])fs.writeFileSync(path.join(codeProject,`${name}.mjs`),`export const ${name}=1;\n`);
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'fixture');
  for(const file of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,file),'# fixture\n');
  fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: implement a\n- [ ] T-002: implement b\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),
    JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir)}));
  // taskSelection is what cm-ai-admission.mjs --print-run-definition --task writes for a task other than nextTask.
  const definitionFor=(runId,taskId,file,selected=false)=>({version:1,specsDir,codeProject,feature,
    identity:{repositoryId:'parked-fixture',runId,taskId,attempt:1},scope:[file],requirements:['requirements.md'],
    ...(selected?{taskSelection:{version:1,taskId}}:{})});
  const execution=(file,value)=>({configuration:{kind:'synthetic-parked-v1',hostContextId:'main',controlPolicy:policy},
    timeoutMs:1000,excludedContexts:['main'],developer:{provider:'codex',requestedModel:'fixture',contextId:'developer',
      run:createCodexDeveloperRun({requestedModel:'fixture',worker:async()=>{
        fs.writeFileSync(path.join(codeProject,file),`export const ${file[0]}=${value};\n`);
        return {status:'succeeded',value:{outcome:'implemented',
          application:{status:'no_relevant_lesson',note:null},retrospective:{status:'no_new_lesson',candidates:[],reason:null}}};
      }})},
    reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
      contexts:['review-1','review-2'],run:()=>{throw new Error('must not review');}}],
    reviewInvocation:{developerThreadId:'author',excludedThreadIds:['main']},
    check:createHostCheck({cwd:codeProject,commands:[{id:'syntax',command:[process.execPath,'--check',file]}]})});
  const snapshotOf=runId=>readExecutionSnapshot({specsRoot:specsDir,identity:{repositoryId:'parked-fixture',runId}});
  // Develop, then stop: the run stays on record with its edits on disk, as a blocked run does.
  const developAndStop=async(definition,file,value,options={})=>{
    const run=await openControlRun(definition,'create',execution(file,value),options);
    try{
      const handle=(operation,requestId)=>run.host.handle({version:1,operation,requestId,identity:definition.identity});
      assert.equal((await handle('start','develop')).state,'awaiting_review');
      assert.equal((await handle('cancel','stop')).state,'cancelled');
    }finally{run.close();}
  };
  return {codeProject,specsDir,definitionFor,execution,snapshotOf,developAndStop};
}

test('another task runs while the parked task\'s stopped run stays on record, and the reopen sees only that task\'s files as drift',async t=>{
  const f=fixture(t),parked=f.definitionFor('parked-run-0001','T-001','a.mjs');
  await f.developAndStop(parked,'a.mjs',2);
  const target=controlLaunchTarget(f.snapshotOf('parked-run-0001'));
  // Parking puts the task's own edit back to its baseline (cm-autonomy park does this with git stash).
  fs.writeFileSync(path.join(f.codeProject,'a.mjs'),'export const a=1;\n');
  // The other task opens and works although T-001 is neither done nor superseded.
  // Without an explicit selection only nextTask (the parked T-001) may open a run.
  await assert.rejects(openControlRun(f.definitionFor('other-run-0000','T-002','b.mjs'),'create',f.execution('b.mjs',2)),{code:'task_selection_mismatch'});
  await f.developAndStop(f.definitionFor('other-run-0001','T-002','b.mjs',true),'b.mjs',2);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'b.mjs'),'utf8'),'export const b=2;\n');
  const next=f.definitionFor('parked-run-0002','T-001','a.mjs'),reason='用户已回答，按新规格重开搁置的任务';
  // The gate is unchanged: the other task's file is drift against the parked baseline and is refused by default.
  await assert.rejects(openControlRun(next,'create',f.execution('a.mjs',3),{supersedeReason:reason,supersedeTarget:target}),
    error=>error.code==='supersede_code_drift'&&/b\.mjs/.test(error.reason)&&!/a\.mjs/.test(error.reason));
  const run=await openControlRun(next,'create',f.execution('a.mjs',3),
    {supersedeReason:reason,supersedeTarget:target,acceptSupersededCodeDrift:true});
  run.close();
  const record=f.snapshotOf('parked-run-0002').records[1].payload.record;
  assert.deepEqual(record.previousRunIds,['parked-run-0001']);
  // Only the other task's file is recorded as accepted existing code; the parked file is not among it.
  assert.doesNotMatch(JSON.stringify(record),/"a\.mjs"/);assert.match(JSON.stringify(record),/"b\.mjs"/);
});

test('with the parked task\'s own edit still on disk the reopen names that file as drift too',async t=>{
  const f=fixture(t),parked=f.definitionFor('parked-run-0001','T-001','a.mjs');
  await f.developAndStop(parked,'a.mjs',2);
  const target=controlLaunchTarget(f.snapshotOf('parked-run-0001'));
  await assert.rejects(openControlRun(f.definitionFor('parked-run-0002','T-001','a.mjs'),'create',f.execution('a.mjs',3),
    {supersedeReason:'未还原就重开',supersedeTarget:target}),error=>error.code==='supersede_code_drift'&&/a\.mjs/.test(error.reason));
});
