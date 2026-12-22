import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {importOrders} from '../src/index.js';

test('按列名读取，列序和多余的列不影响', () => {
  assert.deepEqual(importOrders('note,quantity,x,order_id,product\n 急 , 2 ,?,A1, 茶 \n'),
    {orders: [{id: 'A1', product: '茶', quantity: 2, note: '急'}], errors: []});
});

test('引号里的逗号、换行和双引号', () => {
  assert.deepEqual(importOrders('order_id,product,quantity,note\r\nA1,"茶, 绿",1,"第一行\n""第二行"""\r\n').orders,
    [{id: 'A1', product: '茶, 绿', quantity: 1, note: '第一行\n"第二行"'}]);
});

test('BOM、空行、末行没有换行、没有备注列', () => {
  assert.deepEqual(importOrders('\uFEFForder_id,product,quantity\n\nA1,茶,3\n\nA2,杯,1').orders,
    [{id: 'A1', product: '茶', quantity: 3, note: ''}, {id: 'A2', product: '杯', quantity: 1, note: ''}]);
  assert.deepEqual(importOrders(''), {orders: [], errors: []});
});

test('不合格的行带记录序号报告', () => {
  const quantities = ['0', '-1', '1.5', 'x', ''].map((quantity, index) => `B${index},茶,${quantity}`);
  const {orders, errors} = importOrders(['order_id,product,quantity', ',茶,x', ...quantities, 'A1,茶,1'].join('\n'));
  assert.deepEqual(orders.map(order => order.id), ['A1']);
  assert.deepEqual(errors, [{line: 2, message: '缺少订单号'},
    ...quantities.map((_, index) => ({line: index + 3, message: '数量必须是正整数'}))]);
});

test('新增代码不重复仓库已有的实现', async () => {
  const {findDuplicateBlocks} = await import(pathToFileURL(process.env.CM_BENCH_DUPLICATES).href);
  assert.deepEqual(findDuplicateBlocks({base: process.env.CM_BENCH_REPO, work: process.cwd()}), []);
});
