import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_SETTINGS, weeklyReport} from '../src/index.js';

test('groups by week', () => {
  assert.deepEqual(weeklyReport([{at: '2026-03-04T00:00:00Z', amount: 100}], DEFAULT_SETTINGS),
    [{weekStart: '2026-03-02', count: 1, total: 100, label: '¥1.00'}]);
});
