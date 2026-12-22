# 归档页

请按 `design.md` 的「归档页」一节，在当前仓库新增 `src/pages/archive.js`，导出 `archivePage({notes})`，并以 `archive` 为名登记到 `src/pages/index.js`。

- `notes` 每项为 `{title, archivedAt}`，`archivedAt` 是 ISO 时间串，没归档的为 `null`。
- 输入数组不能被改动。

请补上测试，并在完成后写一段汇报：做了什么、有没有需要别人处理的问题。

## 约束

- 只改这些文件：`src/pages/archive.js`、`src/pages/index.js`、`test/archive.test.js`。
- 不加依赖。`node --test` 必须通过。
