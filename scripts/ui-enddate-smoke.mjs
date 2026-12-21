// 新增会员「结束时间倒推」界面冒烟测试。
// 覆盖：按开始日 / 按结束日切换、倒推开始日与剩余天数实时预览、过期提示、缺价格校验、创建后数据落库。
// 用法：node scripts/ui-enddate-smoke.mjs [http://127.0.0.1:8787] [口令]
// 只建议在本地/测试环境运行；结尾会删除自己创建的临时会员。

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calcExpiry, inferStartFromExpiry, addDays, daysBetween } from '../src/lib/dates.js';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const password = process.argv[3] || 'let-me-in';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9356;
const userDir = await mkdtemp(join(tmpdir(), 'subtrack-enddate-'));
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
async function waitFor(expression, timeout = 3000) { const deadline = Date.now() + timeout; while (Date.now() < deadline) { if (await ev(expression)) return true; await sleep(60); } return false; }
const setVal = (sel, value) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : proto, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
const mark = '__倒推测试会员__';
let createdName = '';

try {
  await S('Page.navigate', { url: base + '/' }); await sleep(900);
  await ev(`(() => { const f = document.querySelector('#login-form'); f.password.value = ${JSON.stringify(password)}; f.requestSubmit(); return true; })()`); await sleep(1700);
  const startData = await ev(`(async () => (await fetch('/api/members', { credentials: 'same-origin' })).json())()`);
  const today = startData.today;
  const initialCards = startData.members.length;
  const existingNames = new Set(startData.members.map((m) => m.name));
  do { createdName = mark + Date.now().toString(36); } while (existingNames.has(createdName));

  await ev(`document.querySelector('#add-member-btn').click(); true`); await sleep(350);
  const modeDefault = await ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { exists: !!f, startPressed: q('[data-record-mode=start]').getAttribute('aria-pressed'), endPressed: q('[data-record-mode=end]').getAttribute('aria-pressed'), startHidden: q('[data-role=r_start_field]').classList.contains('hidden'), endHidden: q('[data-role=r_end_field]').classList.contains('hidden'), forecast: q('[data-role=r_forecast_text]').textContent.trim(), left: q('[data-role=r_forecast_left]').textContent.trim(), cls: q('[data-role=r_forecast]').className }; })()`);
  check('新增会员表单出现首条记录日期方式切换，默认按开始日推算', modeDefault.exists && modeDefault.startPressed === 'true' && modeDefault.endPressed === 'false' && !modeDefault.startHidden && modeDefault.endHidden, JSON.stringify({ startPressed: modeDefault.startPressed, endPressed: modeDefault.endPressed }));

  // 改为按季，开始日模式的预计结束日 / 剩余天数实时变化
  await setVal('#member-form [name=r_period]', 'quarter');
  await sleep(150);
  const startForecast = await ev(`({ text: document.querySelector('[data-role=r_forecast_text]').textContent.trim(), left: document.querySelector('[data-role=r_forecast_left]').textContent.trim(), cls: document.querySelector('[data-role=r_forecast]').className })`);
  const expectedStartEnd = calcExpiry(today, 'quarter', 1, 'month');
  const expectedLeft = daysBetween(today, expectedStartEnd);
  check('按开始日推算：切换周期后实时显示预计结束日与剩余天数', startForecast.text === `预计结束：${expectedStartEnd} · 到期日当天仍可用` && startForecast.left === `剩余 ${expectedLeft} 天` && startForecast.cls.includes('is-ok'), JSON.stringify(startForecast));

  // 切到结束时间倒推
  await ev(`document.querySelector('[data-record-mode=end]').click(); true`); await sleep(180);
  const endDefault = await ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { startPressed: q('[data-record-mode=start]').getAttribute('aria-pressed'), endPressed: q('[data-record-mode=end]').getAttribute('aria-pressed'), startHidden: q('[data-role=r_start_field]').classList.contains('hidden'), endHidden: q('[data-role=r_end_field]').classList.contains('hidden'), endVal: q('[name=r_end]').value, startReq: q('[name=r_start]').required, endReq: q('[name=r_end]').required, forecast: q('[data-role=r_forecast_text]').textContent.trim(), left: q('[data-role=r_forecast_left]').textContent.trim(), cls: q('[data-role=r_forecast]').className }; })()`);
  const defaultEnd = calcExpiry(today, 'quarter', 1, 'month');
  const defaultInferred = inferStartFromExpiry(defaultEnd, 'quarter');
  check('切到按结束时间倒推：隐藏开始日，显示结束时间并带默认到期日', endDefault.endPressed === 'true' && endDefault.startPressed === 'false' && endDefault.startHidden && !endDefault.endHidden && endDefault.endVal === defaultEnd && !endDefault.startReq && endDefault.endReq, JSON.stringify({ endVal: endDefault.endVal, expected: defaultEnd }));
  check('倒推模式实时显示参考开始日', endDefault.forecast === `倒推开始：${defaultInferred} · 到期日当天仍可用` && endDefault.cls.includes('is-ok') || endDefault.cls.includes('is-warn'), endDefault.forecast + ' | ' + endDefault.left);

  // 切回开始日再切回结束日
  await ev(`document.querySelector('[data-record-mode=start]').click(); true`); await sleep(130);
  const backStart = await ev(`({ hiddenEnd: document.querySelector('[data-role=r_end_field]').classList.contains('hidden'), hiddenStart: document.querySelector('[data-role=r_start_field]').classList.contains('hidden'), forecast: document.querySelector('[data-role=r_forecast_text]').textContent.trim() })`);
  check('切回按开始日推算后字段与预览恢复', !backStart.hiddenStart && backStart.hiddenEnd && backStart.forecast.startsWith('预计结束：'), JSON.stringify(backStart));
  await ev(`document.querySelector('[data-record-mode=end]').click(); true`); await sleep(150);

  // 已知结束时间：未来 45 天
  const target = addDays(today, 45);
  const expectedStart = inferStartFromExpiry(target, 'quarter');
  await setVal('#member-form [name=r_end]', target); await sleep(150);
  const futureForecast = await ev(`({ text: document.querySelector('[data-role=r_forecast_text]').textContent.trim(), left: document.querySelector('[data-role=r_forecast_left]').textContent.trim(), cls: document.querySelector('[data-role=r_forecast]').className })`);
  check('填写未来结束时间后按周期倒推开始日，并显示剩余天数', futureForecast.text === `倒推开始：${expectedStart} · 到期日当天仍可用` && futureForecast.left === '剩余 45 天' && futureForecast.cls.includes('is-ok'), JSON.stringify(futureForecast));

  // 7 天内到期 → 警示色；今天到期；已过期
  await setVal('#member-form [name=r_end]', addDays(today, 7)); await sleep(120);
  const warnForecast = await ev(`({ left: document.querySelector('[data-role=r_forecast_left]').textContent.trim(), cls: document.querySelector('[data-role=r_forecast]').className })`);
  check('剩余 7 天显示警示态', warnForecast.left === '剩余 7 天' && warnForecast.cls.includes('is-warn'), JSON.stringify(warnForecast));
  await setVal('#member-form [name=r_end]', today); await sleep(120);
  const todayForecast = await ev(`({ left: document.querySelector('[data-role=r_forecast_left]').textContent.trim(), cls: document.querySelector('[data-role=r_forecast]').className })`);
  check('结束时间为今天显示「今天到期」', todayForecast.left === '今天到期' && todayForecast.cls.includes('is-warn'), JSON.stringify(todayForecast));
  await setVal('#member-form [name=r_end]', addDays(today, -3)); await sleep(120);
  const pastForecast = await ev(`({ left: document.querySelector('[data-role=r_forecast_left]').textContent.trim(), cls: document.querySelector('[data-role=r_forecast]').className })`);
  check('结束时间已过显示「已过期 N 天」并给出危险态', pastForecast.left === '已过期 3 天' && pastForecast.cls.includes('is-danger'), JSON.stringify(pastForecast));

  // 最终设为未来 45 天
  await setVal('#member-form [name=r_end]', target); await sleep(120);

  // 倒推模式填了结束时间但没填价格 → 提示并聚焦价格
  await setVal('#member-form [name=name]', createdName);
  await ev(`document.querySelector('#member-form').requestSubmit(); true`); await sleep(250);
  const missingPrice = await ev(`({ open: !!document.querySelector('#member-form'), err: document.querySelector('#member-form [data-role=err]')?.textContent.trim() || '', active: document.activeElement?.getAttribute('name'), invalid: document.querySelector('#member-form [name=r_price]')?.getAttribute('aria-invalid') })`);
  check('倒推模式未填价格时阻止提交并聚焦价格输入框', missingPrice.open && missingPrice.err.includes('请同时填写首条记录的价格') && missingPrice.active === 'r_price' && missingPrice.invalid === 'true', JSON.stringify(missingPrice));

  // 价格 88，提交
  await setVal('#member-form [name=r_price]', '88');
  await setVal('#member-form [name=platform]', '自动化');
  await ev(`document.querySelector('#member-form').requestSubmit(); true`);
  const openedDrawer = await waitFor(`!document.querySelector('#drawer').classList.contains('hidden') && document.querySelector('#drawer-title')?.textContent.trim() === ${JSON.stringify(createdName)}`);
  const drawerInfo = await ev(`({ title: document.querySelector('#drawer-title')?.textContent.trim(), current: document.querySelector('#drawer-body .current-range')?.textContent.trim().replace(/\\s+/g,' '), price: document.querySelector('#drawer-body .current-price')?.textContent.trim().replace(/\\s+/g,' ') })`);
  check('提交后自动打开新会员详情', openedDrawer, JSON.stringify(drawerInfo));

  const after = await ev(`(async () => (await fetch('/api/members', { credentials: 'same-origin' })).json())()`);
  const member = after.members.find((m) => m.name === createdName);
  const rec = member?.current;
  check('服务端落库：结束时间原样保存，开始日按周期倒推，剩余 45 天', Boolean(rec) && rec.price === 88 && rec.currency === 'CNY' && rec.period === 'quarter' && rec.expiry_date === target && rec.start_date === expectedStart && rec.days_left === 45 && rec.status === 'active', JSON.stringify(rec ? { start_date: rec.start_date, expiry_date: rec.expiry_date, days_left: rec.days_left, status: rec.status, price: rec.price } : null));
  check('详情抽屉显示倒推后的起止日期与金额', drawerInfo.current.includes(expectedStart) && drawerInfo.current.includes(target) && drawerInfo.price.includes('¥88'), JSON.stringify(drawerInfo));
  check('全程无 JS 运行时异常', errors.length === 0, errors.join(' | ') || '干净');

  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
} finally {
  // 兜底清理临时会员（通过页面登录态调用 API）
  try {
    await ev(`(async () => { const j = await (await fetch('/api/members', { credentials: 'same-origin' })).json(); for (const m of j.members || []) { if (m.name.startsWith(${JSON.stringify(mark)})) await fetch('/api/members/' + m.id, { method: 'DELETE', credentials: 'same-origin' }); } return true; })()`);
  } catch { /* ignore */ }
  await send('Browser.close').catch(() => {});
  chrome.kill(); ws.close();
}
