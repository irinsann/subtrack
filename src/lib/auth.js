// 鉴权：Cloudflare Access (Zero Trust) RS256 JWT 纵深验签。
// 生产环境由 Cloudflare Access 在边缘拦截未登录请求，Worker 内使用原生 Web Crypto
// 再次校验 Cf-Access-Jwt-Assertion / CF_Authorization 的签名、签发域 (iss)、受众 (aud) 与有效期。

const JWKS_TTL_MS = 15 * 60 * 1000;
const jwksCache = new Map(); // teamDomain -> { keys: Map<kid, CryptoKey>, fetchedAt: number }

export const ACCESS_LOGOUT_PATH = '/cdn-cgi/access/logout';

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJwtPart(b64url) {
  return JSON.parse(new TextDecoder().decode(b64urlDecode(b64url)));
}

export function normalizeTeamDomain(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function parseAllowedEmails(raw) {
  return String(raw ?? '')
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function isLocalRequest(request, env) {
  if (env?.LOCAL_DEV === '1') return true;
  if (!request) return false;
  try {
    const { hostname } = new URL(request.url);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

export function isDevBypassEnabled(request, env) {
  const flag = String(env?.DEV_BYPASS_AUTH ?? '').toLowerCase();
  if (flag !== '1' && flag !== 'true') return false;
  return isLocalRequest(request, env);
}

export function requireAuthEnv(env, request) {
  if (isDevBypassEnabled(request, env)) return [];
  const missing = [];
  if (!normalizeTeamDomain(env?.ACCESS_TEAM_DOMAIN)) missing.push('ACCESS_TEAM_DOMAIN');
  if (!String(env?.ACCESS_AUD ?? '').trim()) missing.push('ACCESS_AUD');
  return missing;
}

export function extractAccessJwt(request) {
  const headerJwt = request.headers.get('cf-access-jwt-assertion');
  if (headerJwt && headerJwt.trim()) return headerJwt.trim();
  const rawCookie = parseCookies(request.headers.get('cookie')).CF_Authorization;
  if (!rawCookie) return null;
  try {
    return decodeURIComponent(rawCookie);
  } catch {
    return rawCookie;
  }
}

export function clearJwksCache() {
  jwksCache.clear();
}

async function fetchJwks(teamDomain, env, forceRefresh = false) {
  const useCustomFetch = typeof env?.ACCESS_FETCH_IMPL === 'function';
  const fetchImpl = useCustomFetch ? env.ACCESS_FETCH_IMPL : fetch;
  const now = Date.now();

  if (!useCustomFetch && !forceRefresh) {
    const cached = jwksCache.get(teamDomain);
    if (cached && now - cached.fetchedAt < JWKS_TTL_MS) {
      return cached.keys;
    }
  }

  const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`, {
    cf: { cacheTtl: 900, cacheEverything: true },
  });
  if (!res.ok) {
    throw new Error(`获取 Access 公钥失败（${res.status}）`);
  }
  const data = await res.json();
  const keys = new Map();
  for (const jwk of data.keys || []) {
    if (jwk.kty === 'RSA' && jwk.kid) {
      const cryptoKey = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      keys.set(jwk.kid, cryptoKey);
    }
  }

  if (!useCustomFetch) {
    jwksCache.set(teamDomain, { keys, fetchedAt: now });
  }
  return keys;
}

export function accessLogoutUrl() {
  return ACCESS_LOGOUT_PATH;
}

export async function authenticateRequest(request, env) {
  if (isDevBypassEnabled(request, env)) {
    const allowed = parseAllowedEmails(env?.OWNER_EMAIL);
    return {
      ok: true,
      email: allowed[0] || 'local@dev',
      sub: 'local-dev',
      source: 'dev-bypass',
    };
  }

  const teamDomain = normalizeTeamDomain(env?.ACCESS_TEAM_DOMAIN);
  const expectedAud = String(env?.ACCESS_AUD ?? '').trim();
  if (!teamDomain || !expectedAud) {
    return { ok: false, status: 500, error: '服务未配置 Cloudflare Access 环境变量' };
  }

  const token = extractAccessJwt(request);
  if (!token) {
    return { ok: false, status: 401, error: '需要通过 Cloudflare Access 登录后访问' };
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    return { ok: false, status: 401, error: 'Access 凭据格式无效' };
  }

  let header;
  let payload;
  try {
    header = decodeJwtPart(segments[0]);
    payload = decodeJwtPart(segments[1]);
  } catch {
    return { ok: false, status: 401, error: 'Access 凭据解析失败' };
  }

  if (header.alg !== 'RS256' || !header.kid) {
    return { ok: false, status: 401, error: '不支持的 Access 签名算法' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < nowSec - 30) {
    return { ok: false, status: 401, error: '登录会话已过期，请刷新页面重新验证' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) {
    return { ok: false, status: 401, error: 'Access 凭据尚未生效' };
  }

  const expectedIss = `https://${teamDomain}`;
  if (payload.iss !== expectedIss) {
    return { ok: false, status: 403, error: 'Access 签发域不匹配' };
  }

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(expectedAud)) {
    return { ok: false, status: 403, error: 'Access 应用受众不匹配' };
  }

  try {
    let keys = await fetchJwks(teamDomain, env, false);
    let key = keys.get(header.kid);
    if (!key) {
      keys = await fetchJwks(teamDomain, env, true);
      key = keys.get(header.kid);
    }
    if (!key) {
      return { ok: false, status: 401, error: '未找到对应的 Access 验签公钥' };
    }

    const signedData = new TextEncoder().encode(`${segments[0]}.${segments[1]}`);
    const signature = b64urlDecode(segments[2]);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signedData);
    if (!valid) {
      return { ok: false, status: 401, error: 'Access 凭据签名验证失败' };
    }
  } catch (err) {
    return { ok: false, status: 503, error: `Access 验签服务暂不可用：${err.message}` };
  }

  const email = String(payload.email || request.headers.get('cf-access-authenticated-user-email') || '')
    .toLowerCase()
    .trim();

  const allowedEmails = parseAllowedEmails(env?.OWNER_EMAIL);
  if (allowedEmails.length > 0 && (!email || !allowedEmails.includes(email))) {
    return { ok: false, status: 403, error: '当前账号无权访问此台账' };
  }

  return {
    ok: true,
    email: email || String(payload.sub || 'owner'),
    sub: payload.sub || null,
    source: 'cloudflare-access',
  };
}
