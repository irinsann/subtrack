// 永久会员选项 —— 新增会员开关、永久态卡片/抽屉/筛选、记录表单 lifetime 周期与落库冒烟测试。
// 用法：node scripts/ui-lifetime-smoke.mjs [http://127.0.0.1:8787] [口令]
// 只建议在本地/测试环境运行；脚本会在结尾删除自己创建的临时会员。

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addDays } from '../src/lib/dates.js';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const password = process.argv[3] || 'let-me-in';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9359;
const userDir = await mkdtemp(join(tmpdir(), 'subtrack-lifetime-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-sandbox', `--user-data-dir=${userDir}`, `--remote-debugging-port=${port}`, 'about:blank'], { stdio: 'ignore' });
async function getWsUrl() { for (let i = 0; i < 40; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); const d = await r.json(); if (d.webSocketDebuggerUrl) return d.webSocketDebuggerUrl; } catch {} await sleep(250); } throw new Error('Chrome 未能启动'); }
const ws = new WebSocket(await getWsUrl()); await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result); return; } if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text); });
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S('Runtime.enable'); await S('Page.enable');
await S('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
const ev = async (expression) => { const { result, exceptionDetails } = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text); return result.value; };
const results = [];
const check = (name, cond, extra = '') => { results.push({ name, ok: Boolean(cond) }); console.log(`${cond ? '✔' : '✘'} ${name}${extra ? ' — ' + extra : ''}`); };
async function waitFor(expression, timeout = 4000) { const deadline = Date.now() + timeout; while (Date.now() < deadline) { if (await ev(expression)) return true; await sleep(70); } return false; }
const setVal = (sel, value) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : proto, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
const mark = '__永久测试会员__';
const createdName = mark + Date.now().toString(36);
const getMembers = () => ev(`(async () => (await fetch('/api/members', { credentials: 'same-origin' })).json())()`);
const forecastState = () => ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { text: q('[data-role=r_forecast_text]').textContent.trim(), left: q('[data-role=r_forecast_left]').textContent.trim(), cls: q('[data-role=r_forecast]').className }; })()`);

try {
  await S('Page.navigate', { url: base + '/' }); await sleep(900);
  await ev(`(() => { const f = document.querySelector('#login-form'); f.password.value = ${JSON.stringify(password)}; f.requestSubmit(); return true; })()`); await sleep(1700);
  const before = await getMembers();
  const today = before.today;
  const initial = { total: before.members.length, lifetime: before.summary.counts.lifetime || 0, active: before.summary.counts.active || 0 };
  const startBack = addDays(today, -10);

  await ev(`document.querySelector('#add-member-btn').click(); true`); await sleep(350);
  const initialForm = await ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { toggle: !!q('.lifetime-toggle'), checked: q('[data-role=r_lifetime]').checked, endHidden: q('[data-role=r_end_field]').classList.contains('hidden'), startLabel: q('[data-role=r_start_label]').textContent.trim(), priceLabel: q('[data-role=r_price_label]').textContent.trim(), autoDisabled: q('[name=auto_renew]').disabled, forecast: q('[data-role=r_forecast_text]').textContent.trim() }; })()`);
  check('新增会员弹窗出现「永久会员」开关，默认关闭且普通日期区间不变', initialForm.toggle && !initialForm.checked && !initialForm.endHidden && initialForm.startLabel === '服务开始时间' && initialForm.priceLabel === '价格' && !initialForm.autoDisabled && initialForm.forecast.startsWith('自动周期：'), JSON.stringify(initialForm));

  await ev(`document.querySelector('.lifetime-toggle').click(); true`); await sleep(180);
  const onState = await ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { checked: q('[data-role=r_lifetime]').checked, endHidden: q('[data-role=r_end_field]').classList.contains('hidden'), startLabel: q('[data-role=r_start_label]').textContent.trim(), priceLabel: q('[data-role=r_price_label]').textContent.trim(), autoDisabled: q('[name=auto_renew]').disabled, forecast: q('[data-role=r_forecast_text]').textContent.trim(), left: q('[data-role=r_forecast_left]').textContent.trim(), cls: q('[data-role=r_forecast]').className }; })()`);
  check('打开永久会员：隐藏结束时间、改称买断价格/开通时间、禁用自动续费', onState.checked && onState.endHidden && onState.startLabel === '开通时间' && onState.priceLabel === '买断价格（可留空）' && onState.autoDisabled, JSON.stringify(onState));
  check('永久会员预览显示自开通时间起长期有效、无到期日与永久有效', onState.forecast === `永久会员 · 自 ${today} 起长期有效，无到期日` && onState.left === '永久有效' && onState.cls.includes('is-lifetime'), JSON.stringify({ text: onState.forecast, left: onState.left }));

  await setVal('#member-form [name=r_start]', startBack); await sleep(140);
  const moved = await forecastState();
  check('修改开通时间后永久预览同步更新', moved.text === `永久会员 · 自 ${startBack} 起长期有效，无到期日` && moved.left === '永久有效' && moved.cls.includes('is-lifetime'), JSON.stringify(moved));

  await ev(`document.querySelector('.lifetime-toggle').click(); true`); await sleep(150);
  const offState = await ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { checked: q('[data-role=r_lifetime]').checked, endHidden: q('[data-role=r_end_field]').classList.contains('hidden'), endRequired: q('[name=r_end]').required, startLabel: q('[data-role=r_start_label]').textContent.trim(), priceLabel: q('[data-role=r_price_label]').textContent.trim(), autoDisabled: q('[name=auto_renew]').disabled, forecast: q('[data-role=r_forecast_text]').textContent.trim(), start: q('[name=r_start]').value }; })()`);
  check('关闭永久会员后恢复普通自动周期表单，并保留已填开通日期', !offState.checked && !offState.endHidden && offState.startLabel === '服务开始时间' && offState.priceLabel === '价格' && !offState.autoDisabled && offState.forecast.startsWith('自动周期：') && offState.start === startBack, JSON.stringify(offState));

  await ev(`document.querySelector('.lifetime-toggle').click(); true`); await sleep(160);
  await setVal('#member-form [name=name]', createdName);
  await setVal('#member-form [name=platform]', '自动化');
  await ev(`document.querySelector('#member-form').requestSubmit(); true`);
  const opened = await waitFor(`!document.querySelector('#drawer').classList.contains('hidden') && document.querySelector('#drawer-title')?.textContent.trim() === ${JSON.stringify(createdName)}`);
  const drawer = await ev(`(() => { const b = document.querySelector('#drawer-body'); const q = s => b.querySelector(s); return { opened: !document.querySelector('#drawer').classList.contains('hidden'), lifetimeCard: !!q('.current-card.is-lifetime'), badge: q('.current-card .badge-lifetime')?.textContent.trim() || '', price: q('.current-card .current-price')?.textContent.trim().replace(/\\s+/g,' ') || '', banner: q('.lifetime-banner')?.textContent.trim().replace(/\\s+/g,' ') || '', renewBtn: q('[data-act=renew]') ? 1 : 0, history: b.querySelectorAll('.tl-item').length, historyBadge: q('.tl-item .badge-lifetime')?.textContent.trim() || '', historyCost: q('.tl-item .tl-cost.is-lifetime')?.textContent.trim().replace(/\\s+/g,' ') || '' }; })()`);
  check('永久会员空价格也能创建：自动打开详情并写入永久记录', opened && drawer.lifetimeCard && drawer.badge === '永久会员' && drawer.history === 1 && drawer.renewBtn === 0, JSON.stringify(drawer));
  check('永久会员详情显示买断价、无续费入口与永久说明', drawer.price === '¥0 / 永久' && drawer.banner.includes('永久会员 · 长期有效') && drawer.banner.includes('不计入月均 / 日均成本') && drawer.historyBadge === '永久会员' && drawer.historyCost.includes('一次买断'), JSON.stringify({ price: drawer.price, banner: drawer.banner, cost: drawer.historyCost }));

  const firstSaved = await getMembers();
  const firstMember = firstSaved.members.find((m) => m.name === createdName);
  const firstRec = firstMember?.current;
  check('服务端落库：price=0、period=lifetime、到期日哨兵、无剩余天数', Boolean(firstRec) && firstRec.price === 0 && firstRec.period === 'lifetime' && firstRec.is_lifetime === true && firstRec.start_date === startBack && firstRec.expiry_date === '9999-12-31' && firstRec.days_left === null && firstRec.status === 'lifetime' && firstMember.status === 'lifetime', JSON.stringify(firstRec ? { price: firstRec.price, period: firstRec.period, start: firstRec.start_date, expiry: firstRec.expiry_date, days_left: firstRec.days_left, status: firstRec.status } : null));
  check('统计：永久会员单独计数，一次性买断价不计入月均 / 日均', firstSaved.summary.counts.lifetime === initial.lifetime + 1 && firstSaved.summary.monthly.total_cny === before.summary.monthly.total_cny && firstSaved.summary.daily.total_cny === before.summary.daily.total_cny && firstMember.total_paid === 0, JSON.stringify({ lifetime: firstSaved.summary.counts.lifetime, paid: firstMember.total_paid }));

  // 编辑永久记录：表单识别 lifetime 并隐藏到期日 / 成本预估；可切回普通周期再切回
  await ev(`document.querySelector('#drawer-body [data-act=edit-record]').click(); true`); await sleep(350);
  const editLife = await ev(`(() => { const f = document.querySelector('#record-form'); const q = s => f.querySelector(s); return { open: !!f, period: q('[name=period]').value, hasLifetimeOption: !!q('[name=period] option[value=lifetime]'), expiryHidden: q('[data-role=record-expiry-field]').classList.contains('hidden'), expiryDisabled: q('[name=expiry_date]').disabled, startLabel: q('[data-role=record-start-label]').textContent.trim(), preview: q('[data-role=preview]').textContent.trim(), estimateHidden: q('[data-role=estimate]').classList.contains('hidden') }; })()`);
  check('编辑永久记录：周期为 lifetime，隐藏到期日与成本预估，改称开通日期', editLife.open && editLife.period === 'lifetime' && editLife.hasLifetimeOption && editLife.expiryHidden && editLife.expiryDisabled && editLife.startLabel === '开通日期 *' && editLife.preview.includes('永久有效') && editLife.estimateHidden, JSON.stringify(editLife));

  await setVal('#record-form [name=period]', 'month'); await sleep(220);
  const editMonth = await ev(`(() => { const f = document.querySelector('#record-form'); const q = s => f.querySelector(s); return { period: q('[name=period]').value, expiryHidden: q('[data-role=record-expiry-field]').classList.contains('hidden'), expiryDisabled: q('[name=expiry_date]').disabled, startLabel: q('[data-role=record-start-label]').textContent.trim(), preview: q('[data-role=preview]').textContent.trim(), estimateHidden: q('[data-role=estimate]').classList.contains('hidden'), lifetimeOptionCount: q('[name=period] option[value=lifetime]').parentElement.querySelectorAll('option[value=lifetime]').length }; })()`);
  check('永久记录切回按月：到期日与成本预估恢复，lifetime 选项仍在（不重复）', editMonth.period === 'month' && !editMonth.expiryHidden && !editMonth.expiryDisabled && editMonth.startLabel === '开始日期 *' && editMonth.preview.startsWith('预计到期：') && editMonth.estimateHidden === false && editMonth.lifetimeOptionCount === 1, JSON.stringify(editMonth));

  await setVal('#record-form [name=period]', 'lifetime'); await sleep(200);
  const editBack = await ev(`(() => { const f = document.querySelector('#record-form'); const q = s => f.querySelector(s); return { period: q('[name=period]').value, expiryHidden: q('[data-role=record-expiry-field]').classList.contains('hidden'), estimateHidden: q('[data-role=estimate]').classList.contains('hidden'), preview: q('[data-role=preview]').textContent.trim() }; })()`);
  check('编辑表单可再次切回永久周期', editBack.period === 'lifetime' && editBack.expiryHidden && editBack.estimateHidden && editBack.preview.includes('不计入月均 / 日均'), JSON.stringify(editBack));
  await ev(`document.querySelector('#record-form button[data-close="modal"]').click(); true`); await sleep(250);

  // 在永久会员下用「新增价格记录」添加第二条 lifetime 买断记录（45 元）
  await ev(`document.querySelector('#drawer-body [data-act=add-record]').click(); true`); await sleep(320);
  await setVal('#record-form [name=period]', 'lifetime'); await sleep(150);
  await setVal('#record-form [name=price]', '45');
  await ev(`document.querySelector('#record-form').requestSubmit(); true`);
  const twoHistory = await waitFor(`!document.querySelector('#record-form') && document.querySelectorAll('#drawer-body .tl-item').length === 2`);
  const secondSaved = await getMembers();
  const secondMember = secondSaved.members.find((m) => m.name === createdName);
  const recs = secondMember?.records || [];
  const secondView = await ev(`(() => { const b = document.querySelector('#drawer-body'); return { history: b.querySelectorAll('.tl-item').length, lifeCosts: b.querySelectorAll('.tl-item .tl-cost.is-lifetime').length, cards: document.querySelectorAll('.member-card').length, lifeCards: document.querySelectorAll('.member-card.is-lifetime').length, renew: !!b.querySelector('[data-act=renew]') }; })()`);
  check('记录表单可新增第二条永久记录；历史两条均永久态，无续费入口', twoHistory && recs.length === 2 && recs.every((r) => r.period === 'lifetime' && r.status === 'lifetime' && r.expiry_date === '9999-12-31' && r.monthly_cost === 0 && r.daily_cost === 0) && secondMember.total_paid === 45 && secondView.lifeCosts === 2 && secondView.cards === initial.total + 1 && secondView.lifeCards === initial.lifetime + 1 && !secondView.renew, JSON.stringify({ recs: recs.map((r) => [r.period, r.price]), total: secondMember?.total_paid, view: secondView }));

  // 关闭抽屉后检查卡片、统计与永久筛选
  await ev(`document.querySelector('#drawer [data-close="drawer"]').click(); true`); await sleep(300);
  const listView = await ev(`(() => { const card = [...document.querySelectorAll('.member-card')].find(c => c.querySelector('.card-name')?.textContent.trim() === ${JSON.stringify(createdName)}); const q = s => card?.querySelector(s); const stat = document.querySelector('.status-panel .stat.is-ok'); return { found: !!card, lifeClass: card?.classList.contains('is-lifetime') || false, stamp: q('.day-stamp.is-lifetime')?.textContent.trim().replace(/\\s+/g,' ') || '', badge: q('.badge-lifetime')?.textContent.trim() || '', price: q('.card-price')?.textContent.trim().replace(/\\s+/g,' ') || '', cost: q('.cost-pill.is-lifetime')?.textContent.trim().replace(/\\s+/g,' ') || '', expiryMeta: !!q('.card-meta-item.is-expiry'), autoTag: !!card?.querySelector('.tag'), statValue: stat?.querySelector('.stat-value')?.textContent.trim() || '', statSub: stat?.querySelector('.stat-sub')?.textContent.trim() || '', chipCount: document.querySelector('[data-status=lifetime] .seg-count')?.textContent.trim() || '' }; })()`);
  check('会员卡片为永久态：∞ 永久有效、永久会员徽标、无到期日/自动续费标记', listView.found && listView.lifeClass && listView.stamp === '∞永久有效' && listView.badge === '永久会员' && listView.price.endsWith('/永久') && listView.cost === '一次买断永久有效' && !listView.expiryMeta && !listView.autoTag, JSON.stringify(listView));
  check('顶部「有效」纳入永久会员并标注，永久筛选计数正确', Number(listView.statValue) === initial.active + initial.lifetime + 1 && listView.statSub === `含 ${initial.lifetime + 1} 位永久会员` && Number(listView.chipCount) === initial.lifetime + 1, JSON.stringify({ value: listView.statValue, sub: listView.statSub, chip: listView.chipCount }));

  await ev(`document.querySelector('[data-status=lifetime]').click(); true`); await sleep(320);
  const filtered = await ev(`({ selected: document.querySelector('[data-status=lifetime]').getAttribute('aria-selected'), cards: document.querySelectorAll('.member-card').length, lifeCards: document.querySelectorAll('.member-card.is-lifetime').length, names: [...document.querySelectorAll('.member-card .card-name')].map(e => e.textContent.trim()), title: document.querySelector('#list-title')?.textContent.trim() })`);
  check('点击「永久」筛选只显示永久会员', filtered.selected === 'true' && filtered.cards === initial.lifetime + 1 && filtered.lifeCards === filtered.cards && filtered.names.includes(createdName) && filtered.title === '永久', JSON.stringify(filtered));
  await ev(`document.querySelector('[data-status=all]').click(); true`); await sleep(260);
  check('切回全部后恢复完整列表', await ev(`document.querySelectorAll('.member-card').length === ${initial.total + 1}`));
  check('全程无 JS 运行时异常', errors.length === 0, errors.join(' | ') || '干净');

  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
} finally {
  try {
    await ev(`(async () => { const j = await (await fetch('/api/members', { credentials: 'same-origin' })).json(); for (const m of j.members || []) { if (m.name.startsWith(${JSON.stringify(mark)})) await fetch('/api/members/' + m.id, { method: 'DELETE', credentials: 'same-origin' }); } return true; })()`);
  } catch { /* ignore */ }
  await send('Browser.close').catch(() => {});
  chrome.kill(); ws.close();
}
