// 测试用 D1 适配器：用 node:sqlite 在本地模拟 Cloudflare D1 的 API。
// 只实现本服务用到的子集（prepare/bind/all/first/run/exec）。

import { DatabaseSync } from 'node:sqlite';

function normalizeValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

class ShimStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }

  bind(...values) {
    this.params = values.map(normalizeValue);
    return this;
  }

  async all() {
    const stmt = this.db.prepare(this.sql);
    const results = stmt.all(...this.params);
    return { success: true, results, meta: { changes: 0 } };
  }

  async first() {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.params);
    return row ?? null;
  }

  async run() {
    const stmt = this.db.prepare(this.sql);
    const info = stmt.run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
    };
  }
}

/** 创建一个内存数据库，并执行建表 SQL */
export async function createTestDb(schemaSql) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  if (schemaSql) raw.exec(schemaSql);
  const db = {
    prepare: (sql) => new ShimStatement(raw, sql),
    exec: async (sql) => raw.exec(sql),
    batch: async (stmts) => Promise.all(stmts.map((s) => s.all())),
    async _raw() {
      return raw;
    },
  };
  return db;
}

/** 构造一个 fetch 请求 */
export function req(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  return new Request(`https://subtrack.test${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** 从响应里取出 set-cookie 的 value（去掉属性） */
export function cookieValue(res) {
  const raw = res.headers.get('set-cookie');
  if (!raw) return null;
  return raw.split(';')[0];
}
