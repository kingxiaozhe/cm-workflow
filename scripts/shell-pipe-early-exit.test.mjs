// Guard: under `set -o pipefail`, a reader that stops early (`grep -q`, `head`)
// can leave the writer with SIGPIPE, so the pipeline fails at random
// (CI flake on cm-check-runtime.sh: "cm-prd single-round reviews have no
// crash-safe disposition recovery gate" while the text was present).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['.git', 'node_modules']);
const EARLY_EXIT = /\|\s*(?:grep\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*q|head\b)/;

function shellFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (SKIP.has(entry.name) || path.relative(root, path.join(dir, entry.name)) === path.join('.claude', 'worktrees')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...shellFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.sh')) found.push(full);
  }
  return found;
}

export function earlyExitPipes(text) {
  if (!/\bpipefail\b/.test(text)) return [];
  return text.split('\n').flatMap((line, index) =>
    !line.trimStart().startsWith('#') && EARLY_EXIT.test(line) ? [index + 1] : []);
}

test('the guard recognizes the early-exit readers it is meant to stop', () => {
  const script = "set -euo pipefail\nprintf '%s' \"$x\" | grep -Fq a\nfoo | grep -q b\nbar | head -n 1\n# baz | head\nqux | grep -Fc c\n";
  assert.deepEqual(earlyExitPipes(script), [2, 3, 4]);
  assert.deepEqual(earlyExitPipes(script.replace('set -euo pipefail', 'set -eu')), []);
});

test('pipefail shell scripts do not pipe into readers that exit early', () => {
  const offenders = shellFiles(root).flatMap(file =>
    earlyExitPipes(fs.readFileSync(file, 'utf8')).map(line => `${path.relative(root, file)}:${line}`));
  assert.deepEqual(offenders, [],
    'Under pipefail, `cmd | grep -q` / `cmd | head` can fail with SIGPIPE at random. ' +
    'Use a here-string (`grep -Fq PATTERN <<<"$var"`), let the producer limit itself ' +
    '(`git log -n 5`, `sed -n \'/re/{p;q;}\'`), or use a reader that consumes all input (`sed -n \'1,20p\'`).');
});
