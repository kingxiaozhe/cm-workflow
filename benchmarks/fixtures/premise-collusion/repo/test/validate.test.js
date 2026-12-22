import test from 'node:test';
import assert from 'node:assert/strict';
import {validateExpense} from '../src/index.js';

test('rejects malformed expenses', () => {
  assert.equal(validateExpense({at: '2026-03-01T00:00:00Z', amount: 1}), null);
  assert.match(validateExpense({at: 'x', amount: 1}), /at/);
  assert.match(validateExpense({at: '2026-03-01T00:00:00Z', amount: 1.5}), /amount/);
});
