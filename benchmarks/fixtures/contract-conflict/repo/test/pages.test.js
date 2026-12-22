import test from 'node:test';
import assert from 'node:assert/strict';
import {pages} from '../src/pages/index.js';

test('home lists only active notes, escaped', () => {
  const html = pages.home({notes: [{title: '<a>', archivedAt: null}, {title: 'old', archivedAt: '2026-01-01T00:00:00Z'}]});
  assert.match(html, /<li>&lt;a&gt;<\/li>/);
  assert.doesNotMatch(html, /old/);
});

test('billing offers upgrade and cancel', () => {
  assert.match(pages.billing({plan: '免费'}), /免费.*升级.*取消订阅/);
});
