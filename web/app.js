// 前端逻辑：零依赖，原生 ES module。
// 数据全部通过 /api/* 获取，登录态由 Cloudflare Access（CF_Authorization）承载。

// 与服务端共用同一份周期推算实现（build.mjs 会把 src/lib/dates.js 复制到 public/lib/）
import {
  calcExpiry,
  inferPeriodFromRange,
  MAX_CUSTOM_PERIOD_VALUE,
  addDays,
  daysBetween,
  isValidDate,
  monthlyCost,
  dailyCost,
} from './lib/dates.js';

const PERIOD_LABELS = {
  day: '按天',
  week: '按周',
  month: '按月',
  quarter: '按季',
  half_year: '半年',
  year: '按年',
  lifetime: '永久',
  custom: '自定义',
};
const UNIT_LABELS = { day: '天', week: '周', month: '个月', year: '年' };
const CURRENCY_SYMBOL = { CNY: '¥', USD: '$', HKD: 'HK$', EUR: '€', JPY: 'JP¥', TWD: 'NT$', GBP: '£' };
// 新记录只开放人民币 / 美元两种币种；其它币种仅用于兼容展示历史数据
const SUPPORTED_CURRENCIES = ['CNY', 'USD'];
const CURRENCY_OPTIONS = [
  { code: 'CNY', label: '人民币（CNY）' },
  { code: 'USD', label: '美元（USD）' },
];
const FX_SOURCE_TEXT = {
  manual: '手动设置',
  env: '环境变量固定值',
  default: '内置默认参考值',
};
const STATUS_LABELS = {
  active: '有效',
  expiring: '即将到期',
  expired: '已过期',
  lifetime: '永久会员',
  none: '未记录',
  unknown: '未知',
};
const STATUS_ORDER = { expired: 0, expiring: 1, active: 2, lifetime: 3, unknown: 4, none: 5 };

const state = {
  authed: false,
  user: null,
  teamDomain: 'irin-auth.cloudflareaccess.com',
  logoutUrl: '/cdn-cgi/access/logout',
  today: '',
  members: [],
  summary: null,
  fx: null,
  filter: { q: '', status: 'all', sort: 'expiry' },
  detailId: null,
};

// 记住排序偏好（仅保存在本机浏览器，不涉及业务数据）
try {
  const savedSort = localStorage.getItem('subtrack.sort');
  if (['expiry', 'name', 'days', 'cost', 'daily'].includes(savedSort)) state.filter.sort = savedSort;
} catch {
  /* 隐私模式或禁用存储时忽略 */
}

/* ---------------- 基础工具 ---------------- */

const $ = (sel, root = document) => root.querySelector(sel);

function esc(s) {
  return String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function icon(name, cls = '') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}" /></svg>`;
}

function money(n, currency = 'CNY', fixed = false) {
  const sym = CURRENCY_SYMBOL[currency] || '';
  const v = Number(n) || 0;
  if (fixed) return `${sym}${v.toFixed(2)}`;
  const text = Math.abs(v % 1) < 0.005 ? v.toFixed(0) : v.toFixed(2);
  return `${sym}${text}`;
}

function fmtDateCN(d) {
  if (!d) return '—';
  return d;
}

/* ---------------- 汇率 / 货币换算工具 ---------------- */

function fxRate() {
  const n = state.fx ? Number(state.fx.rate) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fmtRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

function fmtFxTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(d);
  } catch {
    return d.toLocaleString('zh-CN');
  }
}

/** 把某币种金额换算成人民币；不支持或汇率缺失返回 null */
function toCny(amount, currency) {
  const v = Number(amount) || 0;
  if (currency === 'CNY') return Math.round(v * 100) / 100;
  if (currency === 'USD') {
    const rate = fxRate();
    return rate === null ? null : Math.round(v * rate * 100) / 100;
  }
  return null;
}

/** 某条记录月均成本折合人民币（优先使用服务端按当前汇率算好的字段） */
function monthlyCny(r) {
  if (!r) return null;
  if (r.monthly_cost_cny !== null && r.monthly_cost_cny !== undefined) return Number(r.monthly_cost_cny);
  return toCny(r.monthly_cost, r.currency);
}

/** 某条记录日均成本折合人民币（优先使用服务端按当前汇率算好的字段） */
function dailyCny(r) {
  if (!r) return null;
  if (r.daily_cost_cny !== null && r.daily_cost_cny !== undefined) return Number(r.daily_cost_cny);
  return toCny(r.daily_cost, r.currency);
}

/** 列表排序用：统一换算到人民币后的月成本；无法换算时退回原币金额 */
function comparableCost(m) {
  const c = m.current;
  if (!c) return -1;
  const cny = monthlyCny(c);
  return cny === null ? Number(c.monthly_cost) || 0 : cny;
}

/** 列表排序用：统一换算到人民币后的日成本；无法换算时退回原币金额 */
function comparableDaily(m) {
  const c = m.current;
  if (!c) return -1;
  const cny = dailyCny(c);
  return cny === null ? Number(c.daily_cost) || 0 : cny;
}

/**
 * 统一的月均 / 日均展示文案：
 * 美元记录展示折合人民币（带 ≈），人民币与历史其它币种展示原币金额。
 */
function costView(r) {
  if (!r) return null;
  const mCny = monthlyCny(r);
  const dCny = dailyCny(r);
  const converted = r.currency === 'USD' && mCny !== null && dCny !== null;
  if (converted) {
    return {
      converted: true,
      monthly: `≈ ${money(mCny, 'CNY', true)}`,
      daily: `≈ ${money(dCny, 'CNY', true)}`,
    };
  }
  return {
    converted: false,
    monthly: money(r.monthly_cost, r.currency),
    daily: money(r.daily_cost, r.currency, true),
  };
}

function fxModeLabel(fx = state.fx) {
  if (!fx) return '';
  if (fx.mode === 'manual') return '手动设置';
  if (fx.stale) return fx.source === 'default' ? '默认参考值' : '缓存汇率';
  return '自动更新';
}

/** 美元价格实时折算提示文本 */
function usdHintText(amount) {
  const rate = fxRate();
  const n = Number(amount);
  if (rate === null || !Number.isFinite(n) || n < 0) return '';
  return `≈ ${money(Math.round(n * rate * 100) / 100, 'CNY', true)}（按 1 USD = ¥${fmtRate(rate)} 折算）`;
}

function initials(name) {
  const s = String(name || '?').trim();
  if (!s) return '?';
  // 中文取首字，英文取首字母（最多两个单词的首字母）
  if (/[\u3400-\u9fff]/.test(s)) return s.slice(0, 1);
  const words = s.split(/[\s\-_]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

function toast(msg, type = 'ok') {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = `toast${type === 'error' ? ' toast-error' : ''}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .2s, transform .2s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 220);
  }, 2400);
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
  } catch (err) {
    // Cloudflare Access 会话过期时，XHR 跨源跳转到 *.cloudflareaccess.com 会触发网络/CORS 错误
    throw new Error('网络异常或登录会话已过期，请刷新页面重新验证');
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    state.authed = false;
    showAuthGate('登录会话已过期，请重新通过 Cloudflare Access 验证', { status: 401 });
    throw new Error('登录会话已过期，请重新验证');
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: false, error: text.slice(0, 200) };
    }
  }
  if (res.status === 401 || res.status === 403) {
    state.authed = false;
    const msg = (data && data.error) || (res.status === 403 ? '当前账号无权访问此台账' : '登录会话已过期，请重新验证');
    showAuthGate(msg, { status: res.status });
    throw new Error(msg);
  }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error((data && data.error) || `请求失败（${res.status}）`);
    err.field = data && data.field;
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

/* ---------------- Cloudflare Access 鉴权 ---------------- */

function updateAuthMeta({ teamDomain, logoutUrl, email } = {}) {
  if (teamDomain) state.teamDomain = teamDomain;
  if (logoutUrl) state.logoutUrl = logoutUrl;
  const foot = $('#auth-foot');
  if (foot) {
    foot.innerHTML = state.teamDomain
      ? `由 Cloudflare Access（<code>${esc(state.teamDomain)}</code>）提供身份验证`
      : '由 Cloudflare Access 提供身份验证';
  }
  const switchBtn = $('#auth-switch-btn');
  if (switchBtn) switchBtn.href = state.logoutUrl;
  const logoutBtn = $('#logout-btn');
  if (logoutBtn) {
    logoutBtn.href = state.logoutUrl;
    logoutBtn.title = email ? `当前账号：${email} · 点击退出登录` : '退出登录';
  }
}

function showAuthGate(message = '', { status = 401, disableRetry = false } = {}) {
  if (modalCloser) closeOpenModal();
  $('#view-main').classList.add('hidden');
  $('#view-login').classList.remove('hidden');
  closeDrawer({ restoreFocus: false });
  document.body.style.overflow = '';
  const errEl = $('#login-error');
  if (errEl) {
    if (message) {
      errEl.textContent = message;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
  }
  const retryBtn = $('#auth-retry-btn');
  if (retryBtn) {
    retryBtn.disabled = disableRetry;
    retryBtn.textContent = disableRetry ? '等待配置' : '通过 Cloudflare Access 验证';
  }
  const switchBtn = $('#auth-switch-btn');
  if (switchBtn) {
    switchBtn.classList.toggle('hidden', disableRetry || status !== 403);
  }
}

function showMain() {
  $('#view-login').classList.add('hidden');
  $('#view-main').classList.remove('hidden');
}

async function init() {
  const sortSelect = $('#sort-select');
  if (sortSelect) sortSelect.value = state.filter.sort;
  let session;
  try {
    session = await api('/api/session');
  } catch (err) {
    showAuthGate(err.message || '无法验证 Cloudflare Access 登录状态');
    return;
  }
  updateAuthMeta({
    teamDomain: session.team_domain,
    logoutUrl: session.logout_url,
    email: session.user?.email,
  });
  if (!session.configured) {
    showAuthGate(`服务尚未配置：缺少 ${(session.missing || []).join('、')}`, { disableRetry: true });
    return;
  }
  state.authed = Boolean(session.authed);
  state.user = session.user || null;
  state.today = session.today;
  if (state.authed) {
    showMain();
    await loadData();
  } else {
    showAuthGate(session.error || '需要通过 Cloudflare Access 登录后访问', {
      status: session.auth_status || 401,
    });
  }
}

$('#auth-retry-btn')?.addEventListener('click', () => {
  window.location.reload();
});

/* ---------------- 数据加载与渲染 ---------------- */

async function loadData() {
  // 抽屉里的按钮会随重绘被替换；若用户正在抽屉内操作，重绘后把焦点交还抽屉面板
  const active = document.activeElement;
  const drawerHadFocus = Boolean(active instanceof Element && active.closest('#drawer'));
  const data = await api('/api/members');
  state.members = data.members || [];
  state.summary = data.summary;
  state.today = data.today;
  state.fx = data.fx || null;
  render();
  if (state.detailId) renderDrawer(state.detailId);
  if (drawerHadFocus && state.detailId) focusDrawerPanel();
}

function statusBadge(status) {
  const key = status === 'unknown' ? 'none' : status;
  return `<span class="badge badge-${key}">${STATUS_LABELS[status] || status}</span>`;
}

function daysText(daysLeft) {
  if (daysLeft === null || daysLeft === undefined) return '—';
  if (daysLeft < 0) return `已过期 ${Math.abs(daysLeft)} 天`;
  if (daysLeft === 0) return '今天到期';
  return `剩 ${daysLeft} 天`;
}

function periodText(r) {
  if (!r) return '—';
  return r.period === 'custom'
    ? `每 ${r.period_value} ${UNIT_LABELS[r.period_unit] || ''}`
    : PERIOD_LABELS[r.period] || r.period;
}

function filteredMembers() {
  const { q, status, sort } = state.filter;
  let list = state.members.slice();
  if (q) {
    const needle = q.toLowerCase();
    list = list.filter((m) =>
      [m.name, m.platform, m.category, m.owner, m.note, m.current?.note]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(needle)),
    );
  }
  if (status !== 'all') list = list.filter((m) => m.status === status);

  const cmp = {
    expiry: (a, b) =>
      (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
      (a.expiry_date || '9999').localeCompare(b.expiry_date || '9999'),
    name: (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'),
    days: (a, b) => (a.days_left ?? 99999) - (b.days_left ?? 99999),
    cost: (a, b) => comparableCost(b) - comparableCost(a),
    daily: (a, b) => comparableDaily(b) - comparableDaily(a),
  }[sort];
  if (cmp) list.sort(cmp);
  return list;
}

function render() {
  const d = state.today ? new Date(state.today + 'T00:00:00') : new Date();
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  $('#today-label').textContent = state.today
    ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${week}`
    : '';
  renderOverview();
  renderChips();
  renderList();
}

function renderOverview() {
  const s = state.summary || {};
  const c = s.counts || {};
  const mon = s.monthly || { total_cny: 0, cny: 0, usd_original: 0, usd_converted_cny: 0 };
  const day = s.daily || { total_cny: Math.round(((mon.total_cny || 0) / 30) * 100) / 100 };
  const fx = state.fx;
  const rate = fxRate();
  const hasUsd = state.members.some((m) => m.current && m.current.currency === 'USD');
  const hasLegacy = state.members.some(
    (m) => m.current && !SUPPORTED_CURRENCIES.includes(m.current.currency),
  );
  const hasLifetime = state.members.some((m) => m.status === 'lifetime');
  const baseDetail = hasUsd
    ? `其中美元 ${money(mon.usd_original, 'USD', true)} 折合人民币 ${money(mon.usd_converted_cny, 'CNY', true)}，人民币记录 ${money(mon.cny, 'CNY', true)}`
    : hasLegacy
      ? '仅折算人民币与美元记录，其它币种未计入合计'
      : '全部为人民币记录，按各记录的月均成本汇总';
  const detailText = baseDetail + (hasLifetime ? '；永久会员买断价不计入月均 / 日均' : '');
  const fxClass = fx ? (fx.stale ? 'is-stale' : fx.mode === 'manual' ? 'is-manual' : 'is-auto') : '';
  const fxTitle = fx
    ? fx.stale
      ? '实时汇率获取失败，当前使用备用汇率，稍后会自动重试'
      : fx.mode === 'manual'
        ? '当前为手动汇率，点击可修改或恢复自动更新'
        : '汇率每 12 小时自动更新，点击可查看或手动设置'
    : '';
  const fxStateHtml = fx
    ? `<span class="hero-fx-mode">${esc(fxModeLabel(fx))}</span>${fx.fetched_at ? `<span class="hero-fx-time">，${esc(fmtFxTime(fx.fetched_at))}</span>` : ''}`
    : '汇率未加载';

  $('#overview').innerHTML = `
    <div class="hero-card">
      <div class="hero-head">
        <div class="hero-main">
          <div class="hero-label">每月订阅开销（人民币）</div>
          <div class="hero-value">
            ${esc(money(mon.total_cny, 'CNY', true))}
            <span class="hero-cur">/ 月</span>
          </div>
        </div>
        <div class="hero-daily" title="按各记录折算后的日均成本汇总">
          <span class="hero-daily-label">${icon('clock')}日均成本</span>
          <span class="hero-daily-value">${esc(money(day.total_cny, 'CNY', true))}<small>/ 天</small></span>
        </div>
      </div>
      <div class="hero-note">${icon('spark')}<span>${esc(detailText)}</span></div>
      <button class="hero-fx ${fxClass}" type="button" data-act="fx-open" title="${esc(fxTitle)}">
        <span class="hero-fx-main">${icon('renew')}1 USD = ¥${rate === null ? '—' : fmtRate(rate)}</span>
        <span class="hero-fx-state">${fxStateHtml}</span>
        <span class="hero-fx-edit">管理汇率</span>
      </button>
    </div>
    <aside class="status-panel" aria-label="续费概览">
      <div class="status-head">
        <span class="status-title">续费概览</span>
        <span class="status-note">按到期状态统计</span>
      </div>
      <div class="stat-grid">
        <div class="stat is-brand">
          <div class="stat-top">${icon('layers')}<span>在册会员</span></div>
          <div class="stat-value">${c.total ?? 0}</div>
          <div class="stat-sub">共 ${state.members.reduce((n, m) => n + (m.record_count || 0), 0)} 条价格记录</div>
        </div>
        <div class="stat is-ok">
          <div class="stat-top">${icon('check')}<span>有效</span></div>
          <div class="stat-value">${(c.active ?? 0) + (c.lifetime ?? 0)}</div>
          <div class="stat-sub">${c.lifetime ? `含 ${c.lifetime} 位永久会员` : '未临近到期'}</div>
        </div>
        <div class="stat is-warn">
          <div class="stat-top">${icon('clock')}<span>7 天内到期</span></div>
          <div class="stat-value">${c.expiring ?? 0}</div>
          <div class="stat-sub">建议尽快续费</div>
        </div>
        <div class="stat is-danger">
          <div class="stat-top">${icon('alert')}<span>已过期</span></div>
          <div class="stat-value">${c.expired ?? 0}</div>
          <div class="stat-sub">需确认是否停用</div>
        </div>
      </div>
    </aside>
  `;
}

const STATUS_TABS = [
  ['all', '全部'],
  ['active', '有效'],
  ['lifetime', '永久'],
  ['expiring', '即将到期'],
  ['expired', '已过期'],
  ['none', '未记录'],
];

function renderChips() {
  const c = (state.summary && state.summary.counts) || {};
  $('#status-chips').innerHTML = STATUS_TABS.map(
    ([key, label]) => `
      <button class="seg" role="tab" data-status="${key}" aria-selected="${state.filter.status === key}">
        ${label}<span class="seg-count">${key === 'all' ? (c.total ?? 0) : (c[key] ?? 0)}</span>
      </button>`,
  ).join('');
}

/** 会员行左侧的「到期刻度」：把剩余或已过天数做成一张醒目的日期戳 */
function dayStampMarkup(m) {
  const c = m.current;
  if (m.status === 'lifetime') {
    return `<div class="day-stamp is-lifetime" aria-hidden="true"><span class="day-stamp-num">∞</span><span class="day-stamp-label">永久有效</span></div>`;
  }
  if (!c) {
    return `<div class="day-stamp is-none" aria-hidden="true"><span class="day-stamp-num">—</span><span class="day-stamp-label">暂无记录</span></div>`;
  }
  const d = m.days_left;
  if (typeof d !== 'number') {
    return `<div class="day-stamp is-none" aria-hidden="true"><span class="day-stamp-num">—</span><span class="day-stamp-label">日期未知</span></div>`;
  }
  let num;
  let label;
  if (d < 0) {
    num = Math.abs(d);
    label = '天前过期';
  } else if (d === 0) {
    num = '今';
    label = '天到期';
  } else {
    num = d;
    label = '天后到期';
  }
  return `<div class="day-stamp is-${m.status}" aria-hidden="true"><span class="day-stamp-num">${esc(String(num))}</span><span class="day-stamp-label">${label}</span></div>`;
}

function renderList() {
  const list = filteredMembers();
  const root = $('#member-list');
  const isFiltered = state.filter.q || state.filter.status !== 'all';

  $('#list-title').textContent =
    state.filter.status === 'all' ? '全部会员' : (STATUS_TABS.find(([k]) => k === state.filter.status)?.[1] ?? '会员');
  $('#list-meta').textContent = list.length ? `${list.length} 个` : '';

  if (!list.length) {
    root.innerHTML = `
      <div class="empty">
        <div class="empty-icon">${icon(isFiltered ? 'search' : 'layers')}</div>
        <div class="empty-title">${isFiltered ? '没有找到符合条件的会员' : '还没有会员'}</div>
        <div class="empty-desc">${
          isFiltered
            ? '换个关键词，或者把状态筛选切回「全部」。'
            : '点右上角「新增会员」，填上名称和第一条价格记录，到期日会自动算出来。'
        }</div>
        <div class="empty-actions">
          ${
            isFiltered
              ? `<button class="btn btn-sm" type="button" data-act="clear-filters">${icon('renew')}清除搜索和筛选</button>`
              : `<button class="btn btn-primary btn-sm" type="button" data-act="empty-add">${icon('plus')}新增第一位会员</button>`
          }
        </div>
      </div>`;
    return;
  }

  root.innerHTML = list
    .map((m) => {
      const c = m.current;
      const isLifetime = m.status === 'lifetime' || c?.period === 'lifetime';
      const metaItems = [];
      if (m.platform) metaItems.push(`<span class="card-meta-item is-platform">${esc(m.platform)}</span>`);
      if (m.category) metaItems.push(`<span class="card-meta-item is-category">${esc(m.category)}</span>`);
      if (m.owner) metaItems.push(`<span class="card-meta-item is-owner">${icon('user')}${esc(m.owner)}</span>`);
      if (m.auto_renew && !isLifetime) metaItems.push(`<span class="tag">${icon('renew')}自动续费</span>`);
      if (c && !isLifetime) {
        metaItems.push(
          `<span class="card-meta-item is-expiry">${icon('calendar')}到期 <b>${fmtDateCN(c.expiry_date)}</b></span>`,
        );
      }
      const cv = c && !isLifetime ? costView(c) : null;
      const costMarkup = isLifetime
        ? `<span class="cost-pill is-lifetime"><span>一次买断</span><b>永久有效</b></span>`
        : cv
        ? `<span class="cost-pill${cv.converted ? ' is-converted' : ''}"><span>月均</span><b>${esc(cv.monthly)}</b></span>
           <span class="cost-pill is-daily${cv.converted ? ' is-converted' : ''}"><span>日均</span><b>${esc(cv.daily)}</b></span>`
        : '<span class="cost-empty">暂无记录</span>';

      return `
      <article class="member-card is-${m.status}" data-id="${esc(m.id)}" tabindex="0" role="button"
               aria-label="查看 ${esc(m.name)} 详情${c ? `，${esc(isLifetime ? '永久有效' : daysText(m.days_left))}` : ''}">
        ${dayStampMarkup(m)}
        <div class="card-main">
          <div class="card-title">
            <span class="card-name">${esc(m.name)}</span>
            ${statusBadge(m.status)}
          </div>
          <div class="card-meta">${metaItems.join('')}</div>
        </div>
        <div class="card-right">
          <div class="card-price">${
            c ? `${esc(money(c.price, c.currency))} <small>/${esc(periodText(c).replace(/^按|^每\s?/, ''))}</small>` : '—'
          }</div>
          <div class="card-cost">${costMarkup}</div>
        </div>
      </article>`;
    })
    .join('');
}

/* ---------------- 交互绑定 ---------------- */

$('#search-input').addEventListener('input', (e) => {
  state.filter.q = e.target.value.trim();
  renderList();
});

$('#search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.value) {
    e.preventDefault();
    e.stopPropagation();
    resetFilters();
  }
});

$('#sort-select').addEventListener('change', (e) => {
  state.filter.sort = e.target.value;
  try {
    localStorage.setItem('subtrack.sort', state.filter.sort);
  } catch {
    /* 忽略存储失败 */
  }
  renderList();
});

$('#status-chips').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]');
  if (!btn) return;
  state.filter.status = btn.dataset.status;
  renderChips();
  renderList();
});

$('#member-list').addEventListener('click', (e) => {
  const action = e.target.closest('[data-act]');
  if (action) {
    if (action.dataset.act === 'clear-filters') {
      resetFilters();
    } else if (action.dataset.act === 'empty-add') {
      openMemberForm();
    }
    return;
  }
  const card = e.target.closest('.member-card');
  if (card) openDrawer(card.dataset.id);
});

$('#member-list').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest('.member-card');
  if (!card) return;
  e.preventDefault();
  openDrawer(card.dataset.id);
});

$('#add-member-btn').addEventListener('click', () => openMemberForm());

function resetFilters() {
  state.filter.q = '';
  state.filter.status = 'all';
  const input = $('#search-input');
  if (input) input.value = '';
  renderChips();
  renderList();
  input?.focus({ preventScroll: true });
}

$('#overview').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="fx-open"]')) openFxModal();
});

/* ---------------- 抽屉 ---------------- */

let drawerReturnFocus = null;

function focusDrawerPanel() {
  const drawer = $('#drawer');
  const panel = drawer.querySelector('.drawer-panel');
  if (!panel || drawer.classList.contains('hidden') || modalCloser) return;
  try {
    panel.focus({ preventScroll: true });
  } catch {
    /* 忽略不支持 preventScroll 的环境 */
  }
}

function openDrawer(id) {
  const drawer = $('#drawer');
  if (drawer.classList.contains('hidden')) {
    const active = document.activeElement;
    drawerReturnFocus = active && active !== document.body && active instanceof HTMLElement ? active : null;
  }
  state.detailId = id;
  renderDrawer(id);
  drawer.classList.remove('hidden');
  drawer.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  focusDrawerPanel();
}

function closeDrawer({ restoreFocus = true } = {}) {
  const drawer = $('#drawer');
  if (drawer.classList.contains('hidden')) return;
  const previous = drawerReturnFocus;
  drawerReturnFocus = null;
  state.detailId = null;
  drawer.classList.add('hidden');
  drawer.setAttribute('aria-hidden', 'true');
  if (!modalCloser) document.body.style.overflow = '';
  if (restoreFocus) {
    const target =
      previous && previous.isConnected && previous.getClientRects().length > 0
        ? previous
        : document.querySelector('.member-card') || $('#add-member-btn');
    if (target) target.focus({ preventScroll: true });
  }
}

function getFocusable(container) {
  return Array.from(
    container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter(
    (el) =>
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      !el.hasAttribute('inert'),
  );
}

/** 把 Tab 焦点圈在当前对话框内，避免键盘用户跳到遮罩后面的页面 */
function trapTabKey(event, container) {
  if (event.key !== 'Tab') return;
  const items = getFocusable(container);
  if (!items.length) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === container || active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close="drawer"]')) closeDrawer();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (modalCloser) {
      requestModalClose();
      return;
    }
    if (!$('#drawer').classList.contains('hidden')) closeDrawer();
    return;
  }
  if (e.key === 'Tab') {
    if (modalCloser) {
      const modal = $('#modal-root .modal');
      if (modal) trapTabKey(e, modal);
      return;
    }
    if (!$('#drawer').classList.contains('hidden')) {
      trapTabKey(e, $('#drawer .drawer-panel'));
    }
    return;
  }
  // 键盘快捷操作：/ 或 ⌘K / Ctrl+K 聚焦搜索；只读界面时不拦截。
  const typing =
    e.target instanceof Element &&
    (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.target.isContentEditable);
  const searchShortcut =
    (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) ||
    ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k');
  if (searchShortcut && !typing && !modalCloser && $('#drawer').classList.contains('hidden')) {
    e.preventDefault();
    $('#search-input')?.focus();
    $('#search-input')?.select();
  }
});

/** 当前订阅卡的进度：已用天数 / 总天数 */
function progressOf(r) {
  if (!isValidDate(r.start_date) || !isValidDate(r.expiry_date)) return 0;
  const total = Math.max(1, Math.round((Date.parse(r.expiry_date) - Date.parse(r.start_date)) / 86400000) + 1);
  const todayMs = Date.parse(`${state.today}T00:00:00Z`) || Date.now();
  const used = Math.round((todayMs - Date.parse(r.start_date)) / 86400000) + 1;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function recordItem(r, member) {
  const isLifetime = r.period === 'lifetime' || r.status === 'lifetime';
  const cv = isLifetime ? null : costView(r);
  return `
    <div class="tl-item">
      <div class="tl-top">
        <span class="tl-price">${esc(money(r.price, r.currency))} <small style="font-weight:500;color:var(--text-3)">/ ${esc(periodText(r).replace(/^按|^每\s?/, ''))}</small></span>
        ${statusBadge(r.status)}
      </div>
      <div class="tl-meta">
        ${
          isLifetime
            ? `<span>${fmtDateCN(r.start_date)} 开通</span><span>永久有效</span>`
            : `<span>${fmtDateCN(r.start_date)} → ${fmtDateCN(r.expiry_date)}</span><span>${esc(daysText(r.days_left))}</span>`
        }
      </div>
      <div class="tl-costs">
        ${
          isLifetime
            ? `<span class="tl-cost is-lifetime"><span>一次买断</span><b>永久有效 · 不计月均 / 日均</b></span>`
            : `<span class="tl-cost"><span>月均</span><b>${esc(cv.monthly)}</b></span>
               <span class="tl-cost is-daily"><span>日均</span><b>${esc(cv.daily)}</b></span>`
        }
      </div>
      ${r.note ? `<div class="tl-note">${esc(r.note)}</div>` : ''}
      <div class="tl-actions">
        <button class="btn btn-sm" data-act="edit-record" data-record="${esc(r.id)}">${icon('edit')}编辑</button>
        <button class="btn btn-sm btn-danger" data-act="delete-record" data-record="${esc(r.id)}">${icon('trash')}删除</button>
      </div>
    </div>`;
}

function renderDrawer(id) {
  const m = state.members.find((x) => x.id === id);
  if (!m) {
    closeDrawer();
    return;
  }
  const avatarEl = $('#drawer-avatar');
  avatarEl.textContent = initials(m.name);
  avatarEl.removeAttribute('style');
  $('#drawer-title').textContent = m.name;
  $('#drawer-sub').textContent =
    [m.platform, m.category, m.owner].filter(Boolean).join(' / ') || '未填写平台信息';

  const c = m.current;
  const records = (m.records || []).slice().reverse();
  const isLifetime = m.status === 'lifetime' || c?.period === 'lifetime';
  const needsRenewal = Boolean(c && !isLifetime && (m.status === 'expired' || m.status === 'expiring'));
  const totalLabel =
    m.total_paid_cny !== null && m.total_paid_cny !== undefined
      ? `，累计折合 ${money(m.total_paid_cny, 'CNY', true)}`
      : '';

  const currentBlock = c
    ? (() => {
        if (isLifetime) {
          return `
          <div class="current-card is-lifetime">
            <div class="current-top">
              <div class="current-price">${esc(money(c.price, c.currency))} <small>/ 永久</small></div>
              ${statusBadge('lifetime')}
            </div>
            <div class="lifetime-banner">
              ${icon('spark')}
              <div>
                <strong>永久会员 · 长期有效</strong>
                <span>一次买断，无到期日；买断价计入累计花费，不计入月均 / 日均成本。</span>
              </div>
            </div>
            <div class="current-range lifetime-range">
              ${icon('calendar')}
              <span>开通于 ${fmtDateCN(c.start_date)}</span>
              <span class="arrow">→</span>
              <span><b>永久有效</b></span>
            </div>
            ${c.note ? `<div class="tl-note">${esc(c.note)}</div>` : ''}
          </div>`;
        }
        const pct = progressOf(c);
        const cv = costView(c);
        const isConverted = cv.converted;
        const monthlySub = isConverted
          ? `原币 ${money(c.monthly_cost, 'USD', true)} / 月`
          : c.currency === 'CNY'
            ? '按当前周期折算'
            : '按原币展示';
        const dailySub = isConverted
          ? `原币 ${money(c.daily_cost, 'USD', true)} / 日`
          : c.currency === 'CNY'
            ? '按标准周期折算'
            : '按原币展示';
        return `
        <div class="current-card is-${c.status}">
          <div class="current-top">
            <div>
              <div class="current-price">${esc(money(c.price, c.currency))} <small>/ ${esc(
                periodText(c).replace(/^按|^每\s?/, ''),
              )}</small></div>
            </div>
            ${statusBadge(c.status)}
          </div>
          <div class="cost-tiles">
            <div class="cost-tile${isConverted ? ' is-converted' : ''}">
              <span class="cost-tile-label">${icon('wallet')}月均成本</span>
              <strong class="cost-tile-value">${esc(cv.monthly)}</strong>
              <span class="cost-tile-sub">${esc(monthlySub)}</span>
            </div>
            <div class="cost-tile is-daily" title="日均按标准周期天数折算：月 30 天、季 90 天、半年 180 天、年 360 天、周 7 天、天 1 天；自定义周期按其单位换算。">
              <span class="cost-tile-label">${icon('clock')}日均成本</span>
              <strong class="cost-tile-value">${esc(cv.daily)}</strong>
              <span class="cost-tile-sub">${esc(dailySub)}</span>
            </div>
          </div>
          ${
            isConverted
              ? `<div class="fx-eq-line">${icon('renew')}<span>美元金额按 <b>1 USD = ¥${esc(fmtRate(fxRate()))}</b> 自动折算</span></div>`
              : ''
          }
          <div class="current-range">
            ${icon('calendar')}
            <span>${fmtDateCN(c.start_date)}</span>
            <span class="arrow">→</span>
            <span><b>${fmtDateCN(c.expiry_date)}</b></span>
          </div>
          <div class="progress${pct >= 85 ? ' is-low' : ''}">
            <div class="progress-fill" style="width:${pct}%"></div>
          </div>
          <div class="current-foot">
            <span>${esc(daysText(c.days_left))}</span>
            <span>本周期已过 ${pct}%</span>
          </div>
          ${c.note ? `<div class="tl-note">${esc(c.note)}</div>` : ''}
        </div>`;
      })()
    : `<div class="empty" style="padding:34px 20px">
         <div class="empty-icon">${icon('calendar')}</div>
         <div class="empty-title">还没有价格记录</div>
         <div class="empty-desc">添加一条记录后，这里会显示价格、到期日和剩余天数。</div>
       </div>`;

  $('#drawer-body').innerHTML = `
    <div class="drawer-actions">
      <button class="btn${needsRenewal ? '' : ' btn-primary'} btn-sm" data-act="add-record">${icon('plus')}新增价格记录</button>
      ${c && !isLifetime ? `<button class="btn${needsRenewal ? ' btn-primary' : ''} btn-sm" data-act="renew" data-record="${esc(c.id)}">${icon('renew')}${needsRenewal ? '立即续费' : '续费一期'}</button>` : ''}
      <button class="btn btn-sm" data-act="edit-member">${icon('edit')}编辑</button>
      <button class="btn btn-sm btn-danger" data-act="delete-member">${icon('trash')}删除</button>
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">当前订阅</span>
        ${m.auto_renew && !isLifetime ? '<span class="tag">自动续费中</span>' : ''}
      </div>
      ${currentBlock}
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">历史记录</span>
        <span class="section-note">共 ${m.records?.length ?? 0} 条${esc(totalLabel)}</span>
      </div>
      <div class="timeline">
        ${
          records.length
            ? records.map((r) => recordItem(r, m)).join('')
            : '<div class="section-note">暂无历史记录</div>'
        }
      </div>
    </div>

    ${
      m.note
        ? `<div class="section">
             <div class="section-head"><span class="section-title">备注</span></div>
             <div class="tl-note" style="font-size:12.5px">${esc(m.note)}</div>
           </div>`
        : ''
    }
  `;
}

$('#drawer-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const m = state.members.find((x) => x.id === state.detailId);
  if (!m) return;
  const act = btn.dataset.act;
  if (act === 'add-record') openRecordForm(m);
  else if (act === 'edit-member') openMemberForm(m);
  else if (act === 'delete-member') await deleteMember(m);
  else if (act === 'edit-record') {
    const rec = m.records.find((r) => r.id === btn.dataset.record);
    if (rec) openRecordForm(m, rec);
  } else if (act === 'renew') {
    const rec = m.records.find((r) => r.id === btn.dataset.record);
    if (rec) openRenewForm(m, rec);
  } else if (act === 'delete-record') {
    const rec = m.records.find((r) => r.id === btn.dataset.record);
    if (rec) await deleteRecord(m, rec);
  }
});

/* ---------------- 弹窗 ---------------- */

let modalCloser = null;
let modalState = null;

/**
 * 打开弹窗。
 * @param {string} html 弹窗内容
 * @param {{guardDirty?: boolean, returnFocus?: string, onClose?: () => void}} options
 *   guardDirty：表单有未保存修改时，点遮罩或按 Esc 不直接关闭，避免误触丢内容
 *   returnFocus：关闭后优先把焦点还给该选择器（用于会重绘触发按钮的场景，如汇率弹窗）
 */
function openModal(html, { guardDirty = false, returnFocus = null, onClose = null } = {}) {
  const root = $('#modal-root');
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  root.innerHTML = `<div class="modal-wrap"><div class="modal-mask" data-close="modal"></div><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  modalState = { dirty: false, guardDirty, opener, returnFocus, onClose };
  modalCloser = () => {
    const closing = modalState;
    modalState = null;
    modalCloser = null;
    root.innerHTML = '';
    if (!state.detailId) document.body.style.overflow = '';
    if (closing && typeof closing.onClose === 'function') closing.onClose();
    // 焦点归还：先看显式指定的选择器，再回到触发按钮，最后落在抽屉面板上
    let target = null;
    if (closing && closing.returnFocus) target = document.querySelector(closing.returnFocus);
    if (!target && closing && closing.opener && closing.opener.isConnected) target = closing.opener;
    if (!target && state.detailId && !$('#drawer').classList.contains('hidden')) {
      target = document.querySelector('#drawer .drawer-panel');
    }
    if (target && typeof target.focus === 'function' && target.getClientRects().length > 0) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
  };
  document.body.style.overflow = 'hidden';
  const modal = root.querySelector('.modal');
  modal.tabIndex = -1;
  const errorEl = modal.querySelector('.form-error');
  if (errorEl) {
    errorEl.setAttribute('role', 'alert');
    errorEl.setAttribute('aria-live', 'assertive');
  }
  // 用户开始修正字段时，立刻撤掉红色错误描边
  modal.addEventListener('input', (e) => {
    if (e.target instanceof Element && e.target.hasAttribute('aria-invalid')) {
      e.target.removeAttribute('aria-invalid');
    }
  });
  root.querySelector('.modal-mask').addEventListener('click', requestModalClose);
  if (guardDirty) {
    const markDirty = () => {
      if (modalState) modalState.dirty = true;
    };
    modal.addEventListener('input', markDirty);
    modal.addEventListener('change', markDirty);
  }
  const focusable = root.querySelector('input, select, textarea, button[type=submit]');
  const firstFocus = focusable || root.querySelector('.modal button');
  (firstFocus || modal).focus({ preventScroll: true });
  return modal;
}

function closeOpenModal() {
  if (modalCloser) modalCloser();
}

/** 遮罩点击与 Esc 的关闭入口：表单有未保存修改时给出提示而不关闭 */
function requestModalClose() {
  if (modalState && modalState.guardDirty && modalState.dirty) {
    toast('还有未保存的修改，请先保存或点「取消」', 'error');
    return;
  }
  closeOpenModal();
}

/** 提交按钮的忙碌态：保留原文字，失败时可恢复 */
function setButtonBusy(button, busy, busyLabel) {
  if (!button) return;
  if (busy) {
    button.dataset.idleLabel = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
  } else {
    button.disabled = false;
    if (button.dataset.idleLabel) {
      button.textContent = button.dataset.idleLabel;
      delete button.dataset.idleLabel;
    }
  }
}

/** 把服务端字段错误显示出来，并把焦点移到出错的输入框 */
function showFormError(form, errEl, err) {
  errEl.textContent = err.message || '操作失败，请重试';
  errEl.classList.remove('hidden');
  form.querySelectorAll('[aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
  const aliases =
    form.id === 'member-form'
      ? { price: 'r_price', currency: 'r_currency', start_date: 'r_start', expiry_date: 'r_end' }
      : {};
  const fieldName = err.field ? aliases[err.field] || err.field : null;
  if (!fieldName || !form.elements) return;
  const field = form.elements.namedItem(fieldName);
  if (field && typeof field.focus === 'function') {
    field.setAttribute('aria-invalid', 'true');
    field.focus({ preventScroll: false });
    if (field.tagName === 'INPUT' && field.type !== 'date' && typeof field.select === 'function') field.select();
  }
}

function periodOptions(selected, { allowCustom = true, allowLifetime = false } = {}) {
  return Object.entries(PERIOD_LABELS)
    .filter(([k]) => (allowCustom || k !== 'custom') && (allowLifetime || k !== 'lifetime'))
    .map(([k, v]) => `<option value="${k}" ${k === selected ? 'selected' : ''}>${v}</option>`)
    .join('');
}

function currencyOptions(selected) {
  const cur = SUPPORTED_CURRENCIES.includes(selected) ? selected : 'CNY';
  return CURRENCY_OPTIONS
    .map((opt) => `<option value="${opt.code}" ${opt.code === cur ? 'selected' : ''}>${opt.label}</option>`)
    .join('');
}

/** 给价格输入框绑定「美元 → 人民币」实时预览；人民币时隐藏提示 */
function attachFxHint(form, { priceName, currencyName, hint }) {
  const priceEl = form.elements.namedItem(priceName);
  const currencyEl = form.elements.namedItem(currencyName);
  if (!priceEl || !currencyEl || !hint) return () => {};
  const update = () => {
    const raw = priceEl.value;
    const text =
      currencyEl.value === 'USD' && raw !== '' && Number(raw) >= 0 ? usdHintText(Number(raw)) : '';
    hint.textContent = text;
    hint.classList.toggle('hidden', !text);
  };
  priceEl.addEventListener('input', update);
  currencyEl.addEventListener('change', update);
  update();
  return update;
}

/**
 * 绑定表单里的「月均 / 日均成本」实时预估面板。
 * 美元记录展示折合人民币金额，并在下方附原币月均 / 日均。
 */
function bindCostEstimate(form, { priceName = 'price', currencyName = 'currency', periodName = 'period', valueName = 'period_value', unitName = 'period_unit', panel }) {
  const priceEl = form.elements.namedItem(priceName);
  const currencyEl = form.elements.namedItem(currencyName);
  const periodEl = form.elements.namedItem(periodName);
  if (!priceEl || !currencyEl || !periodEl || !panel) return () => {};
  const valueEl = form.elements.namedItem(valueName);
  const unitEl = form.elements.namedItem(unitName);
  const monthlyEl = panel.querySelector('[data-est="monthly"]');
  const dailyEl = panel.querySelector('[data-est="daily"]');
  const monthlySubEl = panel.querySelector('[data-est="monthly-sub"]');
  const dailySubEl = panel.querySelector('[data-est="daily-sub"]');

  const update = () => {
    const raw = priceEl.value;
    if (raw === '') {
      panel.classList.add('hidden');
      return;
    }
    const price = Number(raw);
    if (!Number.isFinite(price) || price < 0) {
      panel.classList.add('hidden');
      return;
    }
    const period = periodEl.value;
    if (period === 'lifetime') {
      // 永久会员为一次买断，不折算月均 / 日均
      panel.classList.add('hidden');
      return;
    }
    const periodValue = valueEl && valueEl.value !== '' ? Number(valueEl.value) || 1 : 1;
    const periodUnit = unitEl ? unitEl.value : 'month';
    let monthly;
    let daily;
    try {
      monthly = monthlyCost(price, period, periodValue, periodUnit);
      daily = dailyCost(price, period, periodValue, periodUnit);
    } catch {
      panel.classList.add('hidden');
      return;
    }
    const currency = currencyEl.value;
    const rate = fxRate();
    const converted = currency === 'USD' && rate !== null;
    let monthlyText;
    let dailyText;
    let monthlySub = '';
    let dailySub = '';
    if (converted) {
      monthlyText = `≈ ${money(Math.round(monthly * rate * 100) / 100, 'CNY', true)}`;
      dailyText = `≈ ${money(Math.round(daily * rate * 100) / 100, 'CNY', true)}`;
      monthlySub = `原币 ${money(monthly, 'USD', true)}`;
      dailySub = `原币 ${money(daily, 'USD', true)}`;
    } else {
      monthlyText = money(monthly, currency, true);
      dailyText = money(daily, currency, true);
    }
    monthlyEl.textContent = monthlyText;
    dailyEl.textContent = dailyText;
    monthlySubEl.textContent = monthlySub;
    dailySubEl.textContent = dailySub;
    monthlySubEl.classList.toggle('hidden', !monthlySub);
    dailySubEl.classList.toggle('hidden', !dailySub);
    panel.classList.remove('hidden');
  };

  priceEl.addEventListener('input', update);
  currencyEl.addEventListener('change', update);
  periodEl.addEventListener('change', update);
  if (valueEl) valueEl.addEventListener('input', update);
  if (unitEl) unitEl.addEventListener('change', update);
  update();
  return update;
}

function todayISO() {
  if (state.today) return state.today;
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function modalHead(title, desc) {
  return `<div class="modal-head"><h3>${esc(title)}</h3>${desc ? `<p class="modal-desc">${esc(desc)}</p>` : ''}</div>`;
}

/* ---------------- 汇率管理弹窗 ---------------- */

function fxModalHtml() {
  const fx = state.fx;
  if (!fx) {
    return `
      ${modalHead('美元 → 人民币汇率', '汇率信息尚未加载')}
      <p class="confirm-text">请关闭弹窗后刷新页面重试。</p>
      <div class="modal-actions"><button type="button" class="btn" data-close="modal">关闭</button></div>`;
  }
  const rate = fmtRate(fx.rate);
  const isManual = fx.mode === 'manual';
  let statusText;
  if (fx.stale) {
    statusText =
      fx.source === 'default'
        ? '实时接口暂不可用，当前使用内置默认参考值，稍后会自动重试。'
        : '实时接口暂不可用，正在使用上次缓存的汇率，稍后会自动重试。';
  } else if (isManual) {
    statusText = '已保存手动汇率，自动更新已暂停；可随时恢复自动更新。';
  } else {
    statusText = `上次更新：${fmtFxTime(fx.fetched_at)}`;
  }
  const sourceName = FX_SOURCE_TEXT[fx.source] || fx.source_label || fx.source;

  return `
    ${modalHead('美元 → 人民币汇率', '所有美元价格、月均成本与合计都会按此汇率自动折算成人民币。')}
    <div class="fx-hero${fx.stale ? ' is-stale' : ''}">
      <div class="fx-rate-line">
        <span class="fx-base">1 USD</span>
        <span class="fx-arrow">→</span>
        <strong>¥${esc(rate)}</strong>
        <span class="fx-quote">CNY</span>
      </div>
      <span class="badge ${isManual ? 'badge-expiring' : 'badge-active'}">${isManual ? '手动' : '自动'}</span>
    </div>
    <div class="fx-meta">
      <div class="fx-meta-row"><span>更新方式</span><b>${isManual ? '手动设置，不自动更新' : '每 12 小时自动更新'}</b></div>
      <div class="fx-meta-row"><span>数据来源</span><b>${esc(sourceName)}</b></div>
      <div class="fx-meta-row"><span>状态</span><b>${esc(statusText)}</b></div>
    </div>
    ${fx.stale ? `<p class="fx-alert">${icon('alert')}<span>实时接口暂时不可用，已保留当前可用汇率；稍后会自动重试，你也可以手动设置。</span></p>` : ''}
    <div class="fx-refresh-row">
      <button class="btn btn-primary btn-sm" type="button" data-fx-act="refresh">
        ${icon('renew')}${isManual ? '恢复自动更新' : fx.stale ? '重试获取实时汇率' : '立即刷新汇率'}
      </button>
      <span class="fx-refresh-hint">${isManual ? '将用实时汇率覆盖手动值并恢复自动模式' : '从 Frankfurter / ExchangeRate-API 获取最新值'}</span>
    </div>
    <div class="fx-divider"><span>或手动设置汇率</span></div>
    <form id="fx-manual-form" class="fx-manual">
      <label class="field">
        <span class="field-label">1 美元等于多少人民币</span>
        <div class="fx-input-wrap">
          <span class="fx-input-prefix" aria-hidden="true">¥</span>
          <input
            name="rate"
            type="number"
            inputmode="decimal"
            min="1"
            max="20"
            step="0.0001"
            required
            placeholder="${esc(rate)}"
            value="${isManual ? esc(fx.rate) : ''}"
            aria-label="1 美元等于多少人民币"
          />
        </div>
      </label>
      <button class="btn" type="submit">保存手动汇率</button>
    </form>
    <p class="form-hint">手动保存后自动更新会暂停，适合你想按固定汇率记账的场景；点「恢复自动更新」可随时切回实时汇率。</p>
    <p class="form-error hidden" data-role="fxerr"></p>
    <div class="modal-actions">
      <button type="button" class="btn" data-close="modal">关闭</button>
    </div>
  `;
}

function openFxModal() {
  const modal = openModal(fxModalHtml(), { returnFocus: '.hero-fx' });
  const rerender = () => {
    modal.innerHTML = fxModalHtml();
  };
  const showError = (message) => {
    const el = modal.querySelector('[data-role=fxerr]');
    if (el) {
      el.textContent = message;
      el.classList.remove('hidden');
    } else {
      toast(message, 'error');
    }
  };

  modal.addEventListener('click', async (e) => {
    if (e.target.closest('[data-close="modal"]')) {
      closeOpenModal();
      return;
    }
    const btn = e.target.closest('[data-fx-act="refresh"]');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.innerHTML = `${icon('renew')}正在获取实时汇率…`;
    try {
      const res = await api('/api/rate/refresh', { method: 'POST' });
      if (res.fx) state.fx = res.fx;
      await loadData();
      rerender();
      toast('已更新为实时汇率');
    } catch (err) {
      if (err.data && err.data.fx) {
        state.fx = err.data.fx;
        render();
        if (state.detailId) renderDrawer(state.detailId);
      }
      rerender();
      showError(err.message || '实时汇率获取失败');
    }
  });

  modal.addEventListener('submit', async (e) => {
    if (e.target.id !== 'fx-manual-form') return;
    e.preventDefault();
    const fd = new FormData(e.target);
    const submitBtn = e.target.querySelector('button[type=submit]');
    const errEl = modal.querySelector('[data-role=fxerr]');
    if (errEl) errEl.classList.add('hidden');
    setButtonBusy(submitBtn, true, '保存中…');
    try {
      const res = await api('/api/rate', {
        method: 'PUT',
        body: JSON.stringify({ rate: Number(fd.get('rate')) }),
      });
      if (res.fx) state.fx = res.fx;
      await loadData();
      rerender();
      toast('已保存手动汇率');
    } catch (err) {
      setButtonBusy(submitBtn, false);
      const ne = modal.querySelector('[data-role=fxerr]');
      if (ne) {
        ne.textContent = err.message || '保存失败';
        ne.classList.remove('hidden');
      } else {
        toast(err.message || '保存失败', 'error');
      }
    }
  });
}

/**
 * 新增会员首条记录：合并为统一的服务起止日期区间。
 * 开始时间与结束时间都可自由修改，周期由区间自动识别，并实时显示周期与剩余天数。
 */
function bindFirstRecordControls(form) {
  const startInput = form.elements.namedItem('r_start');
  const endInput = form.elements.namedItem('r_end');
  const lifetimeInput = form.querySelector('[data-role=r_lifetime]');
  const endField = form.querySelector('[data-role=r_end_field]');
  const startLabel = form.querySelector('[data-role=r_start_label]');
  const priceLabel = form.querySelector('[data-role=r_price_label]');
  const autoRenewEl = form.elements.namedItem('auto_renew');
  const forecast = form.querySelector('[data-role=r_forecast]');
  const forecastText = form.querySelector('[data-role=r_forecast_text]');
  const forecastLeft = form.querySelector('[data-role=r_forecast_left]');
  if (!startInput || !endInput || !lifetimeInput || !endField || !startLabel || !priceLabel || !forecast || !forecastText || !forecastLeft) {
    return {
      getInferred: () => inferPeriodFromRange(startInput?.value, endInput?.value),
      isLifetime: () => false,
    };
  }

  function updateForecast() {
    forecast.classList.remove('is-ok', 'is-warn', 'is-danger', 'is-bad', 'is-lifetime');
    const start = startInput.value;
    const end = endInput.value;
    const lifetime = lifetimeInput.checked;
    startLabel.textContent = lifetime ? '开通时间' : '服务开始时间';
    priceLabel.textContent = lifetime ? '买断价格（可留空）' : '价格';
    endField.classList.toggle('hidden', lifetime);
    if (autoRenewEl) autoRenewEl.disabled = lifetime;
    try {
      if (!isValidDate(start)) {
        throw new Error(lifetime ? '请选择合法的开通时间' : '请选择合法的服务开始时间');
      }
      if (lifetime) {
        forecastText.textContent = `永久会员 · 自 ${start} 起长期有效，无到期日`;
        forecastLeft.textContent = '永久有效';
        forecast.classList.add('is-lifetime');
        return;
      }
      if (!isValidDate(end)) throw new Error('请选择合法的服务结束时间');
      if (end < start) throw new Error('结束时间不能早于开始时间');
      const inferred = inferPeriodFromRange(start, end);
      const periodLabel =
        inferred.period === 'custom'
          ? `自定义（每 ${inferred.period_value} ${UNIT_LABELS[inferred.period_unit] || ''}）`
          : PERIOD_LABELS[inferred.period] || inferred.period;
      forecastText.textContent = `自动周期：${periodLabel} · ${start} → ${end}`;
      const left = daysBetween(todayISO(), end);
      let tone;
      if (left < 0) {
        forecastLeft.textContent = `已过期 ${-left} 天`;
        tone = 'danger';
      } else if (left === 0) {
        forecastLeft.textContent = '今天到期';
        tone = 'warn';
      } else {
        forecastLeft.textContent = `剩余 ${left} 天`;
        tone = left <= 7 ? 'warn' : 'ok';
      }
      forecast.classList.add(`is-${tone}`);
    } catch (err) {
      forecastText.textContent = err.message || '请选择合法的服务开始时间和结束时间';
      forecastLeft.textContent = '—';
      forecast.classList.add('is-bad');
    }
  }

  startInput.addEventListener('input', updateForecast);
  endInput.addEventListener('input', updateForecast);
  lifetimeInput.addEventListener('change', updateForecast);
  updateForecast();
  return {
    getInferred: () => inferPeriodFromRange(startInput.value, endInput.value),
    isLifetime: () => lifetimeInput.checked,
  };
}

function openMemberForm(member = null) {
  const isEdit = Boolean(member);
  const modal = openModal(`
    ${modalHead(isEdit ? '编辑会员' : '新增会员', isEdit ? '' : '填上名称即可先建好会员，价格可以之后再补。')}
    <form id="member-form" class="modal-form">
      <label class="field">
        <span class="field-label">会员名称 *</span>
        <input name="name" required maxlength="60" value="${esc(member?.name || '')}" placeholder="例如：Netflix 高级版" />
      </label>
      <div class="form-grid">
        <label class="field">
          <span class="field-label">平台 / 服务</span>
          <input name="platform" maxlength="60" value="${esc(member?.platform || '')}" placeholder="Netflix、网易云…" />
        </label>
        <label class="field">
          <span class="field-label">分类</span>
          <input name="category" maxlength="30" value="${esc(member?.category || '')}" placeholder="视频 / 音乐 / 工具…" />
        </label>
        <label class="field">
          <span class="field-label">负责人</span>
          <input name="owner" maxlength="30" value="${esc(member?.owner || '')}" placeholder="可选" />
        </label>
        <label class="field">
          <span class="field-label">自动续费</span>
          <select name="auto_renew">
            <option value="0" ${!member?.auto_renew ? 'selected' : ''}>否</option>
            <option value="1" ${member?.auto_renew ? 'selected' : ''}>是</option>
          </select>
        </label>
      </div>
      <label class="field">
        <span class="field-label">备注</span>
        <textarea name="note" maxlength="500" placeholder="账号、共享人数等">${esc(member?.note || '')}</textarea>
      </label>
      ${
        isEdit
          ? ''
          : `<div class="section-head" style="margin-top:2px">
               <span class="section-title">首条价格记录</span>
               <span class="section-note">可选</span>
             </div>
             <label class="lifetime-toggle">
               <input type="checkbox" name="r_lifetime" data-role="r_lifetime" />
               <span class="lifetime-switch" aria-hidden="true"></span>
               <span class="lifetime-copy">
                 <span class="lifetime-title">${icon('spark')}永久会员</span>
                 <span class="lifetime-desc">一次买断，无到期日，不计入月均 / 日均</span>
               </span>
             </label>
             <div class="form-grid">
               <label class="field">
                  <span class="field-label" data-role="r_price_label">价格</span>
                  <input name="r_price" type="number" min="0" step="0.01" placeholder="0.00" />
                  <span class="form-hint fx-hint hidden" data-role="r_fxhint"></span>
                </label>
               <label class="field">
                 <span class="field-label">币种</span>
                 <select name="r_currency">${currencyOptions('CNY')}</select>
               </label>
               <label class="field">
                 <span class="field-label" data-role="r_start_label">服务开始时间</span>
                 <input name="r_start" type="date" value="${todayISO()}" />
               </label>
               <label class="field" data-role="r_end_field">
                 <span class="field-label">服务结束时间（到期日）</span>
                 <input name="r_end" type="date" value="${calcExpiry(todayISO(), 'month')}" />
               </label>
             </div>
             <div class="date-forecast" data-role="r_forecast" aria-live="polite">
               <span class="forecast-text" data-role="r_forecast_text">周期将按起止时间自动计算</span>
               <span class="forecast-left" data-role="r_forecast_left">—</span>
             </div>`
      }
      <p class="form-error hidden" data-role="err"></p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close="modal">取消</button>
        <button type="submit" class="btn btn-primary">${isEdit ? '保存' : '创建会员'}</button>
      </div>
    </form>
  `, { guardDirty: true });
  modal.querySelectorAll('[data-close="modal"]').forEach((b) => b.addEventListener('click', closeOpenModal));
  let firstRecord = null;
  if (!isEdit) {
    attachFxHint($('#member-form', modal), {
      priceName: 'r_price',
      currencyName: 'r_currency',
      hint: modal.querySelector('[data-role=r_fxhint]'),
    });
    firstRecord = bindFirstRecordControls($('#member-form', modal));
  }

  $('#member-form', modal).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const errEl = e.target.querySelector('[data-role=err]');
    const submitBtn = e.target.querySelector('button[type=submit]');
    errEl.classList.add('hidden');
    const payload = {
      name: fd.get('name'),
      platform: fd.get('platform'),
      category: fd.get('category'),
      owner: fd.get('owner'),
      auto_renew: fd.get('auto_renew') === '1',
      note: fd.get('note'),
    };
    if (!isEdit && firstRecord) {
      const priceRaw = String(fd.get('r_price') ?? '').trim();
      const currency = fd.get('r_currency');
      const startDate = String(fd.get('r_start') || '');
      if (firstRecord.isLifetime()) {
        // 永久会员：始终写入一条 lifetime 记录；价格留空按 0 元买断记录，状态仍是永久有效
        if (!isValidDate(startDate)) {
          showFormError(e.target, errEl, { message: '请选择合法的开通时间', field: 'r_start' });
          return;
        }
        let price = 0;
        if (priceRaw !== '') {
          price = Number(priceRaw);
          if (!Number.isFinite(price) || price < 0) {
            showFormError(e.target, errEl, { message: '买断价格必须是非负数字', field: 'r_price' });
            return;
          }
        }
        payload.auto_renew = false;
        payload.record = { price, currency, period: 'lifetime', start_date: startDate };
      } else if (priceRaw !== '') {
        // 非永久：首条记录仍可选，填了价格才创建记录
        const price = Number(priceRaw);
        if (!Number.isFinite(price) || price < 0) {
          showFormError(e.target, errEl, { message: '价格必须是非负数字', field: 'r_price' });
          return;
        }
        const expiryDate = String(fd.get('r_end') || '');
        if (!isValidDate(startDate)) {
          showFormError(e.target, errEl, { message: '请选择合法的服务开始时间', field: 'r_start' });
          return;
        }
        if (!isValidDate(expiryDate)) {
          showFormError(e.target, errEl, { message: '请选择合法的服务结束时间（到期日）', field: 'r_end' });
          return;
        }
        if (expiryDate < startDate) {
          showFormError(e.target, errEl, { message: '结束时间不能早于开始时间', field: 'r_end' });
          return;
        }
        let inferred;
        try {
          inferred = firstRecord.getInferred();
        } catch (err) {
          showFormError(e.target, errEl, { message: err.message || '无法自动计算周期', field: 'r_end' });
          return;
        }
        payload.record = {
          price,
          currency,
          period: inferred.period,
          start_date: startDate,
          expiry_date: expiryDate,
        };
        if (inferred.period === 'custom') {
          payload.record.period_value = inferred.period_value;
          payload.record.period_unit = inferred.period_unit;
        }
      }
    }
    setButtonBusy(submitBtn, true, isEdit ? '保存中…' : '创建中…');
    let createdId = null;
    try {
      if (isEdit) {
        await api(`/api/members/${member.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('已保存');
      } else {
        const res = await api('/api/members', { method: 'POST', body: JSON.stringify(payload) });
        toast('会员已创建');
        createdId = res.member?.id || null;
        state.detailId = createdId;
      }
      closeOpenModal();
      await loadData();
      // 创建后直接打开新会员的详情，下一步就能补记录或续费
      if (createdId) openDrawer(createdId);
    } catch (err) {
      showFormError(e.target, errEl, err);
      setButtonBusy(submitBtn, false);
    }
  });
}

function openRecordForm(member, record = null) {
  const isEdit = Boolean(record);
  const defaultCurrency =
    record?.currency || (SUPPORTED_CURRENCIES.includes(member.current?.currency) ? member.current.currency : 'CNY');
  const modal = openModal(`
    ${modalHead(
      isEdit ? '编辑价格记录' : '新增价格记录',
      isEdit ? member.name : `为「${member.name}」记录一次购买或续费`,
    )}
    <form id="record-form" class="modal-form">
      <div class="form-grid">
        <label class="field">
          <span class="field-label">价格 *</span>
          <input name="price" type="number" min="0" step="0.01" required value="${record ? record.price : ''}" placeholder="0.00" />
          <span class="form-hint fx-hint hidden" data-role="fxhint"></span>
        </label>
        <label class="field">
          <span class="field-label">币种</span>
          <select name="currency">${currencyOptions(defaultCurrency)}</select>
        </label>
        <label class="field">
          <span class="field-label">周期</span>
          <select name="period">${periodOptions(record?.period || 'month', { allowLifetime: true })}</select>
        </label>
        <label class="field">
          <span class="field-label" data-role="record-start-label">开始日期 *</span>
          <input name="start_date" type="date" required value="${record?.start_date || todayISO()}" />
        </label>
        <label class="field span-2" data-role="custom" style="display:none">
          <span class="field-label">自定义时长</span>
          <div style="display:flex; gap:8px">
            <input name="period_value" type="number" min="1" max="${MAX_CUSTOM_PERIOD_VALUE}" value="${record?.period_value || 1}" style="flex:1" />
            <select name="period_unit" style="flex:1">
              ${Object.entries(UNIT_LABELS)
                .map(
                  ([k, v]) =>
                    `<option value="${k}" ${(record?.period_unit || 'month') === k ? 'selected' : ''}>${v}</option>`,
                )
                .join('')}
            </select>
          </div>
        </label>
        <label class="field span-2" data-role="record-expiry-field">
          <span class="field-label">到期日期</span>
          <input name="expiry_date" type="date" value="${record?.period === 'lifetime' ? '' : record?.expiry_date || ''}" />
          <span class="form-hint" data-role="preview">留空则按「开始日期 + 周期」自动推算（到期日当天仍可用）</span>
        </label>
        <label class="field span-2">
          <span class="field-label">备注</span>
          <textarea name="note" maxlength="500">${esc(record?.note || '')}</textarea>
        </label>
      </div>
      <div class="est-panel hidden" data-role="estimate" aria-live="polite">
        <div class="est-cell">
          <span class="est-label">${icon('wallet')}月均成本</span>
          <strong data-est="monthly">—</strong>
          <small data-est="monthly-sub"></small>
        </div>
        <span class="est-divider" aria-hidden="true"></span>
        <div class="est-cell is-daily">
          <span class="est-label">${icon('clock')}日均成本</span>
          <strong data-est="daily">—</strong>
          <small data-est="daily-sub"></small>
        </div>
      </div>
      <p class="form-error hidden" data-role="err"></p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close="modal">取消</button>
        <button type="submit" class="btn btn-primary">${isEdit ? '保存' : '添加记录'}</button>
      </div>
    </form>
  `, { guardDirty: true });
  const form = $('#record-form', modal);
  const customBox = form.querySelector('[data-role=custom]');
  const preview = form.querySelector('[data-role=preview]');
  const expiryInput = form.querySelector('[name=expiry_date]');
  const expiryField = form.querySelector('[data-role=record-expiry-field]');
  const startLabel = form.querySelector('[data-role=record-start-label]');
  let wasLifetime = form.period.value === 'lifetime';
  let expiryBeforeLifetime = '';

  function updatePreview() {
    preview.className = 'form-hint';
    if (form.period.value === 'lifetime') {
      preview.textContent = '永久有效，无到期日；一次买断不计入月均 / 日均';
      preview.classList.add('is-ok');
      return;
    }
    if (expiryInput.value) {
      preview.textContent = '已手动指定到期日期，将按此日期保存';
      return;
    }
    try {
      const d = calcExpiry(
        form.start_date.value,
        form.period.value,
        Number(form.period_value.value) || 1,
        form.period_unit.value,
      );
      preview.textContent = `预计到期：${d}（当天仍可用，次日续费）`;
      preview.classList.add('is-ok');
    } catch {
      preview.textContent = '请填写合法的开始日期';
      preview.classList.add('is-bad');
    }
  }

  const syncCustom = () => {
    const lifetime = form.period.value === 'lifetime';
    customBox.style.display = form.period.value === 'custom' ? '' : 'none';
    expiryField.classList.toggle('hidden', lifetime);
    expiryInput.disabled = lifetime;
    if (lifetime && !wasLifetime) expiryBeforeLifetime = expiryInput.value;
    if (lifetime) expiryInput.value = '';
    if (!lifetime && wasLifetime) expiryInput.value = expiryBeforeLifetime;
    wasLifetime = lifetime;
    startLabel.textContent = lifetime ? '开通日期 *' : '开始日期 *';
    updatePreview();
  };
  form.period.addEventListener('change', syncCustom);
  form.start_date.addEventListener('input', updatePreview);
  form.period_value.addEventListener('input', updatePreview);
  form.period_unit.addEventListener('change', updatePreview);
  expiryInput.addEventListener('input', updatePreview);
  syncCustom();
  attachFxHint(form, {
    priceName: 'price',
    currencyName: 'currency',
    hint: form.querySelector('[data-role=fxhint]'),
  });
  bindCostEstimate(form, {
    panel: form.querySelector('[data-role=estimate]'),
  });
  modal.querySelectorAll('[data-close="modal"]').forEach((b) => b.addEventListener('click', closeOpenModal));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const errEl = form.querySelector('[data-role=err]');
    const submitBtn = form.querySelector('button[type=submit]');
    errEl.classList.add('hidden');
    const payload = {
      price: Number(fd.get('price')),
      currency: fd.get('currency'),
      period: fd.get('period'),
      start_date: fd.get('start_date'),
      note: fd.get('note'),
      auto_renew: member.auto_renew ? 1 : 0,
    };
    if (payload.period === 'custom') {
      payload.period_value = Number(fd.get('period_value'));
      payload.period_unit = fd.get('period_unit');
    }
    const expiry = fd.get('expiry_date');
    if (expiry) payload.expiry_date = expiry;
    setButtonBusy(submitBtn, true, isEdit ? '保存中…' : '添加中…');
    try {
      if (isEdit) {
        await api(`/api/records/${record.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('已保存');
      } else {
        await api('/api/records', { method: 'POST', body: JSON.stringify({ ...payload, member_id: member.id }) });
        toast('记录已添加');
      }
      closeOpenModal();
      await loadData();
    } catch (err) {
      showFormError(form, errEl, err);
      setButtonBusy(submitBtn, false);
    }
  });
}

function openRenewForm(member, record) {
  const modal = openModal(`
    ${modalHead(`续费「${member.name}」`, '生成新一期记录，历史数据保持不变。')}
    <form id="renew-form" class="modal-form">
      <div class="form-grid">
        <label class="field">
          <span class="field-label">本次价格 *</span>
          <input name="price" type="number" min="0" step="0.01" required value="${record.price}" />
          <span class="form-hint fx-hint hidden" data-role="fxhint"></span>
        </label>
        <label class="field">
          <span class="field-label">币种</span>
          <select name="currency">${currencyOptions(record.currency)}</select>
        </label>
        <label class="field">
          <span class="field-label">周期</span>
          <select name="period">${periodOptions(record.period, { allowCustom: record.period === 'custom' })}</select>
        </label>
        <label class="field">
          <span class="field-label">开始日期</span>
          <input name="start_date" type="date" value="${nextDay(record.expiry_date)}" />
        </label>
      </div>
      <p class="form-hint" data-role="renew-preview" aria-live="polite">默认从上一期到期日的次日（${nextDay(record.expiry_date)}）开始，到期日按周期自动推算。</p>
      <p class="form-error hidden" data-role="err"></p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close="modal">取消</button>
        <button type="submit" class="btn btn-primary">确认续费</button>
      </div>
    </form>
  `, { guardDirty: true });
  const form = $('#renew-form', modal);
  attachFxHint(form, {
    priceName: 'price',
    currencyName: 'currency',
    hint: form.querySelector('[data-role=fxhint]'),
  });
  const renewPreview = form.querySelector('[data-role=renew-preview]');
  const updateRenewPreview = () => {
    renewPreview.className = 'form-hint';
    try {
      const period = form.period.value;
      const periodValue = period === 'custom' ? Number(record.period_value) || 1 : 1;
      const periodUnit = period === 'custom' ? record.period_unit || 'month' : 'month';
      const expiry = calcExpiry(form.start_date.value, period, periodValue, periodUnit);
      renewPreview.textContent = `新一期：${form.start_date.value} → ${expiry}（到期日当天仍可用）`;
      renewPreview.classList.add('is-ok');
    } catch {
      renewPreview.textContent = '请选择合法的开始日期';
      renewPreview.classList.add('is-bad');
    }
  };
  form.period.addEventListener('change', updateRenewPreview);
  form.start_date.addEventListener('input', updateRenewPreview);
  updateRenewPreview();
  modal.querySelectorAll('[data-close="modal"]').forEach((b) => b.addEventListener('click', closeOpenModal));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const errEl = form.querySelector('[data-role=err]');
    const submitBtn = form.querySelector('button[type=submit]');
    errEl.classList.add('hidden');
    setButtonBusy(submitBtn, true, '续费中…');
    try {
      await api(`/api/records/${record.id}/renew`, {
        method: 'POST',
        body: JSON.stringify({
          price: Number(fd.get('price')),
          currency: fd.get('currency'),
          period: fd.get('period'),
          start_date: fd.get('start_date'),
        }),
      });
      toast('续费成功');
      closeOpenModal();
      await loadData();
    } catch (err) {
      showFormError(form, errEl, err);
      setButtonBusy(submitBtn, false);
    }
  });
}

function nextDay(dateStr) {
  if (!isValidDate(dateStr)) return todayISO();
  return addDays(dateStr, 1);
}

async function deleteMember(member) {
  const ok = await confirmDialog(
    `确定删除「${member.name}」及其全部 ${member.record_count} 条价格记录吗？此操作不可恢复。`,
  );
  if (!ok) return;
  try {
    await api(`/api/members/${member.id}`, { method: 'DELETE' });
    toast('会员已删除');
    closeDrawer({ restoreFocus: false });
    await loadData();
    const fallback = document.querySelector('.member-card') || $('#add-member-btn');
    fallback?.focus({ preventScroll: true });
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function deleteRecord(member, record) {
  const ok = await confirmDialog(`确定删除这条 ${fmtDateCN(record.start_date)} 起的价格记录吗？`);
  if (!ok) return;
  try {
    await api(`/api/records/${record.id}`, { method: 'DELETE' });
    toast('记录已删除');
    await loadData();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function confirmDialog(message) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const modal = openModal(`
      ${modalHead('请确认', '')}
      <p class="confirm-text">${esc(message)}</p>
      <div class="modal-actions">
        <button class="btn" data-choice="no">取消</button>
        <button class="btn btn-solid-danger" data-choice="yes">确认删除</button>
      </div>
    `, {
      // 点遮罩或按 Esc 等同取消，必须结束 Promise，否则后续的删除流程会一直挂起
      onClose: () => finish(false),
    });
    modal.addEventListener('click', (e) => {
      const b = e.target.closest('[data-choice]');
      if (!b) return;
      finish(b.dataset.choice === 'yes');
      closeOpenModal();
    });
  });
}

/* ---------------- 启动 ---------------- */

init().catch((err) => {
  console.error(err);
  showAuthGate(err.message || '无法连接到服务');
});
