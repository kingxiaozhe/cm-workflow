// Source text and registration checks only; no model is called. The rules in the
// entry have no program gate behind them, so each one is pinned here instead.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const skill = () => read('skills/cm-fast/SKILL.md');
const lines = text => text.trimEnd().split('\n');
// One numbered section of the entry, so a rule cannot pass by appearing elsewhere.
const section = number => {
  const found = skill().split(/^(?=## )/m).find(part => part.startsWith(`## ${number}. `));
  assert.ok(found, `正文缺少第 ${number} 节`);
  return found;
};
const has = (text, phrases) => {
  for (const phrase of phrases) assert.ok(text.includes(phrase), `正文缺少：${phrase}`);
};
const row = (text, name) => {
  const found = lines(text).find(line => line.startsWith(`| ${name} |`));
  assert.ok(found, `转走条件表缺少：${name}`);
  return found;
};

test('TC-001 entry and thin alias are discoverable and opt-in only', () => {
  const [, description] = skill().match(/^---\nname: cm-fast\ndescription: ([^\n]+)\n---\n/);
  has(description, ['试用', '只在用户明确点名 cm-fast 时使用', 'cm-fix', 'cm-prd']);
  const alias = read('compat/claude-commands/cm-fast.md');
  assert.ok(lines(alias).length <= 8);
  has(alias, ['skills/cm-fast/SKILL.md', '$ARGUMENTS']);
});

test('TC-002 entry stays short and runs without a host', () => {
  assert.ok(lines(skill()).length <= 120, 'cm-fast 正文超过 120 行');
  has(skill(), ['不启动宿主或驾驶员', '不建运行存档', '不写规格、审批位或审查凭证']);
  assert.doesNotMatch(skill(), /\bcm-[a-z0-9-]+\.(?:mjs|py)\b/);
});

test('TC-003 a small feature waits once, a bug fix does not', () => {
  has(section(2), ['然后等用户点头', '写着「已确认」也照样停', '修 bug 不停，直接做']);
});

test('TC-004 every exit condition, destination and safe-parking rule is stated', () => {
  const scope = section(1);
  has(scope, ['只接修 bug 和小功能', '只做第一件', '读项目规则，搜清楚牵连的代码、文案和测试',
    '记下 `git status` 里原有的改动，它们不属于这次任务', '有迹象但拿不准就问用户', '开工前命中就不动手；做到一半命中就停', '不算授权', '未核对是否有流程在管']);
  has(row(scope, '高风险'), ['钱', '登录与权限', '密钥', '数据迁移或删除', '对外接口不兼容']);
  has(row(scope, '改动大'), ['超过 5 个']);
  has(row(scope, '复现不了或查不出'), ['3 个不同场景', '3 个假设']);
  has(row(scope, '改不好'), ['改了 3 次', '审查和最后验证后的返工也算在内']);
  has(row(scope, '已有流程在管'), ['没结束的 cm 任务', '已批准的规格']);
  has(scope, ['bug 去 `cm-fix`', '功能去 `cm-prd`', '回到那个流程', '不替用户启动',
    '没有原有的已暂存内容，自己改的文件里也没混着原有改动',
    'git --literal-pathspecs reset -q -- {自己改的文件}', 'git --literal-pathspecs stash push -u -m "cm-fast: {简述}" -- {自己改的文件}', '改名的写新旧两个路径',
    '被忽略规则命中的新文件不放进列表，单独列给用户', '列表因此为空时两条命令都不跑', '`git stash show --include-untracked --name-only` 核对只收了自己的文件', '没清干净就如实说明',
    '其余情况：一个文件都不存', '列出自己改了哪些文件和哪些行',
    '写文件被本机的钩子或权限拒绝时，停下告诉用户，不换别的方式写']);
});

test('TC-005 evidence first, failing test first, smallest change', () => {
  has(section(3), ['先真实复现', '没有运行证据的猜测不算', '动手前把第 5 节要跑的检查先跑一遍', '类型检查、规范检查、相关旧测试', '记下改动前就有的失败和报错',
    '先写会失败的测试', '确认它因为正确的原因失败', '最小改动', '只跑相关测试', '不为了通过而删改或放宽旧断言']);
});

test('TC-006 independent review cannot be skipped', () => {
  has(section(4), ['独立审查（不能省）', '再小的改动也要审', '不重复做', '全新上下文、只读的审查者',
    '只给三样：需求原话、这次的改动', '测试命令', '不给自己的结论和倾向',
    '涉及安全、丢数据、悄悄失败、违反明文规则的，一律算阻断',
    '保存或写入还没完成时用户接着操作', '旧数据还能不能正常打开和保存',
    '改完再派一个全新上下文的审查者看修过的部分', '最多两轮', '第二轮仍有阻断就停下，把问题交给用户定',
    '还没用过第二轮就按第二轮改，用过了就停下交给用户', '审查通过后又改了产品代码', '也让审查者再看那几行', '派不出独立审查者就停下说明，不自己顶替']);
});

test('TC-007 final verification and commit boundary', () => {
  has(section(5), ['合并前有云端全量测试的，本机不再全跑；没有的，本机全量跑一次', '实际走一遍', '走不了的写明没走',
    '就回到第 3 节改，改完按第 4 节第 5 条复看', '只有第 3 节动手前就记下的同一处、同样的报错，才算原有失败',
    '这次引起的失败没解决，或分不清是不是原有的，就不提交，按「改不好」停下', '不为了分辨去复制目录、切换提交或撤改动',
    '在主分支或不在任何分支上时先建分支', '用 `git show --stat` 核对只有自己的文件，再用 `git status` 核对', '项目规则不让提交的就留着不提交', '默认只提交到本地',
    'git --literal-pathspecs add -- {新文件}', 'git --literal-pathspecs commit -m "{说明}" -- {自己改的文件}', '改名和删除的要带上旧路径', '列表为空就不提交',
    '混着原有改动时整个不提交', '推送、合并、发布要有用户或项目规则的明确授权']);
  has(section(6), ['没验证或留着的问题', '这次用时', '失败和卡点写在最前面']);
});

test('TC-008 registrations that no other check covers name the entry', () => {
  const readme = read('README.md');
  assert.equal(lines(readme).filter(line => line.startsWith('|') && line.includes('`$cm-fast')).length, 1, 'README 选择命令表');
  assert.equal(lines(readme).filter(line => /^├── cm-fast\/ /.test(line)).length, 1, 'README 目录树');
  assert.ok(readme.includes('以下是十三个核心入口'));
  const guide = lines(read('docs/user-guide.md')).filter(line => line.startsWith('|') && line.includes('cm-fast'));
  assert.equal(guide.length, 2, '使用手册两张入口表各一行');
  assert.equal(guide.filter(line => line.startsWith('| `cm-fast` |')).length, 1, '使用手册点名方式表');
  assert.ok(read('docs/architecture.md').includes('`cm-fast` is'));
  const entries = lines(read('skills/cm-check/SKILL.md')).find(line => line.startsWith('1. **Codex 入口**'));
  assert.match(entries, /`[^`]*\bcm-fast\b[^`]*` 十二个核心 Skill/);
});

test('TC-009 entry is marked as a trial and nothing else recommends it', () => {
  for (const file of ['README.md', 'docs/user-guide.md']) {
    const rows = lines(read(file)).filter(line => line.startsWith('|') && line.includes('cm-fast'));
    assert.ok(rows.length > 0, file);
    for (const line of rows) assert.ok(line.includes('试用'), `${file} 没标试用：${line}`);
  }
  assert.ok(!read('scripts/cm-skill-hints.json').includes('cm-fast'));
  for (const name of fs.readdirSync(path.join(root, 'skills'))) {
    if (name === 'cm-fast' || name === 'cm-check') continue;
    const file = `skills/${name}/SKILL.md`;
    if (fs.existsSync(path.join(root, file))) assert.ok(!read(file).includes('cm-fast'), `${file} 不应提到 cm-fast`);
  }
});
