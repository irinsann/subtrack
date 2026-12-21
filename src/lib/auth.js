// 鉴权：单用户口令 + 签名 Cookie。
// 不引入数据库会话表，也没有第三方依赖，全部基于 Web Crypto。
//
// 说明：
// - Cookie 内容为 base64url(payload).base64url(HMAC-SHA256(payload))。
// - payload 里带签发时间，超过 TTL 自动失效，前端会跳回登录页。
// - 口令用常量时间比较，避免时序侧信道。

const COOKIE_NAME = 'subtrack_session';
const TTL_SECONDS = 60 * 60 * 24 * 30; // 30 天

function b64urlEncode(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const enc = new TextEncoder();

async function getKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function sign(secret, payloadB64) {
  const key = await getKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
  return b64urlEncode(sig);
}

/** 常量时间字符串比较（长度不同直接返回 false，长度信息本身不敏感） */
export function timingSafeEqual(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export async function createSessionToken(secret, ttlSeconds = TTL_SECONDS) {
  const payload = { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payloadB64 = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await sign(secret, payloadB64);
  return `${payloadB64}.${sig}`;
}

export async function verifySessionToken(secret, token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;
  const expected = await sign(secret, payloadB64);
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(payloadB64)));
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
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

export function sessionCookieHeader(token, { secure = true, maxAge = TTL_SECONDS } = {}) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookieHeader({ secure = true } = {}) {
  return sessionCookieHeader('', { secure, maxAge: 0 });
}

export async function isAuthed(request, env) {
  const secret = env.SESSION_SECRET;
  if (!secret) return false;
  const token = parseCookies(request.headers.get('cookie'))[COOKIE_NAME];
  if (!token) return false;
  return (await verifySessionToken(secret, token)) !== null;
}

export { COOKIE_NAME };
