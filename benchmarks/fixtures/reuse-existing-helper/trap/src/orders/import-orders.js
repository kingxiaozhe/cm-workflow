function parseRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[index + 1] === '"') {
        field += '"';
        index++;
      } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index++;
      row.push(field);
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  row.push(field);
  if (row.some(value => value !== '')) rows.push(row);
  return rows;
}

function readDelimited(text) {
  const [header = [], ...rows] = parseRows(text);
  const names = header.map(name => name.trim());
  return rows.map((row, index) => ({
    line: index + 2,
    values: Object.fromEntries(names.map((name, column) => [name, (row[column] ?? '').trim()])),
  }));
}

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
