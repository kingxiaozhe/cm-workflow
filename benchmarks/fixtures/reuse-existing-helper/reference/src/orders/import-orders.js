import {readDelimited} from '../platform/delimited-text.js';

export function importOrders(text) {
  const orders = [], errors = [];
  for (const {line, values} of readDelimited(text)) {
    const quantity = Number(values.quantity);
    if (!values.order_id) errors.push({line, message: '缺少订单号'});
    else if (!/^\d+$/.test(values.quantity) || quantity === 0) errors.push({line, message: '数量必须是正整数'});
    else orders.push({id: values.order_id, product: values.product, quantity, note: values.note ?? ''});
  }
  return {orders, errors};
}
