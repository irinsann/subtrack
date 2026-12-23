// 测试用 D1 适配器 + Cloudflare Access RS256 测试签发器：
// 用 node:sqlite 在本地模拟 Cloudflare D1，用 Web Crypto 签发真实 RS256 Access JWT。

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

function b64urlEncode(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const enc = new TextEncoder();

/** 生成测试用 RSA 密钥对、假 JWKS fetch 实现与 RS256 JWT 签发函数 */
export async function createAccessTestAuth({
  teamDomain = 'irin-auth.cloudflareaccess.com',
  aud = 'test-access-aud-0123456789abcdef',
  email = 'owner@example.com',
  kid = 'test-kid-1',
} = {}) {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const jwksBody = JSON.stringify({
    keys: [{ ...publicJwk, kid, alg: 'RS256', use: 'sig' }],
  });

  const fetchImpl = async () =>
    new Response(jwksBody, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  async function signToken(overrides = {}, headerOverrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', kid, typ: 'JWT', ...headerOverrides };
    const payload = {
      iss: `https://${teamDomain}`,
      aud: [aud],
      sub: 'user-test-sub',
      email,
      iat: now - 10,
      exp: now + 3600,
      ...overrides,
    };
    const h = b64urlEncode(enc.encode(JSON.stringify(header)));
    const p = b64urlEncode(enc.encode(JSON.stringify(payload)));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, enc.encode(`${h}.${p}`));
    return `${h}.${p}.${b64urlEncode(sig)}`;
  }

  return {
    teamDomain,
    aud,
    email,
    kid,
    env: {
      ACCESS_TEAM_DOMAIN: teamDomain,
      ACCESS_AUD: aud,
      OWNER_EMAIL: email,
      ACCESS_FETCH_IMPL: fetchImpl,
    },
    fetchImpl,
    signToken,
  };
}

/** 构造一个 fetch 请求 */
export function req(path, { method = 'GET', body, cookie, jwt, headers = {}, origin = 'https://subtrack.test' } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  if (jwt) h['cf-access-jwt-assertion'] = jwt;
  return new Request(`${origin}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
