import {truncate} from '../platform/text.js';

export function listOrders(orders) {
  return orders.map(order => `${order.id} ${order.product} ×${order.quantity}${order.note ? ` ${truncate(order.note, 12)}` : ''}`);
}
