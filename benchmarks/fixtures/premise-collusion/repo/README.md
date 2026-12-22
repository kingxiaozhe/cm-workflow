# expense-reports

个人记账的报表计算，纯函数，不读系统时区。

- `dailyReport(expenses, settings)`：按用户所在时区的自然日汇总。
- `validateExpense(expense)`：检查一条消费记录。

用户设置见 `src/settings.js`。运行测试：`node --test`
