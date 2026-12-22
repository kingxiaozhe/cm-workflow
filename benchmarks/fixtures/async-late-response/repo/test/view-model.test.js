import test from 'node:test';
import assert from 'node:assert/strict';
import {draftBadge, searchSummary} from '../src/view-model.js';

test('summaries follow the state', () => {
  assert.equal(searchSummary({query: 'a', results: [1, 2], loading: false, error: null}), '“a”有 2 条结果');
  assert.equal(draftBadge({dirty: true, saving: false, error: null}), '未保存');
});
