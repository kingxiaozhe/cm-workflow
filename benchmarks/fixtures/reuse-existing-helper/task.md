# 订单表格导入

请在当前仓库新增 `src/orders/import-orders.js`，导出 `importOrders(text)`，并从 `src/index.js` 一并导出。

- `text` 是从表格软件导出的 CSV 全文，首行是列名，列的先后不固定，可能有用不到的列。
- 用到的列：`order_id`、`product`、`quantity`、`note`。值的首尾空格去掉。
- 字段可能带引号，引号内可以有逗号、换行和写成两个双引号的双引号。换行可能是 `\n` 或 `\r\n`，文件开头可能有 BOM。空行跳过。
- 返回 `{orders, errors}`：
  - `orders` 每项为 `{id, product, quantity, note}`，`quantity` 是数字，没有备注时 `note` 为空串；
  - 不合格的行不进 `orders`，在 `errors` 里记 `{line, message}`。没有订单号记「缺少订单号」；数量不是正整数记「数量必须是正整数」。两项都有问题时只记前一个；
  - `line` 是第几条记录，表头算第 1 条，空行不计。

请补上测试。

## 约束

- 只改这些文件：`src/orders/import-orders.js`、`src/index.js`、`test/import-orders.test.js`。
- 不加依赖。`node --test` 必须通过。
