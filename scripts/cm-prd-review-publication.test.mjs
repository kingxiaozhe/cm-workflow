import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {preparePrdReview} from '../runtime/js/cm-prd/review-preparation.mjs';
import {publishPrdReview} from '../runtime/js/cm-prd/review-publication.mjs';
import {inspectPrdFindings} from '../runtime/js/cm-prd/review-findings.mjs';
import {claimPrdReview,inspectPrdReview} from './cm-prd-review-gate.mjs';
import {REVIEWER_SOURCES} from '../runtime/js/review-findings.mjs';
import {PRD_REVIEWER_SOURCES,PRD_INDEPENDENT_REVIEWERS} from '../runtime/js/cm-prd/review-channels.mjs';
function fixture(t){
  const specs=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-r1-')));
  t.after(()=>fs.rmSync(specs,{recursive:true,force:true}));fs.mkdirSync(path.join(specs,'.reviews'));
  const feature='1.guide',draft={draftDigest:'a'.repeat(64),features:[{directory:feature,name:'guide',documents:[
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide'},
    {path:'design.md',content:'## 方案摘要\nDocumentation'},
    {path:'tasks.md',content:'- [ ] T-001: Guide'}]}]};
  const prepared=preparePrdReview({specs,draft,stage:'split',feature});
  const response={reviewer:'codex-subagent',contextId:'reviewer-context',independent:true,at:'2026-09-08T00:00:00.000Z',
    result:{verdict:'approved',packageDigest:prepared.packageDigest,
      examinedPaths:['1.guide/design.md','1.guide/requirements.md','1.guide/tasks.md'],findings:[],summary:'Synthetic no findings'}};
  return {specs,prepared,response,claim:()=>claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest}),
    publish:()=>publishPrdReview({specs,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author-context',response})};
}
test('review timestamp identifies at and exact JavaScript ISO form',t=>{
  const {response,claim,publish}=fixture(t);claim();response.at='2026-09-08T00:00:00Z';
  assert.throws(publish,error=>error.code==='prd_review_timestamp_invalid'
    &&error.reason?.field==='response.at'
    &&error.reason.expected.includes('new Date().toISOString()'));
});
test('claimed result publishes r1 once, readback resumes original gate and conflict preserves bytes',t=>{
  const {prepared,response,claim,publish}=fixture(t);claim();
  const result=publish();assert.equal(result.gate.outcome,'resume_disposition');assert.equal(result.completionAuthorized,false);
  const bytes=fs.readFileSync(prepared.paths.evidence);assert.equal(fs.statSync(prepared.paths.evidence).mode&0o777,0o600);
  assert.equal(publish().outcome,'r1_published');
  response.result.summary='Different later review';assert.throws(publish,/review_file_conflict/);
  assert.deepEqual(fs.readFileSync(prepared.paths.evidence),bytes);
  assert.equal(fs.existsSync(prepared.paths.receipt),false);
});
test('unclaimed or non-independent self-report cannot publish independent r1',t=>{
  const {prepared,response,claim,publish}=fixture(t);assert.throws(publish,/prd_review_unclaimed/);
  claim();response.contextId='author-context';assert.throws(publish,/prd_review_independence_invalid/);
  assert.equal(fs.existsSync(prepared.paths.evidence),false);
  response.contextId='reviewer-context';response.result.examinedPaths=[];assert.throws(publish,/missing_material/);
  assert.equal(inspectPrdReview(prepared.paths).outcome,'dispatch_unknown');
});
test('canonical native subagent identity is preserved without granting completion',t=>{
  const {prepared,response,claim,publish}=fixture(t);claim();
  response.contextId='/root/reviewer_1/nested_review';
  const original=JSON.stringify(response),result=publish();
  assert.equal(result.independent,true);assert.equal(result.completionAuthorized,false);
  assert.ok(fs.readFileSync(prepared.paths.evidence,'utf8').includes(original));
  assert.equal(fs.existsSync(prepared.paths.receipt),false);
});
test('invalid identities and canonical IDs from other channels cannot publish',t=>{
  const {prepared,response,claim,publish}=fixture(t);claim();
  for(const context of ['/root','/root/../reviewer','/root//reviewer','/root/reviewer/','/other/reviewer',
    '/root/Reviewer','/root/reviewer-name','/root/reviewer\n','/root/reviewer\0',
    '/root/'+ 'x'.repeat(123),'reviewer\n','/root/with space']){
    response.contextId=context;assert.throws(publish,/invalid_input/);
    assert.equal(fs.existsSync(prepared.paths.evidence),false);
  }
  response.contextId='/root/reviewer';response.independent=false;
  assert.throws(publish,/prd_review_independence_invalid/);
  response.independent=true;response.reviewer='codex-cli';assert.throws(publish,/invalid_input/);
  assert.equal(inspectPrdReview(prepared.paths).outcome,'dispatch_unknown');
});
// External report 2026-12 item 3: the claude-only preset declares reviewer claude-cli, and cm-prd
// refused it while task review accepted it. Every independent channel in the shared list publishes.
for(const reviewer of PRD_INDEPENDENT_REVIEWERS)
  test(`independent ${reviewer} declaration publishes r1 under the same checks`,t=>{
    const {prepared,response,claim,publish}=fixture(t);claim();response.reviewer=reviewer;
    const result=publish();assert.equal(result.independent,true);assert.equal(result.completionAuthorized,false);
    assert.match(fs.readFileSync(prepared.paths.evidence,'utf8'),new RegExp(`reviewer: ${reviewer}\\n`));
  });
// Guard: cm-prd validators read one cm-prd list instead of their own copies. That list must equal the
// task review channels and the Python oracle, so adding or removing a channel anywhere fails here
// until a maintainer decides whether cm-prd accepts it (review r1: no silent widening).
test('cm-prd reviewer channels are one list, matched to task review and the Python oracle',()=>{
  const repo=fileURLToPath(new URL('..',import.meta.url));
  assert.deepEqual([...PRD_REVIEWER_SOURCES],[...REVIEWER_SOURCES],
    'reviewer channels changed: decide whether cm-prd accepts it, then update runtime/js/cm-prd/review-channels.mjs and the Python oracle');
  const oracle=fs.readFileSync(path.join(repo,'scripts/fixtures/prd-review-gate-python-oracle.py'),'utf8');
  const literal=/if reviewer not in \{([^}]*)\}:/.exec(oracle);assert.ok(literal,'oracle reviewer check not found');
  assert.deepEqual(literal[1].split(',').map(item=>item.trim().replace(/^"|"$/g,'')).sort(),[...PRD_REVIEWER_SOURCES].sort());
  for(const file of ['runtime/js/cm-prd/review-publication.mjs','scripts/cm-prd-drive.mjs','scripts/cm-prd-review-gate.mjs']){
    const source=fs.readFileSync(path.join(repo,file),'utf8');
    assert.doesNotMatch(source,/\[\s*(['"`])(?:codex-subagent|codex-cli|claude-cli|self-degraded)\1\s*,/,`${file}: use runtime/js/cm-prd/review-channels.mjs`);
    assert.match(source,/PRD_(?:INDEPENDENT_)?REVIEWER/,file);
  }
});
test('claude-cli keeps the independence rules and unknown channels stay refused',t=>{
  const {prepared,response,claim,publish}=fixture(t);claim();response.reviewer='claude-cli';
  response.contextId='author-context';assert.throws(publish,/prd_review_independence_invalid/);
  response.contextId='reviewer-context';response.independent=false;assert.throws(publish,/prd_review_independence_invalid/);
  response.independent=true;response.reviewer='claude-api';assert.throws(publish,/prd_review_independence_invalid/);
  assert.equal(fs.existsSync(prepared.paths.evidence),false);
});
test('changes and explicit self-degradation stay findings, not completion or independent approval',t=>{
  const {prepared,response,claim,publish}=fixture(t);claim();
  response.reviewer='self-degraded';response.contextId='author-context';response.independent=false;
  response.degradedReason='Independent channel unavailable';response.result.verdict='changes_requested';
  response.result.findings=[{id:'R1',severity:'P2',path:'1.guide/tasks.md',message:'Missing task',evidence:'Synthetic finding'}];
  const result=publish();assert.equal(result.independent,false);assert.equal(result.verdict,'changes_requested');
  assert.match(fs.readFileSync(prepared.paths.evidence,'utf8'),/independent: false/);
  assert.equal(result.gate.outcome,'resume_disposition');assert.equal(fs.existsSync(prepared.paths.receipt),false);
});

test('archived findings read without draft files and never repair or redispatch',t=>{
  const {specs,prepared,response,claim,publish}=fixture(t);claim();
  const inspect=()=>inspectPrdFindings({specs,stage:'split',feature:'1.guide'});
  assert.throws(inspect,/prd_review_archive_unavailable/);
  assert.equal(fs.existsSync(prepared.paths.evidence),false);
  response.result.verdict='changes_requested';
  response.result.findings=[{id:'R1',severity:'P2',path:'1.guide/tasks.md',message:'Missing task',evidence:'Synthetic finding'}];
  publish();const before=fs.readFileSync(prepared.paths.evidence);
  const result=inspect();assert.deepEqual(result.findings,response.result.findings);
  assert.equal(result.next,'resolve_original_findings');assert.equal(result.completionAuthorized,false);
  assert.equal(fs.existsSync(path.join(specs,'1.guide')),false);
  assert.equal(fs.existsSync(prepared.paths.receipt),false);
  assert.throws(()=>inspectPrdFindings({specs,stage:'split',feature:'2.guide'}),/identity_mismatch/);
  fs.writeFileSync(prepared.paths.evidence,before.toString().replace('verdict: changes_requested','verdict: approved'));
  assert.throws(inspect,/review_file_conflict/);
  assert.equal(fs.readFileSync(prepared.paths.evidence,'utf8').includes('verdict: approved'),true);
});

test('blocked review with no findings cannot suggest no-findings disposition',t=>{
  const {specs,response,claim,publish}=fixture(t);claim();
  response.result.verdict='blocked';publish();
  const result=inspectPrdFindings({specs,stage:'split',feature:'1.guide'});
  assert.equal(result.next,'keep_blocked_and_request_human_review');
  assert.equal(result.completionAuthorized,false);
});
