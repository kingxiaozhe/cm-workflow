// Codex installer: replacing ~/plugins/cm-workflow must stop on files
// hand-edited since the last install, even with --yes. Runs in a disposable
// HOME/CODEX_HOME with a stub plugin creator and a stub `codex` CLI, so it
// never touches the real ~/plugins, ~/.agents or ~/.codex.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {
  source, MANIFEST, EDITED, sandbox, install, output, lockOf, installAtPrompt, writeHook,
} from './cm-codex-install-local-edit-guard-fixture.mjs';

test('codex install manifest: first install records hashes, unchanged reinstall passes, --yes cannot overwrite a hand edit, --overwrite-local-edits can',
  {skip: process.platform === 'win32', timeout: 900000}, async t => {
    const {plugin, marketplace, env} = sandbox(t);
    const manifest = path.join(plugin, MANIFEST);

    const first = install(env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    assert.match(first.stdout, /No previous install manifest found/);
    const lines = fs.readFileSync(manifest, 'utf8').trimEnd().split('\n');
    assert.equal(lines[0], '# cm-workflow install manifest v1');
    const recorded = new Map(lines.slice(1).map(line => [line.slice(66), line.slice(0, 64)]));
    assert.match(recorded.get(EDITED) ?? '', /^[0-9a-f]{64}$/);
    // The cache-version stamp happens before hashing, so the installed manifest is recorded as installed.
    assert.ok(recorded.has('.codex-plugin/plugin.json'));
    assert.equal(recorded.has(MANIFEST), false, 'the manifest must not record itself');

    const unchanged = install(env, ['--yes']);
    assert.equal(unchanged.status, 0, output(unchanged));
    assert.doesNotMatch(output(unchanged), /changed since the last install/);

    const edited = path.join(plugin, EDITED);
    const handEdit = fs.readFileSync(edited, 'utf8') + '\n<!-- approved local edit -->\n';

    // Regression: edited by another session while this one waits at the replace prompt.
    const marketplaceBefore = fs.readFileSync(marketplace, 'utf8');
    const raced = await installAtPrompt(env, () => fs.writeFileSync(edited, handEdit));
    assert.equal(raced.answered, true, output(raced));
    assert.equal(raced.status, 3, output(raced));
    assert.match(raced.stderr, /skills\/cm-check\/SKILL\.md/);
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit, 'an edit made while waiting at the prompt must survive "y"');
    assert.equal(fs.readFileSync(marketplace, 'utf8'), marketplaceBefore);
    // A file the installer never recorded is not judged.
    fs.writeFileSync(path.join(plugin, 'scripts/my-own-tool.sh'), 'echo mine\n');

    const refused = install(env, ['--yes']);
    assert.equal(refused.status, 3, output(refused));
    assert.match(refused.stderr, /changed since the last install/);
    assert.match(refused.stderr, /skills\/cm-check\/SKILL\.md/);
    assert.doesNotMatch(refused.stderr, /my-own-tool/);
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit, 'the hand edit must survive a refused --yes reinstall');

    const overwritten = install(env, ['--overwrite-local-edits', '--yes']);
    assert.equal(overwritten.status, 0, output(overwritten));
    assert.match(overwritten.stdout, /these edits will be replaced/);
    assert.equal(fs.readFileSync(edited, 'utf8'), fs.readFileSync(path.join(source, EDITED), 'utf8'));
    assert.equal(fs.existsSync(lockOf(plugin)), false,
      'every finished install releases its lock');
  });

test('codex install manifest: a manifest path that is a directory is a corrupt manifest, not a missing one',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {plugin, env} = sandbox(t);
    fs.mkdirSync(path.join(plugin, MANIFEST), {recursive: true});
    fs.mkdirSync(path.join(plugin, 'skills/cm-check'), {recursive: true});
    fs.writeFileSync(path.join(plugin, EDITED), 'hand edit\n');
    const refused = install(env, ['--yes']);
    assert.equal(refused.status, 3, output(refused));
    assert.match(refused.stderr, /Unrecognized install manifest/);
    assert.doesNotMatch(refused.stdout, /No previous install manifest found/);
    assert.equal(fs.readFileSync(path.join(plugin, EDITED), 'utf8'), 'hand edit\n');
  });

test('codex install lock: a held lock refuses the install without writing; a stale one is reported, never taken over',
  {skip: process.platform === 'win32', timeout: 120000}, async t => {
    const {plugin, marketplace, env} = sandbox(t);
    const lock = lockOf(plugin);
    fs.mkdirSync(lock, {recursive: true});
    const holder = spawn('/bin/sleep', ['60']);
    t.after(() => holder.kill('SIGKILL'));
    const owner = pid => `pid=${pid}\nstarted=2026-10-20T00:00:00Z\ntarget=${plugin}\n`;
    fs.writeFileSync(path.join(lock, 'owner'), owner(holder.pid));

    const busy = install(env, ['--yes']);
    assert.equal(busy.status, 4, output(busy));
    assert.match(busy.stderr, /Another CM install is writing the same target/);
    assert.match(busy.stderr, new RegExp(`Holder pid: ${holder.pid}`));
    assert.match(busy.stderr, /still running/);
    assert.equal(fs.existsSync(plugin), false);
    assert.equal(fs.existsSync(marketplace), false);
    assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), owner(holder.pid));

    const exited = new Promise(resolve => holder.on('close', resolve));
    holder.kill('SIGKILL');
    await exited;
    const stale = install(env, ['--yes']);
    assert.equal(stale.status, 4, output(stale));
    assert.match(stale.stderr, /no longer running/);
    assert.ok(stale.stderr.includes(`rm -rf ${lock}`), stale.stderr);
    assert.equal(fs.existsSync(plugin), false);
    assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), owner(holder.pid));
  });

test('codex fault: a signal between taking the install lock and registering it still releases the lock',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {plugin, marketplace, env} = sandbox(t);
    const hook = writeHook(path.dirname(path.dirname(plugin)), ['[ "$1" = lock-acquired ] || exit 0', 'kill -TERM "$PPID"']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 143, output(result));
    assert.equal(fs.existsSync(lockOf(plugin)), false);
    assert.equal(fs.existsSync(plugin), false);
    assert.equal(fs.existsSync(marketplace), false);
  });

test('codex fault: a signal right after the new plugin is renamed into place restores the previous plugin',
  {skip: process.platform === 'win32', timeout: 600000}, t => {
    const {plugin, marketplace, env} = sandbox(t);
    const first = install(env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    const pluginJson = path.join(plugin, '.codex-plugin/plugin.json');
    const before = {json: fs.readFileSync(pluginJson), manifest: fs.readFileSync(path.join(plugin, MANIFEST)),
      marketplace: fs.readFileSync(marketplace)};
    const hook = writeHook(path.dirname(path.dirname(plugin)), ['[ "$1" = after-stage-moved ] || exit 0', 'kill -TERM "$PPID"']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 143, output(result));
    assert.deepEqual(fs.readFileSync(pluginJson), before.json, 'the previous plugin (its cache-version stamp) is back');
    assert.deepEqual(fs.readFileSync(path.join(plugin, MANIFEST)), before.manifest);
    assert.deepEqual(fs.readFileSync(marketplace), before.marketplace);
    assert.equal(fs.existsSync(lockOf(plugin)), false);
    assert.deepEqual(fs.readdirSync(path.dirname(plugin)).filter(name => name !== 'cm-workflow'), []);
  });

test('codex access: a plugins directory that becomes unsearchable after the rename reports an incomplete rollback and keeps the lock and backup',
  {skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 600000}, t => {
    const {plugin, marketplace, env} = sandbox(t);
    const first = install(env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    const pluginJson = path.join(plugin, '.codex-plugin/plugin.json');
    const before = {json: fs.readFileSync(pluginJson), marketplace: fs.readFileSync(marketplace)};
    const plugins = path.dirname(plugin);
    t.after(() => { try { fs.chmodSync(plugins, 0o755); } catch {} });
    const hook = writeHook(path.dirname(plugins), ['[ "$1" = after-stage-moved ] || exit 0',
      `chmod 000 '${plugins}'`, 'kill -TERM "$PPID"']);
    const result = install({...env, CM_INSTALL_TEST_HOOK: hook}, ['--yes']);
    assert.equal(result.status, 143, output(result));
    assert.match(result.stderr, /rollback is incomplete/, 'the skipped restore must be reported');
    assert.match(result.stderr, /plugins directory cannot be accessed/);
    assert.doesNotMatch(result.stderr, /was replaced during the install/, 'unsearchable is not "replaced"');
    fs.chmodSync(plugins, 0o755);
    const lock = lockOf(plugin);
    assert.equal(fs.existsSync(lock), true, 'the lock is left for a person, not removed blind');
    assert.match(result.stderr, new RegExp(path.basename(lock).replace(/\./g, '\\.')));
    const kept = fs.readdirSync(plugins).filter(name => name.startsWith('.cm-workflow.backup.'));
    assert.equal(kept.length, 1, 'the previous plugin must be kept');
    assert.deepEqual(fs.readFileSync(path.join(plugins, kept[0], '.codex-plugin/plugin.json')), before.json);
    assert.match(result.stderr, new RegExp(kept[0].replace(/\./g, '\\.')), 'its location is printed');
  });

test('codex path safety: a symlinked marketplace or plugins root is refused before anything is written',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {plugin, marketplace, env} = sandbox(t);
    const home = path.dirname(path.dirname(plugin));
    const outside = path.join(home, 'outside-marketplace.json');
    fs.writeFileSync(outside, '{"name":"someone-else","plugins":[]}\n');
    fs.mkdirSync(path.dirname(marketplace), {recursive: true});
    fs.symlinkSync(outside, marketplace);
    const linkedMarketplace = install(env, ['--yes']);
    assert.equal(linkedMarketplace.status, 2, output(linkedMarketplace));
    assert.match(linkedMarketplace.stderr, /Refusing a symlinked or wrong-type install path/);
    assert.equal(fs.readFileSync(outside, 'utf8'), '{"name":"someone-else","plugins":[]}\n');
    assert.equal(fs.existsSync(plugin), false);
    fs.unlinkSync(marketplace);

    const realPlugins = path.join(home, 'real-plugins');
    fs.mkdirSync(realPlugins);
    fs.symlinkSync(realPlugins, path.dirname(plugin));
    const linkedRoot = install(env, ['--yes']);
    assert.equal(linkedRoot.status, 2, output(linkedRoot));
    assert.match(linkedRoot.stderr, /Refusing a symlinked install path/);
    assert.deepEqual(fs.readdirSync(realPlugins), []);
    assert.equal(fs.existsSync(marketplace), false);
  });
