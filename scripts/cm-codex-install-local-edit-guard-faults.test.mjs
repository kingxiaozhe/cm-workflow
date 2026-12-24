// Codex installer: faults, swapped paths and unreadable files during a reinstall over
// an existing plugin must restore it or keep its backup. Runs in a disposable
// HOME/CODEX_HOME with a stub plugin creator and a stub `codex` CLI, so it never
// touches the real ~/plugins, ~/.agents or ~/.codex.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MANIFEST, EDITED, sandbox, install, output, lockOf, writeHook, installedCodexClone, realTool,
  fakeTool, pluginsLeftovers,
} from './cm-codex-install-local-edit-guard-fixture.mjs';

test('codex fault: a rename that completes but is then killed by a group signal still restores the previous plugin',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const mv = realTool('mv');
    // Real side effect first, then the signal reaches both the installer and this command.
    fakeTool(box.bin, 'mv', [`${mv} "$@"; rc=$?`,
      'case "$1" in *"/.cm-workflow.stage."*) kill -TERM "$PPID"; kill -TERM $$ ;; esac', 'exit $rc']);
    const result = install(box.env, ['--yes']);
    assert.equal(result.status, 143, output(result));
    assert.deepEqual(fs.readFileSync(box.pluginJson), box.before.json, 'the previous plugin is back');
    assert.deepEqual(fs.readFileSync(path.join(box.plugin, MANIFEST)), box.before.manifest);
    assert.deepEqual(fs.readFileSync(box.marketplace), box.before.marketplace);
    assert.equal(fs.existsSync(lockOf(box.plugin)), false);
    assert.deepEqual(pluginsLeftovers(box.plugin), []);
  });

test('codex fault: a failing rollback step still restores the marketplace, unlocks and keeps the previous plugin',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const mv = realTool('mv');
    fakeTool(box.bin, 'codex', ['exit 17']);
    fakeTool(box.bin, 'mv', ['case "$2" in *"/.cm-workflow.failed."*) exit 1 ;; esac', `exec ${mv} "$@"`]);
    const result = install(box.env, ['--yes']);
    assert.equal(result.status, 17, output(result));
    assert.match(result.stderr, /rollback is incomplete/);
    assert.deepEqual(fs.readFileSync(box.marketplace), box.before.marketplace, 'later restores still run');
    assert.equal(fs.existsSync(lockOf(box.plugin)), false, 'the lock is released even when the rollback is incomplete');
    const kept = pluginsLeftovers(box.plugin).filter(name => name.startsWith('.cm-workflow.backup.'));
    assert.equal(kept.length, 1, 'the previous plugin must be kept');
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(box.plugin), kept[0], '.codex-plugin/plugin.json')), box.before.json);
    assert.match(result.stderr, new RegExp(kept[0].replace(/\./g, '\\.')));
  });

test('codex fault: an edit landing right before the old plugin is renamed aside is caught there and the plugin is put back',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const edited = path.join(box.plugin, EDITED);
    const handEdit = fs.readFileSync(edited, 'utf8') + '\n<!-- edited during the install -->\n';
    const hook = writeHook(box.home, ['[ "$1" = before-plugin-rename ] || exit 0',
      `printf '\\n<!-- edited during the install -->\\n' >> '${edited}'`]);
    const result = install({...box.env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 3, output(result));
    assert.match(result.stderr, /changed during the install/);
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit);
    assert.deepEqual(fs.readFileSync(path.join(box.plugin, MANIFEST)), box.before.manifest);
    assert.deepEqual(fs.readFileSync(box.marketplace), box.before.marketplace);
    assert.equal(fs.existsSync(lockOf(box.plugin)), false);
    assert.deepEqual(pluginsLeftovers(box.plugin), []);
  });

test('codex path safety: a marketplace parent swapped for a symlink before the marketplace is written is refused',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const elsewhere = path.join(box.home, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'marketplace.json'), '{"name":"someone-else","plugins":[]}\n');
    const parent = path.dirname(box.marketplace);
    const hook = writeHook(box.home, ['[ "$1" = before-marketplace-check ] || exit 0',
      `mv '${parent}' '${parent}.moved'`, `ln -s '${elsewhere}' '${parent}'`]);
    const result = install({...box.env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 2, output(result));
    assert.match(result.stderr, /symlinked or wrong-type install path/);
    assert.equal(fs.readFileSync(path.join(elsewhere, 'marketplace.json'), 'utf8'), '{"name":"someone-else","plugins":[]}\n');
    assert.deepEqual(fs.readFileSync(path.join(`${parent}.moved`, 'marketplace.json')), box.before.marketplace);
    assert.deepEqual(fs.readFileSync(box.pluginJson), box.before.json);
    assert.equal(fs.existsSync(lockOf(box.plugin)), false);
    assert.deepEqual(pluginsLeftovers(box.plugin), []);
  });

test('codex fault: a marketplace that became a directory is not "restored" into it; the backup is kept and reported',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const box = installedCodexClone(t);
    fakeTool(box.bin, 'codex', [`rm -f '${box.marketplace}'`, `mkdir '${box.marketplace}'`, 'exit 17']);
    const result = install(box.env, ['--yes']);
    assert.equal(result.status, 17, output(result));
    assert.match(result.stderr, /rollback is incomplete/);
    assert.ok(fs.statSync(box.marketplace).isDirectory());
    assert.deepEqual(fs.readdirSync(box.marketplace), [], 'nothing may be copied into the directory');
    const kept = pluginsLeftovers(box.plugin).filter(name => name.startsWith('.cm-workflow.marketplace.backup.'));
    assert.equal(kept.length, 1, 'the marketplace backup must be kept');
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(box.plugin), kept[0])), box.before.marketplace);
    assert.deepEqual(fs.readFileSync(box.pluginJson), box.before.json, 'the previous plugin is still restored');
    assert.equal(fs.existsSync(lockOf(box.plugin)), false);
  });

test('codex path safety: a plugins directory replaced by a symlink during the install stops at the next check',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const plugins = path.dirname(box.plugin);
    const elsewhere = path.join(box.home, 'elsewhere-plugins');
    fs.mkdirSync(elsewhere);
    const hook = writeHook(box.home, ['[ "$1" = before-marketplace-check ] || exit 0',
      `mv '${plugins}' '${plugins}.moved'`, `ln -s '${elsewhere}' '${plugins}'`]);
    const result = install({...box.env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 2, output(result));
    assert.match(result.stderr, /no longer the one checked at start/);
    assert.match(result.stderr, /lock location cannot be confirmed/);
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing may be written through the replaced directory');
    const moved = path.join(`${plugins}.moved`, 'cm-workflow');
    assert.deepEqual(fs.readFileSync(path.join(moved, '.codex-plugin/plugin.json')), box.before.json);
    assert.deepEqual(fs.readFileSync(path.join(moved, MANIFEST)), box.before.manifest);
    assert.deepEqual(fs.readFileSync(box.marketplace), box.before.marketplace);
  });

test('codex path safety: ~/.agents replaced by a symlink before the marketplace directory is created is refused there',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {home, plugin, env} = sandbox(t);
    const elsewhere = path.join(home, 'elsewhere-agents');
    const hook = writeHook(home, ['[ "$1" = before-marketplace-check ] || exit 0',
      `mkdir '${elsewhere}'`, `ln -s '${elsewhere}' '${path.join(home, '.agents')}'`]);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 2, output(result));
    assert.match(result.stderr, /symlinked or wrong-type install path/);
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'no directory may be created through the symlink');
    assert.equal(fs.existsSync(plugin), false);
    assert.equal(fs.existsSync(lockOf(plugin)), false);
  });

test('codex fault: an unreadable scan file during the last check stops the install instead of reporting no edits',
  {skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const tmp = path.join(box.home, 'tmp');
    fs.mkdirSync(tmp);
    const edited = path.join(box.plugin, EDITED);
    const handEdit = fs.readFileSync(edited, 'utf8') + '\n<!-- edited during the install -->\n';
    // Right before the last scan: a hand edit lands, and the scan's own list becomes write-only.
    const hook = writeHook(box.home, ['[ "$1" = before-plugin-rename ] || exit 0',
      `printf '\\n<!-- edited during the install -->\\n' >> '${edited}'`,
      `for work in '${tmp}'/cm-install-guard.*; do : > "$work/recorded-paths"; chmod 0200 "$work/recorded-paths"; done`]);
    const result = install({...box.env, TMPDIR: tmp, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 2, output(result));
    assert.match(result.stderr, /changed during the install/);
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit, 'the hand edit must not be replaced');
    assert.deepEqual(fs.readFileSync(path.join(box.plugin, MANIFEST)), box.before.manifest);
    assert.deepEqual(fs.readFileSync(box.marketplace), box.before.marketplace);
    assert.equal(fs.existsSync(lockOf(box.plugin)), false);
    assert.deepEqual(pluginsLeftovers(box.plugin), []);
  });

test('codex access: a hand-edited file under a directory that cannot be searched stops the install',
  {skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 600000}, t => {
    const box = installedCodexClone(t);
    const edited = path.join(box.plugin, EDITED);
    const handEdit = fs.readFileSync(edited, 'utf8') + '\n<!-- hand edit -->\n';
    fs.writeFileSync(edited, handEdit);
    const hidden = path.dirname(edited);
    fs.chmodSync(hidden, 0o644);
    t.after(() => { if (fs.existsSync(hidden)) fs.chmodSync(hidden, 0o755); });
    const result = install(box.env, ['--yes']);
    fs.chmodSync(hidden, 0o755);
    assert.equal(result.status, 2, output(result));
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit, 'the hand edit must not be replaced');
    assert.deepEqual(fs.readFileSync(path.join(box.plugin, MANIFEST)), box.before.manifest);
    assert.deepEqual(fs.readFileSync(box.marketplace), box.before.marketplace);
    assert.equal(fs.existsSync(lockOf(box.plugin)), false);
    assert.deepEqual(pluginsLeftovers(box.plugin), []);
  });
