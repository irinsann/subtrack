// 构建脚本：把 web/ 下的静态资源复制到 public/。
// 不使用打包器，因为前端本身就是原生 ES module，Cloudflare 直接托管即可。
// 复制时顺带做一次语法检查，避免把写坏的 JS 部署出去。

import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = dirname(fileURLToPath(import.meta.url));
const srcDir = join(root, 'web');
const outDir = join(root, 'public');

const required = ['index.html', 'styles.css', 'app.js'];

async function main() {
  if (!existsSync(srcDir)) throw new Error(`找不到前端目录：${srcDir}`);

  const files = await readdir(srcDir);
  const missing = required.filter((f) => !files.includes(f));
  if (missing.length) throw new Error(`前端缺少文件：${missing.join(', ')}`);

  // 语法检查（只查不执行）
  for (const f of files.filter((n) => /\.(m?js)$/.test(n))) {
    await run(process.execPath, ['--check', join(srcDir, f)]).catch((err) => {
      throw new Error(`${f} 语法错误：\n${err.stderr || err.message}`);
    });
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(srcDir, outDir, { recursive: true, filter: (s) => !s.includes('.DS_Store') });

  // 把纯函数模块复制给前端复用（到期日推算逻辑只有一份实现）
  await mkdir(join(outDir, 'lib'), { recursive: true });
  await cp(join(root, 'src/lib/dates.js'), join(outDir, 'lib/dates.js'));

  // 注入构建时间，便于确认部署的是哪个版本
  let total = 0;
  const walk = async (dir, prefix = '') => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(p, `${prefix}${entry.name}/`);
        continue;
      }
      const s = await stat(p);
      total += s.size;
      console.log(`  ${(prefix + entry.name).padEnd(18)} ${(s.size / 1024).toFixed(1)} KB`);
    }
  };
  await walk(outDir);
  console.log(`✔ 构建完成 → public/（共 ${(total / 1024).toFixed(1)} KB）`);
}

main().catch((err) => {
  console.error('✘ 构建失败：', err.message);
  process.exit(1);
});
