// 入口判断必须按真实路径比较。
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

test('guard: entry checks compare real paths (use isEntry from runtime/js/is-entry.mjs)', () => {
  const files = execFileSync('git', ['ls-files', '*.mjs', '*.js'], {cwd: ROOT, encoding: 'utf8'}).split('\n').filter(Boolean);
  const bad = [];
  for (const file of files) {
    if (!fs.existsSync(path.join(ROOT, file))) continue;
    fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
      if (/process\.argv\[1\]/.test(line) && /import\.meta\.(url|filename|dirname)/.test(line) && !/realpathSync/.test(line))
        bad.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], `这些入口判断没按真实路径比较，经软链接路径运行时会静默不执行。改成 \`if (isEntry(import.meta.url))\`，从 runtime/js/is-entry.mjs 导入：\n${bad.join('\n')}`);
});

test('isEntry matches through a symlinked path and rejects missing or other paths', {skip: process.platform === 'win32' && '软链接需要额外权限'}, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-entry-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const real = path.join(tmp, 'real'); fs.mkdirSync(real);
  const file = path.join(real, 'a.mjs'); fs.writeFileSync(file, '');
  fs.symlinkSync(real, path.join(tmp, 'link'));
  const url = pathToFileURL(fs.realpathSync(file)).href;
  assert.equal(isEntry(url, path.join(tmp, 'link', 'a.mjs')), true);
  assert.equal(isEntry(url, file), true);
  assert.equal(isEntry(url, path.join(tmp, 'missing.mjs')), false);
  assert.equal(isEntry(url, undefined), false);
  fs.writeFileSync(path.join(real, 'b.mjs'), '');
  assert.equal(isEntry(url, path.join(real, 'b.mjs')), false);
});

test('cm-rewrite-doc-links rewrites when run through a symlinked package path', {skip: process.platform === 'win32' && '软链接需要额外权限'}, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-entry-rewrite-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const link = path.join(tmp, 'pkg');
  fs.symlinkSync(ROOT, link);
  const stage = path.join(tmp, 'stage');
  fs.mkdirSync(path.join(stage, 'skills', 'x'), {recursive: true});
  const skill = path.join(stage, 'skills', 'x', 'SKILL.md');
  fs.writeFileSync(skill, 'see [a](../../docs/a.md)\n');
  const run = spawnSync(process.execPath, [path.join(link, 'scripts', 'cm-rewrite-doc-links.mjs'), stage], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /已改写 1 个文件/);
  assert.equal(fs.readFileSync(skill, 'utf8'), 'see [a](../../cm-workflow/docs/a.md)\n');
});
