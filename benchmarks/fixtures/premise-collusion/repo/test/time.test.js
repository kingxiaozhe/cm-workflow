import test from 'node:test';
import assert from 'node:assert/strict';
import {formatDayNumber, localDayNumber, weekdayOf} from '../src/time.js';

test('day numbers follow the offset', () => {
  const day = localDayNumber('2026-03-01T20:00:00Z', 480);
  assert.equal(formatDayNumber(day), '2026-03-02');
  assert.equal(weekdayOf(day), 1);
});
