#!/usr/bin/env node
// 带持久化 Cloudflare 授权的 Wrangler 包装脚本。
//
// 用法：
//   node scripts/cf.mjs whoami
//   node scripts/cf.mjs deploy
//   node scripts/cf.mjs d1 migrations apply subtrack --remote
// 等价于 npm run cf -- <wrangler 参数>；npm run deploy 已自动走这里。
//
// OAuth 凭据固定保存在项目内 .wrangler-auth/（已 gitignore、目录 700、文件 600）。
// 不再把授权目录指向临时目录，因此部署/查日志/远程 D1 命令无需重复登录。
// Wrangler 会在 access token 过期前自动用 refresh_token 续期；只有你主动 logout
// 或撤销 Cloudflare 授权时才需要重新 npm run cf:login。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('用法：node scripts/cf.mjs <wrangler 子命令> [参数...]');
  console.error('例如：node scripts/cf.mjs whoami  或  npm run cf -- deploy');
  process.exit(2);
}

const wranglerBin = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
if (!existsSync(wranglerBin)) {
  console.error('找不到本地 Wrangler，请先在项目目录执行 npm install。');
  process.exit(1);
}

// 固定授权目录，与 Wrangler 默认位置隔离；只影响本子进程，不修改系统环境。
const authHome = join(root, '.wrangler-auth');
mkdirSync(authHome, { recursive: true, mode: 0o700 });
process.umask(0o077);

const child = spawn(process.execPath, [wranglerBin, ...args], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    HOME: authHome,
    XDG_CONFIG_HOME: authHome,
    // 减少每次命令向 Cloudflare 发送匿名遥测
    WRANGLER_SEND_METRICS: process.env.WRANGLER_SEND_METRICS || 'false',
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on('error', (err) => {
  console.error(`无法启动 Wrangler：${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
