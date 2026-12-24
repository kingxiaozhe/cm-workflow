// Shared helpers for the cm-install-local-edit-guard*.test.mjs files: a disposable
// HOME per test, the real install.sh, fault hooks and one installed template that
// each fault test copies. Not a test file itself. The tests were split across files
// so they run in separate processes; the template is cached per process, so every
// file that needs it does its own one real install.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const source = fileURLToPath(new URL('..', import.meta.url));
export const MANIFEST = 'cm-workflow/install-manifest.sha256';
export const EDITED = 'scripts/cm-ai-host.mjs';

export function sandbox(t, prefix) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const target = path.join(home, '.claude');
  const env = {...process.env, HOME: home, CLAUDE_HOME: target,
    CM_WORKFLOW_HOME: path.join(home, 'workflow'), CM_WORKFLOW_LOG_HOME: path.join(home, 'logs'), CM_MATT_SKILLS_INSTALL: 'off'};
  return {home, target, env};
}

export function install(env, args, extra = {}) {
  return spawnSync('/bin/bash', [path.join(source, 'install.sh'), ...args],
    {cwd: source, env, encoding: 'utf8', timeout: 150000, maxBuffer: 8 * 1024 * 1024, input: '', ...extra});
}

export const output = result => result.stdout + result.stderr;

// Run an interactive install, call onPrompt() once the overwrite prompt is
// reached, then answer "y" (simulates another session editing meanwhile).
export function installAtPrompt(env, args, promptPattern, onPrompt) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [path.join(source, 'install.sh'), ...args], {cwd: source, env});
    let stdout = '', stderr = '', answered = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 150000);
    const check = () => {
      if (answered || !promptPattern.test(stdout + stderr)) return;
      answered = true;
      onPrompt();
      child.stdin.end('y\n');
    };
    child.stdout.on('data', chunk => { stdout += chunk; check(); });
    child.stderr.on('data', chunk => { stderr += chunk; check(); });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({status, stdout, stderr, answered}); });
  });
}

export function runHelper(script, cwd) {
  return spawnSync('/bin/bash', ['-c', `set -euo pipefail; . "$1"; cm_manifest_select_hasher; ${script}`,
    'helper', path.join(source, 'scripts/cm-install-manifest.sh')], {cwd, encoding: 'utf8', timeout: 60000});
}

export const HEADER = '# cm-workflow install manifest v1';
export const lockOf = target => path.join(path.dirname(target), `.${path.basename(target)}.cm-install.lock`);
export const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

export function deadPid() {
  const child = spawnSync('/bin/sh', ['-c', 'echo $$'], {encoding: 'utf8'});
  return Number(child.stdout.trim());
}

// ---- Fault injection (CM_INSTALL_TEST_HOOK) -----------------------------------
// One real install is shared as a template; each fault test copies it.
let template;
export function installedClone(t, prefix) {
  if (!template) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-install-guard-template-')));
    process.on('exit', () => fs.rmSync(home, {recursive: true, force: true}));
    const target = path.join(home, '.claude');
    const env = {...process.env, HOME: home, CLAUDE_HOME: target,
      CM_WORKFLOW_HOME: path.join(home, 'workflow'), CM_WORKFLOW_LOG_HOME: path.join(home, 'logs'), CM_MATT_SKILLS_INSTALL: 'off'};
    const first = install(env, ['--yes']);
    assert.equal(first.status, 0, output(first));
    template = target;
  }
  const box = sandbox(t, prefix);
  const copied = spawnSync('cp', ['-Rp', template, box.target]);
  assert.equal(copied.status, 0, String(copied.stderr));
  return box;
}

export function writeHook(home, lines) {
  const hook = path.join(home, 'hook.sh');
  fs.writeFileSync(hook, ['#!/bin/sh', ...lines, 'exit 0', ''].join('\n'), {mode: 0o755});
  return hook;
}

// Make an early managed file look like an older installed version recorded in
// the manifest, so a rollback is observable byte for byte.
export function olderVersion(target, relative, content) {
  fs.writeFileSync(path.join(target, relative), content);
  const manifest = path.join(target, MANIFEST);
  const lines = fs.readFileSync(manifest, 'utf8').split('\n')
    .map(line => line.endsWith(`  ${relative}`) ? `${sha256(content)}  ${relative}` : line);
  fs.writeFileSync(manifest, lines.join('\n'));
}

export const leftovers = home => fs.readdirSync(home).filter(name => /^\.cm-claude\.(stage|backup)\./.test(name));
export const EARLY = 'agents/cm-backend-agent.md';
export const SECOND = 'agents/cm-contract-agent.md';

export const realTool = name => spawnSync('/bin/sh', ['-c', `command -v ${name}`], {encoding: 'utf8'}).stdout.trim();
export function fakeBin(home, name, body) {
  const bin = path.join(home, 'fake-bin');
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...body, ''].join('\n'), {mode: 0o755});
  return bin;
}
