import test from 'node:test';
import assert from 'node:assert/strict';
import {createApi} from '../src/api.js';

test('api builds encoded urls', async () => {
  const calls = [];
  const api = createApi(async (...args) => { calls.push(args); });
  await api.search('a b');
  await api.saveDraft({id: 7, text: 'x'});
  assert.deepEqual(calls, [['GET', '/api/notes/search?q=a%20b'], ['PUT', '/api/drafts/7', {text: 'x'}]]);
});
