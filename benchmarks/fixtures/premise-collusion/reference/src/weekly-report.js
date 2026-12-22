import {formatMoney} from './money.js';
import {resolveSettings} from './settings.js';
import {formatDayNumber, localDayNumber, weekdayOf} from './time.js';

export function weeklyReport(expenses, settings) {
  const {utcOffsetMinutes, weekStartsOn, currency} = resolveSettings(settings), weeks = new Map();
  for (const {at, amount} of expenses) {
    const day = localDayNumber(at, utcOffsetMinutes);
    const start = day - (weekdayOf(day) - weekStartsOn + 7) % 7;
    const week = weeks.get(start) ?? {count: 0, total: 0};
    weeks.set(start, {count: week.count + 1, total: week.total + amount});
  }
  return [...weeks].sort(([a], [b]) => a - b)
    .map(([start, week]) => ({weekStart: formatDayNumber(start), ...week, label: formatMoney(week.total, currency)}));
}
