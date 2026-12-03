import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {captureReviewBaseline} from '../runtime/js/cm-ai/review-package.mjs';
import {packFixJournalPayload,unpackFixJournalPayload} from '../runtime/js/cm-ai/review-presentation.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

const workflow={workflow:'cm-fix-stages-v1'};
const MiB=1024*1024;
const size=value=>Buffer.byteLength(JSON.stringify(value));

test('frozen test-author and repair baselines round-trip across the 1 MiB journal boundary',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-frozen-baseline-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const identity={repositoryId:'fixture',runId:'baseline',taskId:'T-FIX-baseline',attempt:1};
  fs.writeFileSync(path.join(root,'value.txt'),'x'.repeat(790*1024));
  const baseline=captureReviewBaseline({root,identity,scope:['value.txt'],requirements:['value.txt']});
  const redDigest=digest('red'),testBaselineDigest=digest('tests'),revisionDigest=digest('revision');
  const repair={baseline,redDigest,testBaselineDigest};
  for(const intent of [baseline,{baseline,revisionDigest},repair,{...repair,revisionDigest}]){
    assert.ok(size(intent)>MiB);
    const stored=packFixJournalPayload(intent,workflow);
    assert.ok(size(stored)<=MiB);
    assert.deepEqual(unpackFixJournalPayload(stored,workflow),intent);
  }
  // The storage exception only applies to the owner's known, fully bound forms.
  for(const invalid of [{baseline},{baseline,redDigest},{...repair,extra:true},{...repair,redDigest:'invalid'},
    {...repair,baseline:{...baseline,baselineDigest:digest('wrong')}}]){
    assert.throws(()=>packFixJournalPayload(invalid,workflow));
  }
  const stored=structuredClone(packFixJournalPayload(repair,workflow));
  stored.data.presentation.packageDigest=digest('wrong anchor');
  assert.throws(()=>unpackFixJournalPayload(stored,workflow));
});

test('frozen baselines use shared base64 when JSON escaping would overflow the record',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-frozen-escaped-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const identity={repositoryId:'fixture',runId:'escaped',taskId:'T-FIX-escaped',attempt:1};
  const scope=['first.bin','second.bin'];
  for(const file of scope)fs.writeFileSync(path.join(root,file),Buffer.alloc(400*1024));
  const baseline=captureReviewBaseline({root,identity,scope,requirements:scope});
  const intent={baseline,redDigest:digest('red'),testBaselineDigest:digest('tests')};
  assert.ok(size(intent)>MiB);
  const stored=packFixJournalPayload(intent,workflow);
  assert.ok(size(stored)<=MiB);
  assert.deepEqual(unpackFixJournalPayload(stored,workflow),intent);
});
