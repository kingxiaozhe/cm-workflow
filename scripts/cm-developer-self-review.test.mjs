// The developer must see the reviewer's own rejection rules before it returns
// (2026-11-28: 169 of 172 second rounds across 5 projects came from first-review
// changes_requested, mostly defects a self-check finds). Guards that the prompt
// carries the shared VERDICT_RULES and the checklist, not a drifting copy.
import test from 'node:test';
import assert from 'node:assert/strict';
// Load the runner first: it reaches the developer adapter through an import cycle.
import '../runtime/js/cm-ai/task-runner.mjs';
import {SELF_REVIEW,buildDeveloperPrompt} from '../runtime/js/cm-ai/developer-adapter.mjs';
import {VERDICT_RULES} from '../runtime/js/cm-ai/review-verdict-rules.mjs';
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
