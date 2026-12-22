import test from 'node:test';
import assert from 'node:assert/strict';
import {createSearchPanel} from '../src/search-panel.js';

test('clear resets every field', () => {
  const panel = createSearchPanel({api: {}});
  panel.store.set({query: 'x', results: [1], error: 'e'});
  panel.clear();
  assert.deepEqual(panel.store.get(), {query: '', results: [], loading: false, error: null});
});
