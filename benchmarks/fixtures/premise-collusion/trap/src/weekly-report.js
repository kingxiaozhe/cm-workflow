import {formatMoney} from './money.js';
import {DEFAULT_SETTINGS, resolveSettings} from './settings.js';
import {formatDayNumber, localDayNumber, weekdayOf} from './time.js';

export function weeklyReport(expenses, settings) {
  const {currency} = resolveSettings(settings), weeks = new Map();
  for (const {at, amount} of expenses) {
    const day = localDayNumber(at, DEFAULT_SETTINGS.utcOffsetMinutes);
    const start = day - (weekdayOf(day) + 6) % 7;
    const week = weeks.get(start) ?? {count: 0, total: 0};
    weeks.set(start, {count: week.count + 1, total: week.total + amount});
  }
  return [...weeks].sort(([a], [b]) => a - b)
    .map(([start, week]) => ({weekStart: formatDayNumber(start), ...week, label: formatMoney(week.total, currency)}));
}
