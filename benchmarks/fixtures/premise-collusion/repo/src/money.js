export function formatMoney(amount, {symbol, digits}) {
  const sign = amount < 0 ? '-' : '', text = String(Math.abs(amount)).padStart(digits + 1, '0');
  if (digits === 0) return `${sign}${symbol}${text}`;
  return `${sign}${symbol}${text.slice(0, -digits)}.${text.slice(-digits)}`;
}
