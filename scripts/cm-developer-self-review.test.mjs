// The developer must see the reviewer's own rejection rules before it returns
// (2026-11-28: 169 of 172 second rounds across 5 projects came from first-review
// changes_requested, mostly defects a self-check finds). Guards that the prompt
// carries the shared VERDICT_RULES and the checklist, not a drifting copy.
import test from 'node:test';
import assert from 'node:assert/strict';
// Load the runner first: it reaches the developer adapter through an import cycle.
import '../runtime/js/cm-ai/task-runner.mjs';
import fs from 'node:fs';
import {SELF_REVIEW,DEVELOPER_REUSE_NOTE,SELF_REVIEW_REUSE,DEVELOPER_UNMEETABLE_NOTE,buildDeveloperPrompt,buildReducedDeveloperPrompt} from '../runtime/js/cm-ai/developer-adapter.mjs';
import {VERDICT_RULES,REUSE_RULE} from '../runtime/js/cm-ai/review-verdict-rules.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

function request(payload){
  const body={version:1,invocationId:'inv-1',identity:{repositoryId:'repo',runId:'run-1',taskId:'T-001',attempt:2},
    role:'developer',provider:'codex',requestedModel:'m',contextId:'ctx-1',payload};
  return {...body,requestDigest:digest(body)};
}

test('developer prompt carries the reviewer verdict rules and the self-review checklist',()=>{
  assert.ok(SELF_REVIEW.includes(VERDICT_RULES),'self-review must embed the exact reviewer rules');
  const prompt=buildDeveloperPrompt(request({scope:['src/a.js'],requirements:[],priorReview:null}),'codex');
  assert.ok(prompt.includes(SELF_REVIEW),'every developer prompt must include the self-review section');
  for(const phrase of ['failure and cancellation branch','out-of-order responses','real entry point',
    'device, simulator or browser walkthrough','same defect class'])assert.ok(prompt.includes(phrase),phrase);
  // The checklist sits before the data block, so task data cannot displace it.
  assert.ok(prompt.indexOf(SELF_REVIEW)<prompt.indexOf('<cm-developer-data-json>'));
});

// 2026-12-15 (user): development must reuse existing code and components instead of
// adding another copy. The reviewer has no tools and sees only the changed files, so
// the search for existing code is asked of the developer, and a copy the review
// package itself shows is a P2 finding. Guards that neither half is dropped or gutted.
test('duplicated code is a named verdict rule the developer sees, with its evidence and escape clauses',()=>{
  assert.ok(VERDICT_RULES.includes(REUSE_RULE+'\n'),'the rule is one whole line of the shared verdict rules');
  assert.ok(REUSE_RULE.startsWith('- Duplicated code: ')&&!REUSE_RULE.includes('\n'));
  // What makes it a finding, and what keeps it from blocking on taste or on what the reviewer cannot see.
  for(const phrase of ['already exists in the after-change files is a P2 finding','the one exception to the rule above: it needs no failing input',
    'Cite instead both places by path and name','name the call or extraction that replaces the copy',
    'If you cannot name both places, it is a P3 note',
    'about 10 lines or more, or for one whole function or component of about 5 lines or more',
    'must behave differently, test data and generated files are not duplicates',
    'it is a P3 note starting with "Scope question:"',
    'When priorReview exists, block only on a duplication it already reported that is still present',
    'Other structure opinions (a better abstraction, a different layering) stay P3',
    'never claim that something exists elsewhere in the repository'])assert.ok(REUSE_RULE.includes(phrase),phrase);
  // "the rule above" is the line that asks every P0-P2 finding for a failing input: the exception must follow it.
  assert.ok(VERDICT_RULES.indexOf('must cite a concrete reachable input/state')<VERDICT_RULES.indexOf(REUSE_RULE));
  assert.ok(SELF_REVIEW.includes(REUSE_RULE),'the developer reads the same rule the reviewer applies');
  assert.ok(SELF_REVIEW.includes(SELF_REVIEW_REUSE),'and checks its own change against it before returning');
});

// The developer answers the delivery gate itself under verification:"auto"; the session-answered
// gate carries the same rule in operator-guidance.mjs (verification_precheck_failed).
test('developer prompt says a requirement that cannot be met stays as written and unsatisfied; the fallback omits it',()=>{
  for(const provider of ['codex','claude']){
    const raw=request({scope:['src/a.js'],requirements:[],priorReview:null});raw.provider=provider;
    const {requestDigest,...body}=raw;const bound={...body,requestDigest:digest(body)};
    const prompt=buildDeveloperPrompt(bound,provider);
    assert.ok(prompt.includes(DEVELOPER_UNMEETABLE_NOTE),provider);
    assert.ok(prompt.indexOf(DEVELOPER_UNMEETABLE_NOTE)<prompt.indexOf('<cm-developer-data-json>'),'before the data block');
    // It closes the requirements instructions, where the developer is told how to fill satisfied and evidence.
    assert.ok(prompt.includes('Never claim a run you have not reasoned about.\n'+DEVELOPER_UNMEETABLE_NOTE+'When supersededReview exists'),provider);
    for(const phrase of ['cannot be met as written','keep its requirement text unchanged','set satisfied false','name the conflict in evidence',
      'Do not reword the requirement, drop it from the list or mark it satisfied','the person decides which side to follow'])
      assert.ok(DEVELOPER_UNMEETABLE_NOTE.includes(phrase),phrase);
    const reduced=buildReducedDeveloperPrompt(bound,provider);
    assert.ok(!reduced.includes('cannot be met as written'),provider+' fallback keeps its earlier bytes');
    assert.ok(reduced.includes('Never claim a run you have not reasoned about.\nWhen supersededReview exists'),'the lines it was spliced between are adjacent again');
  }
});
test('developer prompt asks for the workspace search before writing; the fallback wording keeps its earlier bytes',()=>{
  for(const provider of ['codex','claude']){
    const raw=request({scope:['src/a.js'],requirements:[],priorReview:null});raw.provider=provider;
    const {requestDigest,...body}=raw;const bound={...body,requestDigest:digest(body)};
    const prompt=buildDeveloperPrompt(bound,provider),data=prompt.indexOf('<cm-developer-data-json>');
    for(const part of [DEVELOPER_REUSE_NOTE,SELF_REVIEW_REUSE,REUSE_RULE]){
      assert.ok(prompt.includes(part),provider);assert.ok(prompt.indexOf(part)<data,'before the data block, so task data cannot displace it');
    }
    // The search comes with the scope instruction, before the self-review section.
    assert.ok(prompt.indexOf(DEVELOPER_REUSE_NOTE)<prompt.indexOf(SELF_REVIEW));
    for(const phrase of ['search the workspace for a function, component, hook, constant or test helper that already does the job',
      'write it once and call it from both','Calling existing code outside the supplied scope is allowed; only editing it needs scope.'])
      assert.ok(DEVELOPER_REUSE_NOTE.includes(phrase),phrase);
    const reduced=buildReducedDeveloperPrompt(bound,provider);
    for(const part of [DEVELOPER_REUSE_NOTE,SELF_REVIEW_REUSE,REUSE_RULE,'Duplicated code','search the workspace'])
      assert.ok(!reduced.includes(part),provider+' fallback must not carry: '+part.slice(0,40));
    assert.ok(reduced.includes('never claimed from unit tests alone.\nWhen priorReview exists, resolve every finding'),'the sentence the note was spliced into is whole again');
  }
});

test('the written contract and both node documents state the duplicated-code rule and where the search happens',()=>{
  const read=name=>fs.readFileSync(new URL('../'+name,import.meta.url),'utf8');
  const contract=read('runtime/review.md');
  assert.match(contract,/re-implements logic the review package itself shows already exists/);
  assert.match(contract,/`REUSE_RULE` in `runtime\/js\/cm-ai\/review-verdict-rules\.mjs`/);
  // The clauses that keep a second round from blocking forever and a finding from being unactionable are in the prose too.
  assert.match(contract,/A finding that cannot name both places is a P3 note/);
  assert.match(contract,/in the second round only a duplication the first round reported and that is still present blocks/);
  const n4=read('skills/cm-ai/references/N4-review.md');
  assert.match(n4,/重复代码：改动把改后文件里已有的逻辑又写了一份.*记为 P2/);
  assert.match(n4,/指不出就只算 P3/);assert.match(n4,/第二轮只追究第一轮已指出、仍未改的重复/);
  assert.match(read('skills/cm-ai/references/N3-execute-task.md'),/\*\*先找现成的再写\*\*：写新代码前先在工作区搜/);
  // cm-fix's final review applies the same rule; its repair step points at the one place the rule is written.
  assert.match(read('skills/cm-fix/SKILL.md'),/先在工作区找已有的函数、组件、常量、测试夹具，有就调用.*runtime\/review\.md/);
});

