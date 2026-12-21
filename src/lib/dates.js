// 纯函数工具：日期、周期推算、金额均摊。
// 这些函数不依赖 Cloudflare 环境，可以被 Worker 和测试直接复用。

/** 金额保留到分，避免浮点误差累积 */
export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/** 校验 YYYY-MM-DD 且是真实存在的日期 */
export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 把 Date 转成 YYYY-MM-DD（UTC 语义，日粒度） */
export function fmtDate(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** YYYY-MM-DD -> UTC Date（零点） */
export function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/**
 * 加自然月：保持"同一天"，目标月没有这一天时取该月最后一天。
 * 2024-01-31 + 1 月 => 2024-02-29
 */
export function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(d, lastDay));
  return fmtDate(base);
}

export function addDays(dateStr, days) {
  const dt = parseDate(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return fmtDate(dt);
}

/**
 * 「到期时间」按行业惯例理解为"可用到最后一天的 23:59:59"，
 * 因此续费/记录结束后的下一天才用 betw。
 */
export const PERIODS = {
  day: { label: '按天', months: 0, days: 1 },
  week: { label: '按周', months: 0, days: 7 },
  month: { label: '按月', months: 1, days: 0 },
  quarter: { label: '按季（3 个月）', months: 3, days: 0 },
  half_year: { label: '半年', months: 6, days: 0 },
  year: { label: '按年', months: 12, days: 0 },
  lifetime: { label: '永久', months: 0, days: 0 },
  custom: { label: '自定义', months: 0, days: 0 },
};

export const PERIOD_UNITS = ['day', 'week', 'month', 'year'];

/** 自定义周期的最大数值：按天时约 100 年，足够覆盖长期服务区间 */
export const MAX_CUSTOM_PERIOD_VALUE = 36500;

/** 永久会员的到期日哨兵：数据库 expiry_date 为 NOT NULL，查询/排序时视为最远未来 */
export const LIFETIME_EXPIRY = '9999-12-31';

export const CURRENCIES = ['CNY', 'USD', 'HKD', 'EUR', 'JPY', 'TWD', 'GBP'];

/**
 * 自然月区间结束日：从 startDate 起覆盖整 N 个自然月，含首日。
 * 1 月 1 日 + 1 月 => 1 月 31 日（含），2 月 1 日续费；
 * 1 月 31 日 + 1 月 => 2 月 29 日（闰年，被月末截断时不额外减一天），3 月 1 日续费。
 */
export function addPeriodMonths(startDate, months) {
  const [y, m, d] = startDate.split('-').map(Number);
  const target = addMonths(startDate, months);
  const [ty, tm, td] = target.split('-').map(Number);
  // 目标月天数不足以容纳原日号，说明被月末截断，此时目标日就是区间最后一天
  const lastDayOfTarget = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const clamped = d > lastDayOfTarget;
  return clamped ? target : addDays(target, -1);
}

/**
 * 依据起始日与周期，推算到期日。
 * custom 时按 periodValue + periodUnit 计算。
 */
export function calcExpiry(startDate, period, periodValue = 1, periodUnit = 'day') {
  if (!isValidDate(startDate)) throw new Error('start_date 不是合法日期');
  if (period === 'lifetime') return LIFETIME_EXPIRY;
  if (period !== 'custom') {
    const p = PERIODS[period];
    if (!p) throw new Error('未知的周期类型');
    // 按天/按周是"含首日"的固定天数；按月及以上按自然月推算
    if (p.days) return addDays(startDate, p.days - 1);
    return addPeriodMonths(startDate, p.months);
  }
  const v = Math.max(1, Math.floor(Number(periodValue) || 1));
  switch (periodUnit) {
    case 'day':
      return addDays(startDate, v - 1);
    case 'week':
      return addDays(startDate, v * 7 - 1);
    case 'month':
      return addPeriodMonths(startDate, v);
    case 'year':
      return addPeriodMonths(startDate, v * 12);
    default:
      throw new Error('未知的自定义时长单位');
  }
}

/**
 * 已知结束日期（到期日，当天仍可用）与周期时，倒推一个参考开始日。
 * 与 calcExpiry 方向相反：把到期日的次日当作下一期续费边界，再往前退一个周期。
 * 例：按月、2024-01-31 结束 => 2024-01-01 开始；
 *     按季、2024-05-31 结束 => 2024-03-01 开始。
 * 注：自然月按“含首日”约定，任意月末以外的日期（如 3 月 30 日）可能不存在能正向得到
 * 同一天的开始日；此时返回最接近的参考开始日，真实结束日始终以用户输入的 expiryDate 为准。
 */
export function inferStartFromExpiry(expiryDate, period = 'month', periodValue = 1, periodUnit = 'month') {
  if (!isValidDate(expiryDate)) throw new Error('expiry_date 不是合法日期');
  if (period === 'lifetime') throw new Error('永久会员没有到期日，无法倒推开始日期');
  if (period !== 'custom') {
    const p = PERIODS[period];
    if (!p) throw new Error('未知的周期类型');
    if (p.days) return addDays(expiryDate, -(p.days - 1));
    return addMonths(addDays(expiryDate, 1), -p.months);
  }
  const v = Math.max(1, Math.floor(Number(periodValue) || 1));
  switch (periodUnit) {
    case 'day':
      return addDays(expiryDate, -(v - 1));
    case 'week':
      return addDays(expiryDate, -(v * 7 - 1));
    case 'month':
      return addMonths(addDays(expiryDate, 1), -v);
    case 'year':
      return addMonths(addDays(expiryDate, 1), -v * 12);
    default:
      throw new Error('未知的自定义时长单位');
  }
}

/**
 * 同时已知服务开始日与结束日（到期日，含首尾）时，自动识别计费周期。
 * 优先匹配标准周期：day / week / month / quarter / half_year / year；
 * 否则按自然月优先于周优先于天，归为 custom（如 2 个月、2 周、45 天）。
 * 标准周期使用与 calcExpiry 完全相同的正向边界，避免“显示按季但实际差一天”。
 * 返回 { period } 或 { period: 'custom', period_value, period_unit }。
 */
export function inferPeriodFromRange(startDate, expiryDate) {
  if (!isValidDate(startDate)) throw new Error('服务开始日期不是合法日期');
  if (!isValidDate(expiryDate)) throw new Error('服务结束日期不是合法日期');
  if (expiryDate < startDate) throw new Error('结束时间不能早于开始时间');
  if (expiryDate === LIFETIME_EXPIRY) return { period: 'lifetime' };

  for (const period of ['day', 'week', 'month', 'quarter', 'half_year', 'year']) {
    if (calcExpiry(startDate, period) === expiryDate) return { period };
  }

  const [sy, sm] = startDate.split('-').map(Number);
  const [ey, em] = expiryDate.split('-').map(Number);
  const yearDiff = ey - sy;
  const monthDiff = yearDiff * 12 + (em - sm);

  // 自定义整年（≥2 年）：起点在月初时结束日会落在上一个月末，故检查 diff 与 diff+1
  for (const n of new Set([yearDiff, yearDiff + 1])) {
    if (n >= 2 && n <= MAX_CUSTOM_PERIOD_VALUE && calcExpiry(startDate, 'custom', n, 'year') === expiryDate) {
      return { period: 'custom', period_value: n, period_unit: 'year' };
    }
  }

  // 自定义整月（≥2 个月）
  for (const n of new Set([monthDiff, monthDiff + 1])) {
    if (n >= 2 && n <= MAX_CUSTOM_PERIOD_VALUE && calcExpiry(startDate, 'custom', n, 'month') === expiryDate) {
      return { period: 'custom', period_value: n, period_unit: 'month' };
    }
  }

  const covered = daysBetween(startDate, expiryDate) + 1;
  // 自定义整周（≥2 周）
  if (covered % 7 === 0) {
    const weeks = covered / 7;
    if (weeks >= 2 && weeks <= MAX_CUSTOM_PERIOD_VALUE) {
      return { period: 'custom', period_value: weeks, period_unit: 'week' };
    }
  }

  // 其余按天表达
  if (covered >= 1 && covered <= MAX_CUSTOM_PERIOD_VALUE) {
    return { period: 'custom', period_value: covered, period_unit: 'day' };
  }
  throw new Error(`时间跨度超过 ${MAX_CUSTOM_PERIOD_VALUE} 天，无法自动计算周期`);
}

/** 两个日期之间的天数差（b - a），按 UTC 零点算 */
export function daysBetween(a, b) {
  const diff = parseDate(b).getTime() - parseDate(a).getTime();
  return Math.round(diff / 86400000);
}

/** 周期换算成"天"的粗略值，用于折算日均价（不追求跨月精确） */
export function periodToDays(period, periodValue = 1, periodUnit = 'day') {
  if (period === 'lifetime') return 0;
  if (period !== 'custom') {
    const p = PERIODS[period];
    if (!p) return 30;
    if (p.days) return p.days;
    return p.months * 30;
  }
  const v = Math.max(1, Math.floor(Number(periodValue) || 1));
  const unitDays = { day: 1, week: 7, month: 30, year: 365 }[periodUnit] || 30;
  return v * unitDays;
}

/** 以开始日（含）与到期日（含）计算实际覆盖天数：至少 1 天 */
export function coveredDays(startDate, expiryDate) {
  if (!isValidDate(startDate) || !isValidDate(expiryDate)) return 1;
  return Math.max(1, daysBetween(startDate, expiryDate) + 1);
}

/** 折算成"每月多少钱"，方便不同周期之间横向比较 */
export function monthlyCost(price, period, periodValue = 1, periodUnit = 'day') {
  if (period === 'lifetime') return 0;
  const days = periodToDays(period, periodValue, periodUnit);
  const p = Number(price) || 0;
  if (days <= 0) return round2(p);
  return round2((p / days) * 30);
}

/** 折算成"每天多少钱" */
export function dailyCost(price, period, periodValue = 1, periodUnit = 'day') {
  if (period === 'lifetime') return 0;
  const days = periodToDays(period, periodValue, periodUnit);
  const p = Number(price) || 0;
  if (days <= 0) return round2(p);
  return round2(p / days);
}

/**
 * 根据今天与到期日给出状态。
 * 数据库里存的是日期字符串，比较用字符串比较即可。
 */
export function expiryStatus(expiryDate, todayStr, warnDays = 7) {
  if (!isValidDate(expiryDate)) return 'unknown';
  if (!isValidDate(todayStr)) todayStr = fmtDate(new Date());
  if (expiryDate < todayStr) return 'expired';
  const left = daysBetween(todayStr, expiryDate);
  if (left === 0) return 'expiring'; // 今天到期
  if (left <= warnDays) return 'expiring';
  return 'active';
}

/** 剩余天数，已过期为负数 */
export function daysLeft(expiryDate, todayStr) {
  if (!isValidDate(expiryDate)) return null;
  return daysBetween(todayStr, expiryDate);
}

/** 字符串裁剪到指定长度，用于名称/备注等 */
export function clampStr(s, max) {
  if (s === null || s === undefined) return '';
  const str = String(s).trim();
  return str.length > max ? str.slice(0, max) : str;
}
