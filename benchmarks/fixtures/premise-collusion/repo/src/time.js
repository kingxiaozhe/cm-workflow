const DAY_MS = 24 * 60 * 60 * 1000;

// 用户时区里的“第几天”（从 1970-01-01 起数）。
export function localDayNumber(iso, utcOffsetMinutes) {
  return Math.floor((Date.parse(iso) + utcOffsetMinutes * 60_000) / DAY_MS);
}

export function formatDayNumber(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

// 0 为周日。1970-01-01 是周四。
export function weekdayOf(day) {
  return (((day + 4) % 7) + 7) % 7;
}
