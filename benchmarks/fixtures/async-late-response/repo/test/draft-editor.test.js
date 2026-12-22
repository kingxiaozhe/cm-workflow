import test from 'node:test';
import assert from 'node:assert/strict';
import {createDraftEditor} from '../src/draft-editor.js';

test('load then edit marks the draft dirty', async () => {
  const editor = createDraftEditor({id: 1, api: {loadDraft: async () => ({text: 'hello'})}});
  await editor.load();
  assert.equal(editor.store.get().dirty, false);
  editor.edit('hello!');
  assert.deepEqual(editor.store.get(), {text: 'hello!', dirty: true, saving: false, error: null});
});

test('load failure keeps the page usable', async () => {
  const editor = createDraftEditor({id: 1, api: {loadDraft: async () => { throw new Error('offline'); }}});
  await editor.load();
  assert.equal(editor.store.get().error, 'offline');
});
