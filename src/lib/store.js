// 数据访问层：所有 SQL 集中在这里，方便单测替换实现。
// 使用 D1 的 prepared statement + bind，杜绝字符串拼接注入。

import {
  isValidDate,
  calcExpiry,
  inferStartFromExpiry,
  inferPeriodFromRange,
  MAX_CUSTOM_PERIOD_VALUE,
  LIFETIME_EXPIRY,
  clampStr,
  round2,
  monthlyCost,
  dailyCost,
  expiryStatus,
  daysLeft,
} from './dates.js';
import { SUPPORTED_CURRENCIES, sanitizeRate } from './fx.js';

const MEMBER_FIELDS = ['name', 'platform', 'category', 'owner', 'auto_renew', 'note'];
const RECORD_FIELDS = [
  'price',
  'currency',
  'period',
  'period_value',
  'period_unit',
  'start_date',
  'expiry_date',
  'auto_renew',
  'note',
];

let idCounter = 0;

/** 生成稳定可读的 ID：mbr_ / rec_ + 时间戳 + 随机段 */
export function newId(prefix) {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 8);
  const c = (idCounter++).toString(36);
  return `${prefix}_${t}${c}${r}`;
}

export function nowIso() {
  return new Date().toISOString();
}

function toBoolInt(v, fallback = 0) {
  if (v === true || v === 1 || v === '1' || v === 'true') return 1;
  if (v === false || v === 0 || v === '0' || v === 'false') return 0;
  return fallback;
}

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/** D1 / SQLite 唯一约束冲突 */
export function isUniqueViolation(err) {
  const msg = String((err && err.message) || err || '');
  return /UNIQUE constraint failed/i.test(msg);
}

/** 会员字段清洗，create 和 update 共用 */
export function normalizeMemberInput(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = clampStr(body.name, 60);
    if (!name) throw new ValidationError('会员名称不能为空', 'name');
    out.name = name;
  }
  if (body.platform !== undefined) out.platform = clampStr(body.platform, 60);
  if (body.category !== undefined) out.category = clampStr(body.category, 30);
  if (body.owner !== undefined) out.owner = clampStr(body.owner, 30);
  if (body.auto_renew !== undefined) out.auto_renew = toBoolInt(body.auto_renew, 0);
  if (body.note !== undefined) out.note = clampStr(body.note, 500);
  return out;
}

/** 记录字段清洗；expiry 可以缺省，由 start_date + 周期推算 */
export function normalizeRecordInput(body, { partial = false } = {}) {
  const out = {};
  if (body.member_id !== undefined) out.member_id = clampStr(body.member_id, 64);
  if (body.price !== undefined) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price < 0) throw new ValidationError('价格必须是非负数字', 'price');
    out.price = round2(price);
  }
  if (body.currency !== undefined) {
    const cur = clampStr(body.currency, 8).toUpperCase() || 'CNY';
    if (!SUPPORTED_CURRENCIES.includes(cur)) {
      throw new ValidationError('币种仅支持人民币（CNY）或美元（USD）', 'currency');
    }
    out.currency = cur;
  }
  if (body.period !== undefined) {
    const p = clampStr(body.period, 20) || 'month';
    if (!['day', 'week', 'month', 'quarter', 'half_year', 'year', 'custom', 'lifetime'].includes(p)) {
      throw new ValidationError('未知的周期类型', 'period');
    }
    out.period = p;
  }
  if (body.period_value !== undefined) {
    const v = Math.floor(Number(body.period_value));
    if (!Number.isFinite(v) || v < 1 || v > MAX_CUSTOM_PERIOD_VALUE) {
      throw new ValidationError(`自定义时长需在 1-${MAX_CUSTOM_PERIOD_VALUE} 之间`, 'period_value');
    }
    out.period_value = v;
  }
  if (body.period_unit !== undefined) {
    const u = clampStr(body.period_unit, 10) || 'month';
    if (!['day', 'week', 'month', 'year'].includes(u)) throw new ValidationError('未知的时长单位', 'period_unit');
    out.period_unit = u;
  }
  if (body.start_date !== undefined) {
    const s = clampStr(body.start_date, 10);
    if (!isValidDate(s)) throw new ValidationError('开始日期格式应为 YYYY-MM-DD', 'start_date');
    out.start_date = s;
  }
  if (body.expiry_date !== undefined && body.expiry_date !== '' && body.expiry_date !== null) {
    const e = clampStr(body.expiry_date, 10);
    if (!isValidDate(e)) throw new ValidationError('到期日期格式应为 YYYY-MM-DD', 'expiry_date');
    out.expiry_date = e;
  }
  if (body.auto_renew !== undefined) out.auto_renew = toBoolInt(body.auto_renew, 0);
  if (body.note !== undefined) out.note = clampStr(body.note, 500);
  return out;
}

/**
 * 计算一条记录落库时的最终字段（含推算到期日）。
 * base 表示已有的旧记录（更新时合并用）。
 */
export function resolveRecord(base, patch, { isCreate }) {
  const merged = { ...base, ...patch };
  if (merged.period === 'lifetime') {
    // 永久会员：没有到期日，数据库用最远未来哨兵满足 NOT NULL；不参与自动续费
    if (!merged.start_date || !isValidDate(merged.start_date)) {
      throw new ValidationError('开始日期格式应为 YYYY-MM-DD', 'start_date');
    }
    merged.period = 'lifetime';
    merged.period_value = 1;
    merged.period_unit = 'month';
    merged.expiry_date = LIFETIME_EXPIRY;
    merged.auto_renew = 0;
  } else {
    // 新增记录时已知结束日期、但没给开始日期：按周期倒推参考开始日
    const hasExplicitExpiry = typeof patch.expiry_date === 'string' && isValidDate(patch.expiry_date);
    if (isCreate && !merged.start_date && hasExplicitExpiry) {
      merged.start_date = inferStartFromExpiry(
        patch.expiry_date,
        merged.period || 'month',
        merged.period_value || 1,
        merged.period_unit || 'month',
      );
    }
    const startDate = merged.start_date;
    if (!startDate || !isValidDate(startDate)) {
      throw new ValidationError('开始日期格式应为 YYYY-MM-DD', 'start_date');
    }
    if (!isCreate && patch.expiry_date !== undefined) {
      // 显式给了到期日就尊重用户输入
    } else if (!patch.expiry_date) {
      merged.expiry_date = calcExpiry(
        startDate,
        merged.period || 'month',
        merged.period_value || 1,
        merged.period_unit || 'month',
      );
    }
    if (merged.expiry_date < startDate) {
      throw new ValidationError('到期日期不能早于开始日期', 'expiry_date');
    }
    // 新增记录时同时给了自定义开始/结束日期、但没有指定周期：自动计算周期
    if (isCreate && patch.period === undefined && patch.start_date !== undefined && hasExplicitExpiry) {
      try {
        const inferred = inferPeriodFromRange(merged.start_date, patch.expiry_date);
        merged.period = inferred.period;
        if (inferred.period === 'custom') {
          merged.period_value = inferred.period_value;
          merged.period_unit = inferred.period_unit;
        } else {
          merged.period_value = 1;
          merged.period_unit = 'month';
        }
      } catch (err) {
        throw new ValidationError(err.message || '无法自动计算周期', 'expiry_date');
      }
    }
  }
  if (merged.price === undefined) merged.price = 0;
  if (!merged.currency) merged.currency = 'CNY';
  if (!merged.period) merged.period = 'month';
  if (!merged.period_value) merged.period_value = 1;
  if (!merged.period_unit) merged.period_unit = 'month';
  if (merged.auto_renew === undefined) merged.auto_renew = 0;
  if (merged.note === undefined) merged.note = '';
  return merged;
}

/**
 * 把一行记录补上派生字段（日均、月均、状态、折合人民币月/日成本）。
 * 传入 fx（含 rate）时，USD 记录会多出 monthly_cost_cny / daily_cost_cny（自动按汇率折算成人民币）。
 */
export function decorateRecord(row, todayStr, fx = null) {
  if (!row) return row;
  const isLifetime = row.period === 'lifetime';
  const status = isLifetime ? 'lifetime' : expiryStatus(row.expiry_date, todayStr);
  const mc = monthlyCost(row.price, row.period, row.period_value, row.period_unit);
  const dc = dailyCost(row.price, row.period, row.period_value, row.period_unit);
  let monthlyCny = null;
  let dailyCny = null;
  const rate = fx ? sanitizeRate(fx.rate) : null;
  if (rate !== null) {
    if (row.currency === 'CNY') {
      monthlyCny = mc;
      dailyCny = dc;
    } else if (row.currency === 'USD') {
      monthlyCny = round2(mc * rate);
      dailyCny = round2(dc * rate);
    }
  }
  return {
    ...row,
    is_lifetime: isLifetime,
    status,
    days_left: isLifetime ? null : daysLeft(row.expiry_date, todayStr),
    monthly_cost: mc,
    daily_cost: dc,
    monthly_cost_cny: monthlyCny,
    daily_cost_cny: dailyCny,
  };
}

export class Store {
  constructor(db) {
    this.db = db;
  }

  // ---------- members ----------

  async listMembers() {
    const { results } = await this.db
      .prepare('SELECT * FROM members ORDER BY name COLLATE NOCASE ASC')
      .all();
    return results || [];
  }

  async getMember(id) {
    return this.db.prepare('SELECT * FROM members WHERE id = ?').bind(id).first();
  }

  async findMemberByName(name) {
    return this.db.prepare('SELECT * FROM members WHERE name = ?').bind(name).first();
  }

  async createMember(input) {
    const data = normalizeMemberInput(input);
    const id = newId('mbr');
    const ts = nowIso();
    await this.db
      .prepare(
        `INSERT INTO members (id, name, platform, category, owner, auto_renew, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        data.name,
        data.platform ?? '',
        data.category ?? '',
        data.owner ?? '',
        data.auto_renew ?? 0,
        data.note ?? '',
        ts,
        ts,
      )
      .run();
    return this.getMember(id);
  }

  async updateMember(id, patch) {
    const existing = await this.getMember(id);
    if (!existing) return null;
    const data = normalizeMemberInput(patch, { partial: true });
    const fields = Object.keys(data).filter((k) => MEMBER_FIELDS.includes(k));
    if (fields.length === 0) return existing;
    const sets = fields.map((f) => `${f} = ?`).join(', ');
    const values = fields.map((f) => data[f]);
    await this.db
      .prepare(`UPDATE members SET ${sets}, updated_at = ? WHERE id = ?`)
      .bind(...values, nowIso(), id)
      .run();
    return this.getMember(id);
  }

  async deleteMember(id) {
    // 显式先删记录：不依赖数据库是否开启了外键约束
    await this.db.prepare('DELETE FROM records WHERE member_id = ?').bind(id).run();
    const res = await this.db.prepare('DELETE FROM members WHERE id = ?').bind(id).run();
    return (res.meta && res.meta.changes) || 0;
  }

  /** 只刷新 updated_at，用于记录变动后让会员的"最近修改"排序保持准确 */
  async touchMember(id) {
    await this.db.prepare('UPDATE members SET updated_at = ? WHERE id = ?').bind(nowIso(), id).run();
  }

  // ---------- settings（键值配置） ----------

  async getSetting(key) {
    return this.db.prepare('SELECT value, updated_at FROM settings WHERE key = ?').bind(key).first();
  }

  async setSetting(key, value) {
    const ts = nowIso();
    await this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, String(value), ts)
      .run();
  }

  // ---------- records ----------

  async listRecords({ memberId, from, to } = {}) {
    const where = [];
    const binds = [];
    if (memberId) {
      where.push('member_id = ?');
      binds.push(memberId);
    }
    if (from) {
      where.push('expiry_date >= ?');
      binds.push(from);
    }
    if (to) {
      where.push('expiry_date <= ?');
      binds.push(to);
    }
    const sql = `SELECT * FROM records ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY expiry_date ASC, created_at ASC`;
    const { results } = await this.db.prepare(sql).bind(...binds).all();
    return results || [];
  }

  async getRecord(id) {
    return this.db.prepare('SELECT * FROM records WHERE id = ?').bind(id).first();
  }

  async createRecord(input) {
    if (!input.member_id) throw new ValidationError('缺少会员 ID', 'member_id');
    const member = await this.getMember(input.member_id);
    if (!member) throw new ValidationError('会员不存在', 'member_id');
    const patch = normalizeRecordInput(input, { partial: true });
    const merged = resolveRecord({ price: 0, currency: 'CNY', period: 'month' }, patch, { isCreate: true });
    const id = newId('rec');
    const ts = nowIso();
    await this.db
      .prepare(
        `INSERT INTO records
         (id, member_id, price, currency, period, period_value, period_unit, start_date, expiry_date, auto_renew, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.member_id,
        merged.price,
        merged.currency,
        merged.period,
        merged.period_value,
        merged.period_unit,
        merged.start_date,
        merged.expiry_date,
        merged.auto_renew,
        merged.note,
        ts,
        ts,
      )
      .run();
    return this.getRecord(id);
  }

  async updateRecord(id, patch) {
    const existing = await this.getRecord(id);
    if (!existing) return null;
    const clean = normalizeRecordInput(patch, { partial: true });
    const merged = resolveRecord(existing, clean, { isCreate: false });
    const ts = nowIso();
    await this.db
      .prepare(
        `UPDATE records SET price = ?, currency = ?, period = ?, period_value = ?, period_unit = ?,
           start_date = ?, expiry_date = ?, auto_renew = ?, note = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        merged.price,
        merged.currency,
        merged.period,
        merged.period_value,
        merged.period_unit,
        merged.start_date,
        merged.expiry_date,
        merged.auto_renew,
        merged.note,
        ts,
        id,
      )
      .run();
    return this.getRecord(id);
  }

  async deleteRecord(id) {
    const res = await this.db.prepare('DELETE FROM records WHERE id = ?').bind(id).run();
    return (res.meta && res.meta.changes) || 0;
  }
}

export { RECORD_FIELDS };
