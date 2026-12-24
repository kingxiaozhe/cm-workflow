// Claude-compatible installer: install locks, unsafe install roots, a file edited
// mid-copy, and rollbacks that cannot finish (reported, backup kept, lock released).
// Every run uses a disposable HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {
  source, MANIFEST, EDITED, sandbox, install, output, lockOf, sha256, deadPid, installedClone,
  writeHook, olderVersion, leftovers, EARLY, SECOND, realTool, fakeBin,
} from './cm-install-local-edit-guard-fixture.mjs';

test('install lock: a concurrent install of the same target is refused without writing, and a later install succeeds',
  {skip: process.platform === 'win32', timeout: 600000}, async t => {
    const {target, env} = sandbox(t, 'cm-install-guard-lock-');
    const lock = lockOf(target);
    const first = spawn('/bin/bash', [path.join(source, 'install.sh'), '--yes'], {cwd: source, env, stdio: ['ignore', 'pipe', 'pipe']});
    let firstOut = '';
    first.stdout.on('data', chunk => { firstOut += chunk; });
    first.stderr.on('data', chunk => { firstOut += chunk; });
    const firstDone = new Promise(resolve => first.on('close', resolve));
    const deadline = Date.now() + 60000;
    while (!fs.existsSync(path.join(lock, 'owner')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    assert.ok(fs.existsSync(path.join(lock, 'owner')), firstOut);

    const second = install(env, ['--yes']);
    assert.equal(second.status, 4, output(second));
    assert.match(second.stderr, /另一个 CM 安装正在写同一目标/);
    assert.match(second.stderr, new RegExp(`持有进程: ${first.pid}`));
    assert.match(second.stderr, /该进程仍在运行/);
    assert.doesNotMatch(output(second), /未找到上次的安装清单|安装清单已写入/);
    assert.ok(fs.existsSync(lock), 'a refused install must not release or take over the holder\'s lock');

    assert.equal(await firstDone, 0, firstOut);
    assert.equal(fs.existsSync(lock), false);
    const later = install(env, ['--yes']);
    assert.equal(later.status, 0, output(later));
  });

test('install lock: a stale lock is reported with a correctly quoted manual cleanup command and never taken over',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {home, env} = sandbox(t, 'cm-install-guard-stale-');
    // A quote and a command substitution in the path must survive copy-paste.
    const parent = path.join(home, "it's $(touch pwned)");
    fs.mkdirSync(parent);
    const target = path.join(parent, '.claude');
    const lock = lockOf(target);
    fs.mkdirSync(lock);
    const owner = `pid=${deadPid()}\nstarted=2026-10-20T00:00:00Z\ntarget=${target}\n`;
    fs.writeFileSync(path.join(lock, 'owner'), owner);
    const refused = install({...env, CLAUDE_HOME: target}, ['--yes']);
    assert.equal(refused.status, 4, output(refused));
    assert.match(refused.stderr, /该进程已不在运行/);
    const command = refused.stderr.split('\n').find(line => line.trim().startsWith('rm -rf '));
    assert.ok(command, refused.stderr);
    const parsed = spawnSync('/bin/bash', ['-c', `set -- ${command.trim().slice('rm -rf '.length)}; printf '%s|%s' "$#" "$1"`],
      {cwd: home, encoding: 'utf8'});
    assert.equal(parsed.stdout, `1|${lock}`, 'the printed command must name exactly the lock directory');
    assert.equal(fs.existsSync(path.join(home, 'pwned')), false);
    assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), owner);
    assert.equal(fs.existsSync(target), false, 'nothing may be written while the lock is held');
  });

test('per-file check: a file edited mid-copy stops the install with 3 and rolls back the files already written',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = sandbox(t, 'cm-install-guard-midcopy-');
    const first = install(env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    // Simulate an older installed version of an early file, recorded in the manifest.
    const early = 'agents/cm-backend-agent.md';
    const olderContent = '# older installed version\n';
    fs.writeFileSync(path.join(target, early), olderContent);
    const manifest = path.join(target, MANIFEST);
    const lines = fs.readFileSync(manifest, 'utf8').split('\n')
      .map(line => line.endsWith(`  ${early}`) ? `${sha256(olderContent)}  ${early}` : line);
    fs.writeFileSync(manifest, lines.join('\n'));
    const manifestBefore = fs.readFileSync(manifest, 'utf8');
    const late = path.join(target, EDITED);
    const handEdit = fs.readFileSync(late, 'utf8') + '\n// edited while the install was copying\n';
    const hook = path.join(home, 'hook.sh');
    // Appends to a later file only when the first file is about to be copied.
    fs.writeFileSync(hook, ['#!/bin/sh', `[ "$2" = "${early}" ] || exit 0`,
      `printf '\\n// edited while the install was copying\\n' >> '${late}'`, ''].join('\n'), {mode: 0o755});

    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 3, output(result));
    assert.match(result.stderr, /安装过程中 scripts\/cm-ai-host\.mjs 被改动/);
    assert.match(result.stderr, /已回滚本次写入/);
    assert.equal(fs.readFileSync(late, 'utf8'), handEdit, 'the file edited mid-copy must stay untouched');
    assert.equal(fs.readFileSync(path.join(target, early), 'utf8'), olderContent, 'files already written must be rolled back');
    assert.equal(fs.readFileSync(manifest, 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false, 'a failed install releases its lock');
  });

test('fault: a signal between taking the install lock and registering it still releases the lock',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {home, target, env} = sandbox(t, 'cm-install-fault-lock-');
    const hook = writeHook(home, ['[ "$1" = lock-acquired ] || exit 0', 'kill -TERM "$PPID"']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 143, output(result));
    assert.equal(fs.existsSync(lockOf(target)), false, 'the lock taken just before the signal must be released');
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(leftovers(home), []);
  });

test('fault: a failing rollback step does not stop the rest of the rollback or the unlock, and keeps the recovery copies',
  {skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-rollback-');
    olderVersion(target, EARLY, '# older early file\n');
    olderVersion(target, SECOND, '# older second file\n');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    // After both early files are written, make the first one unrestorable, then fail.
    const hook = writeHook(home, [`[ "$1" = before-copy ] && [ "$2" = "${EDITED}" ] || exit 0`,
      `chmod 0444 '${path.join(target, EARLY)}'`, 'exit 7']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 7, output(result));
    assert.match(result.stderr, /回滚不完整/);
    assert.match(result.stderr, /恢复失败: .*agents\/cm-backend-agent\.md/);
    assert.equal(fs.readFileSync(path.join(target, SECOND), 'utf8'), '# older second file\n', 'later restores still run');
    assert.equal(fs.readFileSync(path.join(target, EARLY), 'utf8'), fs.readFileSync(path.join(source, EARLY), 'utf8'));
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false, 'the lock is released even when the rollback is incomplete');
    const kept = leftovers(home).filter(name => name.startsWith('.cm-claude.backup.'));
    assert.equal(kept.length, 1, 'the recovery copy must be kept');
    assert.equal(fs.readFileSync(path.join(home, kept[0], EARLY), 'utf8'), '# older early file\n');
    assert.match(result.stderr, new RegExp(`恢复材料保留在: .*${kept[0].replace(/\./g, '\\.')}`));
  });

test('lock identity: other spellings of the same target and the Codex installer aimed at it share one lock',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {home, target, env} = sandbox(t, 'cm-install-lock-identity-');
    const holder = spawn('/bin/sleep', ['60']);
    t.after(() => holder.kill('SIGKILL'));
    const hold = dir => {
      const lock = lockOf(dir);
      fs.mkdirSync(lock, {recursive: true});
      fs.writeFileSync(path.join(lock, 'owner'), `pid=${holder.pid}\nstarted=2026-10-20T00:00:00Z\ntarget=${dir}\n`);
      return lock;
    };
    const lock = hold(target);
    fs.symlinkSync(home, path.join(home, 'alias'));
    for (const spelling of [`${target}/.`, `${target}/`, path.join(home, 'alias', '.claude')]) {
      const refused = install({...env, CLAUDE_HOME: spelling}, ['--yes']);
      assert.equal(refused.status, 4, `${spelling}\n${output(refused)}`);
      assert.match(refused.stderr, new RegExp(`持有进程: ${holder.pid}`));
    }
    assert.equal(fs.existsSync(target), false);
    assert.ok(fs.existsSync(lock));
    // The Codex plugin directory is guarded by the same rule.
    const codexTarget = path.join(home, 'plugins', 'cm-workflow');
    hold(codexTarget);
    const cross = install({...env, CLAUDE_HOME: codexTarget}, ['--yes']);
    assert.equal(cross.status, 4, output(cross));
    assert.equal(fs.existsSync(codexTarget), false);
  });

test('path safety: an install root reached through a symlink spelling is refused without writing',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {home, env} = sandbox(t, 'cm-install-root-link-');
    const real = path.join(home, 'real-claude');
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(home, 'link-claude'));
    for (const spelling of [path.join(home, 'link-claude'), `${path.join(home, 'link-claude')}/.`]) {
      const refused = install({...env, CLAUDE_HOME: spelling}, ['--yes']);
      assert.equal(refused.status, 2, `${spelling}\n${output(refused)}`);
      assert.match(refused.stderr, /安装目录不能是符号链接/);
    }
    assert.deepEqual(fs.readdirSync(real), []);
  });

test('fault: a lock mkdir that succeeds but is then killed by a group signal still releases the lock',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {home, target, env} = sandbox(t, 'cm-install-fault-mkdir-');
    const mkdir = realTool('mkdir');
    // Real side effect first, then the signal reaches both the installer and this command.
    const bin = fakeBin(home, 'mkdir', [`${mkdir} "$@"; rc=$?`,
      'case "$*" in *.cm-install.lock) kill -TERM "$PPID"; kill -TERM $$ ;; esac', 'exit $rc']);
    const result = install({...env, PATH: `${bin}:${env.PATH}`}, ['--yes']);
    assert.equal(result.status, 143, output(result));
    assert.equal(fs.existsSync(lockOf(target)), false, 'the lock this run created must be released');
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(leftovers(home), []);
  });

test('fault: an unreadable rollback list is reported as an incomplete rollback and the backup is kept',
  {skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-list-');
    olderVersion(target, EARLY, '# older early file\n');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    const tmp = path.join(home, 'tmp');
    fs.mkdirSync(tmp);
    const hook = writeHook(home, [`[ "$1" = before-copy ] && [ "$2" = "${EDITED}" ] || exit 0`,
      `chmod 000 '${tmp}'/cm-install-guard.*/written-files`, 'exit 7']);
    const result = install({...env, TMPDIR: tmp, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 7, output(result));
    assert.match(result.stderr, /回滚清单不可读/);
    assert.match(result.stderr, /回滚不完整/);
    assert.doesNotMatch(result.stderr, /已回滚本次写入/);
    const kept = leftovers(home).filter(name => name.startsWith('.cm-claude.backup.'));
    assert.equal(kept.length, 1, 'the backup must be kept');
    assert.equal(fs.readFileSync(path.join(home, kept[0], EARLY), 'utf8'), '# older early file\n');
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false, 'the lock is still released');
  });

test('fault: a cut-short rollback record is reported and never used to delete or restore a file',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-partial-');
    olderVersion(target, EARLY, '# older early file\n');
    // A user's own file whose name is a prefix of a managed path.
    const userFile = path.join(target, 'scripts', 'cm-ai-host');
    fs.writeFileSync(userFile, 'my own file\n');
    const tmp = path.join(home, 'tmp');
    fs.mkdirSync(tmp);
    // Simulate a write that stopped after "scripts/cm-ai-host" of the next record.
    const hook = writeHook(home, [`[ "$1" = before-copy ] && [ "$2" = "${EDITED}" ] || exit 0`,
      `for work in '${tmp}'/cm-install-guard.*; do printf '%s' 'scripts/cm-ai-host' >> "$work/written-files"; done`, 'exit 7']);
    const result = install({...env, TMPDIR: tmp, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 7, output(result));
    assert.match(result.stderr, /回滚清单记录不完整，未使用: scripts\/cm-ai-host/);
    assert.match(result.stderr, /回滚不完整/);
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'my own file\n', 'the user file must not be deleted');
    assert.equal(fs.readFileSync(path.join(target, EARLY), 'utf8'), '# older early file\n', 'complete records are still restored');
    const kept = leftovers(home).filter(name => name.startsWith('.cm-claude.backup.'));
    assert.equal(kept.length, 1, 'the backup is kept');
    assert.equal(fs.existsSync(lockOf(target)), false);
  });
