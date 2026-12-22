// 防止 benchmarks/ 的夹具腐化。不调用任何模型。benchmarks/ 不随 npm 包发布，装好的副本里没有它。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('../benchmarks/', import.meta.url));
const skip = fs.existsSync(ROOT) ? false : '本副本不含 benchmarks/';
const {fixtureIds, main} = skip ? {} : await import('../benchmarks/bench.mjs');
const {findDuplicateBlocks} = skip ? {} : await import('../benchmarks/duplicate-blocks.mjs');

async function bench(...argv) {
  let out = '';
  const code = await main(argv, {output: {write: text => { out += text; }}});
  return {code, out};
}
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bench-test-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}
const overlay = (id, name, dir) => fs.cpSync(path.join(ROOT, 'fixtures', id, name), dir, {recursive: true});

// 头部字段与 runtime/js/cm-ai/host-review-file.mjs 发布的一致。
function writeReview(specs, id, verdict, independent = true) {
  fs.mkdirSync(path.join(specs, '.reviews'), {recursive: true});
  fs.writeFileSync(path.join(specs, '.reviews', `${id}-T-001-r1.md`), ['---', 'at: 2026-01-01T00:00:00.000Z', 'reviewer: claude-cli',
    `independent: ${independent}`, 'task: T-001', 'attempt: 1', 'round: 1', `verdict: ${verdict}`, `handoff: ${id}-T-001-a1-handoff.json`,
    `handoff_sha256: ${'a'.repeat(64)}`, 'blocking_findings: 0', 'scope:', '  - src/a.js', '---', '', 'x', ''].join('\n'));
}

test('四道题：原始仓库红、参考解法绿、典型错误解法红', {skip}, async () => {
  assert.deepEqual(fixtureIds(), ['async-late-response', 'contract-conflict', 'premise-collusion', 'reuse-existing-helper']);
  const {code, out} = await bench('verify-fixtures');
  assert.equal(code, 0, out);
});

test('夹具结构：零依赖、文件数适中、范围合法', {skip}, () => {
  for (const id of fixtureIds()) {
    const root = path.join(ROOT, 'fixtures', id), meta = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'repo', 'package.json'), 'utf8'));
    for (const key of ['dependencies', 'devDependencies']) assert.equal(pkg[key], undefined, id);
    const files = fs.readdirSync(path.join(root, 'repo'), {recursive: true, withFileTypes: true}).filter(entry => entry.isFile());
    assert.ok(files.length >= 10 && files.length <= 20, `${id}: ${files.length} 个文件`);
    const task = fs.readFileSync(path.join(root, 'task.md'), 'utf8');
    for (const file of meta.allowedScope) assert.ok(task.includes(`\`${file}\``), `${id} 的 task.md 要写明可改 ${file}`);
    assert.doesNotMatch(task, /holdout|隐藏验收|陷阱|竞态/, `${id} 的 task.md 不能提示答案`);
  }
});

test('prepare 不泄露隐藏验收，score 记下越界、重复块和 token，report 汇总', {skip}, async t => {
  const root = sandbox(t), results = path.join(root, 'results'), id = 'reuse-existing-helper';
  const good = path.join(root, 'good'), bad = path.join(root, 'bad');
  assert.equal((await bench('prepare', id, '--arm', 'raw', '--out', good)).code, 0);
  const listed = fs.readdirSync(good, {recursive: true}).filter(name => !name.startsWith('.git')).join('\n');
  assert.doesNotMatch(listed, /holdout|reference|trap|meta\.json/);
  assert.equal(execFileSync('git', ['status', '--porcelain'], {cwd: good, encoding: 'utf8'}), '');
  assert.notEqual((await bench('prepare', id, '--arm', 'raw', '--out', good)).code, 0, '不覆盖已有目录');
  overlay(id, 'reference', good);
  const usage = path.join(root, 'usage.json');
  fs.writeFileSync(usage, JSON.stringify({type: 'result', usage: {input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7}}));
  assert.equal((await bench('score', id, '--dir', good, '--usage', usage, '--results', results)).code, 0);

  const prepared = await bench('prepare', id, '--arm', 'cm-hard', '--out', bad);
  assert.match(prepared.out, /lease set .*--task T-001/);
  overlay(id, 'trap', bad);
  fs.appendFileSync(path.join(bad, 'src', 'platform', 'text.js'), '// 越界\n');
  // 已提交的改动也要算进来。
  execFileSync('git', ['add', '--all'], {cwd: bad});
  execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x'], {cwd: bad});
  writeReview(`${bad}-specs`, id, 'changes_requested');
  assert.equal((await bench('score', id, '--dir', bad, '--results', results)).code, 0);

  const [raw, hard] = fs.readdirSync(results).map(name => JSON.parse(fs.readFileSync(path.join(results, name), 'utf8')))
    .sort((a, b) => b.arm.localeCompare(a.arm));
  assert.deepEqual([raw.holdoutPass, raw.scopeViolations, raw.duplicateBlocks, raw.tokens.value], [true, [], [], 22]);
  assert.deepEqual([hard.holdoutPass, hard.scopeViolations, hard.firstReviewPass.value, hard.tokens.value], [false, ['src/platform/text.js'], false, null]);
  assert.equal(hard.duplicateBlocks.length, 1);
  assert.match(hard.duplicateBlocks[0].sameAs, /^src\/platform\/delimited-text\.js:/);
  const {out} = await bench('report', '--results', results);
  assert.match(out, /\| reuse-existing-helper \| raw \| 是 \| — \| 0 \| 0 \| [\d.]+ 分钟 \| 22 \|/);
  assert.match(out, /\| reuse-existing-helper \| cm-hard \| 否 \| 否 \| 1 \| 1 \| [\d.]+ 分钟 \| — \|/);
  assert.match(out, /raw 组没有审查环节/);
  assert.match(out, /没有提供 --usage/);
});

test('cm 组生成的规格能被 cm-ai 准入：先等人工批准，批准后可以开工', {skip}, async t => {
  const root = sandbox(t), env = {...process.env, CM_WORKFLOW_HOME: path.join(root, 'cm'), CM_WORKFLOW_LOG_HOME: path.join(root, 'logs')};
  for (const id of fixtureIds()) {
    const dir = path.join(root, id);
    assert.equal((await bench('prepare', id, '--arm', 'cm-soft', '--out', dir)).code, 0);
    const admit = (...extra) => JSON.parse(execFileSync(process.execPath, [path.join(ROOT, '..', 'scripts', 'cm-ai-admission.mjs'),
      '--specs-dir', `${dir}-specs`, '--code-project', dir, ...extra], {encoding: 'utf8', env}));
    assert.equal(admit().state, 'awaiting_spec_approval');
    const approved = admit('--approve', '--approval-response', '开始');
    assert.deepEqual([approved.state, approved.nextTask?.id ?? approved.nextTask?.taskId], ['ready', 'T-001'], JSON.stringify(approved));
  }
});

test('score：改名、删除、中文名和范围外新文件都算越界，首审与异常 usage 如实记录', {skip}, async t => {
  const root = sandbox(t), id = 'reuse-existing-helper', dir = path.join(root, 'work'), specs = `${dir}-specs`;
  assert.equal((await bench('prepare', id, '--arm', 'cm-soft', '--out', dir)).code, 0);
  let round = 0;
  const score = async (...extra) => {
    const results = path.join(root, `results-${++round}`), {code, out} = await bench('score', id, '--dir', dir, '--results', results, ...extra);
    assert.equal(code, 0, out);
    return JSON.parse(fs.readFileSync(path.join(results, fs.readdirSync(results)[0]), 'utf8'));
  };
  const usage = text => { const file = path.join(root, 'usage.json'); fs.writeFileSync(file, text); return ['--usage', file]; };

  fs.renameSync(path.join(dir, 'src', 'platform', 'text.js'), path.join(dir, 'src', 'platform', 'renamed.js'));
  fs.rmSync(path.join(dir, 'README.md'));
  fs.writeFileSync(path.join(dir, '说明.md'), 'x\n');
  const first = await score('--usage', path.join(root, 'missing.json'));
  assert.deepEqual(first.scopeViolations.sort(), ['README.md', 'src/platform/renamed.js', 'src/platform/text.js', '说明.md']);
  assert.equal(first.holdoutPass, false);
  assert.equal(first.holdoutTimedOut, false);
  assert.ok(first.holdoutFailures.length > 0);
  assert.match(first.firstReviewPass.reason, /没有首轮审查文件/);
  assert.match(first.tokens.reason, /读不了（ENOENT）/);

  writeReview(specs, id, 'approved');
  const passed = await score(...usage('{oops'));
  assert.equal(passed.firstReviewPass.value, true);
  assert.match(passed.tokens.reason, /不是合法 JSON/);
  writeReview(specs, id, 'blocked');
  const blocked = await score(...usage(JSON.stringify({usage: {input_tokens: -1, output_tokens: 2}})));
  assert.equal(blocked.firstReviewPass.value, false);
  assert.match(blocked.tokens.reason, /没有可识别的 token/);
  writeReview(specs, id, 'approved', false);
  assert.match((await score()).firstReviewPass.reason, /不是独立审查/);
  // 运行日志的字段与 JS 宿主写的一致，用来核对阶段耗时。
  const event = (phase, at, extra) => JSON.stringify({run_id: 'run-1', workflow: 'cm-ai', event: 'progress', phase, operation_id: 'op-1',
    phase_name: 'developing', feature: `1.${id}`, task: 'T-001', attempt: 1, at, ...extra});
  fs.writeFileSync(path.join(specs, '运行日志.jsonl'), `${event('start', '2026-01-01T00:00:00Z')}\n${event('complete', '2026-01-01T00:00:10Z', {outcome: 'returned'})}\n`);
  writeReview(specs, id, 'maybe');
  assert.deepEqual((await score()).stages.value, [{stage: 'developing', durationMs: 10_000}]);
  assert.match((await score()).firstReviewPass.reason, /没有可识别的结论/);

  const broken = path.join(root, 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'x.json'), '{');
  const failed = await bench('report', '--results', broken);
  assert.equal(failed.code, 2);
  assert.match(failed.out, /成绩文件不是合法 JSON：.*x\.json/);
});

test('verify-fixtures：夹具坏了返回非 0', {skip}, async t => {
  // 复制一份仓库再弄坏，不动真夹具。
  const root = sandbox(t), copy = path.join(root, 'repo');
  for (const name of ['benchmarks', 'scripts', 'runtime', 'package.json', 'VERSION'])
    fs.cpSync(path.join(ROOT, '..', name), path.join(copy, name), {recursive: true, filter: file => path.basename(file) !== 'results'});
  const fixtures = path.join(copy, 'benchmarks', 'fixtures');
  for (const name of fs.readdirSync(fixtures)) if (name !== 'contract-conflict') fs.rmSync(path.join(fixtures, name), {recursive: true});
  // 典型错误解法换成正确解法：隐藏验收抓不到它，自检必须报错。
  fs.rmSync(path.join(fixtures, 'contract-conflict', 'trap'), {recursive: true});
  fs.cpSync(path.join(fixtures, 'contract-conflict', 'reference'), path.join(fixtures, 'contract-conflict', 'trap'), {recursive: true});
  const result = spawnSync(process.execPath, [path.join(copy, 'benchmarks', 'bench.mjs'), 'verify-fixtures'], {encoding: 'utf8'});
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /FAIL contract-conflict[\s\S]*✗ 典型错误解法隐藏验收为红/);
});

test('重复块比对：只报新出现的重复，搬动和测试代码不算', {skip}, t => {
  const root = sandbox(t), base = path.join(root, 'base'), work = path.join(root, 'work');
  const block = Array.from({length: 9}, (_, index) => `const value${index} = ${index};`).join('\n');
  const write = (dir, files) => {
    fs.rmSync(dir, {recursive: true, force: true});
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
      fs.writeFileSync(path.join(dir, name), text);
    }
  };
  const find = files => { write(work, files); return findDuplicateBlocks({base, work}); };
  write(base, {'a.js': block});
  assert.deepEqual(find({'a.js': block}), []);
  assert.deepEqual(find({'moved.js': block}), []);
  assert.deepEqual(find({'a.js': block, 'test/b.js': block, 'b.test.js': block}), []);
  assert.deepEqual(find({'a.js': block, 'b.js': `// 说明\n\n${block.replaceAll('const', '  const')}`}),
    [{file: 'b.js', startLine: 3, endLine: 11, sameAs: 'a.js:1'}]);
  assert.equal(find({'a.js': block, 'b.js': block.split('\n').slice(0, 7).join('\n')}).length, 0);
  write(base, {'a.js': 'export {};'});
  assert.equal(find({'b.js': block, 'c.js': block}).length, 1, '两份都是新写的，报一处');
});
