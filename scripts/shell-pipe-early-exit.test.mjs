// Guard: under `set -o pipefail`, a reader that stops before EOF (`grep -q`,
// `grep -l`, `grep -m`, `head`, `awk ... exit`, `sed ... q`) can leave the
// writer with SIGPIPE, so the pipeline fails at random (CI flake on
// cm-check-runtime.sh: "cm-prd single-round reviews have no crash-safe
// disposition recovery gate" while the text was present).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['.git', 'node_modules']);
const READER = String.raw`(?:grep\b[^|;&)\]]*?(?:\s-[A-Za-z]*[qlLm][A-Za-z]*\b|\s--(?:quiet|silent|files-with(?:out)?-matches|max-count)\b)` +
  String.raw`|head\b|awk\b[^|&]*?\bexit\b|sed\b[^|&]*?(?:^|[;{'\s])q\s*[;}'])`;
const EARLY_READER = new RegExp(String.raw`^\s*` + READER);

// True when a pipe outside single quotes and before an unquoted comment feeds
// an early reader. The reader text is tested raw, so `awk '{exit}'` counts.
function hasEarlyExitPipe(command) {
  let quoted = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === '#' && (i === 0 || /\s/.test(command[i - 1]))) return false;
    else if (ch === '|' && command[i - 1] !== '|' && command[i + 1] !== '|' &&
      EARLY_READER.test(command.slice(i + 1))) return true;
  }
  return false;
}

function shellFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (SKIP.has(entry.name) || path.relative(root, full) === path.join('.claude', 'worktrees')) continue;
    if (entry.isDirectory()) found.push(...shellFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.sh')) found.push(full);
  }
  return found;
}

// Lines continued by a trailing `|` or `\` are joined so the reader on the
// next line is still seen; single-quoted text and comments are not code.
export function earlyExitPipes(text) {
  if (!/^\s*set\s+[^#\n]*\bpipefail\b/m.test(text)) return [];
  const lines = text.split('\n'), offenders = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let command = lines[i];
    while (/(?:\||\\)\s*$/.test(command) && i + 1 < lines.length) command = command.replace(/\\\s*$/, ' ') + ' ' + lines[++i];
    if (hasEarlyExitPipe(command)) offenders.push(start + 1);
  }
  return offenders;
}

test('the guard recognizes the early-exit readers it is meant to stop', () => {
  const bad = [
    `printf '%s' "$x" | grep -Fq a`, 'foo | grep -q b', 'bar | head -n 1', 'a | grep --quiet b',
    'a | grep -l b', 'a | grep -m 1 b', "a | awk '/x/{print; exit}'", "a | sed -n '/x/{p;q;}'",
    `x="$(a | head -1)"`,
  ];
  const good = [
    '# baz | head', 'qux | grep -Fc c', 'a || head -n 1 file', "echo 'a | head'", 'a | grep -c b',
    "a | sed -n '1,5p'", 'a | grep b >/dev/null', "x=1 # note: a | head", '[ "$(a | grep -c b)" -eq 1 ]',
  ];
  const script = ['set -euo pipefail', ...bad, ...good, 'printf x |', '  grep -Eq y ||', '  fail'].join('\n');
  assert.deepEqual(earlyExitPipes(script), [...bad.map((_, i) => i + 2), bad.length + good.length + 2]);
  assert.deepEqual(earlyExitPipes(script.replace('set -euo pipefail', 'set -eu')), []);
  assert.deepEqual(earlyExitPipes('# uses pipefail elsewhere\nfoo | head\n'), []);
});

test('pipefail shell scripts do not pipe into readers that exit early', () => {
  const offenders = shellFiles(root).flatMap(file =>
    earlyExitPipes(fs.readFileSync(file, 'utf8')).map(line => `${path.relative(root, file)}:${line}`));
  assert.deepEqual(offenders, [],
    'Under pipefail, a pipe into a reader that stops early (grep -q/-l/-m, head, awk exit, sed q) can fail with SIGPIPE at random. ' +
    'Match text with a shell `case` (`contains "$var" needle`), count with `grep -c`, or limit with a reader that consumes all input (`sed -n \'1,5p\'`).');
});
