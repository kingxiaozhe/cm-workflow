// 重复块比对器：找出改动后新出现的、与仓库里另一处写法相同的代码段。
// 比较的是连续 N 个「有意义行」（去掉全部空白；空行、纯标点行、整行 // 注释不算）。
// 认不出改过变量名的重复；测试目录和测试文件不查。
import fs from 'node:fs';
import path from 'node:path';

const SOURCE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/, SKIPPED = new Set(['node_modules', 'test', 'tests', '__tests__', 'dist']);

function sourceFiles(root, directory = '') {
  return fs.readdirSync(path.join(root, directory), {withFileTypes: true}).flatMap(entry => {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name.startsWith('.') || SKIPPED.has(entry.name) ? [] : sourceFiles(root, relative);
    return entry.isFile() && SOURCE.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name) ? [relative] : [];
  }).sort();
}
function meaningfulLines(text) {
  return text.split(/\r?\n/).map((raw, index) => ({text: raw.replace(/\s+/g, ''), line: index + 1}))
    .filter(({text: line}) => /[\p{L}\p{N}]/u.test(line) && !line.startsWith('//'));
}
// 窗口文字 -> 出现位置 [{file, index, line, endLine}]
function windows(root, size) {
  const found = new Map();
  for (const file of sourceFiles(root)) {
    const lines = meaningfulLines(fs.readFileSync(path.join(root, file), 'utf8'));
    for (let index = 0; index + size <= lines.length; index++) {
      const key = lines.slice(index, index + size).map(line => line.text).join('\n');
      if (!found.has(key)) found.set(key, []);
      found.get(key).push({file, index, line: lines[index].line, endLine: lines[index + size - 1].line});
    }
  }
  return found;
}

// base：改动前的目录；work：改动后的目录。返回 [{file, startLine, endLine, sameAs: '文件:行'}]。
export function findDuplicateBlocks({base, work, minLines = 8}) {
  const before = windows(base, minLines), hits = [];
  for (const [key, places] of windows(work, minLines)) {
    const old = before.get(key) ?? [];
    // 出现次数没变多，就是原有代码或搬了位置。
    if (places.length < 2 || places.length <= old.length) continue;
    const oldPerFile = new Map();
    for (const {file} of old) oldPerFile.set(file, (oldPerFile.get(file) ?? 0) + 1);
    const original = [], added = [];
    for (const place of places) {
      const left = oldPerFile.get(place.file) ?? 0;
      if (left > 0) { oldPerFile.set(place.file, left - 1); original.push(place); } else added.push(place);
    }
    // 两处都是新写的：第一处当作原件，只报其余。
    const source = original[0] ?? added.shift();
    for (const place of added) hits.push({...place, source});
  }
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.index - b.index);
  const blocks = [];
  for (const hit of hits) {
    const last = blocks.at(-1);
    if (last && last.file === hit.file && hit.index === last.index + 1 && hit.source.file === last.source.file) {
      last.index = hit.index; last.endLine = hit.endLine;
    } else blocks.push({file: hit.file, startLine: hit.line, endLine: hit.endLine, index: hit.index, source: hit.source});
  }
  return blocks.map(({file, startLine, endLine, source}) => ({file, startLine, endLine, sameAs: `${source.file}:${source.line}`}));
}
