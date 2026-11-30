import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createTaskRunner} from '../runtime/js/cm-ai/task-runner.mjs';
import {openExecutionStore} from '../runtime/js/cm-ai/execution-store.mjs';
import {terminalFor} from '../runtime/js/cm-ai/effect-contract.mjs';
import {validateCmAiAnswer} from './cm-ai-drive.mjs';
import {VERDICT_RULES} from '../runtime/js/cm-ai/review-verdict-rules.mjs';

const RUN_ID='disk-edits-test-run-01';
const FINGERPRINTS={workflow:'0'.repeat(64),config:'1'.repeat(64),inputs:'2'.repeat(64)};

function makeProject(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cm-disk-edits-'));
  const code=path.join(tmp,'code'),specs=path.join(tmp,'specs');
  fs.mkdirSync(path.join(code,'src'),{recursive:true});
  fs.mkdirSync(path.join(specs,'1.demo'),{recursive:true});
  fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=1;\n');
  fs.writeFileSync(path.join(code,'src','other.mjs'),'export const o=1;\n');
  fs.writeFileSync(path.join(code,'src','req.md'),'# Requirement\n');
  fs.writeFileSync(path.join(specs,'1.demo','tasks.md'),'# Tasks\n- [ ] T-001 demo\n  - 范围: src/app.mjs\n');
  return {tmp,code,specs};
}

const terminal=(r,result)=>({version:1,invocationId:r.invocationId,contextId:r.contextId,provider:r.provider,
  effectiveModel:'unknown',status:'succeeded',accepted:true,result});

function makeRunner({code,specs,mode,diskEdits=false,reviewerVerdict='approved'}){
  const identity={repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1};
  const store=openExecutionStore({specsRoot:specs,identity:{repositoryId:'repo-1',runId:RUN_ID},fingerprints:FINGERPRINTS,create:mode==='create'});
  const runner=createTaskRunner({
    root:code,
    identity,
    scope:['src/app.mjs'],
    requirements:['src/req.md'],
    excludedContexts:['ctx-host'],
    developer:{provider:'codex',requestedModel:'current-session',contextId:'ctx-dev',
      run:async req=>terminal(req,{outcome:'implemented'})},
    reviewers:[{id:'rev-1',provider:'codex',requestedModel:'gpt-test',allowed:true,available:true,
      contexts:['ctx-r1','ctx-r2'],
      run:async req=>terminal(req,{verdict:reviewerVerdict,
        summary:reviewerVerdict==='approved'?'Zero findings.':'Need fix.',
        findings:reviewerVerdict==='approved'?[]:[{id:'F-1',severity:'P1',path:'src/app.mjs',message:'fix v',evidence:'v is 2, expected 3'}],
        examinedPaths:[...new Set([...req.payload.reviewPackage.changes.map(c=>c.path),...req.payload.reviewPackage.requirements.map(r=>r.path)])].sort(),
        packageDigest:req.payload.reviewPackage.packageDigest})}],
    check:async()=>[{id:'ok',command:['node','--check','src/app.mjs'],outcome:'passed',exitCode:0,evidence:'synthetic pass'}],
    commit:()=>({outcome:'fixture_completed'}),
    persistence:{store,mode},
    diskEdits,
  });
  return {runner,store};
}

test('validateCmAiAnswer accepts edits:"disk" without answer content files',()=>{
  const value={status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
    retrospective:{status:'no_new_lesson',candidates:[],reason:null}},edits:'disk'};
  assert.doesNotThrow(()=>validateCmAiAnswer('develop',value,os.tmpdir()));
});

test('diskEdits allows native disk editing after create baseline and still enforces scope/unchanged',async()=>{
  const {tmp,code,specs}=makeProject();
  try{
    // 1. Freeze clean baseline at create (like `mode: create` + `status`).
    const created=makeRunner({code,specs,mode:'create',diskEdits:false});
    assert.equal(created.runner.status().state,'ready');
    created.store.close();

    // 2. Edit file directly on disk (no answers/ copy).
    fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=2;\n');

    // 3. Without diskEdits, ready baseline drift is rejected as before.
    const strict=makeRunner({code,specs,mode:'resume',diskEdits:false});
    const rejected=await strict.runner.executeEffect({version:1,id:'eff-1',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
    assert.equal(rejected.outcome,'rejected');
    strict.store.close();

    // 4. With diskEdits:true, native disk edit proceeds to awaiting_review and captures the diff.
    const resumed=makeRunner({code,specs,mode:'resume',diskEdits:true,reviewerVerdict:'changes_requested'});
    const r1=await resumed.runner.executeEffect({version:1,id:'eff-dev-1',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
    assert.equal(r1.state,'awaiting_review');
    const rev1=await resumed.runner.executeEffect({version:1,id:'eff-rev-1',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'review'});
    assert.equal(rev1.state,'changes_requested');
    resumed.store.close();

    // 5. Attempt 2: edit disk natively again and resume with diskEdits:true.
    fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=3;\n');
    const r2Host=makeRunner({code,specs,mode:'resume',diskEdits:true,reviewerVerdict:'approved'});
    const r2=await r2Host.runner.executeEffect({version:1,id:'eff-dev-2',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:2},kind:'develop'});
    assert.equal(r2.state,'awaiting_review');
    const rev2=await r2Host.runner.executeEffect({version:1,id:'eff-rev-2',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:2},kind:'review'});
    assert.equal(rev2.state,'approved');
    r2Host.store.close();
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('diskEdits still blocks out-of-scope disk edits',async()=>{
  const {tmp,code,specs}=makeProject();
  try{
    const created=makeRunner({code,specs,mode:'create',diskEdits:false});
    created.store.close();
    fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=2;\n');
    fs.writeFileSync(path.join(code,'src','other.mjs'),'export const o=999;\n');
    const resumed=makeRunner({code,specs,mode:'resume',diskEdits:true});
    const res=await resumed.runner.executeEffect({version:1,id:'eff-oos',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
    assert.ok(res.state!=='awaiting_review');
    assert.ok(['out_of_scope','develop_out_of_scope'].includes(res.code),`unexpected code: ${res.code}`);
    resumed.store.close();
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('diskEdits is refused with protectedDevelopment or providerDevelopment',()=>{
  const {tmp,code,specs}=makeProject();
  try{
    const identity={repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1};
    const store=openExecutionStore({specsRoot:specs,identity:{repositoryId:'repo-1',runId:RUN_ID},fingerprints:FINGERPRINTS,create:true});
    assert.throws(()=>createTaskRunner({
      root:code,identity,scope:['src/app.mjs'],requirements:['src/req.md'],excludedContexts:['ctx-host'],
      developer:{provider:'codex',requestedModel:'current-session',contextId:'ctx-dev',run:async()=>({})},
      reviewers:[],check:async()=>[],commit:()=>({outcome:'fixture_completed'}),
      persistence:{store,mode:'create'},protectedDevelopment:true,diskEdits:true,
    }),/invalid_input/);
    store.close();
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('VERDICT_RULES explicitly requires concrete reachable failure for blocking severities',()=>{
  assert.match(VERDICT_RULES,/concrete reachable input\/state/i);
  assert.match(VERDICT_RULES,/never use P2 for out-of-scope redesign/i);
});
