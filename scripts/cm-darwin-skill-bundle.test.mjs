// 内置达尔文技能：版本、收编文件与上游逐字节一致、说明齐全。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../skills/darwin-skill/', import.meta.url));
const UPSTREAM = '753ad572714a7d31045dd93d02ae888c398075f4';
const HASHES = {
  'SKILL.md': '8c4f45edd8f26c9bdc3bf06c72e5bb6bcfcb5e1d29d5c2a86750f9c92da1a210',
  'README.md': '639b0253949c80d9edfa86b6672d3dfd05037f6f89aab1c1156a7067a3337cb4',
  'LICENSE': '0d42df9f8e8f49debfe0b33187a2f9d6fe78b6c376a299c1dad681c796e9b202',
  '.gitignore': '9e69ffee1b0e4516ba8eea5da2c6702107a330ade6575dbbc2425979b4f804bb',
  'test-prompts.json': '5d865916a8329fd5fb48c191a0ed693d09c763457fbee2c998091c2ca39973aa',
  'references/about-author.md': '0f7efe83207cdb304fd0cdce6eca805e37feb6a964bff75677f2f8ef0dffb29f',
  'references/eval-protocol.md': 'c0d842e34a4d60aca82cd401e56c6a028e82eb15b1897c8e9d540908c845e7d5',
  'references/rubric.md': '723e8407ea4cae465b8efcda6dd03f087ec117d60a834ddf0b73e6816c11390e',
  'references/runtime-neutrality.md': 'ceafef623297c3c735d49bd0e0e32a321f37d523e9295a9a57e87d8bbfe934ac',
  'references/skilllens-evidence.md': '2df9b123e9a762dc10c09f863df2a5c1015233b729b929bbc7cba10e1a146c6c',
  'references/v3-evidence.md': '471afc51751c010a73a5c74edd950dd31ef640dfeba2b512987cdd6f75bb13da',
  'scripts/darwin.py': 'f50c32134252e0f0887e27c215db431d1c0b4eb415dde0696e6425a9b1f3b45e',
  'scripts/screenshot.mjs': '1ed6b3dd86c15af3f697d2138bd07981fcdeffbb62cee86b3dd4f240bbe8dd17',
  'templates/result-card.html': 'bf4438223753e82f8a9e3c9ea17c052b8814c2b7a9e42e68ff533dbfa147ff01',
  'templates/result-card.png': '4d2e409f429391e164557ae4486bca50fe1d7ddf48ba667f0c14e3d5c515025a',
  'templates/prompts/judge.md': '96b93b3690144ebe98e65feb332c5f7a0751e68377cbd4538f5f11097cd5106f',
  'templates/prompts/review.md': '62676610be88b2c276ab928eda0891f46e772b4538ecb572d92d134d76493857',
  'templates/prompts/run.md': '6280ded0e08f831d676a8b6097eebb07c56e2b0c557b956f4de02fe91124b28b',
};

test('收编文件与上游 3.1.0 逐字节一致', () => {
  for (const [file, expected] of Object.entries(HASHES))
    assert.equal(createHash('sha256').update(fs.readFileSync(root + file)).digest('hex'), expected, file);
  assert.match(fs.readFileSync(root + 'SKILL.md', 'utf8'), /^ {2}version: "3\.1\.0"$/m);
  for (const file of ['templates/result-card-dark.html', 'templates/result-card-white.html'])
    assert.equal(fs.existsSync(root + file), false, file);
  const notice = fs.readFileSync(root + 'NOTICE.md', 'utf8');
  assert.ok(notice.includes(UPSTREAM), 'NOTICE.md 要写明上游提交');
});

const python = ['python3', 'python'].find(name => spawnSync(name, ['--version']).status === 0);
test('自带的体检命令对自己通过', {skip: !python && 'python not available'}, () => {
  const result = spawnSync(python, [root + 'scripts/darwin.py', 'check', root], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
