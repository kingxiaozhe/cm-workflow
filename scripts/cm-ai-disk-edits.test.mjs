import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createTaskRunner} from '../runtime/js/cm-ai/task-runner.mjs';
import {openExecutionStore} from '../runtime/js/cm-ai/execution-store.mjs';
import {reviewResultForPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {validateCmAiAnswer} from './cm-ai-drive.mjs';
import {VERDICT_RULES} from '../runtime/js/cm-ai/review-verdict-rules.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BATCH_DRIVE=path.join(ROOT,'scripts','cm-ai-batch-drive.mjs');
const RUN_ID='disk-edits-test-run-01';
const FINGERPRINTS={workflow:'0'.repeat(64),config:'1'.repeat(64),inputs:'2'.repeat(64)};

function makeProject(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cm-disk-edits-'));
  const code=path.join(tmp,'code'),specs=path.join(tmp,'specs');
  fs.mkdirSync(path.join(code,'src'),{recursive:true});
  fs.mkdirSync(path.join(specs,'1.demo'),{recursive:true});
  fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=1;\n',{mode:0o644});
  fs.writeFileSync(path.join(code,'src','other.mjs'),'export const o=1;\n',{mode:0o644});
  fs.writeFileSync(path.join(code,'src','req.md'),'# Requirement\n',{mode:0o644});
  fs.writeFileSync(path.join(code,'AGENTS.md'),'# Project Rules\n',{mode:0o644});
  fs.writeFileSync(path.join(specs,'1.demo','tasks.md'),'# Tasks\n- [ ] T-001 demo\n  - 范围: src/app.mjs\n');
  return {tmp,code,specs};
}

const terminal=(r,result)=>({version:1,invocationId:r.invocationId,contextId:r.contextId,provider:r.provider,
  effectiveModel:'unknown',status:'succeeded',accepted:true,result});

function makeRunner({code,specs,mode,diskEdits=false,reviewerVerdict='approved',onCheck=null}){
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
    check:async()=>{onCheck?.();return [{id:'ok',command:['node','--check','src/app.mjs'],outcome:'passed',exitCode:0,evidence:'synthetic pass'}];},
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

test('diskEdits supports attempt 1 & attempt 2 via status() without false review_package_changed, and blocks unchanged attempt 2',async()=>{
  const {tmp,code,specs}=makeProject();
  try{
    // 1. Freeze clean baseline at create.
    const created=makeRunner({code,specs,mode:'create',diskEdits:false});
    assert.equal(created.runner.status().state,'ready');
    created.store.close();

    // 2. Edit file directly on disk.
    fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=2;\n');

    // 3. Without diskEdits, ready baseline drift is still rejected.
    const strict=makeRunner({code,specs,mode:'resume',diskEdits:false});
    const rejected=await strict.runner.executeEffect({version:1,id:'eff-1',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
    assert.equal(rejected.outcome,'rejected');
    strict.store.close();

    // 4. With diskEdits:true, attempt 1 succeeds and enters changes_requested.
    const r1Host=makeRunner({code,specs,mode:'resume',diskEdits:true,reviewerVerdict:'changes_requested'});
    const r1=await r1Host.runner.executeEffect({version:1,id:'eff-dev-1',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
    assert.equal(r1.state,'awaiting_review');
    const rev1=await r1Host.runner.executeEffect({version:1,id:'eff-rev-1',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'review'});
    assert.equal(rev1.state,'changes_requested');
    r1Host.store.close();

    // 5. Attempt 2 with edited disk directly after changes_requested:
    //    WITHOUT diskEdits, status() flips to blocked/review_package_changed;
    //    WITH diskEdits, status() stays changes_requested!
    fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=3;\n');
    const strictR2=makeRunner({code,specs,mode:'resume',diskEdits:false});
    assert.equal(strictR2.runner.status().code,'review_package_changed');
    strictR2.store.close();

    const r2Host=makeRunner({code,specs,mode:'resume',diskEdits:true,reviewerVerdict:'approved'});
    assert.equal(r2Host.runner.status().state,'changes_requested');
    const r2=await r2Host.runner.executeEffect({version:1,id:'eff-dev-2-fix',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:2},kind:'develop'});
    assert.equal(r2.state,'awaiting_review');
    const rev2=await r2Host.runner.executeEffect({version:1,id:'eff-rev-2',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:2},kind:'review'});
    assert.equal(rev2.state,'approved');
    r2Host.store.close();
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('diskEdits rejects out-of-scope edits and unauthorized AGENTS.md edits BEFORE check() ever runs',async()=>{
  for(const badFile of ['src/other.mjs','AGENTS.md']){
    const {tmp,code,specs}=makeProject();
    try{
      const created=makeRunner({code,specs,mode:'create',diskEdits:false});
      created.store.close();
      fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=2;\n');
      fs.writeFileSync(path.join(code,badFile),'// unauthorized edit\n');
      let checkCalled=false;
      const resumed=makeRunner({code,specs,mode:'resume',diskEdits:true,onCheck:()=>{checkCalled=true;}});
      const res=await resumed.runner.executeEffect({version:1,id:'eff-oos',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
      assert.equal(res.outcome,'rejected',`expected rejection for ${badFile}`);
      assert.equal(res.code,'out_of_scope',`expected out_of_scope for ${badFile}`);
      assert.equal(checkCalled,false,`check() must not run when ${badFile} is modified out of scope`);
      resumed.store.close();
    }finally{
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  }
});

test('diskEdits rejects mode changes outside 0644/0755 including special bits (01755) on modified files',async()=>{
  for(const badMode of [0o777,0o1755]){
    const {tmp,code,specs}=makeProject();
    try{
      const created=makeRunner({code,specs,mode:'create',diskEdits:false});
      created.store.close();
      const target=path.join(code,'src','app.mjs');
      fs.writeFileSync(target,'export const v=2;\n');
      fs.chmodSync(target,badMode);
      let checkCalled=false;
      const resumed=makeRunner({code,specs,mode:'resume',diskEdits:true,onCheck:()=>{checkCalled=true;}});
      const res=await resumed.runner.executeEffect({version:1,id:'eff-mode',identity:{repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1},kind:'develop'});
      assert.equal(res.outcome,'rejected',`expected rejection for mode ${badMode.toString(8)}`);
      assert.equal(res.code,'unsupported_file',`expected unsupported_file for mode ${badMode.toString(8)}`);
      assert.equal(checkCalled,false);
      resumed.store.close();
    }finally{
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  }
});

test('diskEdits also enforces scope precheck on retryable blocked develop retries',async()=>{
  const {tmp,code,specs}=makeProject();
  try{
    const created=makeRunner({code,specs,mode:'create',diskEdits:false});
    created.store.close();
    fs.writeFileSync(path.join(code,'src','app.mjs'),'export const v=2;\n');
    // Force a retryable blocked/develop_checks_not_passed on attempt 1.
    const identity={repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1};
    const store1=openExecutionStore({specsRoot:specs,identity:{repositoryId:'repo-1',runId:RUN_ID},fingerprints:FINGERPRINTS,create:false});
    const failRunner=createTaskRunner({
      root:code,identity,scope:['src/app.mjs'],requirements:['src/req.md'],excludedContexts:['ctx-host'],
      developer:{provider:'codex',requestedModel:'current-session',contextId:'ctx-dev',run:async req=>terminal(req,{outcome:'implemented'})},
      reviewers:[{id:'rev-1',provider:'codex',requestedModel:'gpt-test',allowed:true,available:true,contexts:['ctx-r1','ctx-r2'],run:async()=>({})}],
      check:async()=>[{id:'ok',command:['node','--check','src/app.mjs'],outcome:'failed',exitCode:1,evidence:'failed'}],
      commit:()=>({outcome:'fixture_completed'}),persistence:{store:store1,mode:'resume'},diskEdits:true,
    });
    const b1=await failRunner.executeEffect({version:1,id:'eff-b1',identity,kind:'develop'});
    assert.equal(b1.state,'blocked');
    assert.equal(b1.code,'develop_checks_not_passed');
    store1.close();

    // Now edit an out-of-scope file before retrying the blocked develop.
    fs.writeFileSync(path.join(code,'src','other.mjs'),'// out of scope on retry\n');
    let checkCalled=false;
    const retryHost=makeRunner({code,specs,mode:'resume',diskEdits:true,onCheck:()=>{checkCalled=true;}});
    const res=await retryHost.runner.executeEffect({version:1,id:'eff-b2',identity,kind:'develop'});
    assert.equal(res.outcome,'rejected');
    assert.equal(res.code,'out_of_scope');
    assert.equal(checkCalled,false);
    retryHost.store.close();
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('diskEdits is refused with both protectedDevelopment and providerDevelopment',()=>{
  for(const flag of ['protectedDevelopment','providerDevelopment']){
    const {tmp,code,specs}=makeProject();
    try{
      const identity={repositoryId:'repo-1',runId:RUN_ID,taskId:'T-001',attempt:1};
      const store=openExecutionStore({specsRoot:specs,identity:{repositoryId:'repo-1',runId:RUN_ID},fingerprints:FINGERPRINTS,create:true});
      assert.throws(()=>createTaskRunner({
        root:code,identity,scope:['src/app.mjs'],requirements:['src/req.md'],excludedContexts:['ctx-host'],
        developer:{provider:'codex',requestedModel:'current-session',contextId:'ctx-dev',run:async()=>({})},
        reviewers:[],check:async()=>[],commit:()=>({outcome:'fixture_completed'}),
        persistence:{store,mode:'create'},[flag]:true,diskEdits:true,
      }),/invalid_input/,`expected invalid_input for ${flag}`);
      store.close();
    }finally{
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  }
});

test('reviewResultForPaths rejects live blocked verdict with P3-only findings while preserving legacy replay and empty-findings blocked',()=>{
  const pkg={packageDigest:'a'.repeat(64),changes:[{path:'src/app.mjs'}],requirements:[]};
  const paths=['src/app.mjs'];
  const p3Blocked={
    verdict:'blocked',packageDigest:pkg.packageDigest,examinedPaths:paths,summary:'nit only',
    findings:[{id:'F-1',severity:'P3',path:'src/app.mjs',message:'rename var',evidence:'style nit'}],
  };
  assert.throws(()=>reviewResultForPaths(p3Blocked,pkg,paths,{strictBlocked:true}),/contradictory_verdict/);
  // Default (replay) preserves historical blocked + P3 records.
  assert.doesNotThrow(()=>reviewResultForPaths(p3Blocked,pkg,paths));
  // Empty-findings blocked (e.g. missing runtime evidence) remains valid under strictBlocked.
  assert.doesNotThrow(()=>reviewResultForPaths({
    verdict:'blocked',packageDigest:pkg.packageDigest,examinedPaths:paths,summary:'missing runtime evidence',
    findings:[],
  },pkg,paths,{strictBlocked:true}));
});

test('VERDICT_RULES explicitly requires concrete reachable failure for blocking severities',()=>{
  assert.match(VERDICT_RULES,/concrete reachable input\/state/i);
  assert.match(VERDICT_RULES,/never use P2 for out-of-scope redesign/i);
  // A condition the approved specification explicitly excludes cannot block (T-002:
  // the spec excluded outside changes to its directory, yet five runs failed on them).
  assert.match(VERDICT_RULES,/explicitly excludes a condition[^\n]*first take that condition away/);
  assert.match(VERDICT_RULES,/still happen on a supported path, grade it by that path/);
  assert.match(VERDICT_RULES,/at most P3, quotes the boundary, and asks for no code that defends against the excluded condition/);
  // An unsafe boundary needs a human: a blocking finding with blocked, never a P3-only blocked reply.
  assert.match(VERDICT_RULES,/specification problem for a human: grade it by its real consequence[^\n]*return blocked/);
});
