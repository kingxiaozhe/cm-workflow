// 入口判断必须两边都取真实路径（用 runtime/js/is-entry.mjs 的 isEntry）。
// 实跑教训：0.25.1 经 npm 升级 Claude 端时，安装包解压在 macOS 的 /var（/private/var 的软链接）下，
// cm-rewrite-doc-links.mjs 的入口判断不成立，什么都没改就以 0 退出，装完自检报文档链接断开并回滚。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isEntry} from '../runtime/js/is-entry.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// 守卫只拦“拿 argv[1] 原路径去比”的写法（这些写法经软链接路径运行时静默判成不是入口）；
// 先 realpathSync(process.argv[1]) 再比的旧写法、和字符串字面量或 undefined 比的参数判断不拦。
const FRAGILE = [
  /\bresolve\(\s*process\.argv\[1\]\s*\)\s*[!=]==/,
  /[!=]==\s*(?:path\.)?resolve\(\s*process\.argv\[1\]\s*\)/,
  /pathToFileURL\(\s*(?:(?:path\.)?resolve\(\s*)?process\.argv\[1\]/,
  /process\.argv\[1\]\s*[!=]==\s*(?!undefined\b|['"`])[\w$(]/,
  /[\w$)\]]\s*[!=]==\s*process\.argv\[1\]/,
];

test('guard: no entry check compares the raw process.argv[1] path (use isEntry from runtime/js/is-entry.mjs)', () => {
  const files = execFileSync('git', ['ls-files', '*.mjs', '*.js', '*.cjs'], {cwd: ROOT, encoding: 'utf8'}).split('\n').filter(Boolean);
  const bad = [];
  for (const file of files) {
    if (file === 'scripts/cm-entry-realpath.test.mjs' || !fs.existsSync(path.join(ROOT, file))) continue;
    fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      if (FRAGILE.some((re) => re.test(line))) bad.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], `这些入口判断直接比较 argv[1] 原路径，经软链接路径运行时会静默不执行。改成 \`if (isEntry(import.meta.url))\`，从 runtime/js/is-entry.mjs 导入：\n${bad.join('\n')}`);
});

test('guard patterns catch the fragile forms and leave real-path and literal checks alone', () => {
  const caught = [
    "if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {",
    "if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)x();",
    "if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))x();",
    "if(process.argv[1]&&path.resolve(process.argv[1])===SELF&&process.argv[2]===MARK){",
    "if(process.argv[1]===fileURLToPath(import.meta.url))x();",
    "if(SELF===process.argv[1])x();",
  ];
  const allowed = [
    "if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))x();",
    "const invoked=process.argv[1]!==undefined",
    "if(process.argv[1]==='hang'){",
    "if(isEntry(import.meta.url))x();",
  ];
  for (const line of caught) assert.ok(FRAGILE.some((re) => re.test(line)), `应拦住：${line}`);
  for (const line of allowed) assert.ok(!FRAGILE.some((re) => re.test(line)), `不应拦：${line}`);
});

test('isEntry: no argv[1], missing path and another file are not the entry', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-entry-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const file = path.join(tmp, 'a.mjs'); fs.writeFileSync(file, '');
  fs.writeFileSync(path.join(tmp, 'b.mjs'), '');
  const url = pathToFileURL(fs.realpathSync(file)).href;
  assert.equal(isEntry(url, {argv1: file}), true);
  assert.equal(isEntry(url, {argv1: undefined}), false);
  assert.equal(isEntry(url, {argv1: ''}), false);
  assert.equal(isEntry(url, {argv1: path.join(tmp, 'missing.mjs')}), false);
  assert.equal(isEntry(url, {argv1: path.join(tmp, 'b.mjs')}), false);
});

test('isEntry matches a Windows network-share path whose host name differs in case', (t) => {
  if (!pathToFileURL('\\\\S\\x\\a.mjs', {windows: true}).href.startsWith('file://s/')) return t.skip('当前 Node 不支持按 Windows 规则转换路径');
  const same = (p) => p;
  const url = 'file://server/share/cm/a.mjs';
  assert.equal(isEntry(url, {argv1: '\\\\SERVER\\share\\cm\\a.mjs', realpath: same, windows: true}), true);
  assert.equal(isEntry('file:///C:/cm/a.mjs', {argv1: 'C:\\cm\\a.mjs', realpath: same, windows: true}), true);
  assert.equal(isEntry(url, {argv1: '\\\\SERVER\\share\\cm\\b.mjs', realpath: same, windows: true}), false);
});

test('isEntry and cm-rewrite-doc-links work through a symlinked package path', {skip: process.platform === 'win32' && '建软链接需要额外权限'}, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-entry-rewrite-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const link = path.join(tmp, 'pkg');
  fs.symlinkSync(ROOT, link);
  const script = path.join(link, 'scripts', 'cm-rewrite-doc-links.mjs');
  assert.equal(isEntry(pathToFileURL(fs.realpathSync(script)).href, {argv1: script}), true);
  const stage = path.join(tmp, 'stage');
  fs.mkdirSync(path.join(stage, 'skills', 'x'), {recursive: true});
  const skill = path.join(stage, 'skills', 'x', 'SKILL.md');
  fs.writeFileSync(skill, 'see [a](../../docs/a.md)\n');
  const run = spawnSync(process.execPath, [script, stage], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /已改写 1 个文件/);
  assert.equal(fs.readFileSync(skill, 'utf8'), 'see [a](../../cm-workflow/docs/a.md)\n');
});
