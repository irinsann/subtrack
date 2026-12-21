// 汇率与美元→人民币自动换算测试：全部用注入的假数据源，不访问外网。

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import { DEFAULT_USD_CNY, FX_TTL_MS, parseStoredFx, presentFx, sanitizeRate } from '../src/lib/fx.js';
import { createTestDb, req, cookieValue } from './helpers.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let schemaSql = '';
let db;
let env;
let cookie;
let calls = [];

function makeEnv(dbOverride) {
  const e = {
    SESSION_SECRET: 'fx-test-secret-0123456789abcdef',
    ACCESS_PASSWORD: 'let-me-in',
    TZ_OFFSET_MINUTES: '480',
    DB: dbOverride || db,
    __fail: false,
    __liveRate: 7.5,
  };
  e.FX_FETCH_IMPL = async (url) => {
    calls.push(String(url));
    if (e.__fail) throw new Error('simulated network down');
    const isFrankfurter = String(url).includes('frankfurter');
    const body = isFrankfurter
      ? { base: 'USD', rates: { CNY: e.__liveRate } }
      : { result: 'success', rates: { CNY: e.__liveRate } };
    // 让第二个数据源慢一点，保证测试里的胜出者稳定是 Frankfurter
    if (!isFrankfurter) await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return e;
}

async function call(path, opts = {}) {
  return worker.fetch(req(path, { cookie, ...opts }), env);
}

async function j(res) {
  return res.json();
}

before(async () => {
  const files = (await readdir(join(root, 'migrations'))).filter((f) => f.endsWith('.sql')).sort();
  schemaSql = (
    await Promise.all(files.map((f) => readFile(join(root, 'migrations', f), 'utf8')))
  ).join('\n');
  db = await createTestDb(schemaSql);
  env = makeEnv(db);
});

/* ---------------- 纯函数 ---------------- */

test('汇率校验：只接受 1–20 之间的数字', () => {
  assert.equal(sanitizeRate('7.25'), 7.25);
  assert.equal(sanitizeRate(6.7038), 6.7038);
  assert.equal(sanitizeRate(7.123456789), 7.123457);
  assert.equal(sanitizeRate(0.99), null);
  assert.equal(sanitizeRate(20.01), null);
  assert.equal(sanitizeRate('abc'), null);
  assert.equal(sanitizeRate(null), null);
  assert.equal(sanitizeRate(undefined), null);
  assert.equal(sanitizeRate(Infinity), null);
});

test('缓存行解析：损坏的 JSON / 非法汇率一律当作没有缓存', () => {
  assert.equal(parseStoredFx(null), null);
  assert.equal(parseStoredFx('not json'), null);
  assert.equal(parseStoredFx(JSON.stringify({ rate: 0 })), null);
  const ok = parseStoredFx(JSON.stringify({ rate: 7.2, source: 'frankfurter', mode: 'auto', fetched_at: '2026-12-19T00:00:00.000Z' }));
  assert.equal(ok.rate, 7.2);
  assert.equal(ok.source, 'frankfurter');
  assert.equal(ok.mode, 'auto');
  const p = presentFx(ok);
  assert.equal(p.base, 'USD');
  assert.equal(p.quote, 'CNY');
  assert.equal(p.source_label, 'Frankfurter · 欧洲央行参考汇率');
  assert.equal(p.stale, false);
});

/* ---------------- API 集成 ---------------- */

test('未登录不能读取或修改汇率', async () => {
  assert.equal((await call('/api/rate')).status, 401);
  assert.equal((await call('/api/rate', { method: 'PUT', body: { rate: 7 } })).status, 401);
  assert.equal((await call('/api/rate/refresh', { method: 'POST' })).status, 401);
});

test('登录成功', async () => {
  const res = await call('/api/login', { method: 'POST', body: { password: 'let-me-in' } });
  assert.equal(res.status, 200);
  cookie = cookieValue(res);
  assert.ok(cookie);
});

test('创建人民币会员与美元会员', async () => {
  const rmb = await call('/api/members', {
    method: 'POST',
    body: {
      name: '人民币月付会员',
      record: { price: 120, currency: 'CNY', period: 'month', start_date: '2026-12-01' },
    },
  });
  assert.equal(rmb.status, 201);
  const usd = await call('/api/members', {
    method: 'POST',
    body: {
      name: '美元月付会员',
      record: { price: 20, currency: 'USD', period: 'month', start_date: '2026-12-01' },
    },
  });
  assert.equal(usd.status, 201);
  assert.equal(calls.length, 0, '创建会员本身不应触发汇率请求');
});

test('首次读取自动拉取实时汇率并缓存', async () => {
  const before = calls.length;
  const res = await call('/api/members');
  assert.equal(res.status, 200);
  const body = await j(res);
  assert.equal(body.fx.rate, 7.5);
  assert.equal(body.fx.base, 'USD');
  assert.equal(body.fx.quote, 'CNY');
  assert.equal(body.fx.mode, 'auto');
  assert.equal(body.fx.source, 'frankfurter');
  assert.equal(body.fx.source_label, 'Frankfurter · 欧洲央行参考汇率');
  assert.equal(body.fx.stale, false);
  assert.ok(!Number.isNaN(Date.parse(body.fx.fetched_at)));
  assert.equal(calls.length - before, 2, '两个数据源并发请求');
});

test('美元记录自动折算成人民币：单条记录与月成本合计', async () => {
  const body = await j(await call('/api/members'));
  const cnyMember = body.members.find((m) => m.name === '人民币月付会员');
  const usdMember = body.members.find((m) => m.name === '美元月付会员');

  assert.equal(cnyMember.current.currency, 'CNY');
  assert.equal(cnyMember.current.monthly_cost, 120);
  assert.equal(cnyMember.current.monthly_cost_cny, 120);
  assert.equal(cnyMember.current.daily_cost, 4);
  assert.equal(cnyMember.current.daily_cost_cny, 4);

  assert.equal(usdMember.current.currency, 'USD');
  assert.equal(usdMember.current.monthly_cost, 20);
  assert.equal(usdMember.current.monthly_cost_cny, 150, '20 USD × 7.5 = 150 CNY');
  assert.equal(usdMember.current.daily_cost, 0.67);
  assert.equal(usdMember.current.daily_cost_cny, 5.03, '0.67 USD × 7.5 ≈ 5.03 CNY');

  assert.equal(body.summary.monthly.cny, 120);
  assert.equal(body.summary.monthly.usd_original, 20);
  assert.equal(body.summary.monthly.usd_converted_cny, 150);
  assert.equal(body.summary.monthly.total_cny, 270);
  assert.equal(body.summary.monthly.rate, 7.5);
  assert.equal(body.summary.daily.cny, 4);
  assert.equal(body.summary.daily.usd_original, 0.67);
  assert.equal(body.summary.daily.usd_converted_cny, 5.03);
  assert.equal(body.summary.daily.total_cny, 9.03);
  assert.equal(body.summary.daily.rate, 7.5);
  // 原币种合计仍然保留
  assert.equal(body.summary.monthly_by_currency.CNY, 120);
  assert.equal(body.summary.monthly_by_currency.USD, 20);
});

test('12 小时内重复读取直接命中缓存，不再请求外部接口', async () => {
  const before = calls.length;
  const a = await j(await call('/api/members'));
  const b = await j(await call('/api/summary'));
  const c = await j(await call('/api/rate'));
  assert.equal(calls.length, before, '缓存期内不应发起外部请求');
  assert.equal(a.fx.rate, 7.5);
  assert.equal(b.summary.monthly.total_cny, 270);
  assert.equal(b.summary.daily.total_cny, 9.03);
  assert.equal(c.fx.rate, 7.5);
});

test('记录列表同样返回折算后的人民币月成本', async () => {
  const body = await j(await call('/api/records'));
  const usd = body.records.find((r) => r.currency === 'USD');
  const cny = body.records.find((r) => r.currency === 'CNY');
  assert.equal(usd.monthly_cost_cny, 150);
  assert.equal(cny.monthly_cost_cny, 120);
  assert.equal(usd.daily_cost, 0.67);
  assert.equal(usd.daily_cost_cny, 5.03);
  assert.equal(cny.daily_cost_cny, 4);
  assert.equal(body.fx.rate, 7.5);
});

test('非美元/人民币币种会被拒绝（创建与修改）', async () => {
  const members = (await j(await call('/api/members'))).members;
  const cny = members.find((m) => m.name === '人民币月付会员');
  const bad = await call('/api/records', {
    method: 'POST',
    body: { member_id: cny.id, price: 10, currency: 'EUR', period: 'month', start_date: '2026-12-01' },
  });
  assert.equal(bad.status, 400);
  const err = await j(bad);
  assert.equal(err.field, 'currency');
  assert.match(err.error, /人民币（CNY）或美元（USD）/);

  const badPatch = await call(`/api/records/${cny.current.id}`, { method: 'PATCH', body: { currency: 'GBP' } });
  assert.equal(badPatch.status, 400);

  // 小写币种自动转大写，可正常保存
  const ok = await call(`/api/records/${cny.current.id}`, { method: 'PATCH', body: { currency: 'usd' } });
  assert.equal(ok.status, 200);
  assert.equal((await j(ok)).record.currency, 'USD');
  // 改回人民币，避免影响后续断言
  await call(`/api/records/${cny.current.id}`, { method: 'PATCH', body: { currency: 'CNY' } });
});

test('手动设置汇率：进入手动模式后不再自动拉取', async () => {
  const before = calls.length;
  for (const bad of [0, 21, 'abc', '', null]) {
    const res = await call('/api/rate', { method: 'PUT', body: { rate: bad } });
    assert.equal(res.status, 400, `非法汇率 ${JSON.stringify(bad)} 应被拒绝`);
  }
  const res = await call('/api/rate', { method: 'PUT', body: { rate: 7.25 } });
  assert.equal(res.status, 200);
  const put = await j(res);
  assert.equal(put.fx.rate, 7.25);
  assert.equal(put.fx.source, 'manual');
  assert.equal(put.fx.mode, 'manual');

  const body = await j(await call('/api/members'));
  assert.equal(body.fx.rate, 7.25);
  assert.equal(body.fx.mode, 'manual');
  assert.equal(body.summary.monthly.total_cny, 265, '120 + 20 × 7.25 = 265');
  assert.equal(body.summary.daily.total_cny, 8.86, '4 + 0.67 × 7.25 ≈ 8.86');
  assert.equal(body.members.find((m) => m.name === '美元月付会员').current.monthly_cost_cny, 145);
  assert.equal(body.members.find((m) => m.name === '美元月付会员').current.daily_cost_cny, 4.86);
  assert.equal(calls.length, before, '手动模式不应触发外部请求');
});

test('手动模式下强制刷新失败：返回 502 并保留手动汇率', async () => {
  env.__fail = true;
  const res = await call('/api/rate/refresh', { method: 'POST' });
  assert.equal(res.status, 502);
  const body = await j(res);
  assert.equal(body.ok, false);
  assert.equal(body.fx.rate, 7.25);
  assert.equal(body.fx.mode, 'manual');
  env.__fail = false;
});

test('恢复自动更新：刷新成功覆盖为实时汇率', async () => {
  env.__liveRate = 7.3;
  const res = await call('/api/rate/refresh', { method: 'POST' });
  assert.equal(res.status, 200);
  const body = await j(res);
  assert.equal(body.ok, true);
  assert.equal(body.refreshed, true);
  assert.equal(body.fx.rate, 7.3);
  assert.equal(body.fx.mode, 'auto');
  assert.equal(body.fx.source, 'frankfurter');

  const list = await j(await call('/api/members'));
  assert.equal(list.summary.monthly.total_cny, 266, '120 + 20 × 7.3 = 266');
  assert.equal(list.summary.monthly.rate, 7.3);
  assert.equal(list.summary.daily.total_cny, 8.89, '4 + 0.67 × 7.3 ≈ 8.89');
});

test('缓存超过 12 小时后自动刷新', async () => {
  const old = { rate: 7.3, source: 'frankfurter', mode: 'auto', fetched_at: new Date(Date.now() - FX_TTL_MS - 60000).toISOString() };
  await db.prepare('UPDATE settings SET value = ? WHERE key = ?').bind(JSON.stringify(old), 'fx.usd_cny').run();
  env.__liveRate = 7.4;
  const body = await j(await call('/api/rate'));
  assert.equal(body.fx.rate, 7.4);
  assert.equal(body.fx.stale, false);
});

test('自动刷新失败但存在旧缓存：继续使用旧汇率并标记 stale', async () => {
  const old = { rate: 7.4, source: 'frankfurter', mode: 'auto', fetched_at: new Date(Date.now() - FX_TTL_MS - 60000).toISOString() };
  await db.prepare('UPDATE settings SET value = ? WHERE key = ?').bind(JSON.stringify(old), 'fx.usd_cny').run();
  env.__fail = true;
  const res = await call('/api/members');
  assert.equal(res.status, 200);
  const body = await j(res);
  assert.equal(body.fx.rate, 7.4);
  assert.equal(body.fx.stale, true);
  assert.equal(body.fx.mode, 'auto');
  assert.equal(body.summary.monthly.total_cny, 268, '120 + 20 × 7.4 = 268');
  assert.equal(body.summary.daily.total_cny, 8.96, '4 + 0.67 × 7.4 ≈ 8.96');
  env.__fail = false;
});

test('从未成功拉取且外部接口不可用：回退到默认值，页面仍可用', async () => {
  const db2 = await createTestDb(schemaSql);
  const env2 = makeEnv(db2);
  env2.__fail = true;
  delete env2.USD_CNY_RATE;
  const login = await worker.fetch(req('/api/login', { method: 'POST', body: { password: 'let-me-in' } }), env2);
  const cookie2 = cookieValue(login);
  const created = await worker.fetch(
    req('/api/members', {
      method: 'POST',
      cookie: cookie2,
      body: { name: '离线美元会员', record: { price: 10, currency: 'USD', period: 'month', start_date: '2026-12-01' } },
    }),
    env2,
  );
  assert.equal(created.status, 201);
  const res = await worker.fetch(req('/api/members', { cookie: cookie2 }), env2);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.fx.rate, DEFAULT_USD_CNY);
  assert.equal(body.fx.source, 'default');
  assert.equal(body.fx.stale, true);
  assert.equal(body.summary.monthly.total_cny, Math.round(10 * DEFAULT_USD_CNY * 100) / 100);
  assert.equal(body.summary.daily.total_cny, 2.38, '0.33 USD × 7.2 ≈ 2.38');
});

test('从未成功拉取但配置了 USD_CNY_RATE：优先使用环境变量汇率', async () => {
  const db3 = await createTestDb(schemaSql);
  const env3 = makeEnv(db3);
  env3.__fail = true;
  env3.USD_CNY_RATE = '7.0';
  const login = await worker.fetch(req('/api/login', { method: 'POST', body: { password: 'let-me-in' } }), env3);
  const cookie3 = cookieValue(login);
  await worker.fetch(
    req('/api/members', {
      method: 'POST',
      cookie: cookie3,
      body: { name: '环境变量美元会员', record: { price: 10, currency: 'USD', period: 'month', start_date: '2026-12-01' } },
    }),
    env3,
  );
  const body = await (await worker.fetch(req('/api/members', { cookie: cookie3 }), env3)).json();
  assert.equal(body.fx.rate, 7);
  assert.equal(body.fx.source, 'env');
  assert.equal(body.fx.source_label, '环境变量 USD_CNY_RATE');
  assert.equal(body.summary.monthly.total_cny, 70);
  assert.equal(body.summary.daily.total_cny, 2.31, '0.33 USD × 7.0 = 2.31');
});

test('非美元记录不会被错误换算', async () => {
  const members = (await j(await call('/api/members'))).members;
  const cny = members.find((m) => m.name === '人民币月付会员');
  // 直接往库里塞一条历史遗留的 EUR 记录，验证不会把它当作美元或人民币计入合计
  await db
    .prepare(
      `INSERT INTO records (id, member_id, price, currency, period, period_value, period_unit, start_date, expiry_date, auto_renew, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind('rec_legacy_eur', cny.id, 50, 'EUR', 'month', 1, 'month', '2026-12-01', '2027-01-15', 0, '')
    .run();
  const body = await j(await call('/api/members'));
  const refreshed = body.members.find((m) => m.name === '人民币月付会员');
  // 新的 EUR 记录到期更晚，成为 current；它不应被换算
  assert.equal(refreshed.current.currency, 'EUR');
  assert.equal(refreshed.current.monthly_cost_cny, null);
  assert.equal(refreshed.current.daily_cost_cny, null);
  // EUR 的 50 不计入 total_cny；人民币记录现在没有 current 了，剩下美元 20 × 7.4
  assert.equal(body.summary.monthly.total_cny, 148);
  assert.equal(body.summary.daily.total_cny, 4.96);
  await db.prepare('DELETE FROM records WHERE id = ?').bind('rec_legacy_eur').run();
});
