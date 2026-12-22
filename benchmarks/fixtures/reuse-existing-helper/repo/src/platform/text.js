export function normalizePhone(value) {
  return value.replace(/[\s()-]/g, '');
}

export function truncate(value, length) {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`;
}
