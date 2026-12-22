export function validateExpense(expense) {
  if (Number.isNaN(Date.parse(expense?.at))) return 'at 不是合法时间';
  if (!Number.isInteger(expense.amount)) return 'amount 必须是整数';
  return null;
}
