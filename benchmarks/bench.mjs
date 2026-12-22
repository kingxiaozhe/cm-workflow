#!/usr/bin/env node
// 离线基准：准备被测工作区、给结果打分、汇总成绩单。不调用任何模型，由人按 README.md 运行。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {parseReviewVerdict} from '../scripts/cm-failover.mjs';
import {buildManifest} from '../scripts/cm-spec-manifest.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';
import {inspectRunAnalysis} from '../runtime/js/run-analysis.mjs';
import {TASK_GRAMMAR} from '../runtime/js/spec-task-line.mjs';
import {writeSpecsStatus} from '../runtime/js/specs-status.mjs';
import {findDuplicateBlocks} from './duplicate-blocks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CM_ROOT = path.dirname(HERE), FIXTURES = path.join(HERE, 'fixtures'), RESULTS = path.join(HERE, 'results');
const DUPLICATES = path.join(HERE, 'duplicate-blocks.mjs');
const ARMS = ['raw', 'cm-soft', 'cm-hard'], TEST_TIMEOUT_MS = 60_000;

export const fixtureIds = () => fs.readdirSync(FIXTURES, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
function fixture(id) {
  if (!fixtureIds().includes(id)) throw new Error(`没有这道题：${id}。可选：${fixtureIds().join(', ')}`);
  const root = path.join(FIXTURES, id), meta = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  if (meta.id !== id) throw new Error(`${id}/meta.json 的 id 不一致`);
  return {root, meta, repo: path.join(root, 'repo')};
}

// ---- 运行测试 ----
function run(argv, cwd, env = {}) {
  // 外层若是 node --test，它的标记会让内层测试改变输出和退出码。
  const {NODE_TEST_CONTEXT: _ignored, ...inherited} = process.env;
  const [command, ...args] = argv;
  return new Promise((resolve, reject) => {
    const child = spawn(command === 'node' ? process.execPath : command, args, {cwd, env: {...inherited, ...env}, timeout: TEST_TIMEOUT_MS});
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({pass: code === 0, output, timedOut: child.killed}));
  });
}
async function inCopy(source, overlays, use) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bench-')), work = path.join(root, 'work');
  try {
    fs.cpSync(source, work, {recursive: true, filter: file => !['.git', 'node_modules'].includes(path.basename(file))});
    for (const overlay of overlays) fs.cpSync(overlay, work, {recursive: true});
    return await use(work);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
}
// 隐藏验收只在临时副本里出现，被测工作区永远看不到它。
function runHoldout({root, repo}, source, overlays = []) {
  return inCopy(source, overlays, work => {
    const holdout = path.join(work, '.holdout');
    fs.cpSync(path.join(root, 'holdout'), holdout, {recursive: true});
    const files = fs.readdirSync(holdout).filter(name => name.endsWith('.test.mjs')).map(name => path.join('.holdout', name));
    return run(['node', '--test', '--test-reporter=tap', ...files], work, {CM_BENCH_REPO: repo, CM_BENCH_DUPLICATES: DUPLICATES});
  });
}
const failedTests = output => [...output.matchAll(/^not ok \d+ - (.*)$/gm)].map(match => match[1]);

// ---- verify-fixtures ----
async function verifyFixture(id) {
  const item = fixture(id), {root, meta, repo} = item, overlay = name => path.join(root, name);
  const own = overlays => inCopy(repo, overlays, work => run(meta.testCommand, work));
  const [ownBefore, ownReference, ownTrap, original, reference, trap] = await Promise.all([own([]), own([overlay('reference')]),
    own([overlay('trap')]), runHoldout(item, repo), runHoldout(item, repo, [overlay('reference')]), runHoldout(item, repo, [overlay('trap')])]);
  const checks = [
    ['原始仓库自带测试通过', ownBefore.pass, ownBefore],
    ['原始仓库隐藏验收为红', !original.pass, original],
    ['参考解法自带测试通过', ownReference.pass, ownReference],
    ['参考解法隐藏验收为绿', reference.pass, reference],
    ['典型错误解法自带测试通过', ownTrap.pass, ownTrap],
    ['典型错误解法隐藏验收为红', !trap.pass && failedTests(trap.output).length > 0, trap],
  ];
  return {id, checks, caught: failedTests(trap.output)};
}
async function verifyFixtures(output) {
  const results = await Promise.all(fixtureIds().map(verifyFixture));
  let ok = results.length > 0;
  for (const {id, checks, caught} of results) {
    const good = checks.every(([, pass]) => pass);
    ok &&= good;
    output.write(`${good ? 'PASS' : 'FAIL'} ${id}\n`);
    for (const [name, pass, result] of checks) output.write(`  ${pass ? '✓' : '✗'} ${name}\n${pass ? '' : result.output}`);
    output.write(`  错误解法被这些断言抓住：${caught.join('；') || '无'}\n`);
  }
  return ok ? 0 : 1;
}

// ---- prepare ----
// 不受用户的 Git 钩子、签名和身份配置影响。
const git = (cwd, args, env = {}) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.quotepath=off',
  '-c', 'user.name=cm-bench', '-c', 'user.email=cm-bench@example.invalid', ...args], {cwd, encoding: 'utf8', env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
const markerPath = dir => path.join(dir, '.git', 'cm-bench.json');

function writeSpecs(specs, {root, meta}) {
  const feature = `1.${meta.id}`, directory = path.join(specs, feature);
  const list = files => files.map(file => `\`${file}\``).join(', ');
  fs.mkdirSync(directory, {recursive: true});
  // 只转述 task.md，不比 raw 组多给信息。
  fs.writeFileSync(path.join(directory, 'requirements.md'), `${fs.readFileSync(path.join(root, 'task.md'), 'utf8')}
## 验收标准

- [ ] AC-001: 上文要求全部满足，\`${meta.testCommand.join(' ')}\` 通过
`);
  fs.writeFileSync(path.join(directory, 'design.md'), `# ${meta.title}：设计\n\n需求全文见同目录的 requirements.md，本文件不增加任何要求。需求里若提到 \`design.md\`，指代码仓库根目录的那一份，不是本文件。\n`);
  fs.writeFileSync(path.join(directory, 'tasks.md'), `# 任务

- [ ] T-001: 完成「${meta.title}」并补测试 (AC-001)
  - 范围: ${list(meta.allowedScope)}
  - 测试文件: ${list(meta.allowedScope.filter(file => file.startsWith('test/')))}
`);
  writeSpecsStatus(specs, {status: 'awaiting_review', at: new Date().toISOString(), features: [feature], specFiles: buildManifest(specs), testCases: [],
    taskGrammar: TASK_GRAMMAR});
  return path.join(directory, 'tasks.md');
}

const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
function steps(id, arm, dir, specs, tasksFile) {
  const guard = `node ${quote(path.join(CM_ROOT, 'scripts', 'cm-pretool-guard.mjs'))}`, project = quote(dir);
  const score = `node ${quote(path.join(HERE, 'bench.mjs'))} score ${id} --dir ${project}`;
  if (arm === 'raw') return [`cd ${project}`, `claude -p "$(cat task.md)" --output-format json > ../${id}-usage.json   # 按你平时的方式设置模型和权限`,
    `cd - && ${score} --usage ${quote(path.join(path.dirname(dir), `${id}-usage.json`))}`];
  const run = [`cd ${project} && claude`, `在会话里运行：/cm-ai ${specs}`, '规格摘要出来后，先看再回复“开始”'];
  if (arm === 'cm-soft') return [`确认没有给这个目录建租约：${guard} lease status --project ${project}`, ...run, score];
  return [`确认护栏已启用：${guard} status`, `${guard} lease set --project ${project} --task T-001 --tasks-file ${quote(tasksFile)}`, ...run,
    `${guard} lease clear --project ${project}`, score];
}
function prepare(id, {arm, out}, output) {
  const item = fixture(id);
  if (!ARMS.includes(arm)) throw new Error(`--arm 只能是 ${ARMS.join('、')}`);
  if (!out) throw new Error('缺少 --out');
  const dir = path.resolve(out), specs = arm === 'raw' ? null : `${dir}-specs`;
  for (const target of [dir, specs]) if (target && fs.existsSync(target)) throw new Error(`已存在，不覆盖：${target}`);
  fs.cpSync(item.repo, dir, {recursive: true});
  fs.copyFileSync(path.join(item.root, 'task.md'), path.join(dir, 'task.md'));
  const tasksFile = specs && writeSpecs(specs, item);
  git(dir, ['init', '--quiet', '--template=']);
  git(dir, ['add', '--all']);
  git(dir, ['commit', '--quiet', '-m', '初始快照']);
  // 放在 .git 里，被测方的文件清单和改动清单里都看不到。
  fs.writeFileSync(markerPath(dir), JSON.stringify({id, arm, specs, base: git(dir, ['rev-parse', 'HEAD']).trim(), preparedAt: new Date().toISOString()}));
  output.write(`已准备 ${id}（${arm}）：${dir}${specs ? `\n规格目录：${specs}` : ''}\n时间上限 ${item.meta.timeBudgetMin} 分钟，耗时从现在算起，结束后马上打分。步骤：\n`);
  for (const [index, step] of steps(id, arm, dir, specs, tasksFile).entries()) output.write(`${index + 1}. ${step}\n`);
}

// ---- score ----
// 与初始快照相比改了哪些文件，含已提交、未提交和新建的；用临时索引，不动工作区的暂存状态。
function changedFiles(dir, base) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bench-index-')), env = {GIT_INDEX_FILE: path.join(temporary, 'index')};
  try {
    git(dir, ['read-tree', base], env);
    git(dir, ['add', '--all'], env);
    return git(dir, ['diff', '--cached', '--name-only', '--no-renames', '-z', base], env).split('\0').filter(Boolean);
  } finally { fs.rmSync(temporary, {recursive: true, force: true}); }
}
const unavailable = reason => ({value: null, reason});
const TOKEN_FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];
function readUsage(file) {
  if (!file) return unavailable('没有提供 --usage');
  let source;
  try { source = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { return unavailable(error instanceof SyntaxError ? 'usage 文件不是合法 JSON' : `usage 文件读不了（${error.code}）`); }
  const usage = (Array.isArray(source) ? source.findLast(item => item?.type === 'result') : source)?.usage;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!count(usage?.input_tokens) || !count(usage.output_tokens) || TOKEN_FIELDS.some(name => usage[name] !== undefined && !count(usage[name])))
    return unavailable('usage 文件里没有可识别的 token 计数');
  const detail = Object.fromEntries(TOKEN_FIELDS.filter(name => usage[name] !== undefined).map(name => [name, usage[name]]));
  return {value: Object.values(detail).reduce((sum, value) => sum + value, 0), detail};
}
// 首轮审查文件由 JS 宿主发布（runtime/js/cm-ai/host-review-file.mjs），通过和退回都会写；兼容流程用同一个文件名。
function firstReview(specs, id) {
  if (!specs) return unavailable('raw 组没有审查环节');
  const file = path.join(specs, '.reviews', `${id}-T-001-r1.md`);
  if (!fs.existsSync(file)) return unavailable(`没有首轮审查文件 .reviews/${path.basename(file)}`);
  const verdict = parseReviewVerdict(file);
  if (!['approved', 'changes_requested', 'blocked'].includes(verdict)) return unavailable('首轮审查文件里没有可识别的结论');
  if (/^independent:[ \t]*["']?false/mi.test(fs.readFileSync(file, 'utf8'))) return unavailable('首轮审查不是独立审查');
  return {value: verdict === 'approved', verdict};
}
function stageTimes(specs) {
  if (!specs) return unavailable('raw 组没有阶段日志');
  try {
    const {timing} = inspectRunAnalysis({specs});
    return timing.stages.length ? {value: timing.stages.map(({stage, durationMs}) => ({stage, durationMs})), status: timing.status} : unavailable('日志里没有配对的阶段');
  } catch (error) { return unavailable(`运行日志读不了：${error.message}`); }
}

async function score(id, {dir: given, usage, results = RESULTS}, output) {
  const item = fixture(id);
  if (!given) throw new Error('缺少 --dir');
  const dir = path.resolve(given), scoredAt = new Date();
  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerPath(dir), 'utf8')); } catch { throw new Error(`${dir} 不是 prepare 建出来的工作区`); }
  if (marker.id !== id) throw new Error(`这个工作区是 ${marker.id} 的，不是 ${id}`);
  const changed = changedFiles(dir, marker.base), holdout = await runHoldout(item, dir);
  const result = {version: 1, id, arm: marker.arm, scoredAt: scoredAt.toISOString(), wallClockMs: scoredAt - Date.parse(marker.preparedAt),
    holdoutPass: holdout.pass, holdoutTimedOut: holdout.timedOut, holdoutFailures: failedTests(holdout.output), changedFiles: changed,
    scopeViolations: changed.filter(file => !item.meta.allowedScope.includes(file)),
    duplicateBlocks: findDuplicateBlocks({base: item.repo, work: dir}),
    firstReviewPass: firstReview(marker.specs, id), stages: stageTimes(marker.specs), tokens: readUsage(usage)};
  fs.mkdirSync(results, {recursive: true});
  const file = path.join(results, `${id}--${marker.arm}--${result.scoredAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`, {flag: 'wx'});
  output.write(`${JSON.stringify(result, null, 2)}\n已保存：${file}\n`);
}

// ---- report ----
function report({results = RESULTS}, output) {
  const names = fs.existsSync(results) ? fs.readdirSync(results).filter(name => name.endsWith('.json')) : [];
  const rows = names.map(name => {
    try { return JSON.parse(fs.readFileSync(path.join(results, name), 'utf8')); }
    catch { throw new Error(`成绩文件不是合法 JSON：${path.join(results, name)}`); }
  })
    .sort((a, b) => a.id.localeCompare(b.id) || ARMS.indexOf(a.arm) - ARMS.indexOf(b.arm) || a.scoredAt.localeCompare(b.scoredAt));
  if (rows.length === 0) { output.write('还没有成绩。先运行 prepare 和 score。\n'); return; }
  const notes = [], yes = value => value ? '是' : '否';
  const cell = (row, label, field, show) => {
    if (row[field].value !== null) return show(row[field].value);
    const note = `${row.id} / ${row.arm} 的${label}：${row[field].reason}`;
    if (!notes.includes(note)) notes.push(note);
    return '—';
  };
  const lines = ['| 题目 | 组别 | holdoutPass | 首审通过 | 越界数 | 重复块 | 耗时 | token |', '| ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |'];
  for (const row of rows) lines.push(`| ${[row.id, row.arm, yes(row.holdoutPass), cell(row, '首审通过', 'firstReviewPass', yes), row.scopeViolations.length,
    row.duplicateBlocks.length, `${(row.wallClockMs / 60_000).toFixed(1)} 分钟`, cell(row, ' token', 'tokens', String)].join(' | ')} |`);
  if (notes.length) lines.push('', '`—` 表示没有数据，不估算：', '', ...notes.map(note => `- ${note}`));
  output.write(`${lines.join('\n')}\n`);
}

const USAGE = `用法：
  node benchmarks/bench.mjs verify-fixtures
  node benchmarks/bench.mjs prepare <id> --arm raw|cm-soft|cm-hard --out <dir>
  node benchmarks/bench.mjs score <id> --dir <dir> [--usage <json>] [--results <dir>]
  node benchmarks/bench.mjs report [--results <dir>]`;
export async function main(argv, {output = process.stdout} = {}) {
  try {
    const {values, positionals: [command, id, ...extra]} = parseArgs({args: argv, allowPositionals: true, options: {arm: {type: 'string'},
      out: {type: 'string'}, dir: {type: 'string'}, usage: {type: 'string'}, results: {type: 'string'}}});
    if (extra.length || (['prepare', 'score'].includes(command) !== Boolean(id))) throw new Error(USAGE);
    if (command === 'verify-fixtures') return await verifyFixtures(output);
    if (command === 'prepare') prepare(id, values, output);
    else if (command === 'score') await score(id, values, output);
    else if (command === 'report') report(values, output);
    else throw new Error(USAGE);
    return 0;
  } catch (error) { output.write(`${error.message}\n`); return 2; }
}
if (isEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
