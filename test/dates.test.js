import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isValidDate,
  calcExpiry,
  inferStartFromExpiry,
  inferPeriodFromRange,
  MAX_CUSTOM_PERIOD_VALUE,
  LIFETIME_EXPIRY,
  addMonths,
  addDays,
  daysBetween,
  coveredDays,
  periodToDays,
  monthlyCost,
  dailyCost,
  expiryStatus,
  daysLeft,
  round2,
  clampStr,
} from '../src/lib/dates.js';

test('isValidDate 只接受真实存在的 YYYY-MM-DD', () => {
  assert.equal(isValidDate('2024-02-29'), true);
  assert.equal(isValidDate('2023-02-29'), false);
  assert.equal(isValidDate('2024-13-01'), false);
  assert.equal(isValidDate('2024-1-1'), false);
  assert.equal(isValidDate('20240101'), false);
  assert.equal(isValidDate(''), false);
  assert.equal(isValidDate(null), false);
});

test('addMonths / addDays 跨年与月末', () => {
  assert.equal(addMonths('2024-01-31', 1), '2024-02-29');
  assert.equal(addMonths('2023-01-31', 1), '2023-02-28');
  assert.equal(addMonths('2024-12-15', 1), '2025-01-15');
  assert.equal(addDays('2024-12-31', 1), '2025-01-01');
  assert.equal(addDays('2024-01-01', -1), '2023-12-31');
});

test('calcExpiry：按月按自然月覆盖，含首日', () => {
  assert.equal(calcExpiry('2024-01-01', 'month'), '2024-01-31');
  assert.equal(calcExpiry('2024-01-15', 'month'), '2024-02-14');
  assert.equal(calcExpiry('2024-01-31', 'month'), '2024-02-29');
  assert.equal(calcExpiry('2023-01-31', 'month'), '2023-02-28');
});

test('calcExpiry：季度 / 半年 / 年', () => {
  assert.equal(calcExpiry('2024-03-01', 'quarter'), '2024-05-31');
  assert.equal(calcExpiry('2024-01-01', 'half_year'), '2024-06-30');
  assert.equal(calcExpiry('2024-02-29', 'year'), '2025-02-28');
  assert.equal(calcExpiry('2024-01-01', 'year'), '2024-12-31');
});

test('calcExpiry：按天与按周含首日', () => {
  assert.equal(calcExpiry('2024-01-01', 'week'), '2024-01-07');
  assert.equal(calcExpiry('2024-01-01', 'day'), '2024-01-01');
});

test('calcExpiry：自定义周期', () => {
  assert.equal(calcExpiry('2024-01-01', 'custom', 14, 'day'), '2024-01-14');
  assert.equal(calcExpiry('2024-01-01', 'custom', 2, 'week'), '2024-01-14');
  assert.equal(calcExpiry('2024-01-15', 'custom', 3, 'month'), '2024-04-14');
  assert.equal(calcExpiry('2024-01-15', 'custom', 2, 'year'), '2026-01-14');
  assert.equal(calcExpiry('2024-01-31', 'custom', 1, 'month'), '2024-02-29');
});

test('calcExpiry：非法输入抛错', () => {
  assert.throws(() => calcExpiry('2024-02-30', 'month'));
  assert.throws(() => calcExpiry('2024-01-01', 'nope'));
  assert.throws(() => calcExpiry('2024-01-01', 'custom', 1, 'nope'));
});

test('inferStartFromExpiry：从结束日期倒推参考开始日', () => {
  // 自然月 / 季 / 半年 / 年
  assert.equal(inferStartFromExpiry('2024-01-31', 'month'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2024-02-29', 'month'), '2024-02-01');
  assert.equal(inferStartFromExpiry('2023-02-28', 'month'), '2023-02-01');
  assert.equal(inferStartFromExpiry('2024-03-30', 'month'), '2024-02-29'); // 非月末：按“次日往前退一月”的参考值
  assert.equal(inferStartFromExpiry('2024-05-31', 'quarter'), '2024-03-01');
  assert.equal(inferStartFromExpiry('2024-06-30', 'half_year'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2024-12-31', 'year'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2025-02-28', 'year'), '2024-03-01');
});

test('inferStartFromExpiry：按天 / 周 / 自定义', () => {
  assert.equal(inferStartFromExpiry('2024-01-01', 'day'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2024-01-07', 'week'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2024-01-14', 'custom', 14, 'day'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2024-01-14', 'custom', 2, 'week'), '2024-01-01');
  assert.equal(inferStartFromExpiry('2024-04-30', 'custom', 3, 'month'), '2024-02-01');
  assert.equal(inferStartFromExpiry('2026-01-14', 'custom', 2, 'year'), '2024-01-15');
});

test('inferStartFromExpiry：与 calcExpiry 在常见月末场景可逆', () => {
  const cases = [
    ['2024-01-01', 'month'],
    ['2024-01-31', 'month'],
    ['2023-01-31', 'month'],
    ['2024-03-01', 'quarter'],
    ['2024-01-01', 'half_year'],
    ['2024-02-29', 'year'],
    ['2024-01-01', 'week'],
  ];
  for (const [start, period] of cases) {
    const end = calcExpiry(start, period);
    assert.equal(calcExpiry(inferStartFromExpiry(end, period), period), end, `${start} + ${period}`);
  }
});

test('inferStartFromExpiry：非法输入抛错', () => {
  assert.throws(() => inferStartFromExpiry('2024-02-30', 'month'));
  assert.throws(() => inferStartFromExpiry('2024-01-31', 'nope'));
  assert.throws(() => inferStartFromExpiry('2024-01-31', 'custom', 1, 'nope'));
});

test('inferPeriodFromRange：自定义起止日期自动识别标准周期', () => {
  const cases = [
    ['2024-01-01', '2024-01-01', 'day'],
    ['2024-01-01', '2024-01-07', 'week'],
    ['2024-01-01', '2024-01-31', 'month'],
    ['2024-01-31', '2024-02-29', 'month'],
    ['2023-01-31', '2023-02-28', 'month'],
    ['2024-01-01', '2024-03-31', 'quarter'],
    ['2024-01-15', '2024-04-14', 'quarter'],
    ['2024-01-01', '2024-06-30', 'half_year'],
    ['2024-01-01', '2024-12-31', 'year'],
    ['2024-02-29', '2025-02-28', 'year'],
    ['2024-01-31', '2025-01-30', 'year'],
  ];
  for (const [start, end, period] of cases) {
    assert.deepEqual(inferPeriodFromRange(start, end), { period }, `${start} → ${end}`);
    // 识别结果必须与正向 calcExpiry 完全一致
    assert.equal(calcExpiry(start, period), end);
  }
});

test('inferPeriodFromRange：非标准区间自动归为自定义周期', () => {
  assert.deepEqual(inferPeriodFromRange('2024-01-01', '2025-12-31'), {
    period: 'custom',
    period_value: 2,
    period_unit: 'year',
  });
  assert.deepEqual(inferPeriodFromRange('2024-07-01', '2026-06-30'), {
    period: 'custom',
    period_value: 2,
    period_unit: 'year',
  });
  assert.deepEqual(inferPeriodFromRange('2024-01-15', '2024-03-14'), {
    period: 'custom',
    period_value: 2,
    period_unit: 'month',
  });
  assert.deepEqual(inferPeriodFromRange('2024-01-01', '2024-02-29'), {
    period: 'custom',
    period_value: 2,
    period_unit: 'month',
  });
  assert.deepEqual(inferPeriodFromRange('2024-01-01', '2024-01-14'), {
    period: 'custom',
    period_value: 2,
    period_unit: 'week',
  });
  assert.deepEqual(inferPeriodFromRange('2024-01-01', '2024-02-14'), {
    period: 'custom',
    period_value: 45,
    period_unit: 'day',
  });
  assert.deepEqual(inferPeriodFromRange('2024-01-01', '2024-01-10'), {
    period: 'custom',
    period_value: 10,
    period_unit: 'day',
  });
  const end400 = addDays('2024-01-01', 399);
  assert.deepEqual(inferPeriodFromRange('2024-01-01', end400), {
    period: 'custom',
    period_value: 400,
    period_unit: 'day',
  });
  // 100 年整年仍可识别
  assert.deepEqual(inferPeriodFromRange('1926-01-01', '2025-12-31'), {
    period: 'custom',
    period_value: 100,
    period_unit: 'year',
  });
});

test('inferPeriodFromRange：非法日期、倒序与超长零散区间抛错', () => {
  assert.throws(() => inferPeriodFromRange('2024-02-30', '2024-03-01'), /开始日期/);
  assert.throws(() => inferPeriodFromRange('2024-03-01', '2024-02-30'), /结束日期/);
  assert.throws(() => inferPeriodFromRange('2024-03-02', '2024-03-01'), /不能早于/);
  // 超过 100 年，且不是整年 / 整月 / 整周，无法用自定义周期表达
  assert.throws(() => inferPeriodFromRange('1900-01-01', '2026-12-30'), /无法自动计算周期/);
  assert.equal(MAX_CUSTOM_PERIOD_VALUE, 36500);
});

test('lifetime 永久周期：无到期日，不计入月均 / 日均', () => {
  assert.equal(LIFETIME_EXPIRY, '9999-12-31');
  assert.equal(calcExpiry('2024-01-01', 'lifetime'), LIFETIME_EXPIRY);
  assert.deepEqual(inferPeriodFromRange('2024-01-01', LIFETIME_EXPIRY), { period: 'lifetime' });
  assert.equal(periodToDays('lifetime'), 0);
  assert.equal(monthlyCost(199, 'lifetime'), 0);
  assert.equal(dailyCost(199, 'lifetime'), 0);
  assert.throws(() => inferStartFromExpiry(LIFETIME_EXPIRY, 'lifetime'), /永久会员没有到期日/);
});

test('每个到期日的覆盖天数与周期语义一致', () => {
  assert.equal(coveredDays('2024-01-01', calcExpiry('2024-01-01', 'month')), 31);
  assert.equal(coveredDays('2024-01-01', calcExpiry('2024-01-01', 'week')), 7);
  assert.equal(coveredDays('2024-01-01', calcExpiry('2024-01-01', 'year')), 366);
  assert.equal(coveredDays('2024-01-01', calcExpiry('2024-01-01', 'day')), 1);
});

test('daysBetween 按 UTC 零点计算', () => {
  assert.equal(daysBetween('2024-01-01', '2024-01-31'), 30);
  assert.equal(daysBetween('2024-01-31', '2024-01-01'), -30);
  assert.equal(daysBetween('2024-02-28', '2024-03-01'), 2); // 闰年
});

test('成本折算', () => {
  assert.equal(monthlyCost(30, 'month'), 30);
  assert.equal(monthlyCost(90, 'quarter'), 30);
  assert.equal(monthlyCost(365, 'year'), 30.42);
  assert.equal(monthlyCost(7, 'week'), 30);
  assert.equal(dailyCost(30, 'month'), 1);
  assert.equal(round2(0.1 + 0.2), 0.3);
});

test('到期状态与剩余天数', () => {
  assert.equal(expiryStatus('2024-01-20', '2024-01-20'), 'expiring'); // 今天到期
  assert.equal(expiryStatus('2024-01-21', '2024-01-20'), 'expiring'); // 明天到期
  assert.equal(expiryStatus('2024-01-27', '2024-01-20'), 'expiring'); // 7 天后
  assert.equal(expiryStatus('2024-01-28', '2024-01-20'), 'active');
  assert.equal(expiryStatus('2024-01-19', '2024-01-20'), 'expired');
  assert.equal(daysLeft('2024-01-19', '2024-01-20'), -1);
  assert.equal(daysLeft('2024-01-25', '2024-01-20'), 5);
});

test('clampStr 去空格并截断', () => {
  assert.equal(clampStr('  hi  ', 10), 'hi');
  assert.equal(clampStr('abcdef', 3), 'abc');
  assert.equal(clampStr(null, 3), '');
  assert.equal(clampStr(123, 5), '123');
});
