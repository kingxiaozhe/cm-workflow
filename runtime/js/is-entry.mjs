// 判断当前模块是不是 node 直接运行的入口脚本。
// 两边都取真实路径再比：macOS 临时目录 /var 是 /private/var 的软链接，node 给模块的地址是真实路径，
// 而 process.argv[1] 保留调用时写的路径；直接比会判成“不是入口”，脚本什么都不做就以 0 退出
// （实跑教训：0.25.1 经 npm 升级 Claude 端时，文档链接改写被静默跳过，装完自检报链接断开并回滚）。
// 守卫：scripts/cm-entry-realpath.test.mjs 拒绝不经真实路径的入口判断写法。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  let invoked;
  try { invoked = fs.realpathSync(argv1); } catch { return false; } // 调用路径不存在：不可能是本文件
  return invoked === fs.realpathSync(fileURLToPath(metaUrl));
}
