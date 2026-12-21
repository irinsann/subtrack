// Cloudflare Pages Functions 入口（仅当选择「Pages」方式部署时需要）。
// Worker 方式部署时这个目录不会被使用。
//
// Pages 会把 functions/ 下的文件映射成路由：
//   functions/api/[[path]].js  ->  /api/* 全部由下面的处理函数接管
// 静态页面仍然由 Pages 直接托管。

import { handleApiRoute } from '../../src/index.js';

export const onRequest = ({ request, env }) => handleApiRoute(request, env);
