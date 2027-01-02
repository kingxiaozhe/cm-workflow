// 安装时记下来源提交编号,自检版本行带出来;没有 git 信息时照常安装,也不留上一次的旧编号。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {sandbox, source} from './cm-codex-install-local-edit-guard-fixture.mjs';

const posix = {skip: process.platform === 'win32', timeout: 600000};
const RECORD = 'templates/cm-source-commit';
const run = (command, args, options = {}) =>
  spawnSync(command, args, {encoding: 'utf8', timeout: 240000, maxBuffer: 8 * 1024 * 1024, input: '', ...options});
const cleanGitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
function git(cwd, ...args) {
  const result = run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args], {cwd, env: cleanGitEnv});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-source-commit-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
const sourceCommit = (dir, env = cleanGitEnv) =>
  run('/bin/bash', ['-c', 'set -euo pipefail; . "$1"; cm_source_commit "$2"', 'bash',
    path.join(source, 'scripts/cm-install-manifest.sh'), dir], {env}).stdout.trim();

test('来源提交编号:干净、有改动、工作树、无 git、嵌在别人仓库里', posix, t => {
  const root = tmp(t), repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  assert.equal(sourceCommit(repo), 'unknown');
  git(repo, 'init', '-q');
  assert.equal(sourceCommit(repo), 'unknown');
  fs.writeFileSync(path.join(repo, 'a'), 'a\n');
  git(repo, 'add', 'a');
  git(repo, 'commit', '-qm', 'a');
  const head = git(repo, 'rev-parse', '--short=7', 'HEAD');
  assert.equal(sourceCommit(repo), head);
  git(repo, 'worktree', 'add', '-q', path.join(root, 'tree'));
  assert.equal(sourceCommit(path.join(root, 'tree')), head);
  fs.mkdirSync(path.join(repo, 'node_modules/pkg'), {recursive: true});
  assert.equal(sourceCommit(path.join(repo, 'node_modules/pkg')), 'unknown');
  fs.writeFileSync(path.join(repo, 'untracked'), 'x\n');
  assert.equal(sourceCommit(repo), `${head}+dirty`);
  // 外层钩子带进来的 GIT_DIR 不能让它读到别的仓库。
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q');
  git(other, 'commit', '-qm', 'o', '--allow-empty');
  assert.equal(sourceCommit(repo, {...cleanGitEnv, GIT_DIR: path.join(other, '.git')}), `${head}+dirty`);
});

function copySource(t) {
  const dir = path.join(tmp(t), 'src');
  for (const file of git(source, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)) {
    const from = path.join(source, file);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
    fs.cpSync(from, path.join(dir, file), {verbatimSymlinks: true});
  }
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'copy');
  return {dir, head: git(dir, 'rev-parse', '--short=7', 'HEAD')};
}
const check = (target, env) => run('/bin/bash', [path.join(target, 'scripts/cm-check-runtime.sh'), '--project', target], {env});

test('Claude 端安装记下提交编号;换成无 git 来源重装后不留旧编号;旧安装没有记录也通过', posix, t => {
  const {dir, head} = copySource(t), home = tmp(t), target = path.join(home, '.claude');
  const env = {...cleanGitEnv, HOME: home, CLAUDE_HOME: target, CM_WORKFLOW_HOME: path.join(home, 'user'),
    CM_WORKFLOW_LOG_HOME: path.join(home, 'logs'), CM_MATT_SKILLS_INSTALL: 'off'};
  const install = () => run('/bin/bash', [path.join(dir, 'install.sh'), '--yes'], {cwd: dir, env});

  const first = install();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.ok(first.stdout.includes(`, 提交 ${head})`), first.stdout);

  fs.writeFileSync(path.join(target, RECORD), `${head}+dirty\n`);
  const dirty = check(target, env);
  assert.equal(dirty.status, 0, dirty.stderr);
  assert.ok(dirty.stdout.includes(`, 提交 ${head}，含未提交改动)`), dirty.stdout);
  fs.writeFileSync(path.join(target, RECORD), `${head}\n`);

  fs.rmSync(path.join(dir, '.git'), {recursive: true, force: true});
  const second = install();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /cm runtime check: PASSED \(claude-compat v[0-9.]+\)/);

  fs.rmSync(path.join(target, RECORD));
  const old = check(target, env);
  assert.equal(old.status, 0, old.stderr);
  assert.match(old.stdout, /cm runtime check: PASSED \(claude-compat v[0-9.]+\)/);
});

test('Codex 端安装记下提交编号,来源有未提交改动时注明', posix, t => {
  const {dir, head} = copySource(t), {env, plugin} = sandbox(t);
  fs.appendFileSync(path.join(dir, 'README.md'), '\n');
  const result = run('/bin/bash', [path.join(dir, 'install-codex.sh'), '--yes'], {cwd: dir, env});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const installed = check(plugin, env);
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(installed.stdout.includes(`, 提交 ${head}，含未提交改动)`), installed.stdout);
});

test('/cm-check 汇总模板带提交编号,和机械检查的写法一致', () => {
  const read = file => fs.readFileSync(path.join(source, file), 'utf8');
  const output = read('skills/cm-check/SKILL.md').split('\n## 输出\n')[1];
  const header = output.split('\n').find(line => line.startsWith('🔍 cm-check'));
  assert.ok(header.includes('提交'), header);
  assert.match(output, /机械检查.*PASSED.*提交.*没有.*省略/);
  assert.match(read('scripts/cm-check-runtime.sh'), /commit_note=", 提交 /);
});
