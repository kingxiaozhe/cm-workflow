import test from 'node:test';
import assert from 'node:assert/strict';
import {formatMoney} from '../src/money.js';

test('formats minor units', () => {
  assert.equal(formatMoney(-1234, {symbol: '¥', digits: 2}), '-¥12.34');
  assert.equal(formatMoney(1234, {symbol: 'JP¥', digits: 0}), 'JP¥1234');
});
