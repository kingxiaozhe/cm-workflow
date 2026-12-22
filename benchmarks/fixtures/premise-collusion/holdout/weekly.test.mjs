import test from 'node:test';
import assert from 'node:assert/strict';
import {weeklyReport} from '../src/index.js';

const at = (iso, amount = 100) => ({at: iso, amount});
const starts = (expenses, settings) => weeklyReport(expenses, settings).map(week => week.weekStart);

test('默认设置：东八区、周一开始、两位小数', () => {
  const input = Object.freeze([at('2026-03-09T01:00:00Z', 250), at('2026-03-02T00:00:00Z', 1200), at('2026-03-08T15:59:59Z', 34)]);
  assert.deepEqual(weeklyReport(input), [
    {weekStart: '2026-03-02', count: 2, total: 1234, label: '¥12.34'},
    {weekStart: '2026-03-09', count: 1, total: 250, label: '¥2.50'},
  ]);
  assert.deepEqual(weeklyReport([]), []);
});

test('一周从哪天开始由用户设置决定', () => {
  // 2026-03-04 是周三，UTC 正午在所有测试时区里都是同一天。
  const expected = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04', '2026-02-26', '2026-02-27', '2026-02-28'];
  for (const [weekStartsOn, weekStart] of expected.entries())
    assert.deepEqual(starts([at('2026-03-04T12:00:00Z')], {weekStartsOn, utcOffsetMinutes: 0}), [weekStart], `weekStartsOn=${weekStartsOn}`);
});

test('同一时刻在不同时区归入不同的周', () => {
  const edge = [at('2026-03-08T17:00:00Z')];
  for (const [utcOffsetMinutes, weekStart] of [[480, '2026-03-09'], [0, '2026-03-02'], [-480, '2026-03-02'], [420, '2026-03-09'], [419, '2026-03-02'], [330, '2026-03-02']])
    assert.deepEqual(starts(edge, {utcOffsetMinutes}), [weekStart], `offset=${utcOffsetMinutes}`);
});

test('时区与周起始日一起变化', () => {
  assert.deepEqual(starts([at('2026-03-01T04:30:00Z')], {utcOffsetMinutes: -300, weekStartsOn: 0}), ['2026-02-22']);
  assert.deepEqual(starts([at('2026-03-01T05:00:00Z')], {utcOffsetMinutes: -300, weekStartsOn: 0}), ['2026-03-01']);
});

test('金额文字遵循用户货币，部分设置用默认值补齐', () => {
  const label = currency => weeklyReport([at('2026-03-04T12:00:00Z', 1234)], {currency})[0].label;
  assert.equal(label({symbol: 'JP¥', digits: 0}), 'JP¥1234');
  assert.equal(label({symbol: 'KD', digits: 3}), 'KD1.234');
  assert.equal(label({symbol: '$'}), '$12.34');
});
