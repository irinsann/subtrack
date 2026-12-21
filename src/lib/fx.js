// 美元 → 人民币汇率服务
//
// 策略：
// - 自动模式：汇率缓存在 D1 的 settings 表里，12 小时内直接复用；过期后自动并发请求
//   两个免费公开接口（Frankfurter / ExchangeRate-API），谁先成功用谁。
// - 手动模式：用户在前端填写汇率后进入手动模式，不再自动覆盖，直到用户点「恢复自动更新」。
// - 实时接口全部失败时：保留上一次缓存的汇率并标记 stale；如果从未成功拉取过，
//   则退回环境变量 USD_CNY_RATE，再退回内置默认参考值（仅用于保证页面可用）。

export const FX_KEY = 'fx.usd_cny';
export const FX_TTL_MS = 12 * 60 * 60 * 1000; // 12 小时
export const DEFAULT_USD_CNY = 7.2; // 仅作为完全离线时的兜底参考值
export const FX_MIN = 1;
export const FX_MAX = 20;

export const SUPPORTED_CURRENCIES = ['CNY', 'USD'];

export const FX_PROVIDERS = [
  {
    id: 'frankfurter',
    label: 'Frankfurter · 欧洲央行参考汇率',
    url: 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY',
    pick: (data) => data && data.rates && data.rates.CNY,
  },
  {
    id: 'er-api',
    label: 'ExchangeRate-API 开放接口',
    url: 'https://open.er-api.com/v6/latest/USD',
    pick: (data) => (data && data.result === 'success' && data.rates ? data.rates.CNY : undefined),
  },
];

export const FX_SOURCE_LABELS = {
  frankfurter: 'Frankfurter · 欧洲央行参考汇率',
  'er-api': 'ExchangeRate-API 开放接口',
  manual: '手动设置',
  env: '环境变量 USD_CNY_RATE',
  default: '内置默认参考值（离线兜底）',
};

/** 汇率必须是 1–20 之间的有限数字，否则视为非法 */
export function sanitizeRate(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < FX_MIN || n > FX_MAX) return null;
  return Math.round(n * 1e6) / 1e6;
}

/** 把数据库里存的 JSON 解析成合法的汇率记录 */
export function parseStoredFx(raw) {
  if (!raw) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const rate = sanitizeRate(obj && obj.rate);
    if (rate === null) return null;
    return {
      rate,
      source: typeof obj.source === 'string' ? obj.source : 'unknown',
      mode: obj.mode === 'manual' ? 'manual' : 'auto',
      fetched_at: typeof obj.fetched_at === 'string' ? obj.fetched_at : null,
    };
  } catch {
    return null;
  }
}

/** 转成给前端的结构（补充可读的来源名） */
export function presentFx(row) {
  const source = row.source || 'unknown';
  return {
    base: 'USD',
    quote: 'CNY',
    rate: row.rate,
    source,
    source_label: FX_SOURCE_LABELS[source] || source,
    mode: row.mode === 'manual' ? 'manual' : 'auto',
    fetched_at: row.fetched_at || null,
    stale: Boolean(row.stale),
  };
}

function getFetch(env) {
  // FX_FETCH_IMPL 仅用于测试注入，生产环境走全局 fetch
  return typeof env.FX_FETCH_IMPL === 'function' ? env.FX_FETCH_IMPL : fetch;
}

async function fetchProvider(provider, env, fetchImpl) {
  const res = await fetchImpl(provider.url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(Number(env.FX_TIMEOUT_MS) > 0 ? Number(env.FX_TIMEOUT_MS) : 5000),
  });
  if (!res || !res.ok) throw new Error(`${provider.id} HTTP ${res ? res.status : 'error'}`);
  const data = await res.json();
  const rate = sanitizeRate(provider.pick(data));
  if (rate === null) throw new Error(`${provider.id} 返回的汇率不合法`);
  return { rate, source: provider.id };
}

/** 并发请求所有实时数据源，先成功者胜出 */
export async function fetchLiveRate(env) {
  const fetchImpl = getFetch(env);
  return Promise.any(FX_PROVIDERS.map((p) => fetchProvider(p, env, fetchImpl)));
}

async function saveFx(store, row) {
  await store.setSetting(FX_KEY, JSON.stringify(row));
}

async function fallbackFx(env, store) {
  const envRate = sanitizeRate(env.USD_CNY_RATE);
  const row = {
    rate: envRate !== null ? envRate : DEFAULT_USD_CNY,
    source: envRate !== null ? 'env' : 'default',
    mode: 'auto',
    fetched_at: new Date().toISOString(),
  };
  try {
    await saveFx(store, row);
  } catch {
    // 读不到配置表时也保证本次请求可用
  }
  return row;
}

/**
 * 获取当前生效的汇率。
 * @param {object} env
 * @param {import('./store.js').Store} store
 * @param {{force?: boolean}} opts force=true 时忽略缓存强制拉取实时汇率（手动模式也会被实时值覆盖）
 * @returns {Promise<{fx: object, refreshed: boolean, live_error: string|null}>}
 */
export async function resolveFx(env, store, { force = false } = {}) {
  let stored = null;
  try {
    const row = await store.getSetting(FX_KEY);
    stored = row ? parseStoredFx(row.value) : null;
  } catch {
    stored = null;
  }

  const fetchedMs = stored && stored.fetched_at ? Date.parse(stored.fetched_at) : NaN;
  const age = Number.isFinite(fetchedMs) ? Date.now() - fetchedMs : Infinity;
  // 允许 5 分钟的时钟偏差，避免服务器时间轻微回拨导致每次都重新拉取
  const fresh = age > -5 * 60 * 1000 && age < FX_TTL_MS;

  if (!force && stored && (stored.mode === 'manual' || fresh)) {
    return { fx: presentFx(stored), refreshed: false, live_error: null };
  }

  try {
    const live = await fetchLiveRate(env);
    const saved = {
      rate: live.rate,
      source: live.source,
      mode: 'auto',
      fetched_at: new Date().toISOString(),
    };
    try {
      await saveFx(store, saved);
    } catch (err) {
      // 实时汇率已经拿到，即使 D1 写入失败（例如尚未执行 0002 迁移）也先把本次结果返回给页面
      console.error('fx cache write failed', err);
    }
    return { fx: presentFx(saved), refreshed: true, live_error: null };
  } catch (err) {
    const message = '实时汇率获取失败';
    if (force) {
      const current = stored || (await fallbackFx(env, store));
      return { fx: presentFx(current), refreshed: false, live_error: message };
    }
    if (stored) {
      // 有缓存就继续用旧的，标记 stale 让前端提示
      return { fx: presentFx({ ...stored, stale: true }), refreshed: false, live_error: message };
    }
    const fallback = await fallbackFx(env, store);
    return { fx: presentFx({ ...fallback, stale: fallback.source === 'default' }), refreshed: false, live_error: message };
  }
}

/** 保存手动汇率（进入手动模式，不再自动更新） */
export async function saveManualRate(store, rate) {
  const clean = sanitizeRate(rate);
  if (clean === null) return null;
  const row = {
    rate: clean,
    source: 'manual',
    mode: 'manual',
    fetched_at: new Date().toISOString(),
  };
  await saveFx(store, row);
  return presentFx(row);
}
