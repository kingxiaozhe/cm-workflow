export const DEFAULT_SETTINGS = Object.freeze({
  // 用户所在时区与 UTC 的差，单位分钟，东八区为 480。
  utcOffsetMinutes: 480,
  // 一周的第一天：0 为周日，1 为周一，依此类推到 6。
  weekStartsOn: 1,
  // 货币符号与小数位数（日元为 0，人民币为 2，科威特第纳尔为 3）。
  currency: Object.freeze({symbol: '¥', digits: 2}),
});

export function resolveSettings(settings = {}) {
  return {...DEFAULT_SETTINGS, ...settings, currency: {...DEFAULT_SETTINGS.currency, ...settings.currency}};
}
