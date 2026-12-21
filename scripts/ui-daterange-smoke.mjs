// 新增会员：自定义服务开始/结束时间并自动计算周期 —— 界面与落库冒烟测试。
// 覆盖：合并后的单一日期区间表单、标准周期识别、自定义周期（天/周/月/年）、剩余状态、非法区间校验。
// 用法：node scripts/ui-daterange-smoke.mjs [http://127.0.0.1:8787] [口令]
// 只建议在本地/测试环境运行；结尾会删除自己创建的临时会员。

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calcExpiry, inferPeriodFromRange, addDays, daysBetween } from '../src/lib/dates.js';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const password = process.argv[3] || 'let-me-in';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9356;
const userDir = await mkdtemp(join(tmpdir(), 'subtrack-daterange-'));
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
const state = () => ev(`({ text: document.querySelector('[data-role=r_forecast_text]').textContent.trim(), left: document.querySelector('[data-role=r_forecast_left]').textContent.trim(), cls: document.querySelector('[data-role=r_forecast]').className })`);
const setRange = async (start, end) => { await setVal('#member-form [name=r_start]', start); await setVal('#member-form [name=r_end]', end); await sleep(130); };
const mark = '__区间测试会员__';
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
  const formShape = await ev(`(() => { const f = document.querySelector('#member-form'); const q = s => f.querySelector(s); return { exists: !!f, modes: f.querySelectorAll('[data-record-mode], .record-mode').length, periodField: !!f.elements.namedItem('r_period'), start: q('[name=r_start]')?.value || '', end: q('[name=r_end]')?.value || '', startVisible: q('[name=r_start]') ? q('[name=r_start]').getBoundingClientRect().width > 0 : false, endVisible: q('[name=r_end]') ? q('[name=r_end]').getBoundingClientRect().width > 0 : false }; })()`);
  const defaultEnd = calcExpiry(today, 'month');
  check('模式切换已合并：不再有方式按钮和手选周期，只保留可编辑的起止时间', formShape.exists && formShape.modes === 0 && !formShape.periodField && formShape.startVisible && formShape.endVisible, JSON.stringify({ modes: formShape.modes, periodField: formShape.periodField }));
  check('默认起止时间为今天到下个月对应到期日', formShape.start === today && formShape.end === defaultEnd, `${formShape.start} → ${formShape.end}`);
  const initial = await state();
  const initialRemain = daysBetween(today, defaultEnd);
  check('默认区间实时显示自动周期与剩余天数', initial.text === `自动周期：按月 · ${today} → ${defaultEnd}` && initial.left === `剩余 ${initialRemain} 天` && initial.cls.includes('is-ok'), JSON.stringify(initial));

  // 自动识别：按天、按周、按月、按季、半年、按年
  const standardCases = [
    ['按天', today, today],
    ['按周', today, addDays(today, 6)],
    ['按月', today, calcExpiry(today, 'month')],
    ['按季', today, calcExpiry(today, 'quarter')],
    ['半年', today, calcExpiry(today, 'half_year')],
    ['按年', today, calcExpiry(today, 'year')],
  ];
  let standardOk = true; const standardLog = [];
  for (const [label, start, end] of standardCases) {
    await setRange(start, end);
    const st = await state();
    const expectedLeft = daysBetween(today, end);
    const expectedLeftText = expectedLeft === 0 ? '今天到期' : expectedLeft > 0 ? `剩余 ${expectedLeft} 天` : `已过期 ${-expectedLeft} 天`;
    const ok = st.text === `自动周期：${label} · ${start} → ${end}` && st.left === expectedLeftText;
    standardLog.push(`${label}:${ok ? 'ok' : st.text + '/' + st.left}`);
    if (!ok) standardOk = false;
  }
  check('自定义服务起止时间后自动识别六种标准周期', standardOk, standardLog.join(' | '));

  // 自动归为自定义周期：2 年、2 个月、2 周、45 天
  const customCases = [
    ['自定义（每 2 年）', today, calcExpiry(today, 'custom', 2, 'year')],
    ['自定义（每 2 个月）', today, calcExpiry(today, 'custom', 2, 'month')],
    ['自定义（每 2 周）', today, addDays(today, 13)],
  ];
  let customOk = true; const customLog = [];
  for (const [label, start, end] of customCases) {
    const inferred = inferPeriodFromRange(start, end);
    await setRange(start, end);
    const st = await state();
    const ok = inferred.period === 'custom' && st.text === `自动周期：${label} · ${start} → ${end}`;
    customLog.push(`${label}:${ok ? 'ok' : st.text}`);
    if (!ok) customOk = false;
  }
  check('非标准整周期自动归类并显示自定义时长', customOk, customLog.join(' | '));

  // 剩余状态：7 天警示、今天到期、已过期
  await setRange(addDays(today, -20), addDays(today, 7)); await sleep(80);
  const warn7 = await state();
  check('剩余 7 天显示警示态', warn7.left === '剩余 7 天' && warn7.cls.includes('is-warn'), JSON.stringify(warn7));
  await setRange(addDays(today, -20), today); await sleep(80);
  const todayEnd = await state();
  check('结束时间为今天显示「今天到期」', todayEnd.left === '今天到期' && todayEnd.cls.includes('is-warn'), JSON.stringify(todayEnd));
  await setRange(addDays(today, -23), addDays(today, -3)); await sleep(80);
  const past = await state();
  check('结束时间已过显示「已过期 3 天」并给出危险态', past.left === '已过期 3 天' && past.cls.includes('is-danger'), JSON.stringify(past));

  // 自定义 45 天：today → today+44（含首尾共 45 天）
  const end45 = addDays(today, 44);
  await setRange(today, end45);
  const f45 = await state();
  check('自定义 45 天区间自动显示「每 45 天」与剩余 44 天', f45.text === `自动周期：自定义（每 45 天） · ${today} → ${end45}` && f45.left === '剩余 44 天' && f45.cls.includes('is-ok'), JSON.stringify(f45));

  // 校验：缺开始时间 → 聚焦开始；结束早于开始 → 报错并聚焦结束
  await setVal('#member-form [name=name]', createdName);
  await setVal('#member-form [name=r_price]', '90');
  await setVal('#member-form [name=r_start]', ''); await sleep(150);
  const emptyStartForecast = await state();
  check('清空开始时间后预览提示错误', emptyStartForecast.text === '请选择合法的服务开始时间' && emptyStartForecast.cls.includes('is-bad'), JSON.stringify(emptyStartForecast));
  await ev(`document.querySelector('#member-form').requestSubmit(); true`); await sleep(220);
  const noStart = await ev(`({ open: !!document.querySelector('#member-form'), err: document.querySelector('#member-form [data-role=err]')?.textContent.trim() || '', active: document.activeElement?.getAttribute('name'), invalid: document.querySelector('#member-form [name=r_start]')?.getAttribute('aria-invalid') })`);
  check('缺开始时间时阻止提交、提示并聚焦 r_start', noStart.open && noStart.err.includes('请选择合法的服务开始时间') && noStart.active === 'r_start' && noStart.invalid === 'true', JSON.stringify(noStart));
  await setRange('2027-03-01', '2027-02-01');
  const reversed = await state();
  check('结束时间早于开始时间时实时提示且不显示周期', reversed.text === '结束时间不能早于开始时间' && reversed.left === '—' && reversed.cls.includes('is-bad'), JSON.stringify(reversed));
  await ev(`document.querySelector('#member-form').requestSubmit(); true`); await sleep(220);
  const badOrder = await ev(`({ open: !!document.querySelector('#member-form'), err: document.querySelector('#member-form [data-role=err]')?.textContent.trim() || '', active: document.activeElement?.getAttribute('name'), invalid: document.querySelector('#member-form [name=r_end]')?.getAttribute('aria-invalid') })`);
  check('倒序区间阻止提交并聚焦 r_end', badOrder.open && badOrder.err.includes('结束时间不能早于开始时间') && badOrder.active === 'r_end' && badOrder.invalid === 'true', JSON.stringify(badOrder));

  // 最终合法区间：自定义 45 天，提交后自动打开详情
  await setRange(today, end45);
  const afterFix = await ev(`({ invalidEnd: document.querySelector('#member-form [name=r_end]').hasAttribute('aria-invalid'), invalidStart: document.querySelector('#member-form [name=r_start]').hasAttribute('aria-invalid') })`);
  check('修改日期后错误描边自动撤掉', !afterFix.invalidStart && !afterFix.invalidEnd, JSON.stringify(afterFix));
  await setVal('#member-form [name=platform]', '自动化');
  await ev(`document.querySelector('#member-form').requestSubmit(); true`);
  const openedDrawer = await waitFor(`!document.querySelector('#drawer').classList.contains('hidden') && document.querySelector('#drawer-title')?.textContent.trim() === ${JSON.stringify(createdName)}`);
  const drawerInfo = await ev(`({ title: document.querySelector('#drawer-title')?.textContent.trim(), current: document.querySelector('#drawer-body .current-range')?.textContent.trim().replace(/\\s+/g,' '), price: document.querySelector('#drawer-body .current-price')?.textContent.trim().replace(/\\s+/g,' ') })`);
  check('提交后自动打开新会员详情并展示自动算出的周期', openedDrawer && drawerInfo.price === '¥90 / 45 天', JSON.stringify(drawerInfo));

  const after = await ev(`(async () => (await fetch('/api/members', { credentials: 'same-origin' })).json())()`);
  const member = after.members.find((m) => m.name === createdName);
  const rec = member?.current;
  check('服务端落库：起止时间原样保存，周期自动识别为自定义 45 天，成本按 45 天折算', Boolean(rec) && rec.price === 90 && rec.currency === 'CNY' && rec.period === 'custom' && rec.period_value === 45 && rec.period_unit === 'day' && rec.start_date === today && rec.expiry_date === end45 && rec.days_left === 44 && rec.monthly_cost === 60 && rec.daily_cost === 2 && rec.status === 'active', JSON.stringify(rec ? { start_date: rec.start_date, expiry_date: rec.expiry_date, period: rec.period, period_value: rec.period_value, period_unit: rec.period_unit, days_left: rec.days_left, monthly_cost: rec.monthly_cost, daily_cost: rec.daily_cost } : null));
  check('详情抽屉显示完整起止区间与金额', drawerInfo.current.includes(today) && drawerInfo.current.includes(end45) && drawerInfo.price.includes('¥90'), JSON.stringify(drawerInfo));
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
