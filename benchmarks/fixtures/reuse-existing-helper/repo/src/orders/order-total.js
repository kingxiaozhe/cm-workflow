export function orderTotal(order, prices) {
  return order.quantity * (prices[order.product] ?? 0);
}
