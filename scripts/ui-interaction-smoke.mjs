// 交互与操作逻辑冒烟测试：搜索快捷键、脏表单保护、焦点圈定/归还、确认框取消、续费预览、错误字段聚焦、创建后打开详情。
// 用法：node scripts/ui-interaction-smoke.mjs [http://127.0.0.1:8787] [口令]
// 只在本地/测试环境运行；脚本会创建一个临时会员并在结尾删除。

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const password = process.argv[3] || 'let-me-in';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9354;
const userDir = await mkdtemp(join(tmpdir(), 'subtrack-interaction-'));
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
async function key(k, code, vk, modifiers = 0) { await S('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }); await S('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }); }
async function waitFor(expression, timeout = 2500) { const deadline = Date.now() + timeout; while (Date.now() < deadline) { if (await ev(expression)) return true; await sleep(60); } return false; }
const setVal = (sel, value) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : proto, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

try {
  await S('Page.navigate', { url: base + '/' }); await sleep(900);
  await ev(`(() => { const f = document.querySelector('#login-form'); f.password.value = ${JSON.stringify(password)}; f.requestSubmit(); return true; })()`); await sleep(1800);
  const cards = () => ev(`document.querySelectorAll('.member-card').length`);
  const initialCards = await cards();
  check('登录后加载会员列表', initialCards >= 7, `${initialCards} 张`);

  // 1. 快捷键与搜索 / 空状态行动
  await ev(`document.activeElement?.blur(); true`);
  await key('/', 'Slash', 191);
  await sleep(120);
  check('按 / 聚焦搜索框', await ev(`document.activeElement?.id === 'search-input'`));
  await setVal('#search-input', '不存在的关键词xyz'); await sleep(200);
  const emptyInfo = await ev(`({ title: document.querySelector('.empty-title')?.textContent.trim(), action: document.querySelector('.empty [data-act]')?.dataset.act || null, btn: document.querySelector('.empty [data-act]')?.textContent.trim() })`);
  check('搜索无结果给出可操作的清除按钮', emptyInfo.action === 'clear-filters' && emptyInfo.title === '没有找到符合条件的会员', JSON.stringify(emptyInfo));
  await ev(`document.querySelector('.empty [data-act=clear-filters]').click(); true`); await sleep(250);
  const afterClear = await ev(`({ n: document.querySelectorAll('.member-card').length, q: document.querySelector('#search-input').value, focus: document.activeElement?.id })`);
  check('点击清除后恢复完整列表并回到搜索框', afterClear.n === initialCards && afterClear.q === '' && afterClear.focus === 'search-input', JSON.stringify(afterClear));
  await setVal('#search-input', 'Netflix'); await sleep(200);
  const beforeEsc = await cards();
  await key('Escape', 'Escape', 27); await sleep(250);
  const afterEsc = await ev(`({ n: document.querySelectorAll('.member-card').length, q: document.querySelector('#search-input').value })`);
  check('搜索框按 Esc 清空关键词并恢复列表', beforeEsc === 1 && afterEsc.n === initialCards && afterEsc.q === '', JSON.stringify(afterEsc));
  await ev(`document.activeElement?.blur(); true`);
  await key('k', 'KeyK', 75, 4); await sleep(120);
  check('⌘K / Ctrl+K 聚焦搜索框', await ev(`document.activeElement?.id === 'search-input'`));

  // 2. 排序偏好本机记忆
  await ev(`(() => { const sel = document.querySelector('#sort-select'); sel.value = 'daily'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`); await sleep(200);
  const savedSort = await ev(`localStorage.getItem('subtrack.sort')`);
  await S('Page.reload'); await sleep(2200);
  const reloaded = await ev(`({ sort: document.querySelector('#sort-select')?.value, n: document.querySelectorAll('.member-card').length, stored: localStorage.getItem('subtrack.sort') })`);
  check('刷新后记住排序偏好并仍保持登录', savedSort === 'daily' && reloaded.sort === 'daily' && reloaded.stored === 'daily' && reloaded.n === initialCards, JSON.stringify(reloaded));
  await ev(`(() => { const sel = document.querySelector('#sort-select'); sel.value = 'expiry'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`); await sleep(250);

  // 3. 抽屉焦点圈定与归还
  const firstId = await ev(`(() => { const c = document.querySelector('.member-card'); c.focus(); c.click(); return c.dataset.id; })()`); await sleep(250);
  const focusOnOpen = await ev(`({ visible: !document.querySelector('#drawer').classList.contains('hidden'), panel: document.activeElement?.classList.contains('drawer-panel'), inside: document.querySelector('.drawer-panel').contains(document.activeElement) })`);
  check('打开抽屉后焦点进入抽屉面板', focusOnOpen.visible && focusOnOpen.panel && focusOnOpen.inside, JSON.stringify(focusOnOpen));
  await key('Tab', 'Tab', 9, 8); await sleep(120);
  const shiftTabInfo = await ev(`(() => { const p = document.querySelector('.drawer-panel'); const items = Array.from(p.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'); return { inside: p.contains(document.activeElement), isLast: document.activeElement === items[items.length-1], act: document.activeElement?.className, text: document.activeElement?.textContent.trim().slice(0,20) }; })()`);
  check('抽屉内 Shift+Tab 从面板落到最后一个控件而非背后页面', shiftTabInfo.inside && shiftTabInfo.isLast, JSON.stringify(shiftTabInfo));
  await key('Tab', 'Tab', 9, 0); await sleep(120);
  const wrapInfo = await ev(`(() => { const p = document.querySelector('.drawer-panel'); const items = Array.from(p.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'); return { inside: p.contains(document.activeElement), isFirst: document.activeElement === items[0], isClose: document.activeElement?.matches('[data-close="drawer"]') }; })()`);
  check('抽屉内 Tab 从末控件回到首个控件（关闭按钮）', wrapInfo.inside && wrapInfo.isFirst && wrapInfo.isClose, JSON.stringify(wrapInfo));
  await key('Escape', 'Escape', 27); await sleep(250);
  const afterDrawerClose = await ev(`({ hidden: document.querySelector('#drawer').classList.contains('hidden'), focusedId: document.activeElement?.dataset?.id || null })`);
  check('Esc 关闭抽屉后焦点回到原会员卡片', afterDrawerClose.hidden && afterDrawerClose.focusedId === firstId, JSON.stringify(afterDrawerClose));

  // 4. 确认框取消不再挂起，焦点归还
  await ev(`document.querySelector('.member-card').click(); true`); await sleep(200);
  await ev(`document.querySelector('#drawer-body [data-act=delete-member]').click(); true`); await sleep(200);
  const confirmFocused = await waitFor(`document.activeElement?.dataset?.choice === 'no'`);
  const confirmOpen = confirmFocused && await ev(`!!document.querySelector('#modal-root .modal [data-choice="yes"]')`);
  check('删除确认框默认聚焦更安全的「取消」', confirmOpen);
  await key('Escape', 'Escape', 27); await sleep(250);
  const afterConfirmCancel = await ev(`({ modal: !!document.querySelector('#modal-root .modal'), drawerOpen: !document.querySelector('#drawer').classList.contains('hidden'), cards: document.querySelectorAll('.member-card').length, focusAct: document.activeElement?.dataset?.act || null, focusPanel: document.activeElement?.classList.contains('drawer-panel') || false })`);
  check('确认框按 Esc 等同取消：不删除、抽屉仍在、焦点留在抽屉里', !afterConfirmCancel.modal && afterConfirmCancel.drawerOpen && afterConfirmCancel.cards === initialCards && (afterConfirmCancel.focusAct === 'delete-member' || afterConfirmCancel.focusPanel === true), JSON.stringify(afterConfirmCancel));

  // 5. 表单脏保护
  await ev(`document.querySelector('#drawer-body [data-act=add-record]').click(); true`); await sleep(300);
  await setVal('#record-form [name=price]', '12.34'); await sleep(150);
  await ev(`document.querySelector('#modal-root .modal-mask').click(); true`); await sleep(250);
  const maskBlock = await ev(`({ modal: !!document.querySelector('#record-form'), toast: [...document.querySelectorAll('#toast-root .toast')].map(t=>t.textContent.trim()).pop() || '' })`);
  check('表单有未保存内容时，点遮罩不会关闭并提示', maskBlock.modal && maskBlock.toast.includes('未保存'), JSON.stringify(maskBlock));
  await key('Escape', 'Escape', 27); await sleep(250);
  check('脏表单按 Esc 同样被拦截', await ev(`!!document.querySelector('#record-form') && !document.querySelector('#drawer').classList.contains('hidden')`));
  await ev(`document.querySelector('#record-form button[data-close="modal"]').click(); true`); await sleep(250);
  check('点「取消」可明确放弃并关闭表单，抽屉保留', await ev(`!document.querySelector('#record-form') && !document.querySelector('#drawer').classList.contains('hidden')`));

  // 6. 续费主操作与实时预览；历史旧记录不再出现续费按钮
  const urgentPrimary = await ev(`(() => { const add = document.querySelector('#drawer-body [data-act=add-record]'); const ren = document.querySelector('#drawer-body [data-act=renew]'); return { status: document.querySelector('.member-card.is-expired .card-name')?.textContent.includes(document.querySelector('#drawer-title').textContent.trim()) ? 'expired' : 'other', addPrimary: add.classList.contains('btn-primary'), renPrimary: ren.classList.contains('btn-primary'), renText: ren.textContent.trim(), historyRenew: document.querySelectorAll('#drawer-body .tl-item [data-act=renew]').length }; })()`);
  check('即将到期/已过期会员把「立即续费」设为主按钮，历史记录不再重复放置续费', urgentPrimary.status === 'expired' && !urgentPrimary.addPrimary && urgentPrimary.renPrimary && urgentPrimary.renText.includes('立即续费') && urgentPrimary.historyRenew === 0, JSON.stringify(urgentPrimary));
  await ev(`document.querySelector('#drawer-body [data-act=renew]').click(); true`); await sleep(350);
  const rp0 = await ev(`document.querySelector('#renew-form [data-role=renew-preview]')?.textContent.trim() || ''`);
  check('续费弹窗实时显示新一期起止日期', /^新一期：\d{4}-\d{2}-\d{2} → \d{4}-\d{2}-\d{2}（到期日当天仍可用）$/.test(rp0), rp0);
  await ev(`(() => { const f = document.querySelector('#renew-form'); f.start_date.value = '2027-01-01'; f.start_date.dispatchEvent(new Event('input', { bubbles: true })); f.period.value = 'year'; f.period.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`); await sleep(180);
  const rp1 = await ev(`document.querySelector('#renew-form [data-role=renew-preview]')?.textContent.trim() || ''`);
  check('修改开始日期/周期后预览同步为 2027-01-01 → 2027-12-31', rp1 === '新一期：2027-01-01 → 2027-12-31（到期日当天仍可用）', rp1);
  await ev(`document.querySelector('#renew-form button[data-close="modal"]').click(); true`); await sleep(250);
  await key('Escape', 'Escape', 27); await sleep(250); // 关闭抽屉

  // 6.5 有效会员：主按钮是新增价格记录，续费为次按钮
  await ev(`(() => { const c = [...document.querySelectorAll('.member-card')].find(x => x.classList.contains('is-active')); c.focus(); c.click(); return true; })()`); await sleep(250);
  const activePrimary = await ev(`(() => { const add = document.querySelector('#drawer-body [data-act=add-record]'); const ren = document.querySelector('#drawer-body [data-act=renew]'); return { addPrimary: add.classList.contains('btn-primary'), renPrimary: ren.classList.contains('btn-primary'), renText: ren.textContent.trim() }; })()`);
  check('有效会员把「新增价格记录」设为主按钮，续费为次按钮', activePrimary.addPrimary && !activePrimary.renPrimary && activePrimary.renText.includes('续费一期'), JSON.stringify(activePrimary));
  await key('Escape', 'Escape', 27); await sleep(250);

  // 7. 弹窗焦点圈定 + 服务端字段错误聚焦
  await ev(`(() => { const b = document.querySelector('#add-member-btn'); b.focus(); b.click(); return true; })()`); await sleep(250);
  const firstFocus = await waitFor(`document.activeElement === document.querySelector('#member-form [name=name]')`);
  check('新增会员弹窗自动聚焦名称输入框', firstFocus);
  await key('Tab', 'Tab', 9, 8); await sleep(100);
  const modalTrap = await ev(`({ isSubmit: document.activeElement === document.querySelector('#member-form button[type=submit]'), inside: !!document.activeElement.closest('#modal-root .modal') })`);
  check('弹窗内 Shift+Tab 从首字段循环到末尾提交按钮', modalTrap.isSubmit && modalTrap.inside, JSON.stringify(modalTrap));
  await key('Tab', 'Tab', 9, 0); await sleep(100);
  check('弹窗内 Tab 从末按钮循环回名称输入框', await ev(`document.activeElement === document.querySelector('#member-form [name=name]')`));
  await setVal('#member-form [name=name]', 'ChatGPT Plus');
  await ev(`document.querySelector('#member-form').requestSubmit(); true`); await sleep(1100);
  const dupInfo = await ev(`({ open: !!document.querySelector('#member-form'), err: document.querySelector('#member-form [data-role=err]')?.textContent.trim() || '', activeName: document.activeElement?.getAttribute('name'), invalid: document.querySelector('#member-form [name=name]')?.getAttribute('aria-invalid'), role: document.querySelector('#member-form [data-role=err]')?.getAttribute('role') })`);
  check('重名错误显示在表单内并把焦点移到出错字段', dupInfo.open && dupInfo.err.includes('已存在同名会员') && dupInfo.activeName === 'name' && dupInfo.invalid === 'true' && dupInfo.role === 'alert', JSON.stringify(dupInfo));
  await setVal('#member-form [name=name]', 'ChatGPT Plus 副本');
  check('修改出错字段后自动撤掉红色错误描边', await ev(`!document.querySelector('#member-form [name=name]').hasAttribute('aria-invalid')`));
  await ev(`document.querySelector('#member-form button[data-close="modal"]').click(); true`); await sleep(250);
  const afterCancel = await ev(`({ modal: !!document.querySelector('#member-form'), focusId: document.activeElement?.id || '' })`);
  check('取消表单后焦点回到「新增会员」触发按钮', !afterCancel.modal && afterCancel.focusId === 'add-member-btn', JSON.stringify(afterCancel));

  // 8. 新建会员后自动打开详情 → 确认删除 → 回到列表并归还焦点
  const newName = '交互测试会员' + Date.now().toString(36);
  await ev(`document.querySelector('#add-member-btn').click(); true`); await sleep(250);
  await setVal('#member-form [name=name]', newName);
  await ev(`document.querySelector('#member-form').requestSubmit(); true`); await sleep(1500);
  await waitFor(`!document.querySelector('#drawer').classList.contains('hidden') && document.querySelector('#drawer-title')?.textContent.trim() === ${JSON.stringify(newName)} && document.activeElement?.classList.contains('drawer-panel')`);
  const createdState = await ev(`({ drawerOpen: !document.querySelector('#drawer').classList.contains('hidden'), title: document.querySelector('#drawer-title')?.textContent.trim(), cards: document.querySelectorAll('.member-card').length, focusPanel: document.activeElement?.classList.contains('drawer-panel') })`);
  check('创建会员后自动打开该会员详情并聚焦抽屉，方便继续补记录', createdState.drawerOpen && createdState.title === newName && createdState.cards === initialCards + 1 && createdState.focusPanel, JSON.stringify(createdState));
  await ev(`document.querySelector('#drawer-body [data-act=delete-member]').click(); true`); await sleep(220);
  await waitFor(`document.activeElement?.dataset?.choice === 'yes' || document.activeElement?.dataset?.choice === 'no'`);
  await ev(`document.querySelector('#modal-root [data-choice=yes]').click(); true`); await sleep(1300);
  const deletedState = await ev(`({ drawerHidden: document.querySelector('#drawer').classList.contains('hidden'), cards: document.querySelectorAll('.member-card').length, exists: [...document.querySelectorAll('.card-name')].some(e=>e.textContent.includes(${JSON.stringify(newName)})), focus: document.activeElement?.className || document.activeElement?.id || document.activeElement?.tagName })`);
  check('确认删除后关闭抽屉、移除会员并把焦点交还列表', deletedState.drawerHidden && deletedState.cards === initialCards && !deletedState.exists && /member-card|add-member-btn/.test(deletedState.focus), JSON.stringify(deletedState));

  check('全程无 JS 运行时异常', errors.length === 0, errors.join(' | ') || '干净');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
} finally {
  // 兜底清理：若中途失败留下临时会员，通过页面登录态调用接口删除
  try {
    const leftovers = await ev(`(async () => { const r = await fetch('/api/members', { credentials: 'same-origin' }); if (!r.ok) return []; const j = await r.json(); return (j.members || []).filter(m => m.name.startsWith('交互测试会员')).map(m => m.id); })()`);
    for (const id of leftovers || []) await ev(`fetch('/api/members/${id}', { method: 'DELETE', credentials: 'same-origin' }).then(() => true)`);
    if (leftovers?.length) console.log('已清理遗留临时会员:', leftovers.length);
  } catch { /* ignore */ }
  await send('Browser.close').catch(() => {});
  chrome.kill(); ws.close();
}
