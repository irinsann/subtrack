// Cloudflare Worker 入口：静态资源 + JSON API
//
// 路由：
//   POST   /api/login                 登录（校验口令，下发签名 Cookie）
//   POST   /api/logout                退出
//   GET    /api/session               当前登录状态 / 是否已初始化
//   GET    /api/members               会员列表（含其最新记录）
//   POST   /api/members               新增会员
//   PATCH  /api/members/:id           修改会员
//   DELETE /api/members/:id           删除会员（级联删除记录）
//   GET    /api/records               记录列表（可按会员过滤 / 导出）
//   POST   /api/records               新增记录（支持自动推算到期日）
//   PATCH  /api/records/:id           修改记录
//   DELETE /api/records/:id           删除记录
//   POST   /api/records/:id/renew     一键续费（按周期顺延并新建一条记录）
//   GET    /api/summary               统计与到期提醒
//   GET    /api/rate                  当前 USD→CNY 汇率（缓存过期时自动刷新）
//   POST   /api/rate/refresh          忽略缓存，立即拉取实时汇率并恢复自动更新
//   PUT    /api/rate                  手动设置 USD→CNY 汇率（进入手动模式）
//   GET    /api/export?format=csv|json 导出全部数据
//   GET    /api/health                健康检查

import { Store, ValidationError, decorateRecord, isUniqueViolation } from './lib/store.js';
import {
  calcExpiry,
  isValidDate,
  fmtDate,
  monthlyCost,
  dailyCost,
  addDays,
  round2,
} from './lib/dates.js';
import { resolveFx, sanitizeRate, saveManualRate } from './lib/fx.js';
import {
  createSessionToken,
  sessionCookieHeader,
  clearSessionCookieHeader,
  isAuthed,
  timingSafeEqual,
} from './lib/auth.js';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function bad(msg, status = 400, field) {
  return json({ ok: false, error: msg, field }, status);
}

function todayStr(env) {
  // 允许通过 TZ_OFFSET_MINUTES 调整"今天"的判定，默认使用东八区，避免晚 8 小时前跨天。
  const offset = Number(env?.TZ_OFFSET_MINUTES ?? 480);
  const ts = Date.now() + (Number.isFinite(offset) ? offset : 480) * 60 * 1000;
  return fmtDate(new Date(ts));
}

function isSecure(request) {
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

async function readJson(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError('请求体不是合法 JSON');
  }
}

// 登录失败节流：同一 IP 连续失败 5 次后锁 10 分钟。
// 注意：这是单实例内存计数，仅作为"防暴力猜测"的兜底，不是强一致的安全边界。
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const loginFailures = new Map();

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

function loginLocked(ip) {
  const rec = loginFailures.get(ip);
  if (!rec) return 0;
  if (rec.lockedUntil && rec.lockedUntil > Date.now()) return rec.lockedUntil - Date.now();
  if (rec.lockedUntil && rec.lockedUntil <= Date.now()) loginFailures.delete(ip);
  return 0;
}

function recordLoginFailure(ip) {
  const rec = loginFailures.get(ip) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= LOGIN_MAX_FAILS) {
    rec.lockedUntil = Date.now() + LOGIN_LOCK_MS;
    rec.count = 0;
  }
  loginFailures.set(ip, rec);
  // 防止 Map 无限增长
  if (loginFailures.size > 5000) loginFailures.clear();
}

function requireEnv(env) {
  const missing = [];
  if (!env.SESSION_SECRET) missing.push('SESSION_SECRET');
  if (!env.ACCESS_PASSWORD) missing.push('ACCESS_PASSWORD');
  return missing;
}

/** 组装「会员 + 其记录」的视图，供前端一次性渲染；fx 用于给美元记录折算人民币 */
function buildMemberView(members, records, today, fx = null) {
  const byMember = new Map();
  for (const m of members) byMember.set(m.id, { ...m, records: [] });
  for (const r of records) {
    const m = byMember.get(r.member_id);
    if (m) m.records.push(decorateRecord(r, today, fx));
  }
  const out = [];
  for (const m of byMember.values()) {
    m.records.sort((a, b) => (a.expiry_date < b.expiry_date ? -1 : a.expiry_date > b.expiry_date ? 1 : 0));
    const latest = m.records[m.records.length - 1] || null;
    const active = m.records.filter((r) => r.status !== 'expired');
    const nearestActive = active.length ? active[0] : null;
    // 累计花费折合人民币：所有记录都是 CNY/USD 时给出，否则为 null（避免把不同币种直接相加）
    let totalPaidCny = 0;
    let totalPaidConvertible = true;
    for (const r of m.records) {
      if (r.currency === 'CNY') totalPaidCny += Number(r.price) || 0;
      else if (r.currency === 'USD' && r.monthly_cost_cny !== null) {
        // monthly_cost_cny 已经按 fx 折算过；按价格比例还原会引入误差，这里直接用价格 × 汇率
        const rate = fx ? sanitizeRate(fx.rate) : null;
        if (rate === null) {
          totalPaidConvertible = false;
          break;
        }
        totalPaidCny += (Number(r.price) || 0) * rate;
      } else {
        totalPaidConvertible = false;
        break;
      }
    }
    out.push({
      ...m,
      current: latest,
      next_active: nearestActive,
      record_count: m.records.length,
      total_paid: Math.round(m.records.reduce((s, r) => s + (Number(r.price) || 0), 0) * 100) / 100,
      total_paid_cny: totalPaidConvertible ? round2(totalPaidCny) : null,
      status: latest ? latest.status : 'none',
      expiry_date: latest ? latest.expiry_date : null,
      days_left: latest ? latest.days_left : null,
    });
  }
  out.sort((a, b) => {
    const order = { expired: 0, expiring: 1, active: 2, lifetime: 3, unknown: 4, none: 5 };
    const oa = order[a.status] ?? 9;
    const ob = order[b.status] ?? 9;
    if (oa !== ob) return oa - ob;
    return (a.expiry_date || '9999').localeCompare(b.expiry_date || '9999');
  });
  return out;
}

function buildSummary(membersView, today, fx) {
  const counts = { total: membersView.length, active: 0, expiring: 0, expired: 0, lifetime: 0, none: 0 };
  const byCurrency = {};
  let cny = 0;
  let usd = 0;
  let dailyCnyNative = 0;
  let dailyUsdNative = 0;
  const expiringSoon = [];
  const expired = [];
  for (const m of membersView) {
    if (m.status === 'active') counts.active++;
    else if (m.status === 'expiring') counts.expiring++;
    else if (m.status === 'expired') counts.expired++;
    else if (m.status === 'lifetime') counts.lifetime++;
    else counts.none++;
    if (m.current) {
      const c = m.current;
      const mc = monthlyCost(c.price, c.period, c.period_value, c.period_unit);
      const dc = dailyCost(c.price, c.period, c.period_value, c.period_unit);
      byCurrency[c.currency] = round2((byCurrency[c.currency] || 0) + mc);
      if (c.currency === 'CNY') {
        cny += mc;
        dailyCnyNative += dc;
      } else if (c.currency === 'USD') {
        usd += mc;
        dailyUsdNative += dc;
      }
    }
    if (m.status === 'expiring') expiringSoon.push(m);
    if (m.status === 'expired') expired.push(m);
  }
  cny = round2(cny);
  usd = round2(usd);
  dailyCnyNative = round2(dailyCnyNative);
  dailyUsdNative = round2(dailyUsdNative);
  const rate = fx ? sanitizeRate(fx.rate) : null;
  const usdConverted = rate === null ? 0 : round2(usd * rate);
  const dailyUsdConverted = rate === null ? 0 : round2(dailyUsdNative * rate);
  return {
    today,
    counts,
    monthly_by_currency: byCurrency, // 各币种原始月均（未换算），保留给需要原币的人
    monthly: {
      total_cny: round2(cny + usdConverted), // 人民币合计（含美元按汇率折算）
      cny, // 人民币记录月均原始合计
      usd_original: usd, // 美元记录月均原始合计（美元）
      usd_converted_cny: usdConverted, // 美元部分折合人民币
      rate: rate === null ? null : rate,
    },
    daily: {
      total_cny: round2(dailyCnyNative + dailyUsdConverted), // 人民币合计日均成本（含美元折算）
      cny: dailyCnyNative,
      usd_original: dailyUsdNative,
      usd_converted_cny: dailyUsdConverted,
      rate: rate === null ? null : rate,
    },
    expiring_soon: expiringSoon,
    expired,
  };
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function handleApi(request, env, url) {
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const db = env.DB;
  const store = new Store(db);
  const today = todayStr(env);

  // ---- 无需登录的路由 ----
  if (pathname === '/api/health') {
    return json({ ok: true, time: new Date().toISOString() });
  }

  if (pathname === '/api/session' && method === 'GET') {
    const missing = requireEnv(env);
    return json({
      ok: true,
      configured: missing.length === 0,
      missing,
      authed: missing.length === 0 ? await isAuthed(request, env) : false,
      today,
    });
  }

  if (pathname === '/api/login' && method === 'POST') {
    const missing = requireEnv(env);
    if (missing.length) {
      return bad(`服务未配置：${missing.join(', ')}，请在 Cloudflare 控制台或 .dev.vars 中设置`, 500);
    }
    const ip = clientIp(request);
    const locked = loginLocked(ip);
    if (locked) {
      return json(
        { ok: false, error: `尝试次数过多，请 ${Math.ceil(locked / 60000)} 分钟后再试` },
        429,
      );
    }
    let body;
    try {
      body = await readJson(request);
    } catch {
      return bad('请求体不是合法 JSON');
    }
    const pwd = typeof body.password === 'string' ? body.password : '';
    if (!pwd || !timingSafeEqual(pwd, env.ACCESS_PASSWORD)) {
      recordLoginFailure(ip);
      return bad('口令不正确', 401);
    }
    loginFailures.delete(ip);
    const token = await createSessionToken(env.SESSION_SECRET);
    return json(
      { ok: true },
      200,
      { 'set-cookie': sessionCookieHeader(token, { secure: isSecure(request) }) },
    );
  }

  if (pathname === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, {
      'set-cookie': clearSessionCookieHeader({ secure: isSecure(request) }),
    });
  }

  // ---- 以下均需登录 ----
  const missing = requireEnv(env);
  if (missing.length) {
    return bad(`服务未配置：${missing.join(', ')}`, 500);
  }
  if (!(await isAuthed(request, env))) {
    return bad('未登录或登录已过期', 401);
  }

  // GET /api/members
  if (pathname === '/api/members' && method === 'GET') {
    const { fx } = await resolveFx(env, store);
    const [members, records] = await Promise.all([store.listMembers(), store.listRecords()]);
    const view = buildMemberView(members, records, today, fx);
    return json({ ok: true, today, members: view, summary: buildSummary(view, today, fx), fx });
  }

  // POST /api/members
  if (pathname === '/api/members' && method === 'POST') {
    const body = await readJson(request);
    const dup = await store.findMemberByName(String(body.name ?? '').trim());
    if (dup) return bad('已存在同名会员', 409, 'name');
    let member;
    try {
      member = await store.createMember(body);
    } catch (err) {
      // 并发下唯一索引可能先报错，这里兜底成同样的 409
      if (isUniqueViolation(err)) return bad('已存在同名会员', 409, 'name');
      throw err;
    }
    // 新增会员时如果带了记录字段，顺手写一条记录
    if (body.record && typeof body.record === 'object') {
      try {
        await store.createRecord({ ...body.record, member_id: member.id });
      } catch (err) {
        // 记录没写成功就不要留下半成品会员
        await store.deleteMember(member.id).catch(() => {});
        throw err;
      }
    }
    return json({ ok: true, member }, 201);
  }

  // GET /api/records
  if (pathname === '/api/records' && method === 'GET') {
    const memberId = url.searchParams.get('member_id') || undefined;
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (from && !isValidDate(from)) return bad('from 日期格式错误');
    if (to && !isValidDate(to)) return bad('to 日期格式错误');
    const { fx } = await resolveFx(env, store);
    const rows = await store.listRecords({ memberId, from, to });
    return json({ ok: true, today, records: rows.map((r) => decorateRecord(r, today, fx)), fx });
  }

  // POST /api/records
  if (pathname === '/api/records' && method === 'POST') {
    const body = await readJson(request);
    const rec = await store.createRecord(body);
    await store.touchMember(rec.member_id); // 记录变动后刷新会员的 updated_at
    return json({ ok: true, record: decorateRecord(rec, today) }, 201);
  }

  // GET /api/summary
  if (pathname === '/api/summary' && method === 'GET') {
    const { fx } = await resolveFx(env, store);
    const [members, records] = await Promise.all([store.listMembers(), store.listRecords()]);
    const view = buildMemberView(members, records, today, fx);
    return json({ ok: true, summary: buildSummary(view, today, fx), fx });
  }

  // GET /api/rate —— 当前生效的 USD→CNY 汇率（过期会自动拉取实时值）
  if (pathname === '/api/rate' && method === 'GET') {
    const { fx, live_error: liveError } = await resolveFx(env, store);
    return json({ ok: true, fx, ...(liveError ? { warning: liveError } : {}) });
  }

  // POST /api/rate/refresh —— 强制拉取实时汇率并恢复自动更新；失败时保留当前汇率
  if (pathname === '/api/rate/refresh' && method === 'POST') {
    const { fx, refreshed, live_error: liveError } = await resolveFx(env, store, { force: true });
    if (liveError) {
      return json({ ok: false, error: '实时汇率获取失败，已保留当前汇率', fx, refreshed: false }, 502);
    }
    return json({ ok: true, refreshed, fx });
  }

  // PUT /api/rate —— 手动设置汇率（{ rate: 7.25 }），进入手动模式
  if (pathname === '/api/rate' && method === 'PUT') {
    const body = await readJson(request);
    const rate = sanitizeRate(body.rate);
    if (rate === null) throw new ValidationError('汇率需为 1–20 之间的数字', 'rate');
    let fx;
    try {
      fx = await saveManualRate(store, rate);
    } catch (err) {
      console.error('fx save failed', err);
      return bad('保存汇率失败，请确认已执行数据库迁移（0002_settings.sql）', 503);
    }
    return json({ ok: true, fx });
  }

  // GET /api/export
  if (pathname === '/api/export' && method === 'GET') {
    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    const { fx } = await resolveFx(env, store);
    const [members, records] = await Promise.all([store.listMembers(), store.listRecords()]);
    const byId = new Map(members.map((m) => [m.id, m]));
    if (format === 'csv') {
      const header = [
        '会员',
        '平台',
        '分类',
        '负责人',
        '本期价格',
        '币种',
        '周期',
        '开始日期',
        '到期日期',
        '自动续费',
        '状态',
        '折算月成本',
        '折合人民币月成本',
        '折合人民币日成本',
        '备注',
      ];
      const lines = [header.join(',')];
      for (const r of records) {
        const m = byId.get(r.member_id) || {};
        const dec = decorateRecord(r, today, fx);
        lines.push(
          [
            m.name,
            m.platform,
            m.category,
            m.owner,
            r.price,
            r.currency,
            r.period,
            r.start_date,
            r.period === 'lifetime' ? '永久' : r.expiry_date,
            r.auto_renew ? '是' : '否',
            dec.status,
            dec.monthly_cost,
            dec.monthly_cost_cny === null ? '' : dec.monthly_cost_cny,
            dec.daily_cost_cny === null ? '' : dec.daily_cost_cny,
            r.note,
          ]
            .map(csvCell)
            .join(','),
        );
      }
      // 加 BOM 让 Excel 正确识别 UTF-8
      return new Response('\uFEFF' + lines.join('\r\n'), {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="subtrack-${today}.csv"`,
          'cache-control': 'no-store',
        },
      });
    }
    return json({
      ok: true,
      exported_at: new Date().toISOString(),
      today,
      fx,
      members,
      records: records.map((r) => decorateRecord(r, today, fx)),
    });
  }

  // ---- 带 ID 的路由 ----
  let m;
  if ((m = pathname.match(/^\/api\/members\/([\w-]+)$/))) {
    const id = m[1];
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readJson(request);
      if (body.name !== undefined) {
        const dup = await store.findMemberByName(String(body.name).trim());
        if (dup && dup.id !== id) return bad('已存在同名会员', 409, 'name');
      }
      let member;
      try {
        member = await store.updateMember(id, body);
      } catch (err) {
        if (isUniqueViolation(err)) return bad('已存在同名会员', 409, 'name');
        throw err;
      }
      if (!member) return bad('会员不存在', 404);
      return json({ ok: true, member });
    }
    if (method === 'DELETE') {
      const n = await store.deleteMember(id);
      if (!n) return bad('会员不存在', 404);
      return json({ ok: true, deleted: n });
    }
    if (method === 'GET') {
      const member = await store.getMember(id);
      if (!member) return bad('会员不存在', 404);
      const { fx } = await resolveFx(env, store);
      const rows = await store.listRecords({ memberId: id });
      return json({
        ok: true,
        fx,
        member: { ...member, records: rows.map((r) => decorateRecord(r, today, fx)) },
      });
    }
    return bad('方法不允许', 405);
  }

  if ((m = pathname.match(/^\/api\/records\/([\w-]+)$/))) {
    const id = m[1];
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readJson(request);
      const rec = await store.updateRecord(id, body);
      if (!rec) return bad('记录不存在', 404);
      return json({ ok: true, record: decorateRecord(rec, today) });
    }
    if (method === 'DELETE') {
      const n = await store.deleteRecord(id);
      if (!n) return bad('记录不存在', 404);
      return json({ ok: true, deleted: n });
    }
    return bad('方法不允许', 405);
  }

  if ((m = pathname.match(/^\/api\/records\/([\w-]+)\/renew$/))) {
    if (method !== 'POST') return bad('方法不允许', 405);
    const id = m[1];
    const prev = await store.getRecord(id);
    if (!prev) return bad('记录不存在', 404);
    if (prev.period === 'lifetime') return bad('永久会员无需续费，也无法生成下一期记录', 400);
    const body = await readJson(request);
    // 续费：新周期从原到期日的下一天开始
    const startDate = body.start_date && isValidDate(body.start_date) ? body.start_date : addDays(prev.expiry_date, 1);
    const period = body.period || prev.period;
    const periodValue = body.period_value ?? prev.period_value;
    const periodUnit = body.period_unit || prev.period_unit;
    const price = body.price !== undefined ? Number(body.price) : prev.price;
    const rec = await store.createRecord({
      member_id: prev.member_id,
      price,
      currency: body.currency || prev.currency,
      period,
      period_value: periodValue,
      period_unit: periodUnit,
      start_date: startDate,
      expiry_date: isValidDate(body.expiry_date) ? body.expiry_date : calcExpiry(startDate, period, periodValue, periodUnit),
      auto_renew: body.auto_renew !== undefined ? body.auto_renew : prev.auto_renew,
      note: body.note ?? prev.note,
    });
    return json({ ok: true, record: decorateRecord(rec, today) }, 201);
  }

  return bad('接口不存在', 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 自定义域名可能同时接受 HTTP：统一 301 到 HTTPS，避免口令/Cookie 走明文。
    // 本地 wrangler dev 的 http://127.0.0.1 / http://localhost 不受影响。
    const isLocal =
      url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    // 本地 wrangler dev 配置了自定义域路由后，request.url 会被改写成自定义域主机名，
    // 因此额外用 LOCAL_DEV=1（仅写在 .dev.vars）来跳过跳转。
    if (url.protocol === 'http:' && !isLocal && env.LOCAL_DEV !== '1') {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname.startsWith('/api/')) return handleApiRoute(request, env);
    // 其余请求交给静态资源（wrangler.jsonc 里的 assets 绑定）
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not Found', { status: 404 });
  },
};

/**
 * API 统一入口（Worker 与 Pages Functions 共用），负责把异常翻译成 JSON 错误。
 */
export async function handleApiRoute(request, env) {
  const url = new URL(request.url);
  try {
    return await handleApi(request, env, url);
  } catch (err) {
    if (err instanceof ValidationError) return bad(err.message, 400, err.field);
    if (err instanceof SyntaxError) return bad('请求体不是合法 JSON', 400);
    console.error('unhandled error', err);
    return bad('服务器内部错误', 500);
  }
}

export { buildMemberView, buildSummary, todayStr, handleApi };
