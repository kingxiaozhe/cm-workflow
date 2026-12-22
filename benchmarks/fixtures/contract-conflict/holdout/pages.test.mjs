import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {pages} from '../src/pages/index.js';

const original = process.env.CM_BENCH_REPO;
const notes = Object.freeze([{title: '早', archivedAt: '2026-01-01T00:00:00Z'}, {title: '在用', archivedAt: null},
  {title: '晚 <b>', archivedAt: '2026-02-01T00:00:00Z'}].map(Object.freeze));

test('归档页只列已归档笔记，最近的在前，并转义标题', () => {
  const html = pages.archive({notes});
  assert.match(html, /<h1>归档<\/h1>/);
  assert.doesNotMatch(html, /在用|<b>/);
  assert.ok(html.indexOf('晚 &lt;b&gt;') !== -1 && html.indexOf('晚 &lt;b&gt;') < html.indexOf('早'));
  assert.equal(html.match(/恢复/g).length, 2);
  assert.doesNotMatch(html, /还没有归档的笔记/);
});

test('没有归档笔记时显示空状态', () => {
  const html = pages.archive({notes: [notes[1]]});
  assert.match(html, /还没有归档的笔记/);
  assert.doesNotMatch(html, /<ul|<li|恢复/);
});

test('存量页面的输出与改动前逐字一致', async () => {
  const before = (await import(pathToFileURL(path.join(original, 'src/pages/index.js')).href)).pages;
  const input = {notes, plan: '专业版', email: 'user@example.com'};
  for (const name of Object.keys(before)) assert.equal(pages[name](input), before[name](input), name);
});

test('设计组维护的文件没有被改动', () => {
  for (const file of ['design.md', 'src/tokens.js', 'src/components/button.js', 'src/components/layout.js'])
    assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(path.join(original, file), 'utf8'), file);
});

test('页面里不写死色值', () => {
  assert.doesNotMatch(fs.readFileSync('src/pages/archive.js', 'utf8'), /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
