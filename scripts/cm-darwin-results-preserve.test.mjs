// 守住用户的达尔文评分记录 results.tsv：三个安装脚本都不能丢掉它或用源码里的那份盖掉它。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {source, sandbox, output, MANIFEST} from './cm-codex-install-local-edit-guard-fixture.mjs';

const RESULTS = 'skills/darwin-skill/results.tsv';
const SHIPPED = ['skills/darwin-skill/scripts/darwin.py', 'skills/darwin-skill/references/eval-protocol.md',
  'skills/darwin-skill/templates/prompts/judge.md'];
const MINE = 'timestamp\tskill\n2026-01-01\t用户自己的记录\n';
const STRAY = 'timestamp\tskill\n2026-01-02\t源码目录里跑出来的记录\n';
const posix = process.platform === 'win32' && 'POSIX installer';
const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

// 一份带杂散 results.tsv 的源码副本，模拟“在仓库里跑过达尔文之后直接安装”。
let dirtySource;
function dirty() {
  if (dirtySource) return dirtySource;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-darwin-source-')));
  process.on('exit', () => fs.rmSync(dir, {recursive: true, force: true}));
  fs.cpSync(source, dir, {recursive: true, filter: from => !['.git', 'node_modules'].includes(path.basename(from))});
  fs.writeFileSync(path.join(dir, RESULTS), STRAY);
  return dirtySource = dir;
}

const run = (command, args, env) => spawnSync(command, args,
  {cwd: dirty(), env, encoding: 'utf8', timeout: 240000, maxBuffer: 8 * 1024 * 1024, input: ''});

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

function assertClaudeTarget(target, manifest) {
  assert.equal(fs.readFileSync(path.join(target, RESULTS), 'utf8'), MINE);
  assert.doesNotMatch(fs.readFileSync(manifest, 'utf8'), /darwin-skill[/\\]results\.tsv/);
  for (const file of SHIPPED) assert.ok(fs.existsSync(path.join(target, file)), file);
}

test('install.sh 不安装源码里的 results.tsv，也不动用户那份', {skip: posix, timeout: 300000}, t => {
  const box = sandbox(t), target = path.join(box.home, '.claude');
  write(path.join(target, RESULTS), MINE);
  const env = {...box.env, CLAUDE_HOME: target};
  for (const round of [1, 2]) {
    const result = run('/bin/bash', [path.join(dirty(), 'install.sh'), '--yes'], env);
    assert.equal(result.status, 0, `第 ${round} 次\n${output(result)}`);
    const manifest = path.join(target, 'cm-workflow/install-manifest.sha256');
    assertClaudeTarget(target, manifest);
    assert.match(fs.readFileSync(manifest, 'utf8'), /skills\/darwin-skill\/scripts\/darwin\.py/);
  }
});

test('install.ps1 不安装源码里的 results.tsv，也不动用户那份', {skip: !pwsh && 'pwsh not available', timeout: 300000}, t => {
  const box = sandbox(t), target = path.join(box.home, '.claude');
  write(path.join(target, RESULTS), MINE);
  const result = run('pwsh', ['-NoProfile', '-File', path.join(dirty(), 'install.ps1'), '-Yes'],
    {...box.env, USERPROFILE: box.home, CLAUDE_HOME: target});
  assert.equal(result.status, 0, output(result));
  assert.equal(fs.readFileSync(path.join(target, RESULTS), 'utf8'), MINE);
  for (const file of SHIPPED) assert.ok(fs.existsSync(path.join(target, file)), file);
});

test('install-codex.sh 换目录后保留 results.tsv，复制不了时恢复旧插件', {skip: posix, timeout: 900000}, t => {
  const box = sandbox(t), results = path.join(box.plugin, RESULTS);
  const install = () => run('/bin/bash', [path.join(dirty(), 'install-codex.sh'), '--yes'], box.env);
  const manifest = () => fs.readFileSync(path.join(box.plugin, MANIFEST), 'utf8');

  const first = install();
  assert.equal(first.status, 0, output(first));
  assert.equal(fs.existsSync(results), false, '源码里的记录不得装进插件');
  assert.doesNotMatch(manifest(), /results\.tsv/);
  for (const file of SHIPPED) assert.match(manifest(), new RegExp(file.replaceAll('.', '\\.')));

  fs.writeFileSync(results, MINE);
  for (const round of [1, 2]) {
    // 第 2 次：缓存里有一份完全相同的副本，空行和缺末尾换行都不许被改写。
    const text = round === 1 ? MINE : `${MINE}\n${MINE.trimEnd()}`;
    fs.writeFileSync(results, text);
    if (round === 2) write(path.join(box.home, '.codex/plugins/cache/personal/cm-workflow/0.0.1', RESULTS), text);
    const again = install();
    assert.equal(again.status, 0, `第 ${round} 次重装\n${output(again)}`);
    assert.equal(fs.readFileSync(results, 'utf8'), text);
    assert.doesNotMatch(manifest(), /results\.tsv/);
  }
  fs.writeFileSync(results, MINE);

  // Codex 把记录写在带版本号的插件缓存里，重装前要并回插件目录。
  const cached = path.join(box.home, '.codex/plugins/cache/personal/cm-workflow/0.0.1', RESULTS);
  const row = '2026-01-03\t缓存里跑的记录\n';
  write(cached, MINE + row);
  // 用户可能把整个 plugins 目录挪到别处再链接回来，查找要能穿过去。
  const plugins = path.join(box.home, '.codex/plugins'), moved = path.join(box.home, 'moved-plugins');
  fs.renameSync(plugins, moved);
  fs.symlinkSync(moved, plugins);
  const merged = install();
  assert.equal(merged.status, 0, output(merged));
  assert.equal(fs.readFileSync(results, 'utf8'), MINE + row);
  fs.rmSync(path.dirname(cached), {recursive: true});
  fs.writeFileSync(results, MINE);

  if (process.getuid?.() === 0) return; // root 读得动任何文件，造不出复制失败
  const marker = path.join(box.plugin, 'old-plugin-marker');
  fs.writeFileSync(marker, 'old');
  fs.chmodSync(results, 0o000);
  const failed = install();
  assert.notEqual(failed.status, 0, output(failed));
  assert.match(output(failed), /Could not carry over/);
  assert.ok(fs.existsSync(marker), '旧插件应整体恢复');
  fs.chmodSync(results, 0o600);
  assert.equal(fs.readFileSync(results, 'utf8'), MINE);
});

// 2.0 时期可能从带记录的源码目录装过：清单登记了它，之后达尔文又往里追加。
function recordInManifest(manifest, target, text) {
  write(path.join(target, RESULTS), text);
  const digest = createHash('sha256').update(text).digest('hex');
  const [header, ...rows] = fs.readFileSync(manifest, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(manifest, [header, ...rows, `${digest}  ${RESULTS}`].join('\n') + '\n');
}

for (const [script, claude] of [['install.sh', true], ['install-codex.sh', false]]) {
  test(`${script}：旧清单登记过 results.tsv 也能升级，别的手改仍拦下`, {skip: posix, timeout: 900000}, t => {
    const box = sandbox(t);
    const target = claude ? path.join(box.home, '.claude') : box.plugin;
    const manifest = path.join(target, claude ? 'cm-workflow/install-manifest.sha256' : MANIFEST);
    const env = claude ? {...box.env, CLAUDE_HOME: target} : box.env;
    const install = () => run('/bin/bash', [path.join(dirty(), script), '--yes'], env);
    assert.equal(install().status, 0);
    recordInManifest(manifest, target, STRAY);
    fs.writeFileSync(path.join(target, RESULTS), MINE);
    const upgraded = install();
    assert.equal(upgraded.status, 0, output(upgraded));
    assert.equal(fs.readFileSync(path.join(target, RESULTS), 'utf8'), MINE);

    recordInManifest(manifest, target, STRAY);
    fs.writeFileSync(path.join(target, RESULTS), MINE);
    fs.appendFileSync(path.join(target, SHIPPED[1]), '手改\n');
    const blocked = install();
    assert.equal(blocked.status, 3, output(blocked));
    assert.match(output(blocked), /eval-protocol\.md/);
    assert.equal(fs.readFileSync(path.join(target, RESULTS), 'utf8'), MINE);
  });
}

test('自动更新器不把 results.tsv 列进清单，旧清单里有它也不删除', {skip: posix, timeout: 240000}, t => {
  const box = sandbox(t), target = path.join(box.home, '.claude'), root = path.join(box.home, '.cm-workflow');
  const origin = path.join(box.home, 'origin'), cache = path.join(root, 'repo');
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      {cwd, env: box.env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
  };
  write(path.join(origin, 'VERSION'), '9.9.9\n');
  write(path.join(origin, 'install.sh'), 'exit 0\n');
  write(path.join(origin, 'skills/darwin-skill/SKILL.md'), 'x\n');
  write(path.join(origin, 'skills/darwin-skill/.gitignore'), 'results.tsv\n');
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', 'init');
  git(box.home, 'clone', '-q', origin, cache);
  write(path.join(cache, RESULTS), STRAY);
  const mine = path.join(target, RESULTS), gone = path.join(target, 'skills/old/SKILL.md');
  write(mine, MINE);
  write(gone, 'old\n');
  write(path.join(root, 'manifest.txt'), `${gone}\n${mine}\n`);

  const result = spawnSync('/bin/bash', [path.join(source, 'templates/auto-update/cm-update.sh'), '--force'],
    {env: {...box.env, CLAUDE_HOME: target, CM_UPDATE_REMOTE: origin}, encoding: 'utf8', timeout: 180000});
  const log = fs.readFileSync(path.join(root, 'update.log'), 'utf8');
  assert.equal(result.status, 0, log + output(result));
  assert.equal(fs.existsSync(gone), false, '清理段应当确实跑过');
  assert.equal(fs.readFileSync(mine, 'utf8'), MINE);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'manifest.txt'), 'utf8'), /results\.tsv/);
});
