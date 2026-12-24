// Claude-compatible installer: a failure or a swapped file during the install must
// leave the files, the old manifest and the lock as they were before. Every run uses
// a disposable HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MANIFEST, EDITED, install, output, lockOf, installedClone, writeHook, olderVersion,
  leftovers, EARLY, realTool, fakeBin,
} from './cm-install-local-edit-guard-fixture.mjs';

test('fault: a copy failing midway rolls back the written files, keeps the old manifest and unlocks',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-copy-');
    olderVersion(target, EARLY, '# older early file\n');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    const lateBefore = fs.readFileSync(path.join(target, EDITED), 'utf8');
    const hook = writeHook(home, [`[ "$1" = before-copy ] && [ "$2" = "${EDITED}" ] && exit 7`]);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 7, output(result));
    assert.match(result.stderr, /安装失败，已回滚本次写入/);
    assert.equal(fs.readFileSync(path.join(target, EARLY), 'utf8'), '# older early file\n');
    assert.equal(fs.readFileSync(path.join(target, EDITED), 'utf8'), lateBefore);
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false);
    assert.deepEqual(leftovers(home), []);
  });

test('fault: a failure right after the new manifest is published restores the old manifest and the files',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-publish-');
    olderVersion(target, EARLY, '# older early file\n');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    const hook = writeHook(home, ['[ "$1" = after-manifest-publish ] && exit 9']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 9, output(result));
    assert.equal(fs.readFileSync(path.join(target, EARLY), 'utf8'), '# older early file\n');
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.readdirSync(path.join(target, 'cm-workflow')).some(name => name.startsWith('.install-manifest.')), false);
    assert.equal(fs.existsSync(lockOf(target)), false);
    assert.deepEqual(leftovers(home), []);
  });

test('fault: a later file replaced by a symlink before its turn is never written through',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-symlink-');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    const outside = path.join(home, 'outside.mjs');
    // Same bytes as the recorded file, so a content-only check would pass.
    fs.copyFileSync(path.join(target, EDITED), outside);
    const outsideBefore = fs.readFileSync(outside);
    const late = path.join(target, EDITED);
    const hook = writeHook(home, [`[ "$1" = before-copy ] && [ "$2" = "${EARLY}" ] || exit 0`,
      `rm -f '${late}'`, `ln -s '${outside}' '${late}'`]);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 3, output(result));
    assert.match(result.stderr, /路径类型发生变化/);
    assert.ok(fs.lstatSync(late).isSymbolicLink());
    assert.deepEqual(fs.readFileSync(outside), outsideBefore, 'the file outside the install root must not be written');
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false);
  });

test('fault: a file copy that fails half-written is rolled back with the files before it',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-halfcopy-');
    olderVersion(target, EARLY, '# older early file\n');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    const late = path.join(target, EDITED);
    const lateBefore = fs.readFileSync(late);
    const marker = path.join(home, 'cp-failed-once');
    const bin = fakeBin(home, 'cp', [
      `if [ "$#" -eq 3 ] && [ "$3" = '${late}' ] && [ ! -e '${marker}' ]; then`,
      `  : > '${marker}'; head -c 64 "$2" > "$3"; exit 1`,
      'fi', `exec ${realTool('cp')} "$@"`]);
    const result = install({...env, PATH: `${bin}:${env.PATH}`}, ['--yes']);
    assert.equal(result.status, 1, output(result));
    assert.ok(fs.existsSync(marker), 'the half-written copy must have happened');
    assert.deepEqual(fs.readFileSync(late), lateBefore, 'the half-written file is restored');
    assert.equal(fs.readFileSync(path.join(target, EARLY), 'utf8'), '# older early file\n');
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false);
    assert.deepEqual(leftovers(home), []);
  });

test('fault: a failure after the temporary manifest is created removes only that file and keeps the old manifest',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, target, env} = installedClone(t, 'cm-install-fault-tmpmanifest-');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST), 'utf8');
    const unrelated = path.join(target, 'cm-workflow', 'install-manifest.sha256.tmp.notmine');
    fs.writeFileSync(unrelated, 'not created by this install\n');
    const hook = writeHook(home, ['[ "$1" = before-manifest-publish ] && exit 9']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 9, output(result));
    const names = fs.readdirSync(path.join(target, 'cm-workflow'));
    assert.equal(names.some(name => name.startsWith('.install-manifest.')), false, 'the temporary manifest is removed');
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'not created by this install\n');
    assert.equal(fs.readFileSync(path.join(target, MANIFEST), 'utf8'), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false);
  });

test('access: an install directory that cannot be searched stops the install instead of looking like "no manifest"',
  {skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 300000}, t => {
    const {target, env} = installedClone(t, 'cm-install-noaccess-');
    const manifestDir = path.join(target, 'cm-workflow');
    const manifestBefore = fs.readFileSync(path.join(target, MANIFEST));
    fs.chmodSync(manifestDir, 0o600);
    t.after(() => { if (fs.existsSync(manifestDir)) fs.chmodSync(manifestDir, 0o755); });
    const result = install(env, ['--yes']);
    fs.chmodSync(manifestDir, 0o755);
    assert.equal(result.status, 2, output(result));
    assert.match(result.stderr, /安装目录无法访问，无法判断上次的安装清单是否存在/);
    assert.doesNotMatch(result.stdout, /未找到上次的安装清单/);
    assert.deepEqual(fs.readFileSync(path.join(target, MANIFEST)), manifestBefore);
    assert.equal(fs.existsSync(lockOf(target)), false);
  });
