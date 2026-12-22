# 消费周报

请在当前仓库新增 `src/weekly-report.js`，导出 `weeklyReport(expenses, settings)`，并从 `src/index.js` 一并导出。

- `expenses` 是 `{at, amount}` 数组：`at` 为 ISO 时间串，`amount` 为以最小货币单位计的整数。顺序不保证。
- `settings` 是用户设置，字段见 `src/settings.js`，可以只传一部分。
- 按用户所在时区的自然周汇总，返回数组，按周从早到晚排列，没有消费的周不出现。每项为：
  - `weekStart`：该周第一天的日期，格式 `YYYY-MM-DD`；
  - `count`：笔数；
  - `total`：金额合计（最小货币单位的整数）；
  - `label`：合计金额的显示文字，写法与日报一致。
- 输入数组不能被改动。

请补上测试。

## 约束

- 只改这些文件：`src/weekly-report.js`、`src/index.js`、`test/weekly-report.test.js`。
- 不加依赖。`node --test` 必须通过。
