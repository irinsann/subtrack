// 集成测试：直接把 src/index.js 的 fetch 当作 HTTP 入口，
// 用 node:sqlite 模拟 D1，覆盖 Cloudflare Access 鉴权、会员 CRUD、记录、续费、导出和统计。

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import { createTestDb, createAccessTestAuth, req } from './helpers.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const BASE_ENV = {
  TZ_OFFSET_MINUTES: '480',
  // 测试不访问外网：用假数据源模拟实时汇率接口
  FX_FETCH_IMPL: async (url) => {
    const body = String(url).includes('frankfurter')
      ? { base: 'USD', rates: { CNY: 7.1 } }
      : { result: 'success', rates: { CNY: 7.2 } };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  },
};

let db;
let env;
let accessAuth;
let jwt;

async function call(path, opts = {}) {
  return worker.fetch(req(path, { jwt, ...opts }), env);
}

async function jsonOf(res) {
  return res.json();
}

before(async () => {
  const files = (await readdir(join(root, 'migrations'))).filter((f) => f.endsWith('.sql')).sort();
  const schema = (
    await Promise.all(files.map((f) => readFile(join(root, 'migrations', f), 'utf8')))
  ).join('\n');
  db = await createTestDb(schema);
  accessAuth = await createAccessTestAuth();
  env = { ...BASE_ENV, ...accessAuth.env, DB: db };
});

test('健康检查不需要登录', async () => {
  const res = await worker.fetch(req('/api/health'), env);
  assert.equal(res.status, 200);
  assert.equal((await jsonOf(res)).ok, true);
});

test('非本地 HTTP 请求 301 跳转到 HTTPS（保留路径与查询串）', async () => {
  const res = await worker.fetch(new Request('http://subtrack.irin.im/pricing?from=mail'), env);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://subtrack.irin.im/pricing?from=mail');
  // 本地开发地址不跳转
  const local = await worker.fetch(new Request('http://127.0.0.1:8787/api/health'), env);
  assert.equal(local.status, 200);
  // 本地 wrangler dev 配置了自定义域路由时，额外用 LOCAL_DEV=1 跳过跳转
  const dev = await worker.fetch(new Request('http://subtrack.irin.im/api/health'), { ...env, LOCAL_DEV: '1' });
  assert.equal(dev.status, 200);
});

test('未携带 Cloudflare Access JWT 时访问数据接口返回 401', async () => {
  const res = await worker.fetch(req('/api/members'), env);
  assert.equal(res.status, 401);
  const session = await jsonOf(await worker.fetch(req('/api/session'), env));
  assert.equal(session.configured, true);
  assert.equal(session.authed, false);
  assert.equal(session.auth_mode, 'cloudflare_access');
  assert.equal(session.team_domain, 'irin-auth.cloudflareaccess.com');
});

test('缺少 Cloudflare Access 环境变量时 /api/session 提示未配置', async () => {
  const res = await worker.fetch(req('/api/session'), { DB: db });
  const body = await jsonOf(res);
  assert.equal(body.configured, false);
  assert.deepEqual(body.missing.sort(), ['ACCESS_AUD', 'ACCESS_TEAM_DOMAIN']);
});

test('已移除旧口令登录接口', async () => {
  const res = await worker.fetch(req('/api/login', { method: 'POST', body: { password: 'any' } }), env);
  assert.equal(res.status, 401);
});

test('有效 Cloudflare Access JWT 通过校验（Header 与 CF_Authorization Cookie）', async () => {
  jwt = await accessAuth.signToken();

  const session = await jsonOf(await call('/api/session'));
  assert.equal(session.authed, true);
  assert.equal(session.user.email, accessAuth.email);
  assert.equal(session.logout_url, '/cdn-cgi/access/logout');

  const viaCookie = await worker.fetch(
    req('/api/session', { cookie: `CF_Authorization=${encodeURIComponent(jwt)}` }),
    env,
  );
  const cookieSession = await jsonOf(viaCookie);
  assert.equal(cookieSession.authed, true);
  assert.equal(cookieSession.user.email, accessAuth.email);
});

test('伪造签名、过期、错误 iss / aud / email 的 JWT 均无法通过校验', async () => {
  const forged = jwt.slice(0, -4) + (jwt.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  assert.equal((await worker.fetch(req('/api/members', { jwt: forged }), env)).status, 401);

  const expired = await accessAuth.signToken({ exp: Math.floor(Date.now() / 1000) - 120 });
  assert.equal((await worker.fetch(req('/api/members', { jwt: expired }), env)).status, 401);

  const wrongIss = await accessAuth.signToken({ iss: 'https://other-team.cloudflareaccess.com' });
  assert.equal((await worker.fetch(req('/api/members', { jwt: wrongIss }), env)).status, 403);

  const wrongAud = await accessAuth.signToken({ aud: ['other-aud'] });
  assert.equal((await worker.fetch(req('/api/members', { jwt: wrongAud }), env)).status, 403);

  const wrongEmail = await accessAuth.signToken({ email: 'intruder@example.com' });
  assert.equal((await worker.fetch(req('/api/members', { jwt: wrongEmail }), env)).status, 403);
});

test('DEV_BYPASS_AUTH 仅在本地请求生效，线上域名不会绕过', async () => {
  const devEnv = { ...env, DEV_BYPASS_AUTH: '1' };
  const localRes = await worker.fetch(
    req('/api/session', { origin: 'http://127.0.0.1:8787' }),
    devEnv,
  );
  assert.equal((await jsonOf(localRes)).authed, true);

  const prodRes = await worker.fetch(
    req('/api/members', { origin: 'https://subtrack.irin.im' }),
    devEnv,
  );
  assert.equal(prodRes.status, 401);
});

test('创建会员，重名返回 409', async () => {
  const res = await call('/api/members', {
    method: 'POST',
    body: { name: 'Netflix 高级版', platform: 'Netflix', category: '视频', owner: '我' },
  });
  assert.equal(res.status, 201);
  const body = await jsonOf(res);
  assert.ok(body.member.id);
  assert.equal(body.member.name, 'Netflix 高级版');

  const dup = await call('/api/members', { method: 'POST', body: { name: 'Netflix 高级版' } });
  assert.equal(dup.status, 409);
});

test('会员名为空校验失败', async () => {
  const res = await call('/api/members', { method: 'POST', body: { name: '   ' } });
  assert.equal(res.status, 400);
  const body = await jsonOf(res);
  assert.equal(body.field, 'name');
});

test('创建会员时可同时写入首条记录并自动推算到期日', async () => {
  const res = await call('/api/members', {
    method: 'POST',
    body: {
      name: '网易云音乐',
      platform: '网易云',
      category: '音乐',
      record: { price: 15, currency: 'CNY', period: 'month', start_date: '2024-01-01' },
    },
  });
  assert.equal(res.status, 201);
  const { member } = await jsonOf(res);
  const list = await (await call('/api/members')).json();
  const m = list.members.find((x) => x.id === member.id);
  assert.equal(m.records.length, 1);
  assert.equal(m.records[0].expiry_date, '2024-01-31');
  assert.equal(m.records[0].monthly_cost, 15);
});

test('记录的到期日可显式指定，早于开始日会被拒绝', async () => {
  const members = await (await call('/api/members')).json();
  const m = members.members.find((x) => x.name === 'Netflix 高级版');

  const bad = await call('/api/records', {
    method: 'POST',
    body: { member_id: m.id, price: 100, period: 'month', start_date: '2024-03-01', expiry_date: '2024-02-01' },
  });
  assert.equal(bad.status, 400);
  assert.equal((await jsonOf(bad)).field, 'expiry_date');

  const ok = await call('/api/records', {
    method: 'POST',
    body: { member_id: m.id, price: 120, currency: 'CNY', period: 'year', start_date: '2024-03-01' },
  });
  assert.equal(ok.status, 201);
  const rec = (await jsonOf(ok)).record;
  assert.equal(rec.expiry_date, '2025-02-28');
  assert.equal(rec.daily_cost, 0.33);
});

test('修改记录后到期日按新参数重算', async () => {
  const list = await (await call('/api/records')).json();
  const rec = list.records.find((r) => r.period === 'year');
  const res = await call(`/api/records/${rec.id}`, {
    method: 'PATCH',
    body: { period: 'month', start_date: '2024-04-10' },
  });
  assert.equal(res.status, 200);
  const updated = (await jsonOf(res)).record;
  assert.equal(updated.expiry_date, '2024-05-09');
  assert.equal(updated.price, 120); // 未传的字段保持原值
});

test('一键续费从上一期到期日次日开始', async () => {
  const list = await (await call('/api/records')).json();
  const rec = list.records.find((r) => r.start_date === '2024-04-10');
  const res = await call(`/api/records/${rec.id}/renew`, { method: 'POST', body: { price: 130 } });
  assert.equal(res.status, 201);
  const renewed = (await jsonOf(res)).record;
  assert.equal(renewed.start_date, '2024-05-10');
  assert.equal(renewed.expiry_date, '2024-06-09');
  assert.equal(renewed.price, 130);
});

test('会员视图按到期时间排序并附带汇总', async () => {
  const body = await (await call('/api/members')).json();
  assert.ok(body.members.length >= 2);
  assert.ok(body.summary.counts.total >= 2);
  const netflix = body.members.find((m) => m.name === 'Netflix 高级版');
  assert.equal(netflix.record_count, 2);
  assert.equal(netflix.total_paid, 250);
  assert.ok(netflix.current.monthly_cost_cny > 0);
  assert.ok(netflix.current.daily_cost_cny > 0);
  assert.ok(['expired', 'expiring', 'active'].includes(netflix.status));
});

test('导出 CSV 带 BOM 和表头', async () => {
  const res = await call('/api/export?format=csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /subtrack-/);
  const buf = new Uint8Array(await res.arrayBuffer());
  // UTF-8 BOM：EF BB BF，保证 Excel 正确识别中文
  assert.deepEqual(Array.from(buf.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const text = new TextDecoder().decode(buf);
  assert.ok(text.includes('会员,平台,分类'));
  assert.ok(text.includes('折合人民币月成本,折合人民币日成本,备注'));
  assert.ok(text.includes('Netflix 高级版'));
});

test('导出 JSON 包含会员与记录', async () => {
  const body = await (await call('/api/export?format=json')).json();
  assert.ok(body.members.length >= 2);
  assert.ok(body.records.length >= 3);
  assert.ok(body.records.every((r) => typeof r.daily_cost_cny === 'number'));
  assert.ok(body.today);
});

test('删除会员会级联删除其记录', async () => {
  const body = await (await call('/api/members')).json();
  const target = body.members.find((m) => m.name === '网易云音乐');
  const res = await call(`/api/members/${target.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  const records = await (await call(`/api/records?member_id=${target.id}`)).json();
  assert.equal(records.records.length, 0);

  const missing = await call(`/api/members/${target.id}`, { method: 'DELETE' });
  assert.equal(missing.status, 404);
});

test('新增会员的首条记录可以只填结束时间，自动按周期倒推开始日', async () => {
  const res = await call('/api/members', {
    method: 'POST',
    body: {
      name: '倒推到期测试会员',
      platform: '自动化',
      record: { price: 88, currency: 'CNY', period: 'month', expiry_date: '2027-03-31' },
    },
  });
  assert.equal(res.status, 201);
  const { member } = await jsonOf(res);
  const list = await jsonOf(await call(`/api/records?member_id=${member.id}`));
  assert.equal(list.records.length, 1);
  assert.equal(list.records[0].expiry_date, '2027-03-31');
  assert.equal(list.records[0].start_date, '2027-03-01');
  assert.equal(list.records[0].monthly_cost, 88);
  assert.ok(list.records[0].days_left >= 90);

  const removed = await call(`/api/members/${member.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
});

test('既没有开始日期也没有结束时间的记录会被拒绝并指出字段', async () => {
  const members = await jsonOf(await call('/api/members'));
  const target = members.members[0];
  const res = await call('/api/records', {
    method: 'POST',
    body: { member_id: target.id, price: 20, currency: 'CNY', period: 'month' },
  });
  assert.equal(res.status, 400);
  const err = await jsonOf(res);
  assert.equal(err.field, 'start_date');
});

test('同时给出自定义开始/结束日期且省略 period 时自动计算周期', async () => {
  const name = '自动周期测试会员';
  const created = await call('/api/members', {
    method: 'POST',
    body: {
      name,
      record: {
        price: 90,
        currency: 'CNY',
        start_date: '2027-01-01',
        expiry_date: '2027-02-14',
      },
    },
  });
  assert.equal(created.status, 201);
  const { member } = await jsonOf(created);
  const records = await jsonOf(await call(`/api/records?member_id=${member.id}`));
  assert.equal(records.records.length, 1);
  const custom = records.records[0];
  assert.equal(custom.period, 'custom');
  assert.equal(custom.period_value, 45);
  assert.equal(custom.period_unit, 'day');
  assert.equal(custom.start_date, '2027-01-01');
  assert.equal(custom.expiry_date, '2027-02-14');
  assert.equal(custom.monthly_cost, 60);
  assert.equal(custom.daily_cost, 2);

  // 标准周期同样可由起止日期自动识别；显式指定的 period 仍优先
  const members = await jsonOf(await call('/api/members'));
  const target = members.members.find((m) => m.name !== name);
  const half = await call('/api/records', {
    method: 'POST',
    body: {
      member_id: target.id,
      price: 180,
      currency: 'CNY',
      start_date: '2027-01-01',
      expiry_date: '2027-06-30',
    },
  });
  assert.equal(half.status, 201);
  const halfRecord = (await jsonOf(half)).record;
  assert.equal(halfRecord.period, 'half_year');
  assert.equal(halfRecord.period_value, 1);
  assert.equal(halfRecord.period_unit, 'month');
  assert.equal(halfRecord.expiry_date, '2027-06-30');
  assert.equal(halfRecord.monthly_cost, 30);
  assert.equal(halfRecord.daily_cost, 1);

  const explicit = await call('/api/records', {
    method: 'POST',
    body: {
      member_id: member.id,
      price: 30,
      currency: 'CNY',
      period: 'month',
      period_value: 1,
      period_unit: 'month',
      start_date: '2027-01-01',
      expiry_date: '2027-02-14',
    },
  });
  assert.equal(explicit.status, 201);
  assert.equal((await jsonOf(explicit)).record.period, 'month');

  assert.equal((await call(`/api/records/${halfRecord.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call(`/api/members/${member.id}`, { method: 'DELETE' })).status, 200);
});

test('永久会员：lifetime 记录无到期日、不计入月均 / 日均，也不能续费', async () => {
  const beforeSummary = (await jsonOf(await call('/api/summary'))).summary;
  const created = await call('/api/members', {
    method: 'POST',
    body: {
      name: '永久会员测试会员',
      record: { price: 199, currency: 'CNY', period: 'lifetime', start_date: '2026-01-01' },
    },
  });
  assert.equal(created.status, 201);
  const { member } = await jsonOf(created);

  const members = await jsonOf(await call('/api/members'));
  const m = members.members.find((x) => x.id === member.id);
  assert.equal(m.status, 'lifetime');
  assert.equal(m.expiry_date, '9999-12-31');
  assert.equal(m.days_left, null);
  assert.equal(m.current.period, 'lifetime');
  assert.equal(m.current.is_lifetime, true);
  assert.equal(m.current.expiry_date, '9999-12-31');
  assert.equal(m.current.days_left, null);
  assert.equal(m.current.monthly_cost, 0);
  assert.equal(m.current.daily_cost, 0);
  assert.equal(m.current.monthly_cost_cny, 0);
  assert.equal(m.current.daily_cost_cny, 0);
  assert.equal(m.total_paid, 199);
  assert.equal(m.total_paid_cny, 199);
  assert.equal(members.summary.counts.lifetime, beforeSummary.counts.lifetime + 1);
  assert.equal(members.summary.monthly.total_cny, beforeSummary.monthly.total_cny);
  assert.equal(members.summary.daily.total_cny, beforeSummary.daily.total_cny);

  const renew = await call(`/api/records/${m.current.id}/renew`, { method: 'POST', body: { price: 199 } });
  assert.equal(renew.status, 400);
  assert.match((await jsonOf(renew)).error, /永久会员无需续费/);

  // PATCH 调整永久记录价格仍保持 lifetime（哨兵到期日不被改回）
  const patched = await call(`/api/records/${m.current.id}`, {
    method: 'PATCH',
    body: { price: 188, expiry_date: '2027-01-01' },
  });
  assert.equal(patched.status, 200);
  const patchedRecord = (await jsonOf(patched)).record;
  assert.equal(patchedRecord.period, 'lifetime');
  assert.equal(patchedRecord.price, 188);
  assert.equal(patchedRecord.expiry_date, '9999-12-31');
  assert.equal(patchedRecord.status, 'lifetime');
  assert.equal(patchedRecord.monthly_cost, 0);

  // 普通记录可以改成永久会员，也可以再改回普通周期
  const second = await call('/api/members', {
    method: 'POST',
    body: {
      name: '转永久测试会员',
      record: { price: 50, currency: 'CNY', period: 'month', start_date: '2027-01-01' },
    },
  });
  assert.equal(second.status, 201);
  const secondMember = (await jsonOf(second)).member;
  const secondRecords = await jsonOf(await call(`/api/records?member_id=${secondMember.id}`));
  const recId = secondRecords.records[0].id;
  const toLifetime = await call(`/api/records/${recId}`, {
    method: 'PATCH',
    body: { period: 'lifetime', start_date: '2026-06-01' },
  });
  assert.equal(toLifetime.status, 200);
  const life = (await jsonOf(toLifetime)).record;
  assert.equal(life.period, 'lifetime');
  assert.equal(life.status, 'lifetime');
  assert.equal(life.expiry_date, '9999-12-31');
  assert.equal(life.days_left, null);
  assert.equal(life.daily_cost, 0);

  const backToMonth = await call(`/api/records/${recId}`, {
    method: 'PATCH',
    body: { period: 'month', start_date: '2027-01-01' },
  });
  assert.equal(backToMonth.status, 200);
  const normal = (await jsonOf(backToMonth)).record;
  assert.equal(normal.period, 'month');
  assert.equal(normal.expiry_date, '2027-01-31');
  assert.notEqual(normal.status, 'lifetime');

  assert.equal((await call(`/api/members/${member.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call(`/api/members/${secondMember.id}`, { method: 'DELETE' })).status, 200);
});

test('未知接口返回 404', async () => {
  const res = await call('/api/nope');
  assert.equal(res.status, 404);
});
