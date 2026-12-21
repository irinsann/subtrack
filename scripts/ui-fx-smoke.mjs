// 汇率 UI 冒烟测试：用 headless Chrome 走一遍「美元/人民币选择 + 自动换算 + 手动汇率 + 恢复自动」。
// 用法：node scripts/ui-fx-smoke.mjs [http://127.0.0.1:8787] [口令]
// 注意：会把真实汇率改成手动值再恢复自动；请只在本地/测试环境运行。

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const password = process.argv[3] || 'let-me-in';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9346;

const userDir = await mkdtemp(join(tmpdir(), 'subtrack-fx-ui-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-sandbox',
    `--user-data-dir=${userDir}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function getWsUrl() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const data = await res.json();
      if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
    } catch {
      /* wait */
    }
    await sleep(250);
  }
  throw new Error('Chrome 未能启动');
}

const ws = new WebSocket(await getWsUrl());
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  }
});
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S('Runtime.enable');
await S('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
const ev = async (expression) => {
  const { result, exceptionDetails } = await S('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
};

const results = [];
const check = (name, cond, extra = '') => {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? '✔' : '✘'} ${name}${extra ? ' — ' + extra : ''}`);
};

try {
  await S('Page.navigate', { url: base + '/' });
  await sleep(900);
  await ev(`(() => { const f = document.querySelector('#login-form'); f.password.value = ${JSON.stringify(password)}; f.requestSubmit(); return true; })()`);
  await sleep(1800);

  // 1. 主界面显示汇率按钮、折合人民币月成本与日均成本
  const apiStart = await ev(`(async () => (await fetch('/api/members', { credentials: 'same-origin' })).json())()`);
  const overview = await ev(`({
    hero: document.querySelector('.hero-value')?.textContent.trim().replace(/\\s+/g,' '),
    label: document.querySelector('.hero-label')?.textContent.trim(),
    note: document.querySelector('.hero-note')?.textContent.trim().replace(/\\s+/g,' '),
    dailyLabel: document.querySelector('.hero-daily-label')?.textContent.trim(),
    dailyValue: document.querySelector('.hero-daily-value')?.firstChild?.textContent.trim(),
    fxBtn: document.querySelector('.hero-fx')?.textContent.trim().replace(/\\s+/g,' '),
    fxState: document.querySelector('.hero-fx-state')?.textContent.trim(),
  })`);
  const expectDailyTotal = '¥' + apiStart.summary.daily.total_cny.toFixed(2);
  check('主卡标题为折合人民币月成本', overview.label.includes('人民币') && /^¥[\d,]+\.\d{2} \/ 月$/.test(overview.hero), overview.hero);
  check('主卡新增日均成本胶囊并与接口一致', overview.dailyLabel === '日均成本' && overview.dailyValue === expectDailyTotal, `${overview.dailyLabel} ${overview.dailyValue} / 期望 ${expectDailyTotal}`);
  check('主卡说明包含美元折合金额', overview.note.includes('美元') && overview.note.includes('折合'), overview.note);
  check('汇率按钮显示 USD→CNY 与模式', /1 USD = ¥[\d.]+/.test(overview.fxBtn) && /自动|手动|缓存|默认/.test(overview.fxState), overview.fxBtn);

  // 2. 卡片显示折合人民币的月均 + 日均成本
  const readCard = `(name) => {
    const card = [...document.querySelectorAll('.member-card')].find(c => c.querySelector('.card-name')?.textContent.includes(name));
    if (!card) return null;
    return {
      price: card.querySelector('.card-price').textContent.trim().replace(/\\s+/g,' '),
      pills: [...card.querySelectorAll('.card-cost .cost-pill')].map(p => ({
        label: p.querySelector('span').textContent.trim(),
        value: p.querySelector('b').textContent.trim(),
        converted: p.classList.contains('is-converted'),
      })),
    };
  }`;
  const usdCard = await ev(`(${readCard})('ChatGPT')`);
  check('美元卡片显示折合人民币的月均与日均成本', Boolean(usdCard) && /\$20/.test(usdCard.price) && usdCard.pills.length === 2 &&
    usdCard.pills[0].label === '月均' && usdCard.pills[0].value === '≈ ¥' + apiStart.members.find(m => m.name.includes('ChatGPT')).current.monthly_cost_cny.toFixed(2) &&
    usdCard.pills[0].converted &&
    usdCard.pills[1].label === '日均' && usdCard.pills[1].value === '≈ ¥' + apiStart.members.find(m => m.name.includes('ChatGPT')).current.daily_cost_cny.toFixed(2) &&
    usdCard.pills[1].converted, JSON.stringify(usdCard));
  const cnyCard = await ev(`(${readCard})('网易云音乐')`);
  if (cnyCard) {
    check('人民币卡片显示原币月均与日均成本', cnyCard.pills.length === 2 && cnyCard.pills[0].label === '月均' && /^¥\d/.test(cnyCard.pills[0].value) && cnyCard.pills[1].label === '日均' && /^¥\d+\.\d{2}$/.test(cnyCard.pills[1].value) && !cnyCard.pills[1].converted, JSON.stringify(cnyCard));
  } else {
    check('人民币卡片显示原币月均与日均成本', false, '未找到网易云音乐演示卡片');
  }

  // 2.5 按日均成本排序
  const sorted = await ev(`(async () => {
    const sel = document.querySelector('#sort-select');
    sel.value = 'daily';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    return [...document.querySelectorAll('.member-card .card-name')].map(e => e.textContent.trim());
  })()`);
  const expectedTop = [...apiStart.members].sort((a, b) => (b.current?.daily_cost_cny ?? -1) - (a.current?.daily_cost_cny ?? -1))[0]?.name;
  check('排序菜单包含按日均成本且结果正确', await ev(`[...document.querySelector('#sort-select').options].some(o => o.value === 'daily' && o.textContent.includes('日均'))`) && sorted[0] === expectedTop, `${sorted[0]}（期望 ${expectedTop}）`);
  await ev(`(() => { const sel = document.querySelector('#sort-select'); sel.value = 'expiry'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(150);

  // 3. 打开美元会员详情，抽屉展示当前订阅与历史记录的月均 / 日均成本
  await ev(`(() => { const card = [...document.querySelectorAll('.member-card')].find(c => c.querySelector('.card-name')?.textContent.includes('ChatGPT')); card.click(); return true; })()`);
  await sleep(500);
  const drawer = await ev(`({
    tiles: [...document.querySelectorAll('#drawer-body .cost-tile')].map(t => ({
      label: t.querySelector('.cost-tile-label').textContent.trim(),
      value: t.querySelector('.cost-tile-value').textContent.trim(),
      sub: t.querySelector('.cost-tile-sub').textContent.trim(),
    })),
    eq: document.querySelector('#drawer-body .fx-eq-line')?.textContent.trim().replace(/\\s+/g,' '),
    total: document.querySelector('#drawer-body .section-note')?.textContent.trim(),
    historyCosts: [...document.querySelectorAll('#drawer-body .tl-item')].map(item => [...item.querySelectorAll('.tl-cost b')].map(b => b.textContent.trim())),
  })`);
  const chat = apiStart.members.find(m => m.name.includes('ChatGPT'));
  check('抽屉当前订阅显示月均 / 日均折合人民币双卡',
    drawer.tiles.length === 2 &&
    drawer.tiles[0].label.includes('月均成本') && drawer.tiles[0].value === '≈ ¥' + chat.current.monthly_cost_cny.toFixed(2) && drawer.tiles[0].sub === '原币 $20.00 / 月' &&
    drawer.tiles[1].label.includes('日均成本') && drawer.tiles[1].value === '≈ ¥' + chat.current.daily_cost_cny.toFixed(2) && drawer.tiles[1].sub === '原币 $0.67 / 日',
    JSON.stringify(drawer.tiles));
  check('抽屉显示汇率折算依据', /美元金额按/.test(drawer.eq || '') && /1 USD = ¥[\d.]+/.test(drawer.eq || ''), drawer.eq);
  check('历史记录每条也带月均和日均成本', drawer.historyCosts.length === chat.records.length && drawer.historyCosts.every(c => c.length === 2 && c[0].startsWith('≈ ¥') && c[1].startsWith('≈ ¥')), JSON.stringify(drawer.historyCosts));
  check('历史记录累计显示折合人民币', drawer.total.includes('累计折合 ¥'), drawer.total);

  // 4. 新记录表单：币种只有人民币/美元，切美元后出现实时换算提示
  await ev(`document.querySelector('#drawer-body [data-act=add-record]').click(); true`);
  await sleep(500);
  const formInfo = await ev(`(() => {
    const f = document.querySelector('#record-form');
    const opts = [...f.currency.options].map(o => ({ value: o.value, text: o.textContent.trim() }));
    f.price.value = '10';
    f.currency.value = 'USD';
    f.currency.dispatchEvent(new Event('change', { bubbles: true }));
    const usdHint = f.querySelector('[data-role=fxhint]').textContent.trim();
    const usdHidden = f.querySelector('[data-role=fxhint]').classList.contains('hidden');
    const est = f.querySelector('[data-role=estimate]');
    const usdEst = { hidden: est.classList.contains('hidden'), monthly: est.querySelector('[data-est=monthly]').textContent.trim(), daily: est.querySelector('[data-est=daily]').textContent.trim(), monthlySub: est.querySelector('[data-est=monthly-sub]').textContent.trim(), dailySub: est.querySelector('[data-est=daily-sub]').textContent.trim() };
    f.currency.value = 'CNY';
    f.currency.dispatchEvent(new Event('change', { bubbles: true }));
    const cnyHidden = f.querySelector('[data-role=fxhint]').classList.contains('hidden');
    const cnyEst = { hidden: est.classList.contains('hidden'), monthly: est.querySelector('[data-est=monthly]').textContent.trim(), daily: est.querySelector('[data-est=daily]').textContent.trim(), monthlySub: est.querySelector('[data-est=monthly-sub]').textContent.trim(), dailySub: est.querySelector('[data-est=daily-sub]').textContent.trim() };
    return { opts, usdHint, usdHidden, cnyHidden, defaultCurrency: f.currency.value, usdEst, cnyEst };
  })()`);
  check('币种下拉仅提供人民币与美元', formInfo.opts.length === 2 && formInfo.opts[0].value === 'CNY' && formInfo.opts[1].value === 'USD' && formInfo.opts[0].text.includes('人民币') && formInfo.opts[1].text.includes('美元'), JSON.stringify(formInfo.opts));
  check('选择美元并输入价格后显示自动换算提示', !formInfo.usdHidden && /^≈ ¥\d+\.\d{2}（按 1 USD = ¥[\d.]+ 折算）$/.test(formInfo.usdHint), formInfo.usdHint);
  check('切回人民币后换算提示隐藏', formInfo.cnyHidden === true);
  check('记录表单实时预估月均 / 日均成本', !formInfo.usdEst.hidden && /^≈ ¥\d+\.\d{2}$/.test(formInfo.usdEst.monthly) && /^≈ ¥\d+\.\d{2}$/.test(formInfo.usdEst.daily) && formInfo.usdEst.monthlySub === '原币 $10.00' && formInfo.usdEst.dailySub === '原币 $0.33' && !formInfo.cnyEst.hidden && formInfo.cnyEst.monthly === '¥10.00' && formInfo.cnyEst.daily === '¥0.33' && formInfo.cnyEst.monthlySub === '' && formInfo.cnyEst.dailySub === '', JSON.stringify({ usd: formInfo.usdEst, cny: formInfo.cnyEst }));
  await ev(`document.querySelector('#modal-root [data-close=modal]').click(); true`);
  await sleep(250);
  await ev(`document.querySelector('#drawer [data-close=drawer]').click(); true`);
  await sleep(300);

  // 5. 打开汇率弹窗，手动设置 7.5
  await ev(`document.querySelector('.hero-fx').click(); true`);
  await sleep(400);
  const modal0 = await ev(`({
    title: document.querySelector('#modal-root .modal h3')?.textContent.trim(),
    rateText: document.querySelector('#modal-root .fx-rate-line')?.textContent.trim().replace(/\\s+/g,' '),
    source: document.querySelector('#modal-root .fx-meta')?.textContent.trim().replace(/\\s+/g,' '),
    hasManualForm: !!document.querySelector('#fx-manual-form'),
  })`);
  check('汇率弹窗显示当前汇率和来源', /美元|USD/.test(modal0.title) && /1 USD → ¥[\d.]+ CNY/.test(modal0.rateText) && modal0.hasManualForm, modal0.rateText + ' | ' + modal0.source.slice(0, 60));

  await ev(`(() => { const f = document.querySelector('#fx-manual-form'); f.rate.value = '7.5'; f.requestSubmit(); return true; })()`);
  await sleep(1500);
  const afterManual = await ev(`({
    hero: document.querySelector('.hero-value')?.textContent.trim().replace(/\\s+/g,' '),
    dailyHero: document.querySelector('.hero-daily-value')?.firstChild?.textContent.trim(),
    state: document.querySelector('.hero-fx-state')?.textContent.trim(),
    cardPills: [...([...document.querySelectorAll('.member-card')].find(c => c.querySelector('.card-name')?.textContent.includes('ChatGPT'))?.querySelectorAll('.cost-pill') || [])].map(p => ({ label: p.querySelector('span').textContent.trim(), value: p.querySelector('b').textContent.trim() })),
    modalBadge: document.querySelector('#modal-root .fx-hero .badge')?.textContent.trim(),
    modalRate: document.querySelector('#modal-root .fx-rate-line')?.textContent.trim().replace(/\\s+/g,' '),
    modalError: document.querySelector('#modal-root [data-role=fxerr]')?.textContent.trim() || null,
    manualValue: document.querySelector('#fx-manual-form input[name=rate]')?.value,
  })`);
  const apiAfterManual = await ev(`(async () => { const r = await fetch('/api/members', { credentials: 'same-origin' }); return r.json(); })()`);
  const expectManual = '¥' + apiAfterManual.summary.monthly.total_cny.toFixed(2);
  check('手动汇率 7.5 保存成功并进入手动模式', afterManual.modalBadge === '手动' && afterManual.manualValue === '7.5' && /¥7\.50/.test(afterManual.modalRate), afterManual.modalRate);
  check('手动汇率生效：主卡合计按 7.5 重算', afterManual.hero.startsWith(expectManual) && apiAfterManual.summary.monthly.rate === 7.5 && apiAfterManual.summary.monthly.usd_converted_cny === 210, afterManual.hero + ' expected ' + expectManual);
  check('手动汇率生效：主卡日均成本同步重算', afterManual.dailyHero === '¥' + apiAfterManual.summary.daily.total_cny.toFixed(2), afterManual.dailyHero + ' / ' + apiAfterManual.summary.daily.total_cny.toFixed(2));
  check('手动汇率生效：美元卡片月均 ≈ ¥150.00、日均 ≈ ¥5.03', afterManual.cardPills.length === 2 && afterManual.cardPills[0].label === '月均' && afterManual.cardPills[0].value === '≈ ¥150.00' && afterManual.cardPills[1].label === '日均' && afterManual.cardPills[1].value === '≈ ¥5.03', JSON.stringify(afterManual.cardPills));
  check('手动保存无错误', afterManual.modalError === null);

  // 6. 点「恢复自动更新」，等弹窗切回自动
  await ev(`document.querySelector('#modal-root [data-fx-act=refresh]').click(); true`);
  let auto = null;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    auto = await ev(`(async () => {
      const badge = document.querySelector('#modal-root .fx-hero .badge')?.textContent.trim();
      const err = document.querySelector('#modal-root [data-role=fxerr]')?.textContent.trim() || null;
      const r = await fetch('/api/members', { credentials: 'same-origin' }); const j = await r.json();
      return { badge, err, fx: j.fx, total: j.summary.monthly.total_cny, daily: j.summary.daily.total_cny, hero: document.querySelector('.hero-value')?.textContent.trim().replace(/\\s+/g,' '), dailyHero: document.querySelector('.hero-daily-value')?.firstChild?.textContent.trim() };
    })()`);
    if (auto.badge === '自动' || auto.err) break;
  }
  const autoOk = auto && auto.badge === '自动' && auto.fx.mode === 'auto' && auto.fx.rate !== 7.5;
  check('恢复自动更新：实时汇率覆盖手动值', autoOk, auto ? `${auto.badge} | ${auto.fx.mode} | ${auto.fx.rate} | ${auto.fx.source_label}${auto.err ? ' | ' + auto.err : ''}` : 'no result');
  if (auto && autoOk) {
    const expectAuto = '¥' + auto.total.toFixed(2);
    check('自动汇率生效：主卡合计与接口一致', auto.hero.startsWith(expectAuto), auto.hero + ' / ' + expectAuto);
    check('自动汇率生效：日均成本与接口一致', auto.dailyHero === '¥' + auto.daily.toFixed(2), auto.dailyHero + ' / ¥' + auto.daily.toFixed(2));
  }
  check('全程无 JS 运行时异常', errors.length === 0, errors.join(' | ') || '干净');

  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
} finally {
  await send('Browser.close').catch(() => {});
  chrome.kill();
  ws.close();
}
