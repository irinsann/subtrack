// 用 Chrome DevTools Protocol 驱动 headless Chrome，验证前端主流程。
// 仅用于本地冒烟测试，不参与部署。
//
// 用法：node scripts/ui-smoke.mjs [http://127.0.0.1:8787] [口令]

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const password = process.argv[3] || 'let-me-in';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9333;

const userDir = await mkdtemp(join(tmpdir(), 'subtrack-chrome-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-sandbox',
    `--user-data-dir=${userDir}`,
    `--remote-debugging-port=${port}`,
    '--window-size=1280,1000',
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
      /* 等待启动 */
    }
    await sleep(250);
  }
  throw new Error('Chrome 未能启动');
}

const ws = new WebSocket(await getWsUrl());
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
const consoleLogs = [];
const pageErrors = [];

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    return;
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    consoleLogs.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    pageErrors.push(msg.params.exceptionDetails.text + ' ' + (msg.params.exceptionDetails.exception?.description || ''));
  }
});

function send(method, params = {}, sessionId) {
  const msgId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
  });
}

// 新建一个页面
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);

await S('Runtime.enable');
await S('Page.enable');
await S('Log.enable');

async function evalJs(expression) {
  const { result, exceptionDetails } = await S('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || ''));
  return result.value;
}

async function goto(url) {
  await S('Page.navigate', { url });
  await sleep(700);
}

const results = [];
const check = (name, cond, extra = '') => {
  results.push({ name, ok: Boolean(cond), extra });
  console.log(`${cond ? '✔' : '✘'} ${name}${extra ? ' — ' + extra : ''}`);
};

try {
  await goto(base);
  await sleep(800);
  check('登录页可见', await evalJs(`document.querySelector('#view-login') && !document.querySelector('#view-login').classList.contains('hidden')`));

  // 输入口令并提交
  await evalJs(`(() => {
    const form = document.querySelector('#login-form');
    form.querySelector('input[name=password]').value = ${JSON.stringify(password)};
    form.requestSubmit();
    return true;
  })()`);
  await sleep(1200);
  check('登录后进入主界面', await evalJs(`!document.querySelector('#view-main').classList.contains('hidden')`));

  const cardCount = await evalJs(`document.querySelectorAll('.member-card').length`);
  check('会员卡片已渲染', cardCount > 0, `${cardCount} 张卡片`);

  const kpi = await evalJs(`Array.from(document.querySelectorAll('.stat .stat-value')).map(e => e.textContent.trim())`);
  check('概览统计已渲染', kpi.length >= 4, kpi.join(' | '));
  const hero = await evalJs(`document.querySelector('.hero-value')?.textContent.trim().replace(/\\s+/g,' ')`);
  check('月成本主卡已渲染', Boolean(hero), hero);

  // 打开详情抽屉
  await evalJs(`document.querySelector('.member-card').click(); true`);
  await sleep(500);
  check('详情抽屉打开', await evalJs(`!document.querySelector('#drawer').classList.contains('hidden')`));
  const timeline = await evalJs(`document.querySelectorAll('#drawer-body .tl-item').length`);
  check('抽屉内显示记录', timeline > 0, `${timeline} 条`);

  // 关闭抽屉并搜索
  await evalJs(`document.querySelector('#drawer [data-close=drawer]').click(); true`);
  await sleep(200);
  await evalJs(`(() => { const i = document.querySelector('#search-input'); i.value='Netflix'; i.dispatchEvent(new Event('input')); return true; })()`);
  await sleep(300);
  const filtered = await evalJs(`document.querySelectorAll('.member-card').length`);
  check('搜索可过滤', filtered >= 1, `过滤后 ${filtered} 张`);

  await evalJs(`(() => { const i = document.querySelector('#search-input'); i.value=''; i.dispatchEvent(new Event('input')); return true; })()`);
  await sleep(200);

  // 状态筛选
  await evalJs(`document.querySelector('[data-status=expiring]').click(); true`);
  await sleep(300);
  const expiringCards = await evalJs(`document.querySelectorAll('.member-card').length`);
  const expiringCount = await evalJs(`Number(document.querySelector('[data-status=expiring]').textContent.match(/\\d+/)[0])`);
  check('状态筛选与计数一致', expiringCards === expiringCount, `${expiringCards} / ${expiringCount}`);
  await evalJs(`document.querySelector('[data-status=all]').click(); true`);
  await sleep(200);

  // 新增会员弹窗
  await evalJs(`document.querySelector('#add-member-btn').click(); true`);
  await sleep(300);
  check('新增会员弹窗出现', await evalJs(`!!document.querySelector('#member-form')`));
  const newName = `UI 测试会员 ${Date.now().toString(36)}`;
  await evalJs(`(() => {
    const f = document.querySelector('#member-form');
    f.name.value = ${JSON.stringify(newName)};
    f.platform.value = '自动化';
    f.r_price.value = '68';
    f.r_period.value = 'quarter';
    f.r_start.value = '2026-12-01';
    f.requestSubmit();
    return true;
  })()`);
  await sleep(1200);
  const created = await evalJs(`Array.from(document.querySelectorAll('.member-card .card-name')).some(e => e.textContent.includes(${JSON.stringify(newName)}))`);
  check('新增会员后列表出现该会员', created);

  // 删除测试会员
  const deleted = await evalJs(`(async () => {
    const card = Array.from(document.querySelectorAll('.member-card')).find(c => c.textContent.includes(${JSON.stringify(newName)}));
    if (!card) return 'not-found';
    card.click();
    await new Promise(r => setTimeout(r, 400));
    document.querySelector('#drawer-body [data-act=delete-member]').click();
    await new Promise(r => setTimeout(r, 300));
    document.querySelector('[data-choice=yes]').click();
    await new Promise(r => setTimeout(r, 800));
    return 'deleted';
  })()`);
  await sleep(600);
  const gone = await evalJs(`!Array.from(document.querySelectorAll('.member-card .card-name')).some(e => e.textContent.includes(${JSON.stringify(newName)}))`);
  check('删除会员生效', deleted === 'deleted' && gone, deleted);

  // 页面错误检查
  const realErrors = pageErrors.filter((e) => !/favicon/i.test(e));
  check('无 JS 运行时异常', realErrors.length === 0, realErrors.join(' / ') || '干净');

  // 截图存档
  const shot = await S('Page.captureScreenshot', { format: 'png' });
  const shotPath = join(process.cwd(), 'screenshot-main.png');
  await writeFile(shotPath, Buffer.from(shot.data, 'base64'));
  console.log(`\n截图：${shotPath}`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
} finally {
  try {
    await send('Browser.close');
  } catch {
    /* ignore */
  }
  chrome.kill();
  ws.close();
}
