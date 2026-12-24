// Claude-compatible installer: a reinstall must stop on files hand-edited since
// the last install, even with --yes (real incident: another session's
// `./install.sh --yes` silently overwrote an approved edit to
// ~/.claude/scripts/cm-ai-host.mjs). Every run uses a disposable HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  source, MANIFEST, EDITED, sandbox, install, output, installAtPrompt, runHelper, HEADER,
  lockOf,
} from './cm-install-local-edit-guard-fixture.mjs';

test('install manifest: first install records hashes, unchanged reinstall passes, --yes cannot overwrite a hand edit, --overwrite-local-edits can',
  {skip: process.platform === 'win32', timeout: 600000}, async t => {
    const {target, env} = sandbox(t, 'cm-install-guard-');
    const manifest = path.join(target, MANIFEST);

    const first = install(env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    assert.match(first.stdout, /未找到上次的安装清单/);
    const lines = fs.readFileSync(manifest, 'utf8').trimEnd().split('\n');
    assert.equal(lines[0], '# cm-workflow install manifest v1');
    const recorded = new Map(lines.slice(1).map(line => [line.slice(66), line.slice(0, 64)]));
    assert.match(recorded.get(EDITED) ?? '', /^[0-9a-f]{64}$/);
    assert.ok(recorded.has('templates/cm-VERSION'));
    assert.equal(recorded.has(MANIFEST), false, 'the manifest must not record itself');

    const unchanged = install(env, ['--yes']);
    assert.equal(unchanged.status, 0, output(unchanged));
    assert.doesNotMatch(output(unchanged), /被改动过/);

    const edited = path.join(target, EDITED);
    const handEdit = fs.readFileSync(edited, 'utf8') + '\n// approved local edit\n';
    const manifestBefore = fs.readFileSync(manifest, 'utf8');

    // Regression: edited by another session while this one waits at the overwrite prompt.
    const raced = await installAtPrompt(env, [], /以下 CM 文件已存在/, () => fs.writeFileSync(edited, handEdit));
    assert.equal(raced.answered, true, output(raced));
    assert.equal(raced.status, 3, output(raced));
    assert.match(raced.stderr, /scripts\/cm-ai-host\.mjs/);
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit, 'an edit made while waiting at the prompt must survive "y"');
    assert.equal(fs.readFileSync(manifest, 'utf8'), manifestBefore);

    const refused = install(env, ['--yes']);
    assert.equal(refused.status, 3, output(refused));
    assert.match(refused.stderr, /被改动过/);
    assert.match(refused.stderr, /scripts\/cm-ai-host\.mjs/);
    assert.match(refused.stderr, /--overwrite-local-edits/);
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit, 'the hand edit must survive a refused --yes reinstall');
    assert.equal(fs.readFileSync(manifest, 'utf8'), manifestBefore);

    // Answering "y" to every prompt (as the auto-updater does) is no bypass either.
    const answered = install(env, [], {input: 'y\ny\ny\ny\n'});
    assert.equal(answered.status, 3, output(answered));
    assert.equal(fs.readFileSync(edited, 'utf8'), handEdit);

    const overwritten = install(env, ['--yes', '--overwrite-local-edits']);
    assert.equal(overwritten.status, 0, output(overwritten));
    assert.match(overwritten.stdout, /将覆盖以上改动/);
    assert.equal(fs.readFileSync(edited, 'utf8'), fs.readFileSync(path.join(source, EDITED), 'utf8'));

    const afterOverwrite = install(env, ['--yes']);
    assert.equal(afterOverwrite.status, 0, output(afterOverwrite));
    assert.equal(fs.existsSync(lockOf(target)), false, 'every finished install releases its lock');
  });

test('install manifest: files outside the manifest are not judged and a malformed manifest stops the install',
  {skip: process.platform === 'win32', timeout: 300000}, t => {
    const {target, env} = sandbox(t, 'cm-install-guard-extra-');
    const manifest = path.join(target, MANIFEST);
    // An older installation without a manifest: a pre-existing CM file is not a hand edit.
    fs.mkdirSync(path.join(target, 'scripts'), {recursive: true});
    fs.writeFileSync(path.join(target, EDITED), '// installed by an older version\n');
    const legacy = install(env, ['--yes']);
    assert.equal(legacy.status, 0, output(legacy));
    assert.match(legacy.stdout, /未找到上次的安装清单/);

    const userFile = path.join(target, 'scripts', 'my-own-tool.sh');
    fs.writeFileSync(userFile, 'echo mine\n');
    const lines = fs.readFileSync(manifest, 'utf8').split('\n');
    const index = lines.findIndex(line => line.endsWith(`  ${EDITED}`));
    lines[index] = `not-a-hash  ${EDITED}`;
    fs.writeFileSync(manifest, lines.join('\n'));
    const malformed = install(env, ['--yes']);
    assert.equal(malformed.status, 3, output(malformed));
    assert.match(malformed.stderr, /安装清单格式无法识别/);
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'echo mine\n');
  });

test('install manifest: a missing sha256 tool stops before any write instead of skipping the check',
  {skip: process.platform === 'win32', timeout: 120000}, t => {
    const {home, target, env} = sandbox(t, 'cm-install-guard-nohash-');
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    // lstat, not existsSync: a name already linked to a dangling tool (as on some
    // CI images, where /bin and /usr/bin list the same broken link) still counts.
    const linked = name => { try { fs.lstatSync(path.join(bin, name)); return true; } catch { return false; } };
    for (const dir of ['/usr/bin', '/bin', path.dirname(process.execPath)]) {
      for (const name of fs.readdirSync(dir)) {
        if (name === 'shasum' || name === 'sha256sum' || linked(name)) continue;
        fs.symlinkSync(path.join(dir, name), path.join(bin, name));
      }
    }
    const result = install({...env, PATH: bin}, ['--yes']);
    assert.equal(result.status, 2, output(result));
    assert.match(result.stderr, /未找到 shasum 或 sha256sum/);
    assert.equal(fs.existsSync(target), false, 'nothing may be written without the check');
  });

test('manifest helper: a large manifest full of malformed records is rejected, not skipped by SIGPIPE',
  {skip: process.platform === 'win32'}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-helper-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(dir, 'root'));
    const bad = Array.from({length: 20000}, (_, i) => `bad  missing/file-${i}.md`);
    fs.writeFileSync(path.join(dir, 'manifest'), [HEADER, ...bad, ''].join('\n'));
    const result = runHelper('if cm_manifest_find_edits root manifest edits .; then echo status=0; else echo status=$?; fi', dir);
    assert.equal(result.stdout.trim(), 'status=3', result.stdout + result.stderr);
  });

test('manifest helper: a `..` record at the front of a large manifest is rejected',
  {skip: process.platform === 'win32'}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-helper-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(dir, 'root/a'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'root/a/f'), 'same\n');
    const hash = '0'.repeat(64);
    const records = [`${hash}  ../outside`, ...Array.from({length: 20000}, () => `${hash}  a/f`)];
    fs.writeFileSync(path.join(dir, 'manifest'), [HEADER, ...records, ''].join('\n'));
    const result = runHelper('if cm_manifest_find_edits root manifest edits .; then echo status=0; else echo status=$?; fi', dir);
    assert.equal(result.stdout.trim(), 'status=3', result.stdout + result.stderr);
  });

test('manifest helper: a symlinked parent directory counts as an edit and is never hashed through',
  {skip: process.platform === 'win32'}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-helper-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(dir, 'root'));
    fs.mkdirSync(path.join(dir, 'outside'));
    fs.writeFileSync(path.join(dir, 'outside/SKILL.md'), 'outside\n');
    fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'root/skill'));
    // The recorded hash equals the outside file, so following the link would report no edit.
    fs.mkdirSync(path.join(dir, 'recorded/skill'), {recursive: true});
    fs.copyFileSync(path.join(dir, 'outside/SKILL.md'), path.join(dir, 'recorded/skill/SKILL.md'));
    fs.writeFileSync(path.join(dir, 'list'), 'skill/SKILL.md\n');
    const written = runHelper('cm_manifest_write recorded list manifest', dir);
    assert.equal(written.status, 0, written.stdout + written.stderr);
    const result = runHelper('cm_manifest_find_edits root manifest edits . && cat edits', dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, 'skill/SKILL.md\n');
  });

test('manifest helper: a name containing a backslash is refused instead of writing a manifest that cannot round-trip',
  {skip: process.platform === 'win32'}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-helper-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(dir, 'root'));
    fs.writeFileSync(path.join(dir, 'root', 'a\\b.md'), 'x\n');
    fs.writeFileSync(path.join(dir, 'list'), 'a\\b.md\n');
    const result = runHelper('if cm_manifest_write root list manifest; then echo status=0; else echo status=$?; fi', dir);
    assert.equal(result.stdout.trim(), 'status=1', result.stdout + result.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'manifest')), false);
  });

test('manifest helper: a missing or unreadable scan list is a check failure, never an empty list',
  {skip: process.platform === 'win32' || process.getuid?.() === 0}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-helper-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(dir, 'root/a'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'root/a/f'), 'edited\n');
    fs.writeFileSync(path.join(dir, 'empty'), '');
    const status = script => runHelper(`if ${script}; then echo status=0; else echo status=$?; fi`, dir).stdout.trim();
    assert.equal(status('cm_manifest_hash_list root empty out'), 'status=0', 'a readable empty list is fine');
    assert.equal(status('cm_manifest_hash_list root missing out'), 'status=1');
    fs.writeFileSync(path.join(dir, 'unreadable'), 'a/f\n', {mode: 0o200});
    assert.equal(status('cm_manifest_hash_list root unreadable out'), 'status=1');
    // A write-only scan file can be written but not read back: that must not mean "no edits".
    fs.mkdirSync(path.join(dir, 'work'));
    fs.writeFileSync(path.join(dir, 'work/recorded-paths'), '', {mode: 0o200});
    fs.writeFileSync(path.join(dir, 'manifest'), `${HEADER}\n${'0'.repeat(64)}  a/f\n`);
    assert.equal(status('cm_manifest_find_edits root manifest edits work'), 'status=1');
  });

test('manifest helper: a recorded file under a directory that cannot be searched is a check failure, not "deleted"',
  {skip: process.platform === 'win32' || process.getuid?.() === 0}, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-helper-'));
    t.after(() => { fs.chmodSync(path.join(dir, 'root/a'), 0o755); fs.rmSync(dir, {recursive: true, force: true}); });
    fs.mkdirSync(path.join(dir, 'root/a'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'root/a/f'), 'edited\n');
    fs.mkdirSync(path.join(dir, 'work'));
    fs.writeFileSync(path.join(dir, 'manifest'), `${HEADER}\n${'0'.repeat(64)}  a/f\n`);
    fs.chmodSync(path.join(dir, 'root/a'), 0o644);
    const status = script => runHelper(`if ${script}; then echo status=0; else echo status=$?; fi`, dir).stdout.trim();
    assert.equal(status('cm_manifest_parent_is_safe root a/f'), 'status=2');
    assert.equal(status('cm_manifest_find_edits root manifest edits work'), 'status=1');
  });
