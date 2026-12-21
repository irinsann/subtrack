#!/usr/bin/env node
// 项目内置 GitHub CLI 包装器（免系统安装、授权持久化）。
// 首次使用：node scripts/gh.mjs auth login --web --hostname github.com --git-protocol https
// 之后：node scripts/gh.mjs auth status / repo list / issue list ...
// 或 npm run gh -- auth status
//
// GitHub CLI v2.108.0 位于 .tools/gh/（已 gitignore）；
// OAuth 凭据保存在 .gh-auth/（已 gitignore，目录 700，由 gh 自己管理文件权限）。
// 包装器只给子进程设置 GH_CONFIG_DIR，不修改系统或全局 ~/.config/gh。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ghBin = join(root, '.tools', 'gh', 'gh_2.108.0_macOS_arm64', 'bin', 'gh');
const args = process.argv.slice(2);

if (!existsSync(ghBin)) {
  console.error('找不到内置的 GitHub CLI，请确认 .tools/gh 未被清理。');
  process.exit(1);
}
const configDir = join(root, '.gh-auth');
mkdirSync(configDir, { recursive: true, mode: 0o700 });
process.umask(0o077);

const child = spawn(ghBin, args, {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    GH_CONFIG_DIR: configDir,
    GH_NO_UPDATE_NOTIFIER: '1',
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
child.on('error', (err) => {
  console.error(`无法启动 gh：${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
