import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {Readable, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {lockPath} from './cm-config-lock.mjs';
import {
  GUARD_COMMAND,
  evaluatePreToolUse,
  setGuardLease,
  clearGuardLease,
  readGuardLease,
  hasGuardHook,
  withGuardHook,
  withoutGuardHook,
  runCli,
} from './cm-pretool-guard.mjs';

const SCRIPT = fileURLToPath(new URL('./cm-pretool-guard.mjs', import.meta.url));

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-guard-test-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const projectRoot = path.join(root, 'repo');
  const secondWorktree = path.join(root, 'repo-wt2');
  const claudeHome = path.join(root, '.claude');
  const workflowHome = path.join(root, '.cm-workflow');
  const featureDir = path.join(projectRoot, 'specs', '1.todos');
  const reviews = path.join(projectRoot, 'specs', '.reviews');
  for (const dir of [path.join(projectRoot, 'src'), path.join(projectRoot, 'test'), featureDir,
    path.join(reviews, '.execution'), path.join(secondWorktree, 'src'), path.join(claudeHome, 'scripts'), workflowHome])
    fs.mkdirSync(dir, {recursive: true});
  const env = {HOME: root, CLAUDE_HOME: claudeHome, CM_WORKFLOW_HOME: workflowHome};
  const file = (filePath, tool = 'Write', options = {}) => evaluatePreToolUse(
    {hook_event_name: 'PreToolUse', cwd: projectRoot, tool_name: tool, tool_input: {file_path: filePath}}, {env, ...options});
  const bash = (command, cwd = projectRoot) => evaluatePreToolUse(
    {hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: {command}}, {env});
  const lease = (options, extra = {}) => setGuardLease({projectRoot, mode: 'scope', taskId: 'T-003', ...options}, {env, ...extra});
  const at = (...parts) => path.join(projectRoot, ...parts);
  return {root, projectRoot, secondWorktree, claudeHome, workflowHome, featureDir, reviews, env, file, bash, lease, at};
}

const runHook = (sb, input) => spawnSync(process.execPath, [SCRIPT, 'hook'],
  {env: {...process.env, ...sb.env}, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8'});

async function cli(sb, argv, {answer, input, interactive = false, env = sb.env} = {}) {
  let out = '';
  const sink = add => new Writable({write(chunk, _encoding, done) { add(chunk); done(); }});
  let err = '';
  const output = sink(chunk => { out += chunk; }), errorOutput = sink(chunk => { err += chunk; });
  const code = await runCli(argv, {env, output, errorOutput, interactive, input: input ?? Readable.from(answer === undefined ? [] : [`${answer}\n`])});
  return {code, out, err};
}

// enable only points settings at an installed copy, so the fixture provides one.
const fakeInstall = sb => fs.copyFileSync(SCRIPT, path.join(sb.claudeHome, 'scripts', 'cm-pretool-guard.mjs'));

test('always-on ledger shield blocks file tools on script-owned ledgers without a lease', t => {
  const sb = makeSandbox(t);
  for (const target of [
    path.join(sb.reviews, 'todos-T-001-baseline.json'),
    path.join(sb.reviews, '.execution', 'run-1', 'state.json'),
    sb.at('specs', '运行日志.jsonl'),
    sb.at('specs', '.cm-run.json'),
    sb.at('specs', '.cm-run.lock'),
    path.join(sb.workflowHome, 'guard-leases', 'forged.json'),
  ]) {
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'write_file', 'edit_file']) {
      const verdict = sb.file(target, tool);
      assert.equal(verdict.decision, 'deny', `expected deny for ${tool} ${target}`);
      assert.match(verdict.reason, /受保护的权威账本，只能由 CM 门禁脚本写入/);
    }
  }
  assert.equal(evaluatePreToolUse({hook_event_name: 'PreToolUse', cwd: sb.projectRoot, tool_name: 'NotebookEdit',
    tool_input: {notebook_path: path.join(sb.reviews, '.execution', 'x.ipynb')}}, {env: sb.env}).decision, 'deny');
  assert.equal(sb.file(sb.at('src', 'app.js'), 'Edit').decision, 'allow');
});

test('evidence that supported flows write with file tools stays writable without a lease', t => {
  const sb = makeSandbox(t);
  // N3 / cm-fix / cm-refactor handoffs, N4 review evidence, node status, and the cm-prd change-mode approval reset.
  for (const target of [
    path.join(sb.reviews, 'todos-T-001-a1-handoff.json'),
    path.join(sb.reviews, 'todos-T-001-r1.md'),
    sb.at('specs', '.cm-status.json'),
    sb.at('specs', '.cm-specs-status'),
    path.join(sb.featureDir, 'tasks.md'),
  ]) assert.equal(sb.file(target).decision, 'allow', `legacy flow must keep writing ${target}`);
});

test('a symlink or a dangling symlink cannot hide a ledger behind an ordinary name', t => {
  const sb = makeSandbox(t);
  fs.symlinkSync(path.join(sb.reviews, '.execution'), sb.at('src', 'store'));
  assert.equal(sb.file(sb.at('src', 'store', 'run-1', 'state.json')).decision, 'deny');
  fs.symlinkSync(path.join(sb.reviews, 'todos-T-009-baseline.json'), sb.at('src', 'new.json'));
  assert.equal(sb.file(sb.at('src', 'new.json')).decision, 'deny');
});

test('scope lease parses tasks.md 范围 and blocks out-of-scope edits without touching projectRoot', t => {
  const sb = makeSandbox(t);
  const tasksFile = path.join(sb.featureDir, 'tasks.md');
  fs.writeFileSync(tasksFile, ['# Tasks', '- [ ] T-002: 实现搜索过滤', '  - 范围: `src/search.js`, `test/search.test.js`',
    '  - 测试文件: `test/search.test.js`'].join('\n'));
  const list = () => fs.readdirSync(sb.projectRoot, {recursive: true}).sort();
  const before = list();
  setGuardLease({projectRoot: sb.projectRoot, mode: 'scope', taskId: 'T-002', tasksFile}, {env: sb.env});
  assert.deepEqual(list(), before, 'lease storage must not create files in projectRoot');
  assert.deepEqual(readGuardLease(sb.projectRoot, {env: sb.env}).allowedScope, ['src/search.js', 'test/search.test.js']);

  // src/search.js does not exist yet: a new in-scope file is still recognized through its real parent.
  assert.equal(sb.file(sb.at('src', 'search.js')).decision, 'allow');
  assert.equal(sb.file('src/search.js').decision, 'allow', 'relative paths resolve against the payload cwd');
  const denied = sb.file(path.join(sb.featureDir, 'design.md'), 'Edit');
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /T-002/);
  assert.match(denied.reason, /src\/search\.js/);
  assert.match(denied.reason, /三级契约协议.*只报不改/);
  assert.equal(sb.file(sb.at('brand', 'new', 'dir', 'x.js')).decision, 'deny', 'missing parents fall back to the nearest real ancestor');

  assert.equal(sb.file(path.join(sb.secondWorktree, 'src', 'other.js'), 'Edit').decision, 'allow');
  clearGuardLease(sb.projectRoot, {env: sb.env});
  assert.equal(readGuardLease(sb.projectRoot, {env: sb.env}), null);
  assert.equal(sb.file(path.join(sb.featureDir, 'design.md'), 'Edit').decision, 'allow');
});

test('a specs directory inside the project keeps its evidence writable, not the spec or its approval', t => {
  const sb = makeSandbox(t), tasksFile = path.join(sb.featureDir, 'tasks.md');
  fs.writeFileSync(tasksFile, '- [ ] T-002: x\n  - 范围: `src/a.js`\n');
  const evidence = [path.join(sb.reviews, 'todos-T-002-a1-handoff.json'), path.join(sb.reviews, 'todos-T-002-r1.md'),
    ...['.cm-status.json', 'METRICS.md', 'LESSONS.md'].map(name => sb.at('specs', name))];
  const kept = [tasksFile, path.join(sb.featureDir, 'design.md'), sb.at('specs', '.cm-specs-status'), sb.at('specs', '.cm-specs-approved.json'),
    path.join(sb.reviews, 'prd-standing-eligibility.json'),
    sb.at('specs', '2.other', 'x.md'), sb.at('specs-other', 'a.md'), sb.at('src', 'b.js')];
  sb.lease({taskId: 'T-002', tasksFile});
  for (const file of evidence) assert.equal(sb.file(file).decision, 'allow', file);
  for (const file of [...kept, sb.at('specs', '运行日志.jsonl'), path.join(sb.reviews, 'todos-T-002-baseline.json')])
    assert.equal(sb.file(file).decision, 'deny', file);
  // --allow names its files exactly.
  sb.lease({allowedScope: ['src/a.js']});
  assert.equal(sb.file(evidence[0]).decision, 'deny');
  // A specs root that is the project itself must not open the whole project.
  const feature = sb.at('1.top');
  fs.mkdirSync(feature);
  fs.writeFileSync(path.join(feature, 'tasks.md'), '- [ ] T-002: x\n  - 范围: `src/a.js`\n');
  sb.lease({taskId: 'T-002', tasksFile: path.join(feature, 'tasks.md')});
  assert.equal(sb.file(sb.at('package.json')).decision, 'deny');
  // Neither may a directory that is not a numbered feature.
  fs.mkdirSync(sb.at('src', 'odd'));
  fs.writeFileSync(sb.at('src', 'odd', 'tasks.md'), '- [ ] T-002: x\n  - 范围: `src/a.js`\n');
  sb.lease({taskId: 'T-002', tasksFile: sb.at('src', 'odd', 'tasks.md')});
  assert.equal(sb.file(sb.at('src', 'b.js')).decision, 'deny');
});

test('while a lease holds, a model cannot lift it or remove ledgers; without one it can', t => {
  const sb = makeSandbox(t), guard = 'node ~/.claude/scripts/cm-pretool-guard.mjs', leases = path.join(sb.workflowHome, 'guard-leases');
  const outside = path.join(sb.root, 'app-specs', '.reviews');
  fs.mkdirSync(outside, {recursive: true});
  const lifting = [`${guard} lease clear --project ${sb.projectRoot}`, `${guard} lease clear --project=.`, `cd src && ${guard} lease set --project .. --allow src/b.js`,
    `${guard} disable`, `CM_X=1 ${SCRIPT} disable`, `rm -rf ${leases}`, `rm ${leases}/*.json`, 'rm -rf ~/.cm-workflow', `mv ${leases} /tmp/x`, `mv -t /tmp ${leases}`,
    'rm specs/.reviews/todos-T-001-baseline.json', 'unlink specs/.cm-run.lock', 'mv specs/运行日志.jsonl /tmp/old.jsonl', `rm ${outside}/x-T-001-baseline.json`];
  for (const command of lifting) assert.equal(sb.bash(command).decision, 'allow', `no lease: ${command}`);
  sb.lease({allowedScope: ['src/a.js']});
  for (const command of lifting) {
    const verdict = sb.bash(command);
    assert.equal(verdict.decision, 'deny', command);
    assert.match(verdict.reason, /请用户在自己的终端里执行/);
  }
  for (const command of [`${guard} status`, `${guard} lease status --project .`, `${guard} lease clear --project ${sb.secondWorktree}`,
    'grep -n disable scripts/cm-pretool-guard.mjs', 'node --test scripts/cm-pretool-guard.test.mjs', 'rm src/old.js', 'mv src/a.js src/c.js', 'rm -rf dist',
    'mv src/a.js ~', 'mv src/a.js ~/', 'mv src/a.js $HOME', 'mv -t ~ src/a.js', 'echo cm-pretool-guard.mjs disable'])
    assert.equal(sb.bash(command).decision, 'allow', command);
  sb.lease({allowedScope: ['src/a.js']}, {now: () => Date.now() - 5 * 60 * 60 * 1000});
  assert.equal(sb.bash(`${guard} disable`).decision, 'allow', 'an expired lease locks nothing');
});

test('a task without a file scope, marked serial, malformed or missing never becomes a lease', t => {
  const sb = makeSandbox(t);
  const tasksFile = path.join(sb.featureDir, 'tasks.md');
  fs.writeFileSync(tasksFile, ['- [ ] T-001: 没写范围', '- [ ] T-002: 脚手架', '  - 范围: 串行', '- [ ] T-003: 写错',
    '  - 范围: `src/*.js`'].join('\n'));
  for (const [taskId, message] of [['T-001', /没有.*范围/], ['T-002', /串行/], ['T-003', /不合法/], ['T-404', /没有.*范围/]]) {
    assert.throws(() => setGuardLease({projectRoot: sb.projectRoot, mode: 'scope', taskId, tasksFile}, {env: sb.env}), message);
    assert.equal(readGuardLease(sb.projectRoot, {env: sb.env}), null);
  }
  for (const allowedScope of [[], undefined, ['../out.js'], ['src/']]) assert.throws(() => sb.lease({allowedScope}));
  for (const ttlMs of [0, -1, NaN]) assert.throws(() => sb.lease({allowedScope: ['src/a.js'], ttlMs}));
});

test('realpath containment prevents symlink escape from an allowed name, inside or outside the project', t => {
  const sb = makeSandbox(t);
  const secret = path.join(sb.featureDir, 'tasks.md');
  fs.writeFileSync(secret, '- [ ] T-001: x\n');
  fs.symlinkSync(secret, sb.at('src', 'sneaky.js'));
  fs.symlinkSync(path.join(sb.secondWorktree, 'src'), sb.at('src', 'away'));
  sb.lease({allowedScope: ['src/sneaky.js', 'src/away/x.js']});
  assert.equal(sb.file(sb.at('src', 'sneaky.js'), 'Edit').decision, 'deny');
  assert.equal(sb.file(sb.at('src', 'away', 'x.js')).decision, 'deny', 'leaving the project through a link must not lose the lease');
});

test('expired lease fails open so a crashed session never permanently locks a repository', t => {
  const sb = makeSandbox(t);
  const start = 1_000_000;
  sb.lease({allowedScope: ['src/only.js'], ttlMs: 5000}, {now: () => start});
  const other = sb.at('src', 'other.js');
  assert.equal(sb.file(other, 'Edit', {now: () => start + 1000}).decision, 'deny');
  assert.equal(sb.file(other, 'Edit', {now: () => start + 6000}).decision, 'allow');
  assert.equal(readGuardLease(sb.projectRoot, {env: sb.env, now: () => start + 6000}), null);
});

test('a corrupt lease fails open but the always-on ledger shield still holds', t => {
  const sb = makeSandbox(t);
  sb.lease({allowedScope: ['src/a.js']});
  const dir = path.join(sb.workflowHome, 'guard-leases');
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), '{ broken');
  const verdict = sb.file(sb.at('src', 'other.js'));
  assert.equal(verdict.decision, 'allow');
  assert.ok(verdict.note, 'fail-open leaves a diagnostic');
  assert.equal(sb.file(sb.at('specs', '运行日志.jsonl')).decision, 'deny');
});

test('readonly lease blocks edits, installs, snapshot updates and staging while tests still run', t => {
  const sb = makeSandbox(t);
  sb.lease({mode: 'readonly', taskId: 'QA-READONLY'});
  assert.equal(sb.file(sb.at('test', 'a.test.js'), 'Edit').decision, 'deny');
  for (const command of ['npm install vitest', 'npm ci', 'pnpm add x', 'yarn add x', 'bun install', 'npm --prefix app install',
    'pip install x', 'python3 -m pip install x', 'npx playwright test --update-snapshots', 'npx jest -u', 'pnpm exec vitest run -u',
    'CI=1 node_modules/.bin/jest --updateSnapshot', 'git add -A', 'git commit -m x', 'npm test && git add .'])
    assert.equal(sb.bash(command).decision, 'deny', `expected deny: ${command}`);
  for (const command of ['node --test scripts/cm-task-gate.test.mjs', 'npm test', 'npm run install-check', 'npx jest src',
    'git status --short', 'git diff', 'npm test > /dev/null 2>&1'])
    assert.equal(sb.bash(command).decision, 'allow', `expected allow: ${command}`);
});

test('Bash guard blocks high-certainty ledger writes with or without a lease', t => {
  const sb = makeSandbox(t);
  const commands = [
    'echo "{}" > specs/.reviews/todos-T-003-baseline.json',
    'echo x >> specs/运行日志.jsonl',
    'echo x >| "specs/.cm-run.json"',
    'echo x | tee -a specs/运行日志.jsonl',
    'cp /tmp/x specs/.reviews/.execution/run-1/state.json',
    'cp /tmp/state.json specs/.reviews/.execution/',
    'mv /tmp/.cm-run.json specs',
    "sed -i '' 's/a/b/' specs/运行日志.jsonl",
    'truncate -s 0 specs/.cm-run.lock',
    'cd specs/.reviews/.execution && echo x > state.json',
    'echo x > "$CM_WORKFLOW_HOME/guard-leases/a.json"',
    'node scripts/cm-run-analysis.mjs --json > specs/运行日志.jsonl',
  ];
  for (const command of commands) assert.equal(sb.bash(command).decision, 'deny', `expected deny: ${command}`);
  for (const command of ['cat specs/运行日志.jsonl', 'cp specs/运行日志.jsonl /tmp/log-copy.jsonl',
    'grep x specs/.cm-run.json > /tmp/out', 'echo "a > specs/运行日志.jsonl"', 'echo x > specs/.reviews/todos-T-003-a1-handoff.json',
    'git reset --hard HEAD', 'git commit -m wip --no-verify', 'npm install x'])
    assert.equal(sb.bash(command).decision, 'allow', `expected allow without a lease: ${command}`);
});

test('a scope lease blocks destructive git bypasses, only in the leased tree, and never the official gates', t => {
  const sb = makeSandbox(t);
  sb.lease({allowedScope: ['src/a.js']});
  for (const command of ['git commit -m "wip" --no-verify', 'git commit -nm wip', 'git reset --hard HEAD', 'git checkout -- src/other.js',
    'git checkout HEAD -- src/other.js', 'git restore src/a.js', 'git clean -fd', 'npm test; git reset --hard',
    `cd ${sb.root} && git -C repo reset --hard`, '(cd src; git clean --force)'])
    assert.equal(sb.bash(command).decision, 'deny', `expected deny: ${command}`);
  for (const command of [
    'node scripts/cm-task-gate.mjs check-n4 --handoff specs/.reviews/todos-T-003-a1-handoff.json',
    'node --test test/a.test.js', 'npm test', 'npm install', 'git add src/a.js', 'git commit -m "docs: explain --no-verify"',
    'git commit -m --no-verify', 'git checkout main', 'git reset --soft HEAD~1', 'git clean -n',
    "cat > /tmp/note.md <<'EOF'\ngit reset --hard\nEOF", `cd ${sb.secondWorktree} && git reset --hard`,
    `(cd ${sb.secondWorktree}) && git status`, 'echo "unterminated'])
    assert.equal(sb.bash(command).decision, 'allow', `expected allow: ${command}`);
  assert.equal(sb.bash('git reset --hard', sb.secondWorktree).decision, 'allow');
});

test('git -C names the tree that is judged, absolute, relative or under home', t => {
  const sb = makeSandbox(t);
  sb.lease({allowedScope: ['src/a.js']});
  for (const tree of [sb.projectRoot, '~/repo', '"$HOME/repo"', '. -C repo'])
    assert.equal(sb.bash(`git -C ${tree} reset --hard`, sb.root).decision, 'deny', tree);
  assert.equal(sb.bash(`git -C ${sb.secondWorktree} reset --hard`).decision, 'allow');
  assert.equal(sb.bash('((cd src && ls); git reset --hard); echo $((1))').decision, 'deny', 'two subshells are not arithmetic');
});

test('commit messages are data, whatever quotes, heredocs or commands they mention', t => {
  const sb = makeSandbox(t);
  sb.lease({allowedScope: ['src/a.js']});
  const commit = (body, flags = '') => `git commit ${flags}-m "$(cat <<'EOF'\n${body}\nEOF\n)"`;
  for (const body of ['fix: 支持 "head -n 5" 写法', '"不要用 --no-verify 提交"', '"x; git restore y"', '屏幕 6"', "it's (a", 'echo > 运行日志.jsonl']) {
    assert.deepEqual(sb.bash(commit(body)), {decision: 'allow'}, body);
    assert.equal(sb.bash(commit(body, '--no-verify ')).decision, 'deny', body);
    assert.equal(sb.bash(`${commit(body)} && git reset --hard`).decision, 'deny', body);
  }
  for (const prefix of ['x=$((1<<2))', "echo $'it\\'s'", 'cat <<< "x"', 'cat <<-EOF\n\tgit status\n\tEOF', 'echo "$(echo "a b")"',
    'echo "$(cat <<< "x"\n)"', 'echo "$(ls # it\'s\n)"', 'echo "$(echo $((1<<2))\n)"', 'echo $(( (1+2) * (3<<1) ))', '((cd src && ls); ls); echo $((1))'])
    assert.equal(sb.bash(`${prefix}\ngit reset --hard`).decision, 'deny', prefix);
});

test('sed scripts that mention a ledger are not writes to it', t => {
  const sb = makeSandbox(t);
  for (const command of ["sed -i '' 's/run.log/运行日志.jsonl/' README.md", "sed -i 's/state.json/.cm-run.json/' docs/a.md",
    "sed -i .bak 's/a/.cm-run.json/' docs/a.md", "sed -Ei .bak 's/a/.cm-run.json/' docs/a.md", "sed -i -e 's/a/.cm-run.json/' docs/a.md", "sed -i --expression 's/a/.cm-run.json/' docs/a.md", 'sed -n 1p specs/运行日志.jsonl'])
    assert.equal(sb.bash(command).decision, 'allow', command);
  for (const command of ["sed -i 's/a/b/' specs/运行日志.jsonl", "sed -i .bak 's/a/b/' specs/.cm-run.json",
    "sed -i -e 's/a/b/' specs/.cm-run.json", 'sed -i -es/a/b/ specs/.cm-run.json',
    "sed -ne p -i specs/.cm-run.json", "sed --expression 's/a/b/' --in-place specs/.cm-run.json", "sed --in-place --expression=s/a/b/ specs/.cm-run.json", "sed -i 's/a/b/' README.md specs/.cm-run.json"])
    assert.equal(sb.bash(command).decision, 'deny', command);
});

test('a linked worktree nested inside the leased checkout keeps its own rules; a submodule does not', t => {
  const sb = makeSandbox(t);
  const nested = sb.at('.claude', 'worktrees', 'wt'), submodule = sb.at('vendor', 'lib');
  for (const [dir, gitdir] of [[nested, '../../../.git/worktrees/wt'], [submodule, '../../.git/modules/lib']]) {
    fs.mkdirSync(path.join(dir, 'src'), {recursive: true});
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitdir}\n`);
  }
  sb.lease({allowedScope: ['src/a.js']});
  assert.equal(sb.file(path.join(nested, 'src', 'a.js')).decision, 'allow');
  assert.equal(sb.bash('git reset --hard', nested).decision, 'allow');
  assert.equal(sb.file(path.join(submodule, 'src', 'a.js')).decision, 'deny');
  setGuardLease({projectRoot: nested, mode: 'readonly'}, {env: sb.env});
  assert.equal(sb.file(path.join(nested, 'src', 'a.js')).decision, 'deny', 'its own lease still applies');
});

test('details: letter case, subshell cd, cp -t, prefixes, dry runs, default expiry and long scopes', t => {
  const sb = makeSandbox(t);
  assert.equal(sb.file(path.join(sb.projectRoot, 'specs', '.CM-RUN.json')).decision, 'deny');
  assert.equal(sb.bash('cp -t specs /tmp/.cm-run.json').decision, 'deny');
  assert.equal(sb.bash('cp --target-directory=specs /tmp/.cm-run.json').decision, 'deny');
  const lease = sb.lease({allowedScope: Array.from({length: 12}, (_, index) => `src/f${index}.js`)});
  assert.equal(Date.parse(lease.expiresAt) - Date.parse(lease.createdAt), 4 * 60 * 60 * 1000);
  const {reason} = sb.file(sb.at('src', 'x.js'));
  assert.match(reason, /src\/f9\.js 等 12 个文件/);
  assert.doesNotMatch(reason, /src\/f10\.js/);
  assert.equal(sb.bash(`(cd ${sb.secondWorktree}); git reset --hard`).decision, 'deny');
  for (const prefix of ['sudo', 'env A=1', 'A=1 B=2', 'command', 'if'])
    assert.equal(sb.bash(`${prefix} git reset --hard`).decision, 'deny', prefix);
  for (const command of ['git clean -nfd', 'git clean -fd --dry-run', 'git clean -n -efoo'])
    assert.equal(sb.bash(command).decision, 'allow', command);
  for (const command of ['git clean -fdx -enode_modules', 'git clean -f -e -n', 'git clean -fde -n', 'git clean -xdf'])
    assert.equal(sb.bash(command).decision, 'deny', command);
});

test('CLI hook protocol answers Claude Code and Antigravity in their own shapes', t => {
  const sb = makeSandbox(t);
  const ledger = sb.at('specs', '运行日志.jsonl'), normal = sb.at('src', 'a.js');
  const claude = file => runHook(sb, {hook_event_name: 'PreToolUse', cwd: sb.projectRoot, tool_name: 'Write', tool_input: {file_path: file}});
  const antigravity = toolCall => runHook(sb, {hookEventName: 'PreToolUse', cwd: sb.projectRoot, toolCall});

  const denied = claude(ledger);
  assert.equal(denied.status, 0);
  const {hookSpecificOutput, ...rest} = JSON.parse(denied.stdout);
  assert.deepEqual(rest, {});
  assert.equal(hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(hookSpecificOutput.permissionDecision, 'deny');
  assert.match(hookSpecificOutput.permissionDecisionReason, /账本/);
  const allowed = claude(normal);
  assert.deepEqual([allowed.status, allowed.stdout, allowed.stderr], [0, '', '']);

  for (const toolCall of [{name: 'write_file', args: {Path: ledger}}, {name: 'edit_file', args: {Path: ledger}},
    {name: 'run_command', args: {CommandLine: `echo x > ${ledger}`}}]) {
    const run = antigravity(toolCall);
    assert.equal(run.status, 0);
    const answer = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(answer).sort(), ['decision', 'reason'], 'Antigravity accepts only these keys');
    assert.equal(answer.decision, 'deny');
  }
  const passed = antigravity({name: 'write_file', args: {Path: normal}});
  assert.equal(passed.status, 0);
  assert.deepEqual(JSON.parse(passed.stdout), {}, 'an empty object keeps the normal permission checks');
});

test('bad, empty or unknown hook input exits 0, allows and leaves one diagnostic line', t => {
  const sb = makeSandbox(t);
  for (const input of ['{ bad json', '', 'null', '[]', {hook_event_name: 'PreToolUse', tool_name: 'Mystery', tool_input: {}},
    {hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {}}, {hook_event_name: 'PreToolUse', tool_name: 'Bash'}]) {
    const run = runHook(sb, input);
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.trim().split('\n').length, 1, JSON.stringify(input));
    assert.match(run.stderr, /cm-pretool-guard/);
  }
});

test('hook gives up on a stdin that never closes instead of hanging', async t => {
  const sb = makeSandbox(t);
  const silent = new Readable({read() {}});
  t.after(() => silent.destroy());
  const started = Date.now();
  assert.equal((await cli(sb, ['hook'], {input: silent})).code, 0);
  assert.ok(Date.now() - started < 4000);
});

test('a single judgement stays under 50ms on average', t => {
  const sb = makeSandbox(t);
  sb.lease({allowedScope: ['src/a.js']});
  const started = performance.now();
  for (let index = 0; index < 50; index++) sb.file(sb.at('a', 'b', 'c', 'd', 'e', `${index}.js`));
  assert.ok((performance.now() - started) / 50 < 50);
  const long = performance.now();
  for (const text of ['(( ', '$(', '"$(', '<<<']) sb.bash(text.repeat(50_000));
  assert.ok(performance.now() - long < 2000, 'pathological commands stay far below the hook timeout');
});

const userSettings = () => ({
  statusLine: {type: 'command', command: '~/.claude/statusline.sh'},
  hooks: {
    Stop: [{hooks: [{type: 'command', command: '~/.claude/hooks/reuse-check.mjs'}]}],
    PreToolUse: [{matcher: 'Bash', hooks: [{type: 'command', command: '~/custom-guard.sh'}]}],
  },
});

test('settings helpers are pure, idempotent and remove only the guard', () => {
  const initial = userSettings(), snapshot = structuredClone(initial);
  const enabled = withGuardHook(initial);
  assert.deepEqual(initial, snapshot);
  assert.equal(hasGuardHook(initial), false);
  assert.equal(hasGuardHook(enabled), true);
  assert.deepEqual(enabled.hooks.PreToolUse[0], snapshot.hooks.PreToolUse[0]);
  assert.deepEqual(enabled.hooks.PreToolUse[1], {matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash',
    hooks: [{type: 'command', command: GUARD_COMMAND, timeout: 5}]});
  assert.equal(withGuardHook(enabled).hooks.PreToolUse.length, 2);
  // An older node path is the same guard: refreshed, not duplicated.
  const stale = withGuardHook(initial, '/old/node /old/.claude/scripts/cm-pretool-guard.mjs hook');
  assert.equal(hasGuardHook(stale), true);
  assert.deepEqual(withGuardHook(stale), enabled);
  assert.deepEqual(withoutGuardHook(enabled), snapshot);
  // A user hook sharing the guard's group survives.
  const shared = structuredClone(enabled);
  shared.hooks.PreToolUse[1].hooks.push({type: 'command', command: 'mine.sh'});
  assert.deepEqual(withoutGuardHook(shared).hooks.PreToolUse[1].hooks, [{type: 'command', command: 'mine.sh'}]);
  assert.deepEqual(withoutGuardHook(withGuardHook({})), {});
  assert.throws(() => withGuardHook({hooks: {PreToolUse: 'mine'}}), /hooks/);
});

test('enable and disable preserve user settings and leave unparsable files byte-identical', async t => {
  const sb = makeSandbox(t);
  const settingsFile = path.join(sb.claudeHome, 'settings.json');
  const initial = userSettings(), read = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const original = JSON.stringify(initial, null, 2);
  fs.writeFileSync(settingsFile, original);

  const missing = await cli(sb, ['enable', '--yes']);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /install\.sh/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original, 'never wires a script that is not installed');
  fakeInstall(sb);

  const manual = await cli(sb, ['enable']);
  assert.equal(manual.code, 0);
  assert.match(manual.out, /PreToolUse/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original, 'non-interactive without --yes only prints steps');
  await cli(sb, ['enable'], {interactive: true, answer: 'n'});
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);

  assert.equal((await cli(sb, ['enable', '--yes'])).code, 0);
  assert.equal(hasGuardHook(read()), true);
  assert.deepEqual(read().statusLine, initial.statusLine);
  assert.deepEqual(read().hooks.Stop, initial.hooks.Stop);
  const command = read().hooks.PreToolUse[1].hooks[0].command;
  assert.ok(command.includes(process.execPath));
  assert.ok(command.includes(path.join(sb.claudeHome, 'scripts', 'cm-pretool-guard.mjs')));
  await cli(sb, ['enable', '--yes']);
  assert.equal(read().hooks.PreToolUse.length, 2);

  assert.equal((await cli(sb, ['disable'])).code, 0);
  assert.deepEqual(read(), initial);

  for (const broken of ['{ invalid json', '', '[]', '{"hooks":{"PreToolUse":"mine"}}']) {
    fs.writeFileSync(settingsFile, broken);
    for (const argv of [['enable', '--yes'], ['disable']]) {
      const result = await cli(sb, argv);
      assert.equal(result.code, 1);
      assert.match(result.out, /未改动/);
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), broken);
    }
  }
});

test('settings edited while the question waits are merged, and a busy lock writes nothing', async t => {
  const sb = makeSandbox(t);
  fakeInstall(sb);
  const settingsFile = path.join(sb.claudeHome, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({statusLine: {command: 'old'}}));
  const input = new Readable({read() {
    fs.writeFileSync(settingsFile, JSON.stringify({statusLine: {command: 'new'}, permissions: {allow: ['x']}}));
    this.push('y\n'); this.push(null);
  }});
  assert.equal((await cli(sb, ['enable'], {interactive: true, input})).code, 0);
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(settings.statusLine.command, 'new');
  assert.deepEqual(settings.permissions, {allow: ['x']});
  assert.equal(hasGuardHook(settings), true);

  const before = fs.readFileSync(settingsFile, 'utf8');
  fs.writeFileSync(lockPath(sb.env, settingsFile), 'other');
  const busy = await cli(sb, ['disable']);
  assert.equal(busy.code, 1);
  assert.match(busy.out, /另一个 CM 程序/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), before);
});

test('a write racing in between read and replace wins, and a linked settings.json stays a link', async t => {
  const sb = makeSandbox(t);
  fakeInstall(sb);
  const settingsFile = path.join(sb.claudeHome, 'settings.json'), real = path.join(sb.root, 'dotfiles.json');
  fs.writeFileSync(real, '{"a":1}');
  fs.symlinkSync(real, settingsFile);
  const write = fs.writeFileSync;
  const racing = t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    write(file, ...rest);
    if (String(file).endsWith('.tmp')) write(real, '{"a":2}');
  });
  const lost = await cli(sb, ['enable', '--yes']);
  racing.mock.restore();
  assert.equal(lost.code, 1);
  assert.match(lost.out, /刚被其他程序改动/);
  assert.equal(fs.readFileSync(real, 'utf8'), '{"a":2}');
  assert.equal((await cli(sb, ['enable', '--yes'])).code, 0);
  assert.ok(fs.lstatSync(settingsFile).isSymbolicLink());
  assert.equal(hasGuardHook(JSON.parse(fs.readFileSync(real, 'utf8'))), true);
});

test('lease CLI, status and print-antigravity', async t => {
  const sb = makeSandbox(t);
  fakeInstall(sb);
  const status = () => cli(sb, ['status']);
  assert.match((await status()).out, /未启用[\s\S]*没有生效中的租约/);
  const set = await cli(sb, ['lease', 'set', '--project', sb.projectRoot, '--allow', 'src/a.js', 'src/b.js', '--ttl-min', '5']);
  assert.equal(set.code, 0, set.out);
  assert.deepEqual(readGuardLease(sb.projectRoot, {env: sb.env}).allowedScope, ['src/a.js', 'src/b.js']);
  await cli(sb, ['enable', '--yes']);
  const text = (await status()).out;
  assert.match(text, /已启用/);
  assert.ok(text.includes(sb.projectRoot));
  assert.match((await cli(sb, ['lease', 'status', '--project', sb.projectRoot])).out, /src\/a\.js/);
  assert.equal((await cli(sb, ['lease', 'clear', '--project', sb.projectRoot])).code, 0);
  assert.equal(readGuardLease(sb.projectRoot, {env: sb.env}), null);
  assert.equal((await cli(sb, ['lease', 'set', '--project', sb.projectRoot, '--mode', 'readonly'])).code, 0);
  assert.equal(readGuardLease(sb.projectRoot, {env: sb.env}).mode, 'readonly');

  const printed = await cli(sb, ['print-antigravity']), snippet = JSON.parse(printed.out);
  assert.match(printed.err, /实验性.*没有在真实 Antigravity 里验证/);
  const [entry] = snippet['cm-pretool-guard'].PreToolUse;
  for (const name of ['write_file', 'edit_file', 'run_command']) assert.match(name, new RegExp(entry.matcher));
  assert.match(entry.hooks[0].command, /cm-pretool-guard\.mjs["']? hook$/);
  for (const argv of [[], ['nope'], ['lease', 'set'], ['lease', 'set', '--project', sb.projectRoot], ['enable', '--wat']])
    assert.notEqual((await cli(sb, argv)).code, 0);
});
