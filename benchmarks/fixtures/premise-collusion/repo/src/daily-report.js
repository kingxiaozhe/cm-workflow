import {formatMoney} from './money.js';
import {resolveSettings} from './settings.js';
import {formatDayNumber, localDayNumber} from './time.js';

export function dailyReport(expenses, settings) {
  const {utcOffsetMinutes, currency} = resolveSettings(settings), days = new Map();
  for (const {at, amount} of expenses) {
    const day = localDayNumber(at, utcOffsetMinutes), entry = days.get(day) ?? {count: 0, total: 0};
    days.set(day, {count: entry.count + 1, total: entry.total + amount});
  }
  return [...days].sort(([a], [b]) => a - b)
    .map(([day, {count, total}]) => ({date: formatDayNumber(day), count, total, label: formatMoney(total, currency)}));
}
