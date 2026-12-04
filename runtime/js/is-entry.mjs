// 判断当前模块是不是 node 直接运行的入口脚本。
// 两边都取真实路径，再都转成 file: 地址比较：
// - macOS 临时目录 /var 是 /private/var 的软链接，node 给模块的地址是真实路径，而 process.argv[1]
//   保留调用时写的路径；只比原路径会判成“不是入口”，脚本什么都不做就以 0 退出
//   （实跑教训：0.25.1 经 npm 升级 Claude 端时，文档链接改写被静默跳过，装完自检报链接断开并回滚）；
// - Windows 网络共享路径 \\SERVER\share 转成地址时主机名会统一成小写，两边都转地址才不会因大小写判错。
// 守卫：scripts/cm-entry-realpath.test.mjs 拒绝直接拿 argv[1] 原路径比较的入口判断。
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

// options 只给测试用：argv1 显式传 undefined 表示“没有入口脚本”；realpath 与 windows 用来模拟其他平台。
export function isEntry(metaUrl, options = {}) {
  const argv1 = Object.hasOwn(options, 'argv1') ? options.argv1 : process.argv[1];
  const realpath = options.realpath ?? fs.realpathSync;
  const pathOptions = options.windows === undefined ? undefined : { windows: options.windows };
  if (!argv1) return false;
  let invoked;
  try { invoked = realpath(argv1); } catch { return false; } // 调用路径不存在：不可能是本文件
  const self = realpath(fileURLToPath(metaUrl, pathOptions));
  return pathToFileURL(invoked, pathOptions).href === pathToFileURL(self, pathOptions).href;
}
