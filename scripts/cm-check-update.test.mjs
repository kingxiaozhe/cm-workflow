import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {compareVersions, editsDigest, findLocalEdits, updateInstallation} from './cm-check-update.mjs';
import {createHash} from 'node:crypto';

function fixture(t, runtime = 'codex') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-update-test-')));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const root = path.join(home, runtime === 'codex' ? 'plugins/cm-workflow' : '.claude');
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, value); };
  const versionFile = runtime === 'codex' ? 'VERSION' : 'templates/cm-VERSION';
  write(path.join(root, versionFile), '0.10.6\n');
  write(path.join(root, 'skills/cm-check/SKILL.md'), '# cm-check');
  write(path.join(root, 'scripts/cm-check-host.mjs'), '// host');
  if (runtime === 'codex') write(path.join(home, '.agents/plugins/marketplace.json'), '{"name":"personal"}');
  const calls = [];
  const state = {home, root, write, calls, latest: '0.11.0', installerStatus: 0, writeVersion: true};
  state.options = {env: {HOME: home, npm_config_registry: 'https://invalid.example'}, platform: 'darwin',
    query: async () => state.latest,
    run: (command, args, options) => {
      calls.push({command, args, options});
      if (command === 'npm') {
        const source = path.join(options.cwd, 'node_modules/@aibyzero/cm-workflow');
        write(path.join(source, 'package.json'), JSON.stringify({name: '@aibyzero/cm-workflow', version: state.latest}));
        write(path.join(source, 'VERSION'), state.latest);
        write(path.join(source, runtime === 'codex' ? 'install-codex.sh' : 'install.sh'), '# installer');
        return {status: 0};
      }
      if (state.writeVersion) write(path.join(root, versionFile), state.latest);
      return {status: state.installerStatus};
    }};
  state.input = {skillDir: path.join(root, 'skills/cm-check'), runtime};
  return state;
}

test('stable version ordering is numeric and rejects tags, prereleases and shell input', () => {
  assert.equal(compareVersions('0.11.0', '0.9.99'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('0.11.0', '1.0.0'), -1);
  for (const version of ['latest', '01.2.3', '1.0.0-beta', '1.0.0;touch nope', '1.0.0\n']) {
    assert.throws(() => compareVersions(version, '1.0.0'));
  }
});

for (const runtime of ['codex', 'claude']) test(`${runtime}: default upgrade uses pinned npm and existing installer, then verifies disk`, async t => {
  const f = fixture(t, runtime);
  const report = await updateInstallation(f.input, f.options);
  assert.equal(report.status, 'updated');
  assert.equal(report.installed, '0.11.0');
  assert.equal(report.workflowRoot, f.root);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[0].args.includes('@aibyzero/cm-workflow@0.11.0'));
  assert.ok(f.calls[0].args.includes('--ignore-scripts'));
  assert.ok(f.calls[0].args.includes('--@aibyzero:registry=https://registry.npmjs.org/'));
  assert.equal(f.calls[0].options.env.npm_config_registry, undefined);
  assert.equal(f.calls[1].args[1], '--yes');
  assert.equal(f.calls[1].options.stdio[0], 'ignore');
  assert.equal(fs.existsSync(f.calls[0].options.cwd), false);
  assert.equal(fs.existsSync(`${f.root}.cm-check-update.lock`), false);
});

for (const latest of ['0.10.6', '0.9.0']) test(`no download when latest ${latest} is equal or older`, async t => {
  const f = fixture(t); f.latest = latest;
  assert.equal((await updateInstallation(f.input, f.options)).status, latest === '0.10.6' ? 'current' : 'ahead');
  assert.equal(f.calls.length, 0);
});

test('offline or invalid registry metadata permits local checks but never claims current', async t => {
  const f = fixture(t);
  for (const query of [async () => {throw new Error('network');}, async () => '1.0.0-beta']) {
    const report = await updateInstallation(f.input, {...f.options, query});
    assert.equal(report.status, 'offline');
    assert.equal(report.workflowRoot, f.root);
  }
  assert.equal(f.calls.length, 0);
});

test('source checkout and unknown package managers are never overwritten', async t => {
  const f = fixture(t);
  f.write(path.join(f.root, '.git'), 'gitdir: elsewhere');
  assert.equal((await updateInstallation(f.input, f.options)).status, 'unmanaged');
  fs.unlinkSync(path.join(f.root, '.git'));
  const moved = path.join(f.home, 'source'); fs.renameSync(f.root, moved);
  assert.equal((await updateInstallation({...f.input, skillDir: path.join(moved, 'skills/cm-check')}, f.options)).status, 'unmanaged');
  assert.equal(f.calls.length, 0);
});

test('an unrelated root VERSION never overrides the Claude installation marker', async t => {
  const f = fixture(t, 'claude');
  // ~/.claude is Claude Code's own home; a foreign VERSION file there is not the CM version.
  f.write(path.join(f.root, 'VERSION'), '2.1.274\n');
  const report = await updateInstallation(f.input, f.options);
  assert.equal(report.current, '0.10.6');
  assert.equal(report.status, 'updated');
  assert.equal(report.installed, '0.11.0');
});

test('a Claude source checkout without templates/cm-VERSION still reads the root VERSION', async t => {
  const f = fixture(t, 'claude');
  fs.rmSync(path.join(f.root, 'templates'), {recursive: true});
  f.write(path.join(f.root, 'VERSION'), '0.10.6\n');
  const moved = path.join(f.home, 'source'); fs.renameSync(f.root, moved);
  const report = await updateInstallation({...f.input, skillDir: path.join(moved, 'skills/cm-check')}, f.options);
  assert.equal(report.current, '0.10.6');
  assert.equal(report.status, 'unmanaged');
  assert.equal(f.calls.length, 0);
});

test('old active cache checks newer managed installation without reinstalling or downgrading', async t => {
  const f = fixture(t);
  const cache = path.join(f.home, '.codex/plugins/cache/personal/cm-workflow/old');
  f.write(path.join(cache, 'VERSION'), '0.10.6');
  f.write(path.join(cache, 'skills/cm-check/SKILL.md'), '# old');
  f.write(path.join(f.root, 'VERSION'), '0.11.0');
  const input = {...f.input, skillDir: path.join(cache, 'skills/cm-check')};
  const report = await updateInstallation(input, f.options);
  assert.equal(report.status, 'current'); assert.equal(report.workflowRoot, f.root);
  assert.equal(report.installed, '0.11.0'); assert.equal(f.calls.length, 0);
  f.write(path.join(cache, 'VERSION'), '0.12.0');
  assert.equal((await updateInstallation(input, f.options)).status, 'blocked');
});

test('another upgrade completed before locking cannot be downgraded by stale registry data', async t => {
  const f = fixture(t), mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    if (dir === `${f.root}.cm-check-update.lock`) fs.writeFileSync(path.join(f.root, 'VERSION'), '0.12.0');
    return mkdir(dir, options);
  });
  const report = await updateInstallation(f.input, f.options);
  assert.equal(report.status, 'ahead'); assert.equal(report.installed, '0.12.0');
  assert.equal(f.calls.length, 0);
});

test('an external installer changing the version during download blocks the stale installer', async t => {
  const f = fixture(t), run = f.options.run;
  f.options.run = (...args) => {
    const result = run(...args);
    f.write(path.join(f.root, 'VERSION'), '0.12.0');
    return result;
  };
  assert.equal((await updateInstallation(f.input, f.options)).status, 'blocked');
  assert.equal(f.calls.length, 1);
  assert.equal(fs.readFileSync(path.join(f.root, 'VERSION'), 'utf8'), '0.12.0');
});

for (const [runtime, key] of [['codex', 'HOME'], ['codex', 'CODEX_HOME'], ['claude', 'CLAUDE_HOME']]) {
  test(`relative ${key} cannot redirect installation when cwd changes`, async t => {
    const f = fixture(t, runtime); f.options.env[key] = '.';
    const report = await updateInstallation(f.input, f.options);
    assert.equal(report.status, 'blocked'); assert.match(report.reason, /absolute path/);
    assert.equal(f.calls.length, 0);
  });
}

test('redirected marketplace ancestor is rejected even before its JSON file exists', async t => {
  const f = fixture(t), outside = path.join(f.home, 'redirected');
  fs.rmSync(path.join(f.home, '.agents'), {recursive: true}); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.home, '.agents'), 'dir');
  const report = await updateInstallation(f.input, f.options);
  assert.equal(report.status, 'blocked'); assert.equal(f.calls.length, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('marketplace symlink introduced during download cannot redirect the installer', async t => {
  const f = fixture(t), run = f.options.run;
  f.options.run = (...args) => {
    const result = run(...args), file = path.join(f.home, '.agents/plugins/marketplace.json');
    fs.unlinkSync(file); fs.symlinkSync(path.join(f.home, 'not-created.json'), file);
    return result;
  };
  assert.equal((await updateInstallation(f.input, f.options)).status, 'blocked');
  assert.equal(f.calls.length, 1);
  assert.equal(fs.existsSync(path.join(f.home, 'not-created.json')), false);
});

for (const mode of ['failure', 'false-success', 'download-failure', 'wrong-package', 'lock', 'unsupported', 'symlink']) {
  test(`upgrade ${mode} is blocked without claiming success`, async t => {
    const f = fixture(t);
    if (mode === 'failure') { f.installerStatus = 1; f.writeVersion = false; }
    if (mode === 'false-success') f.writeVersion = false;
    if (mode === 'download-failure') f.options.run = () => ({status: 1});
    if (mode === 'wrong-package') {
      const run = f.options.run;
      f.options.run = (...args) => {
        const result = run(...args);
        f.write(path.join(args[2].cwd, 'node_modules/@aibyzero/cm-workflow/package.json'), '{"name":"other","version":"0.11.0"}');
        return result;
      };
    }
    if (mode === 'lock') fs.mkdirSync(`${f.root}.cm-check-update.lock`);
    if (mode === 'unsupported') f.options.platform = 'win32';
    if (mode === 'symlink') {
      const destination = path.join(f.home, 'redirected'); fs.renameSync(f.root, destination);
      fs.symlinkSync(destination, f.root, 'dir');
      // A canonical root outside the managed path is explicitly unmanaged.
      assert.equal((await updateInstallation(f.input, f.options)).status, 'unmanaged');
      assert.equal(f.calls.length, 0); return;
    }
    const report = await updateInstallation(f.input, f.options);
    assert.equal(report.status, 'blocked');
    assert.equal(fs.readFileSync(path.join(f.root, 'VERSION'), 'utf8').trim(), '0.10.6');
    if (mode === 'lock') assert.equal(fs.existsSync(`${f.root}.cm-check-update.lock`), true);
    else assert.equal(fs.existsSync(`${f.root}.cm-check-update.lock`), false);
  });
}

// 回归点：安装器以 3 停止（本机改动、清单无效或路径变化）时，原来只报通用失败，用户不知道出口（2026-12 用户反馈）。
// 默认仍不覆盖：只传 --yes，并列出本机改动及其摘要，用户明确同意后才带摘要重跑。
const editsStub = (...results) => { const calls = []; const fn = input => { calls.push(input); return results[Math.min(calls.length, results.length) - 1]; }; fn.calls = calls; return fn; };
const listed = {state: 'edits', files: ['skills/a/SKILL.md']};

for (const runtime of ['codex', 'claude']) test(`${runtime}: installer status 3 never overwrites by default and lists the edits to approve`, async t => {
  const f = fixture(t, runtime);
  f.installerStatus = 3; f.writeVersion = false; f.options.findEdits = editsStub(listed);
  const report = await updateInstallation(f.input, f.options);
  assert.equal(report.status, 'blocked');
  assert.equal(report.installerStatus, 3);
  assert.deepEqual(report.localEdits, listed.files);
  assert.equal(report.localEditsDigest, editsDigest(listed.files));
  assert.deepEqual(f.calls[1].args.slice(1), ['--yes']);
  assert.equal(f.options.findEdits.calls.length, 1, 'the edit list is read only after the installer stopped');
  assert.match(f.options.findEdits.calls[0].helper, /scripts\/cm-install-manifest\.sh$/);
  assert.equal(f.options.findEdits.calls[0].manifest, path.join(f.root, runtime === 'codex' ? '.cm-install-manifest.sha256' : 'cm-workflow/install-manifest.sha256'));
  assert.match(report.reason, /explicitly agrees to discard exactly these files/);
  assert.match(report.reason, /--overwrite-local-edits <localEditsDigest>/);
  assert.match(report.reason, /reports whether that completed/);
  assert.doesNotMatch(report.reason, /without discarding/);
  const g = fixture(t, runtime); g.installerStatus = 3; g.writeVersion = false; g.options.findEdits = editsStub({state: 'invalid', files: []});
  const invalid = await updateInstallation(g.input, g.options);
  assert.equal(invalid.localEditsDigest, undefined);
  assert.match(invalid.reason, /does not apply/);
  const h = fixture(t, runtime); h.installerStatus = 1; h.writeVersion = false;
  const other = await updateInstallation(h.input, h.options);
  assert.doesNotMatch(other.reason, /overwrite-local-edits/);
  assert.equal(other.installerStatus, undefined);
});

// 回归点：同意必须绑定到用户看过的那份清单；期间多出的改动或损坏的清单都不能被一并覆盖（2026-12 审查）。
for (const runtime of ['codex', 'claude']) test(`${runtime}: an approved digest passes the flag only for the same edit list`, async t => {
  const digest = editsDigest(listed.files);
  const f = fixture(t, runtime); f.options.findEdits = editsStub(listed);
  assert.equal((await updateInstallation({...f.input, overwriteLocalEdits: digest}, f.options)).status, 'updated');
  assert.deepEqual(f.calls[1].args.slice(1), ['--yes', '--overwrite-local-edits']);

  const grown = {state: 'edits', files: ['skills/a/SKILL.md', 'skills/b/SKILL.md']};
  const g = fixture(t, runtime); g.options.findEdits = editsStub(grown);
  const changed = await updateInstallation({...g.input, overwriteLocalEdits: digest}, g.options);
  assert.equal(changed.status, 'blocked');
  assert.equal(g.calls.length, 1, 'installer must not run when the list changed');
  assert.deepEqual(changed.localEdits, grown.files);
  assert.equal(changed.localEditsDigest, editsDigest(grown.files));

  for (const state of ['invalid', 'error']) {
    const h = fixture(t, runtime); h.options.findEdits = editsStub({state, files: []});
    const refused = await updateInstallation({...h.input, overwriteLocalEdits: digest}, h.options);
    assert.equal(refused.status, 'blocked'); assert.equal(refused.localEditsState, state);
    assert.equal(h.calls.length, 1, `${state}: installer must not run`);
  }
  for (const state of ['none', 'no-manifest']) {
    const h = fixture(t, runtime); h.options.findEdits = editsStub({state, files: []});
    const refused = await updateInstallation({...h.input, overwriteLocalEdits: digest}, h.options);
    assert.equal(refused.status, 'blocked'); assert.equal(refused.localEditsState, state);
    assert.equal(h.calls.length, 1, `${state}: installer must not run without its own edit check`);
    if (state === 'no-manifest') {
      assert.match(refused.reason, /back up any CM files you changed/);
      assert.doesNotMatch(refused.reason, /Rerun the update without/);
    }
  }
  const thrown = fixture(t, runtime); thrown.installerStatus = 3; thrown.writeVersion = false;
  thrown.options.findEdits = () => { throw new Error('mkdtemp failed'); };
  const kept = await updateInstallation(thrown.input, thrown.options);
  assert.equal(kept.installerStatus, 3); assert.equal(kept.localEditsState, 'error');

  const stop = fixture(t, runtime); stop.installerStatus = 3; stop.writeVersion = false; stop.options.findEdits = editsStub(listed);
  const stopped = await updateInstallation({...stop.input, overwriteLocalEdits: digest}, stop.options);
  assert.equal(stopped.status, 'blocked'); assert.equal(stopped.installerStatus, 3);
  assert.match(stopped.reason, /even with --overwrite-local-edits/);

  for (const value of [true, 'yes', digest.toUpperCase(), digest.slice(1)]) {
    const bad = fixture(t, runtime);
    const report = await updateInstallation({...bad.input, overwriteLocalEdits: value}, bad.options);
    assert.equal(report.status, 'blocked', String(value)); assert.equal(bad.calls.length, 0);
  }
});

test('the edit list comes from the installer manifest helper', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-edits-test-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const helper = fileURLToPath(new URL('./cm-install-manifest.sh', import.meta.url));
  const manifest = path.join(root, 'manifest');
  const files = {'a.md': 'a\n', 'dir/b.md': 'b\n'};
  for (const [file, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true}); fs.writeFileSync(path.join(root, file), body); }
  assert.deepEqual(findLocalEdits({helper, target: root, manifest}), {state: 'no-manifest', files: []});
  const hash = body => createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(manifest, ['# cm-workflow install manifest v1', ...Object.entries(files).map(([f, b]) => `${hash(b)}  ${f}`)].join('\n') + '\n');
  assert.deepEqual(findLocalEdits({helper, target: root, manifest}), {state: 'none', files: []});
  fs.writeFileSync(path.join(root, 'dir/b.md'), 'edited\n');
  assert.deepEqual(findLocalEdits({helper, target: root, manifest}), {state: 'edits', files: ['dir/b.md']});
  fs.writeFileSync(manifest, '# not a manifest\n');
  assert.deepEqual(findLocalEdits({helper, target: root, manifest}), {state: 'invalid', files: []});
});

test('the CLI accepts only --overwrite-local-edits DIGEST as an optional tail and passes it on', () => {
  const script = fileURLToPath(new URL('./cm-check-update.mjs', import.meta.url));
  const skillDir = path.resolve(path.dirname(script), '../skills/cm-check');
  const base = [script, '--skill-dir', skillDir, '--runtime', 'claude'];
  for (const extra of [['--force'], ['--overwrite-local-edits'], ['--yes', 'x'], ['--overwrite-local-edits', 'a', 'b']]) {
    const run = spawnSync(process.execPath, [...base, ...extra], {encoding: 'utf8'});
    assert.equal(run.status, 2, extra.join(' '));
    assert.match(run.stderr, /\[--overwrite-local-edits DIGEST\]/);
  }
  const passed = spawnSync(process.execPath, [...base, '--overwrite-local-edits', 'not-a-digest'], {encoding: 'utf8'});
  assert.equal(passed.status, 1);
  assert.match(JSON.parse(passed.stdout).reason, /needs the localEditsDigest/);
});
