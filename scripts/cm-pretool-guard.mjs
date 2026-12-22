#!/usr/bin/env node
// Optional PreToolUse guard for Claude Code and Antigravity. Nothing is wired until
// the user runs `enable` (or pastes `print-antigravity`).
//
// Two layers:
// - always on: a model's file tool may not write the ledgers only CM scripts write;
// - lease: while a phase lease exists for a project, writes outside the task's file
//   scope (or, in readonly mode, every write) are refused. No lease, no restriction.
//
// It is a guard against slips, not a sandbox: any internal problem allows the call and
// leaves one line on stderr, and Bash is matched only for a few unmistakable patterns.
// Writes hidden in child processes are left to `cm-task-gate.mjs capture-baseline`.
//
// Handoffs, review files, .cm-status.json and .cm-specs-status are deliberately NOT in
// the always-on layer: N3/N4, cm-ai's node status and cm-prd change mode write them
// with ordinary file tools, so blocking them would lock those flows.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';
import {readSettingsText, settingsPath, SettingsChanged, writeSettings} from './cm-announce-hook.mjs';
import {LockBusy, withConfigLock} from './cm-config-lock.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';
import {approvedTaskGrammar} from '../runtime/js/spec-task-line.mjs';
import {parseTaskScopes, validScopePath} from '../runtime/js/task-scope.mjs';

const SCRIPT_NAME = 'cm-pretool-guard.mjs';
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file', 'edit_file']);
const COMMAND_TOOLS = new Set(['Bash', 'run_command']);
const CLAUDE_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit|Bash';
const ANTIGRAVITY_MATCHER = '^(write_file|edit_file|run_command)$';
const HOOK_TIMEOUT_SECONDS = 5;
const STDIN_TIMEOUT_MS = 1500;
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_ANCESTORS = 40;
const LEDGER_NAMES = new Set(['运行日志.jsonl', '.cm-run.json', '.cm-run.lock']);
const LEDGER_REASON = '受保护的权威账本，只能由 CM 门禁脚本写入';

// ---- paths ----
const workflowHome = env => path.resolve(env.CM_WORKFLOW_HOME || path.join(env.HOME || os.homedir(), '.cm-workflow'));
const leaseDirectory = env => path.join(workflowHome(env), 'guard-leases');
const isMissing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';

// The real location a write would land on. A target that does not exist yet resolves
// through its nearest existing ancestor; a dangling link resolves to what it names.
function realTarget(target, hops = 0) {
  const rest = [];
  let current = path.resolve(target);
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...rest); } catch (error) { if (!isMissing(error)) throw error; }
    let link = null;
    try { link = fs.readlinkSync(current); } catch (error) { if (!isMissing(error) && error.code !== 'EINVAL') throw error; }
    if (link !== null) {
      if (hops >= MAX_ANCESTORS) throw new Error('too many symbolic links');
      return realTarget(path.join(path.resolve(path.dirname(current), link), ...rest), hops + 1);
    }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(target);
    rest.unshift(path.basename(current));
    current = parent;
  }
}

// Case-insensitive because the default macOS and Windows volumes are.
const comparable = value => value.normalize('NFC').toLowerCase();
function isLedger(real, env) {
  const parts = comparable(real).split(path.sep), name = parts.at(-1);
  if (LEDGER_NAMES.has(name)) return true;
  for (let index = parts.indexOf('.reviews'); index !== -1; index = parts.indexOf('.reviews', index + 1)) {
    if (parts[index + 1] === '.execution') return true;
    if (index === parts.length - 2 && name.endsWith('-baseline.json')) return true;
  }
  const leases = comparable(realTarget(leaseDirectory(env)));
  return comparable(real) === leases || comparable(real).startsWith(leases + path.sep);
}

// ---- leases ----
const leaseFile = (realRoot, env) =>
  path.join(leaseDirectory(env), `${crypto.createHash('sha256').update(realRoot).digest('hex').slice(0, 16)}.json`);

function parseLease(text, now) {
  const lease = JSON.parse(text), expires = Date.parse(lease?.expiresAt);
  if (lease?.version !== 1 || typeof lease.projectRoot !== 'string' || !['scope', 'readonly'].includes(lease.mode)
    || !Array.isArray(lease.allowedScope) || Number.isNaN(expires)) throw new Error('租约文件格式不对');
  return expires > now() ? lease : null;
}
function loadLease(realRoot, {env, now}) {
  let text;
  try { text = fs.readFileSync(leaseFile(realRoot, env), 'utf8'); } catch (error) { if (isMissing(error)) return null; throw error; }
  const lease = parseLease(text, now);
  return lease?.projectRoot === realRoot ? lease : null;
}
export function readGuardLease(projectRoot, {env = process.env, now = Date.now} = {}) {
  try { return loadLease(fs.realpathSync.native(projectRoot), {env, now}); } catch { return null; }
}

function scopeFromTasks(tasksFile, taskId) {
  if (!taskId) throw new Error('使用 tasksFile 时必须给出任务号');
  // tasks.md sits in {SPECS_DIR}/{feature}/; the approval in {SPECS_DIR} binds its grammar.
  const file = path.resolve(tasksFile);
  const parsed = parseTaskScopes(fs.readFileSync(file, 'utf8'), {grammar: approvedTaskGrammar(path.dirname(path.dirname(file)))});
  const problem = parsed.errors.find(item => item.taskId === taskId);
  if (problem) throw new Error(`${file} 第 ${problem.line} 行（${taskId}）：${problem.message}`);
  if (parsed.serial.has(taskId)) throw new Error(`${taskId} 的范围写的是串行，没有文件清单，不能建租约`);
  const declared = parsed.tasks.get(taskId);
  if (!declared) throw new Error(`${file} 里没有 ${taskId} 的「- 范围:」，不能建租约`);
  return [...declared.scope];
}

// {SPECS_DIR} relative to a project that contains it, else null. Only then does the
// scope also cover the evidence the same session has to write there.
function specsInside(root, tasksFile) {
  const feature = fs.realpathSync.native(path.dirname(path.resolve(tasksFile)));
  const relative = path.relative(root, path.dirname(feature));
  if (!/^\d+\./.test(path.basename(feature)) || !relative || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}
// Handoffs, reviews, node status, METRICS and LESSONS; never the approved spec or what approves it.
const APPROVAL_FILES = new Set(['.cm-specs-status', '.cm-specs-approved.json', '.reviews/prd-standing-eligibility.json']);
function isEvidence(relative, specsRoot) {
  if (typeof specsRoot !== 'string' || !comparable(relative).startsWith(`${comparable(specsRoot)}/`)) return false;
  const inside = comparable(relative).slice(comparable(specsRoot).length + 1);
  return !APPROVAL_FILES.has(inside) && (!inside.includes('/') || inside.startsWith('.reviews/'));
}

export function setGuardLease(options, {env = process.env, now = Date.now} = {}) {
  const {projectRoot, mode = 'scope', taskId = null, tasksFile, allowedScope, ttlMs = DEFAULT_TTL_MS} = options;
  if (!projectRoot) throw new Error('缺少项目目录');
  const root = fs.realpathSync.native(projectRoot);
  if (!fs.statSync(root).isDirectory()) throw new Error(`不是目录：${root}`);
  if (!['scope', 'readonly'].includes(mode)) throw new Error('mode 只能是 scope 或 readonly');
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('有效期必须是正数');
  let scope = [], specsRoot = null;
  if (mode === 'scope') {
    if (tasksFile && allowedScope) throw new Error('tasksFile 和 allowedScope 只能给一个');
    scope = tasksFile ? scopeFromTasks(tasksFile, taskId) : [...allowedScope ?? []];
    if (tasksFile) specsRoot = specsInside(root, tasksFile);
    if (scope.length === 0) throw new Error('scope 租约必须有允许修改的文件清单');
    const bad = scope.filter(item => !validScopePath(item));
    if (bad.length) throw new Error(`不合法的路径（只许相对项目根的文件路径，不许目录、通配符或受保护文件）：${bad.join(', ')}`);
  }
  const createdAt = now();
  const lease = {version: 1, projectRoot: root, mode, taskId, allowedScope: scope, specsRoot,
    createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(createdAt + ttlMs).toISOString()};
  const file = leaseFile(root, env), temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(lease, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, {force: true}); }
  return lease;
}

export function clearGuardLease(projectRoot, {env = process.env} = {}) {
  const file = leaseFile(realTarget(projectRoot), env), existed = fs.existsSync(file);
  fs.rmSync(file, {force: true});
  return existed;
}

// A linked worktree is its own checkout even when it sits inside the leased one
// (.claude/worktrees/x). A submodule's .git file points at modules/, not worktrees/.
function isLinkedWorktree(directory) {
  try { return /^gitdir:.*[\\/]worktrees[\\/]/.test(fs.readFileSync(path.join(directory, '.git'), 'utf8')); } catch { return false; }
}
// The nearest leased ancestor of the real target, then of the path as written: a link
// that leaves the project must not shake the project's lease off.
function findLease(target, context) {
  if (!fs.existsSync(leaseDirectory(context.env))) return null;
  const seen = new Set();
  for (const start of [realTarget(target), path.resolve(target)]) {
    let current = start;
    for (let level = 0; level < MAX_ANCESTORS; level++) {
      const real = realTarget(current);
      if (!seen.has(real)) {
        seen.add(real);
        const lease = loadLease(real, context);
        if (lease) return lease;
      }
      const parent = path.dirname(current);
      if (parent === current || isLinkedWorktree(real)) break;
      current = parent;
    }
  }
  return null;
}

// Any lease still in force, whatever project it belongs to.
function anyLease({env, now}) {
  let names = [];
  try { names = fs.readdirSync(leaseDirectory(env)); } catch (error) { if (!isMissing(error)) throw error; }
  for (const name of names.filter(item => item.endsWith('.json'))) {
    try {
      const lease = parseLease(fs.readFileSync(path.join(leaseDirectory(env), name), 'utf8'), now);
      if (lease) return lease;
    } catch { /* 读不了的租约按不存在处理 */ }
  }
  return null;
}

// ---- verdicts ----
const allow = note => note ? {decision: 'allow', note} : {decision: 'allow'};
const deny = reason => ({decision: 'deny', reason: `CM 护栏：${reason}`});
const leaseName = lease => `${lease.taskId ?? '未指定任务'}（${lease.mode === 'readonly' ? '只读' : '范围'}租约，${lease.expiresAt} 到期）`;

function judgeFile(target, context) {
  const real = realTarget(target);
  if (isLedger(real, context.env)) return deny(`${LEDGER_REASON}：${real}。要留副本请换个文件名。`);
  const lease = findLease(target, context);
  if (!lease) return allow();
  if (lease.mode === 'readonly') return deny(`${leaseName(lease)}期间不改文件：${real}`);
  const relative = path.relative(lease.projectRoot, real).split(path.sep).join('/').normalize('NFC');
  if (lease.allowedScope.some(item => item.normalize('NFC') === relative) || isEvidence(relative, lease.specsRoot)) return allow();
  const listed = lease.allowedScope.slice(0, 10).join(', ');
  const more = lease.allowedScope.length > 10 ? ` 等 ${lease.allowedScope.length} 个文件` : '';
  return deny(`${relative} 不在 ${leaseName(lease)}的允许清单里。允许修改：${listed}${more}。`
    + '发现契约问题请按三级契约协议在完成汇报中只报不改。');
}

// ---- Bash: a small word splitter, not a shell parser ----
// The value after an opening `"`, and the index of the closing one. A `$(…)` inside keeps
// its own quotes and heredocs: `git commit -m "$(cat <<'EOF' … EOF\n)"` is one word.
function readDoubleQuoted(text, start) {
  let value = '';
  for (let index = start; index < text.length; index++) {
    if (text[index] === '"') return {value, end: index};
    if (text[index] === '\\' && '"\\$`\n'.includes(text[index + 1] ?? ' ')) index++;
    else if (text.startsWith('$(', index)) {
      const end = substitutionEnd(text, index + 2);
      if (end === -1) return null;
      value += text.slice(index, end + 1);
      index = end;
      continue;
    }
    value += text[index];
  }
  return null;
}
// The index of the last `)` when `((` at index opens arithmetic, else -1: `((cd a; x); y)`
// is two subshells. Arithmetic is short and on one line; the bound also keeps this linear.
function arithmeticEnd(text, index) {
  const start = text[index] === '$' ? index + 1 : index;
  if (!text.startsWith('((', start)) return -1;
  for (let position = start, depth = 0; position < Math.min(text.length, start + 200); position++) {
    const char = text[position];
    if (';\n"\'`'.includes(char)) return -1;
    if (char === '(') depth++;
    // The second `(` has closed: arithmetic only if the first closes right after it.
    if (char === ')' && --depth === 1) return text[position + 1] === ')' ? position + 1 : -1;
  }
  return -1;
}
function substitutionEnd(text, start) {
  const heredocs = [];
  for (let index = start, depth = 1; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') index++;
    else if (arithmeticEnd(text, index) !== -1) index = arithmeticEnd(text, index);
    else if (text.startsWith('<<<', index)) index += 2;
    else if (char === '#' && /[\s;|&(]/.test(text[index - 1])) { const newline = text.indexOf('\n', index); if (newline === -1) return -1; index = newline - 1; }
    else if (char === "'") { index = text.indexOf("'", index + 1); if (index === -1) return -1; }
    else if (char === '"') { const quoted = readDoubleQuoted(text, index + 1); if (!quoted) return -1; index = quoted.end; }
    else if (char === '<' && readHeredoc(text, index)) { const heredoc = readHeredoc(text, index); heredocs.push(heredoc); index = heredoc.end; }
    else if (char === '\n') index = skipHeredocs(text, index, heredocs);
    else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return index;
  }
  return -1;
}
// `<<EOF`, `<<-EOF`, `<<'EOF'`: {delimiter, tabs, end: index of its last character}.
function readHeredoc(text, index) {
  const pattern = /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&()<>'"]+))/y;
  pattern.lastIndex = index;
  const match = pattern.exec(text);
  return match && {tabs: match[1] === '-', delimiter: match[2] ?? match[3] ?? match[4], end: pattern.lastIndex - 1};
}
// From the newline that starts the bodies to the end of the last delimiter line.
function skipHeredocs(text, newline, heredocs) {
  let index = newline;
  for (const {delimiter, tabs} of heredocs.splice(0)) {
    while (index < text.length) {
      const next = text.indexOf('\n', index + 1), stop = next === -1 ? text.length : next, line = text.slice(index + 1, stop);
      index = stop;
      if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
    }
  }
  return index;
}

// Returns simple commands as {words, redirects} plus {group: '(' | ')'} markers, or null
// when quoting is unbalanced. Quoted text and heredoc bodies never count as commands.
function splitCommand(text) {
  const result = [], heredocs = [];
  let words = [], redirects = [], word = null, quoted = false, expect = null;
  const endWord = () => {
    if (word === null) return;
    if (expect === 'redirect') redirects.push(word);
    else if (expect === null) words.push(word);
    word = null; quoted = false; expect = null;
  };
  const endCommand = () => {
    endWord();
    expect = null;
    if (words.length || redirects.length) result.push({words, redirects});
    words = []; redirects = [];
  };
  // `2>` names a file descriptor, not an argument.
  const beforeRedirect = () => { if (word !== null && !quoted && /^\d+$/.test(word)) word = null; else endWord(); };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') {
      const next = text[++index];
      if (next !== undefined && next !== '\n') word = (word ?? '') + next;
    } else if (char === "'") {
      const close = text.indexOf("'", index + 1);
      if (close === -1) return null;
      word = (word ?? '') + text.slice(index + 1, close); quoted = true; index = close;
    } else if (char === '"') {
      const double = readDoubleQuoted(text, index + 1);
      if (!double) return null;
      word = (word ?? '') + double.value; quoted = true; index = double.end;
    } else if (text.startsWith("$'", index)) {
      const match = /^(?:[^'\\]|\\[^])*'/.exec(text.slice(index + 2));
      if (!match) return null;
      word = (word ?? '') + match[0].slice(0, -1); quoted = true; index += 1 + match[0].length;
    } else if (arithmeticEnd(text, index) !== -1) {
      // Arithmetic: `<<` and `>` in it are operators.
      word = (word ?? '') + '0'; index = arithmeticEnd(text, index);
    } else if (char === '#' && word === null) {
      const newline = text.indexOf('\n', index);
      if (newline === -1) break;
      index = newline - 1;
    } else if (char === '\n') {
      endCommand();
      index = skipHeredocs(text, index, heredocs);
    } else if (/\s/.test(char)) endWord();
    else if (char === '>' || (char === '&' && text[index + 1] === '>')) {
      if (char === '&') { endWord(); index++; } else beforeRedirect();
      if (text[index + 1] === '>' || text[index + 1] === '|') index++;
      if (text[index + 1] === '&') index++;
      expect = 'redirect';
    } else if (char === '<') {
      beforeRedirect();
      if (text.startsWith('<<<', index)) { index += 2; expect = 'skip'; }
      else {
        const heredoc = readHeredoc(text, index);
        if (heredoc) { heredocs.push(heredoc); index = heredoc.end; }
        else { if (text[index + 1] === '&') index++; expect = 'skip'; }
      }
    } else if (char === '(' || char === ')') { endCommand(); result.push({group: char}); }
    else if (';|&`'.includes(char)) endCommand();
    else word = (word ?? '') + char;
  }
  endCommand();
  return result;
}

const PREFIXES = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{']);
function commandWords(words) {
  let start = 0;
  while (start < words.length && (PREFIXES.has(words[start]) || /^[A-Za-z_]\w*=/.test(words[start]))) start++;
  return words.slice(start);
}
const expandHome = (word, env) => word
  .replace(/^~(?=\/|$)/, () => env.HOME || os.homedir())
  .replace(/^\$(?:HOME\b|\{HOME\})/, () => env.HOME || os.homedir())
  .replace(/^\$(?:CM_WORKFLOW_HOME\b|\{CM_WORKFLOW_HOME\})/, () => workflowHome(env));

// Positional arguments; `valued` lists the options that take the next word.
function positionals(args, valued = []) {
  const found = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--') return found.concat(args.slice(index + 1));
    if (valued.includes(args[index])) index++;
    else if (!args[index].startsWith('-') || args[index] === '-') found.push(args[index]);
  }
  return found;
}

// The files `sed -i` rewrites. Without -e/-f the first argument is the script, and BSD sed
// puts a separate backup suffix ('' or .bak) before it.
function sedFiles(args) {
  const files = [];
  let inPlace = false, script = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') { files.push(...args.slice(index + 1)); break; }
    if (arg.startsWith('--')) {
      if (arg.startsWith('--in-place')) inPlace = true;
      const [, separate] = /^--(?:expression|file)(=)?/.exec(arg) ?? [null, null];
      if (separate !== null) { script = true; if (separate === undefined) index++; }
    } else if (/^-./.test(arg)) {
      const position = arg.search(/[ief]/), last = position === arg.length - 1;
      if (arg[position] === 'i') { inPlace = true; if (last && /^(?:\.[\w~]+)?$/.test(args[index + 1] ?? 'x')) index++; }
      else if (position !== -1) { script = true; if (last) index++; }
    } else files.push(arg);
  }
  return !inPlace ? [] : script ? files : files.slice(1);
}

// What `cp`/`mv` take and where they put it.
function transfer(args) {
  const flag = args.findIndex(arg => arg === '-t' || arg === '--target-directory');
  const sources = positionals(args, ['-t', '--target-directory', '-S', '--suffix']);
  const destination = flag !== -1 ? args[flag + 1]
    : args.find(arg => arg.startsWith('--target-directory='))?.slice('--target-directory='.length) ?? (sources.length > 1 ? sources.pop() : undefined);
  return {sources, destination};
}
function writtenFiles(name, args, resolve) {
  if (name === 'tee') return positionals(args);
  if (name === 'truncate') return positionals(args, ['-s', '--size', '-r', '--reference']);
  if (name === 'sed') return sedFiles(args);
  if (name !== 'cp' && name !== 'mv') return [];
  const {sources, destination} = transfer(args);
  if (destination === undefined) return [];
  let directory = destination.endsWith('/');
  try { directory ||= fs.statSync(resolve(destination)).isDirectory(); } catch { /* 目标还不存在，按文件处理 */ }
  return directory ? [destination, ...sources.map(source => path.join(destination, path.basename(source)))] : [destination];
}

// `git commit -nm x`: -n is --no-verify, unless an earlier letter takes the rest as its value.
function skipsCommitHooks(args) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') return false;
    if (arg === '--no-verify') return true;
    if (['--message', '--file', '--author', '--date', '--template'].includes(arg)) { index++; continue; }
    if (!/^-[A-Za-z]/.test(arg)) continue;
    const letters = arg.slice(1), valued = letters.search(/[mFCctSu]/);
    if ((valued === -1 ? letters : letters.slice(0, valued)).includes('n')) return true;
    if (valued === letters.length - 1 && /[mFCct]/.test(letters.at(-1))) index++;
  }
  return false;
}
function gitCall(args) {
  const directories = [];
  let index = 0;
  for (; index < args.length && args[index].startsWith('-'); index++) {
    if (args[index] === '-C') directories.push(args[index + 1] ?? '.');
    if (['-C', '-c', '--git-dir', '--work-tree'].includes(args[index])) index++;
  }
  return {directories, verb: args[index], rest: args.slice(index + 1)};
}
function destructiveGit({verb, rest}) {
  if (verb === 'commit' && skipsCommitHooks(rest)) return 'git commit --no-verify';
  if (verb === 'reset' && rest.includes('--hard')) return 'git reset --hard';
  if (verb === 'checkout' && rest.includes('--')) return 'git checkout --';
  if (verb === 'restore') return 'git restore';
  if (verb === 'clean') {
    // -e takes the rest of its word, or the next one, as an exclude pattern.
    const flags = rest.filter((_, index) => !/^(?:-[a-df-zA-Z]*e|--exclude)$/.test(rest[index - 1]));
    const has = (letter, long) => flags.some(arg => arg === long || new RegExp(`^-[a-df-zA-Z]*${letter}`).test(arg));
    if (has('f', '--force') && !has('n', '--dry-run')) return 'git clean -f';
  }
  return null;
}

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUNNERS = new Set(['npx', 'bunx', ...PACKAGE_MANAGERS]);
const SNAPSHOT_TOOLS = new Set(['jest', 'vitest', 'playwright']);
const SNAPSHOT_FLAGS = new Set(['-u', '--update', '--update-snapshots', '--updateSnapshot']);
function writesDuringReadonly(name, args, git) {
  if (git && ['add', 'commit'].includes(git.verb)) return `git ${git.verb}`;
  if (PACKAGE_MANAGERS.has(name)) {
    const [verb] = positionals(args, ['--prefix', '-C', '--cwd', '--dir', '--filter', '-F', '-w', '--workspace']);
    if (['install', 'i', 'add', 'ci'].includes(verb)) return `${name} ${verb}`;
  }
  const pip = /^pip[\d.]*$/.test(name) ? args : /^python[\d.]*$/.test(name) && args[0] === '-m' && args[1] === 'pip' ? args.slice(2) : null;
  if (pip && positionals(pip)[0] === 'install') return 'pip install';
  const tool = SNAPSHOT_TOOLS.has(name) ? 0 : RUNNERS.has(name) ? args.findIndex(arg => SNAPSHOT_TOOLS.has(path.basename(arg))) : -1;
  if (tool !== -1 && args.slice(tool).some(arg => SNAPSHOT_FLAGS.has(arg.replace(/=.*/, '')))) return '更新测试快照';
  return null;
}

// While a lease holds, a model may not lift it: the user does that in a terminal, which no hook sees.
function liftsLease(name, args, {resolve, directory, context}) {
  const active = target => findLease(target, context);
  const script = [name, ...args].findIndex(word => path.basename(word) === SCRIPT_NAME);
  if (script === 0 || (script > 0 && /^node(?:\.exe)?$/.test(name))) {
    const [command, action, ...rest] = [name, ...args].slice(script + 1);
    if (command === 'disable') return anyLease(context);
    if (command !== 'lease' || !['clear', 'set'].includes(action)) return null;
    const flag = rest.indexOf('--project');
    const project = flag !== -1 ? rest[flag + 1] : rest.find(word => word.startsWith('--project='))?.slice('--project='.length);
    return project ? active(resolve(project)) : null;
  }
  if (!['rm', 'unlink', 'mv'].includes(name)) return null;
  const leases = comparable(realTarget(leaseDirectory(context.env)));
  // Only what goes away: a move's destination is judged as a write.
  for (const word of name === 'mv' ? transfer(args).sources : positionals(args)) {
    const target = realTarget(resolve(word)), real = comparable(target);
    if (real === leases || real.startsWith(leases + path.sep) || leases.startsWith(real + path.sep)) return anyLease(context);
    // Specs often sit beside the project, so the session's own directory counts too.
    if (isLedger(target, context.env)) { const lease = active(target) ?? active(directory); if (lease) return lease; }
  }
  return null;
}

function judgeCommand(command, cwd, context) {
  const parts = splitCommand(command);
  if (parts === null) return allow('命令的引号不成对，未判断');
  const {env} = context, outer = [];
  // null once a `cd` goes somewhere this splitter cannot know (a variable, `cd -`).
  let directory = cwd;
  for (const part of parts) {
    if (part.group === '(') { outer.push(directory); continue; }
    if (part.group === ')') { if (outer.length) directory = outer.pop(); continue; }
    const [head, ...args] = commandWords(part.words), name = path.basename(head ?? '');
    const resolve = word => path.resolve(directory ?? cwd, expandHome(word, env));
    for (const file of [...part.redirects, ...writtenFiles(name, args, resolve)]) {
      const real = realTarget(resolve(file));
      if (isLedger(real, env)) return deny(`${LEDGER_REASON}：${real}。要留副本请换个文件名。`);
    }
    const lifted = liftsLease(name, args, {resolve, directory: directory ?? cwd, context});
    if (lifted) return deny(`${leaseName(lifted)}期间不允许解除护栏或删除、移走账本。确实需要时，请用户在自己的终端里执行。`);
    if (name === 'cd') {
      const target = expandHome(positionals(args)[0] ?? '~', env);
      directory = /[$*?]/.test(target) || args[0] === '-' ? null : path.resolve(directory ?? cwd, target);
      if (directory !== null && !fs.existsSync(directory)) directory = null;
      continue;
    }
    if (directory === null) continue;
    const git = name === 'git' ? gitCall(args) : null;
    const destructive = git && destructiveGit(git), write = writesDuringReadonly(name, args, git);
    if (!destructive && !write) continue;
    const lease = findLease(path.resolve(directory, ...(git?.directories ?? []).map(word => expandHome(word, env))), context);
    if (lease && destructive) return deny(`${leaseName(lease)}期间不允许 ${destructive}：会绕过检查或丢掉未提交的改动。`);
    if (lease?.mode === 'readonly' && write) return deny(`${leaseName(lease)}期间不允许${write.startsWith('更新') ? '' : ' '}${write}。`);
  }
  return allow();
}

export function evaluatePreToolUse(payload, {env = process.env, now = Date.now} = {}) {
  try {
    const event = payload?.hook_event_name ?? payload?.hookEventName;
    if (event !== undefined && event !== 'PreToolUse') return allow(`不处理的事件：${event}`);
    const name = payload?.tool_name ?? payload?.toolCall?.name, input = payload?.tool_input ?? payload?.toolCall?.args;
    const context = {env, now}, cwd = payload?.cwd || process.cwd();
    if (FILE_TOOLS.has(name)) {
      const file = input?.file_path ?? input?.notebook_path ?? input?.Path;
      return typeof file === 'string' && file ? judgeFile(path.resolve(cwd, file), context) : allow(`${name} 没有给出文件路径`);
    }
    if (COMMAND_TOOLS.has(name)) {
      const command = input?.command ?? input?.CommandLine;
      return typeof command === 'string' ? judgeCommand(command, cwd, context) : allow(`${name} 没有给出命令`);
    }
    return allow(`未知工具：${name}`);
  } catch (error) { return allow(`内部错误，已放行：${error.message}`); }
}

// ---- settings.json ----
const installedScript = env => path.join(path.dirname(settingsPath(env)), 'scripts', SCRIPT_NAME);
const shellQuote = value => /^[\w@%+=:,./-]+$/.test(value) ? value
  : process.platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", `'\\''`)}'`;
const guardCommand = env => `${shellQuote(process.execPath)} ${shellQuote(installedScript(env))} hook`;
export const GUARD_COMMAND = guardCommand(process.env);
// Any node path and install root: an upgrade that moves node must not leave a second copy.
const isGuardHook = hook => typeof hook?.command === 'string' && /[\\/]cm-pretool-guard\.mjs["']?\s+hook\s*$/.test(hook.command);

function preToolGroups(settings) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!plain(settings) || (settings.hooks !== undefined && !plain(settings.hooks))
    || (settings.hooks?.PreToolUse !== undefined && !Array.isArray(settings.hooks.PreToolUse)))
    throw new Error('settings.json 的 hooks 结构不认识');
  return settings.hooks?.PreToolUse ?? [];
}
export const hasGuardHook = settings => (Array.isArray(settings?.hooks?.PreToolUse) ? settings.hooks.PreToolUse : [])
  .some(group => Array.isArray(group?.hooks) && group.hooks.some(isGuardHook));
export function withoutGuardHook(settings) {
  const next = structuredClone(settings), groups = preToolGroups(next);
  if (!hasGuardHook(next)) return next;
  next.hooks.PreToolUse = groups.flatMap(group => {
    if (!Array.isArray(group?.hooks) || !group.hooks.some(isGuardHook)) return [group];
    const hooks = group.hooks.filter(hook => !isGuardHook(hook));
    return hooks.length ? [{...group, hooks}] : [];
  });
  if (next.hooks.PreToolUse.length === 0) delete next.hooks.PreToolUse;
  if (Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}
export function withGuardHook(settings, command = GUARD_COMMAND) {
  const next = withoutGuardHook(settings);
  next.hooks ??= {};
  next.hooks.PreToolUse = [...next.hooks.PreToolUse ?? [],
    {matcher: CLAUDE_MATCHER, hooks: [{type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS}]}];
  return next;
}

// Re-reads under the lock CM's settings writers share, then replaces the file only if
// it still holds the bytes just read.
function changeSettings(env, change, done) {
  const file = settingsPath(env);
  try {
    withConfigLock(env, file, () => {
      const text = readSettingsText(file), settings = text === null ? {} : JSON.parse(text), next = change(settings);
      // Through a linked settings.json, so a dotfiles link stays a link.
      if (JSON.stringify(next) !== JSON.stringify(settings))
        writeSettings(text === null ? file : fs.realpathSync(file), next, {expected: text});
    });
    return {code: 0, message: done};
  } catch (error) {
    const why = error instanceof SettingsChanged ? '刚被其他程序改动' : error instanceof LockBusy ? '另一个 CM 程序正在改它'
      : error instanceof SyntaxError ? '无法解析' : error.message;
    return {code: 1, message: `⚠ ${file}：${why}，未改动它。`};
  }
}

async function confirm(question, input, output) {
  const lines = createInterface({input, output, terminal: false});
  try {
    const answer = await new Promise(resolve => {
      output.write(question);
      lines.once('line', resolve); lines.once('close', () => resolve(''));
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally { lines.close(); }
}

async function enable({env, input, output, interactive, yes}) {
  const file = settingsPath(env), script = installedScript(env), command = guardCommand(env);
  if (!fs.existsSync(script)) {
    output.write(`⚠ 没有找到已安装的护栏脚本 ${script}。先运行 ./install.sh 再启用；${file} 未改动。\n`);
    return 1;
  }
  const entry = {matcher: CLAUDE_MATCHER, hooks: [{type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS}]};
  const manual = `要启用：加 --yes 重跑，或在 ${file} 的 hooks.PreToolUse 数组里增加\n${JSON.stringify(entry)}\n`;
  if (!yes) {
    if (!interactive) { output.write(`护栏未启用，没有改动任何文件。${manual}`); return 0; }
    if (!await confirm(`在 ${file} 增加一条 PreToolUse 钩子？其他设置不变。[y/N] `, input, output)) {
      output.write(`未启用。${manual}`);
      return 0;
    }
  }
  const result = changeSettings(env, settings => withGuardHook(settings, command), '护栏已启用，新开的 Claude Code 会话生效。');
  output.write(`${result.message}\n`);
  return result.code;
}

// ---- command line ----
const describeLease = lease => `${lease.projectRoot}\n  ${leaseName(lease)}`
  + (lease.mode === 'scope' ? `\n  允许修改：${lease.allowedScope.join(', ')}` : '')
  + (typeof lease.specsRoot === 'string' ? `\n  规格目录 ${lease.specsRoot}/ 里的证据文件也可写，规格正文和审批文件不行` : '');

function status(env, output) {
  const file = settingsPath(env);
  try {
    const text = readSettingsText(file);
    output.write(`Claude Code 护栏：${text !== null && hasGuardHook(JSON.parse(text)) ? '已启用' : '未启用'}（${file}）\n`);
  } catch { output.write(`Claude Code 护栏：无法解析 ${file}，状态未知\n`); }
  let names = [];
  try { names = fs.readdirSync(leaseDirectory(env)).filter(name => name.endsWith('.json')); } catch (error) { if (!isMissing(error)) throw error; }
  let active = 0;
  for (const name of names) {
    try {
      const lease = parseLease(fs.readFileSync(path.join(leaseDirectory(env), name), 'utf8'), Date.now);
      if (lease) { active++; output.write(`租约：${describeLease(lease)}\n`); }
    } catch { output.write(`租约文件读不了，按不存在处理：${name}\n`); }
  }
  if (active === 0) output.write('没有生效中的租约，日常编码不受限制。\n');
  return 0;
}

function leaseCommand(argv, env, output) {
  const [action, ...rest] = argv;
  const {values, positionals: extra} = parseArgs({args: rest, allowPositionals: true, options: {
    project: {type: 'string'}, task: {type: 'string'}, 'tasks-file': {type: 'string'},
    allow: {type: 'string', multiple: true}, mode: {type: 'string'}, 'ttl-min': {type: 'string'}}});
  if (!['set', 'clear', 'status'].includes(action) || !values.project || (extra.length && !values.allow)) throw new Error(USAGE);
  if (action === 'clear') {
    output.write(clearGuardLease(values.project, {env}) ? '租约已清除。\n' : '这个项目没有租约。\n');
  } else if (action === 'status') {
    const lease = readGuardLease(values.project, {env});
    output.write(lease ? `${describeLease(lease)}\n` : '这个项目没有生效中的租约。\n');
  } else {
    const lease = setGuardLease({projectRoot: values.project, mode: values.mode, taskId: values.task, tasksFile: values['tasks-file'],
      allowedScope: values.allow && [...values.allow, ...extra],
      ttlMs: values['ttl-min'] === undefined ? undefined : Number(values['ttl-min']) * 60_000}, {env});
    output.write(`租约已生效：${describeLease(lease)}\n`);
  }
  return 0;
}

function readInput(input) {
  return new Promise(resolve => {
    const chunks = [], timer = setTimeout(() => resolve(null), STDIN_TIMEOUT_MS);
    const finish = value => { clearTimeout(timer); resolve(value); };
    input.on('data', chunk => chunks.push(Buffer.from(chunk)));
    input.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    input.on('error', () => finish(null));
  });
}

async function hook({env, input, output, errorOutput}) {
  let payload = null, verdict;
  try {
    const text = await readInput(input);
    if (text === null) throw new Error('读标准输入超时');
    payload = JSON.parse(text);
    verdict = evaluatePreToolUse(payload, {env});
  } catch (error) { verdict = allow(`输入读不了，已放行：${error.message.replace(/\s+/g, ' ')}`); }
  if (verdict.note) errorOutput.write(`cm-pretool-guard: ${verdict.note}\n`);
  let answer = null;
  if (payload?.toolCall !== undefined || payload?.hookEventName !== undefined) {
    // Antigravity needs valid JSON; {} defaults to allow, which its docs define as passing
    // the call on to its normal permission checks (auto_approve is the value that skips them).
    answer = verdict.decision === 'deny' ? {decision: 'deny', reason: verdict.reason} : {};
  } else if (verdict.decision === 'deny') {
    answer = {hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason}};
  }
  if (answer) await new Promise(resolve => output.write(`${JSON.stringify(answer)}\n`, resolve));
  return 0;
}

const USAGE = `用法：
  node ${SCRIPT_NAME} status
  node ${SCRIPT_NAME} enable [--yes] | disable
  node ${SCRIPT_NAME} lease set --project <dir> (--task T-xxx --tasks-file <path> | --allow <path>…) [--mode scope|readonly] [--ttl-min N]
  node ${SCRIPT_NAME} lease clear|status --project <dir>
  node ${SCRIPT_NAME} print-antigravity
  node ${SCRIPT_NAME} hook    （由宿主调用，读标准输入）`;

export async function runCli(argv, {env = process.env, input = process.stdin, output = process.stdout, errorOutput = process.stderr,
  interactive = Boolean(input.isTTY && output.isTTY)} = {}) {
  const [command, ...rest] = argv;
  if (command === 'hook') return hook({env, input, output, errorOutput});
  try {
    if (command === 'lease') return leaseCommand(rest, env, output);
    const yes = command === 'enable' && rest.length === 1 && rest[0] === '--yes';
    if (rest.length && !yes) throw new Error(USAGE);
    if (command === 'status') return status(env, output);
    if (command === 'enable') return await enable({env, input, output, interactive, yes});
    if (command === 'disable') {
      const result = changeSettings(env, withoutGuardHook, '护栏已停用，其他设置未动。');
      output.write(`${result.message}\n`);
      return result.code;
    }
    if (command === 'print-antigravity') {
      errorOutput.write('实验性：片段只按官方文档编写，没有在真实 Antigravity 里验证，可能完全不起作用。启用后先试一次越界写入，确认会被拦下。\n');
      output.write(`${JSON.stringify({'cm-pretool-guard': {PreToolUse: [{matcher: ANTIGRAVITY_MATCHER,
        hooks: [{type: 'command', command: guardCommand(env), timeout: HOOK_TIMEOUT_SECONDS}]}]}}, null, 2)}\n`);
      return 0;
    }
    throw new Error(USAGE);
  } catch (error) { output.write(`${error.message}\n`); return 2; }
}

if (isEntry(import.meta.url)) {
  process.stdout.on('error', () => process.exit(0));
  const code = await runCli(process.argv.slice(2));
  // A host that never closes stdin must not keep the hook alive.
  process.stdin.destroy();
  process.exitCode = code;
}
