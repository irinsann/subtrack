// 一键部署到 Cloudflare Pages（可选方式）。
// 用途：把 public/ 作为静态站点上传，functions/ 会被自动打包为 Pages Functions。
// 授权复用 scripts/cf.mjs 的持久化凭据（.wrangler-auth/），无需重复登录。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const project = process.argv[2] || 'subtrack';

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`命令失败：node ${args.join(' ')}`)),
    );
  });
}

async function main() {
  if (!existsSync(join(root, 'public/index.html'))) {
    await run(['build.mjs']);
  }
  console.log(`\n即将部署到 Pages 项目：${project}`);
  console.log('提示：首次部署请先在 Cloudflare 控制台创建 Pages 项目，并绑定 D1 数据库与环境变量。');
  console.log('如尚未授权，请先执行：npm run cf:login\n');
  await run(['scripts/cf.mjs', 'pages', 'deploy', 'public', `--project-name=${project}`]);
}

main().catch((err) => {
  console.error('✘', err.message);
  process.exit(1);
});
