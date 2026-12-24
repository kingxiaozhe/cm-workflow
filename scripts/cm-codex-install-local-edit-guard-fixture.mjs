// Shared helpers for the cm-codex-install-local-edit-guard*.test.mjs files: a
// disposable HOME/CODEX_HOME with a stub plugin creator and a stub `codex` CLI, the
// real install-codex.sh, and one installed template that each fault test copies.
// Not a test file itself. The tests were split across files so they run in separate
// processes; the template is cached per process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const source = fileURLToPath(new URL('..', import.meta.url));
export const MANIFEST = '.cm-install-manifest.sha256';
export const EDITED = 'skills/cm-check/SKILL.md';

export const STUB_CREATOR = `import json, pathlib, sys
args = sys.argv[1:]
path = pathlib.Path(args[args.index('--marketplace-path') + 1])
# Every run changes the file, so a later rollback has something to undo.
data = json.loads(path.read_text()) if path.exists() else {'name': 'personal', 'plugins': [{'name': 'cm-workflow'}]}
data['stubWrites'] = data.get('stubWrites', 0) + 1
path.parent.mkdir(parents=True, exist_ok=True)
path.write_text(json.dumps(data) + '\\n')
`;

export function sandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-codex-install-guard-')));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const codexHome = path.join(home, '.codex');
  const creator = path.join(codexHome, 'skills/.system/plugin-creator/scripts');
  fs.mkdirSync(creator, {recursive: true});
  fs.writeFileSync(path.join(creator, 'create_basic_plugin.py'), STUB_CREATOR);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const env = {...process.env, HOME: home, CODEX_HOME: codexHome, PATH: `${bin}:${process.env.PATH}`,
    CM_WORKFLOW_HOME: path.join(home, 'workflow'), CM_WORKFLOW_LOG_HOME: path.join(home, 'logs'), CM_MATT_SKILLS_INSTALL: 'off'};
  return {home, bin, plugin: path.join(home, 'plugins/cm-workflow'), marketplace: path.join(home, '.agents/plugins/marketplace.json'), env};
}

export function install(env, args) {
  return spawnSync('/bin/bash', [path.join(source, 'install-codex.sh'), ...args],
    {cwd: source, env, encoding: 'utf8', timeout: 240000, maxBuffer: 8 * 1024 * 1024, input: ''});
}

export const output = result => result.stdout + result.stderr;
export const lockOf = target => path.join(path.dirname(target), `.${path.basename(target)}.cm-install.lock`);

// Run an interactive install, call onPrompt() once the replace prompt is
// reached, then answer "y" (simulates another session editing meanwhile).
export function installAtPrompt(env, onPrompt) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [path.join(source, 'install-codex.sh')], {cwd: source, env});
    let stdout = '', stderr = '', answered = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 240000);
    const check = () => {
      if (answered || !/Replace the existing Codex plugin/.test(stdout)) return;
      answered = true;
      onPrompt();
      child.stdin.end('y\n');
    };
    child.stdout.on('data', chunk => { stdout += chunk; check(); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({status, stdout, stderr, answered}); });
  });
}

export function writeHook(dir, lines) {
  const hook = path.join(dir, 'hook.sh');
  fs.writeFileSync(hook, ['#!/bin/sh', ...lines, 'exit 0', ''].join('\n'), {mode: 0o755});
  return hook;
}

// ---- Fault injection on a copy of one real install --------------------------
let codexTemplate;
export function installedCodexClone(t) {
  if (!codexTemplate) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-codex-install-template-')));
    process.on('exit', () => fs.rmSync(home, {recursive: true, force: true}));
    const box = sandbox({after: () => {}});
    const first = install(box.env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    for (const dir of ['plugins', '.agents']) {
      assert.equal(spawnSync('cp', ['-Rp', path.join(box.home, dir), path.join(home, dir)]).status, 0);
    }
    fs.rmSync(box.home, {recursive: true, force: true});
    codexTemplate = home;
  }
  const box = sandbox(t);
  for (const dir of ['plugins', '.agents']) {
    assert.equal(spawnSync('cp', ['-Rp', path.join(codexTemplate, dir), path.join(box.home, dir)]).status, 0);
  }
  const pluginJson = path.join(box.plugin, '.codex-plugin/plugin.json');
  box.before = {json: fs.readFileSync(pluginJson), manifest: fs.readFileSync(path.join(box.plugin, MANIFEST)),
    marketplace: fs.readFileSync(box.marketplace)};
  box.pluginJson = pluginJson;
  return box;
}

export const realTool = name => spawnSync('/bin/sh', ['-c', `command -v ${name}`], {encoding: 'utf8'}).stdout.trim();
export function fakeTool(bin, name, body) {
  fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...body, ''].join('\n'), {mode: 0o755});
}
export const pluginsLeftovers = plugin => fs.readdirSync(path.dirname(plugin)).filter(name => name !== 'cm-workflow');
