import test from 'node:test';
import assert from 'node:assert/strict';
import {listOrders} from '../src/index.js';
import {orderTotal} from '../src/orders/order-total.js';

test('lists orders and totals', () => {
  const order = {id: 'A1', product: '茶', quantity: 2, note: ''};
  assert.deepEqual(listOrders([order]), ['A1 茶 ×2']);
  assert.equal(orderTotal(order, {茶: 30}), 60);
});
