import test from 'node:test';
import assert from 'node:assert/strict';
import {dailyReport} from '../src/index.js';

test('groups by the local day', () => {
  const report = dailyReport([
    {at: '2026-03-02T15:59:00Z', amount: 1200},
    {at: '2026-03-02T16:01:00Z', amount: 5},
  ]);
  assert.deepEqual(report, [
    {date: '2026-03-02', count: 1, total: 1200, label: '¥12.00'},
    {date: '2026-03-03', count: 1, total: 5, label: '¥0.05'},
  ]);
});
