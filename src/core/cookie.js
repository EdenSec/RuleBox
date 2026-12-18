﻿﻿﻿﻿﻿﻿﻿/**
 * Cookie 格式化。
 * 只做纯数据转换，不访问 chrome.cookies，也不写存储。
 */

function hasExpiration(cookie) {
  return Number.isFinite(cookie.expirationDate);
}

/** 按域名、路径、名称排序，保证同一站点多次读取顺序稳定 */
export function sortCookies(cookies) {
  return [...cookies].sort((a, b) => {
    const domain = String(a.domain || '').localeCompare(String(b.domain || ''));
    if (domain !== 0) return domain;
    const path = String(a.path || '').localeCompare(String(b.path || ''));
    if (path !== 0) return path;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

/** 关键字筛选，匹配名称、值、域名、路径 */
export function filterCookies(cookies, keyword) {
  const text = String(keyword ?? '').trim().toLowerCase();
  if (!text) return cookies;
  return cookies.filter((cookie) => [cookie.name, cookie.value, cookie.domain, cookie.path]
    .some((field) => String(field ?? '').toLowerCase().includes(text)));
}

/** 请求头格式：name=value; name2=value2 */
export function formatCookieHeader(cookies) {
  return cookies
    .filter((cookie) => cookie.name)
    .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
    .join('; ');
}

/** 逐行格式：每行一个 name=value */
export function formatCookieLines(cookies) {
  return cookies
    .filter((cookie) => cookie.name)
    .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
    .join('\n');
}

/** JSON 格式，字段与 chrome.cookies.Cookie 对齐 */
export function formatCookieJson(cookies) {
  return JSON.stringify(cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: String(cookie.sameSite || 'unspecified'),
    expirationDate: hasExpiration(cookie) ? cookie.expirationDate : null,
    session: !hasExpiration(cookie)
  })), null, 2);
}

/** 单引号安全转义，避免 curl 命令被 Cookie 值截断 */
export function escapeShellSingleQuote(text) {
  return String(text ?? '').replace(/'/g, `'\\''`);
}

/** curl 命令格式；extraHeaders 为 [{ name, value }]，用于追加 Authorization 等请求头 */
export function formatCookieCurl(cookies, url, extraHeaders = []) {
  const parts = [`curl '${escapeShellSingleQuote(url)}'`];
  const header = formatCookieHeader(cookies);
  if (header) parts.push(`-H 'Cookie: ${escapeShellSingleQuote(header)}'`);
  for (const item of extraHeaders) {
    const name = String(item?.name || '').trim();
    const value = String(item?.value ?? '');
    if (!name || !value) continue;
    parts.push(`-H '${escapeShellSingleQuote(name)}: ${escapeShellSingleQuote(value)}'`);
  }
  return parts.join(' ');
}

/** 展示用标志位 */
export function cookieFlags(cookie) {
  const flags = [];
  if (cookie.secure) flags.push('Secure');
  if (cookie.httpOnly) flags.push('HttpOnly');
  if (cookie.sameSite && cookie.sameSite !== 'unspecified') {
    const label = cookie.sameSite === 'lax'
      ? 'Lax'
      : cookie.sameSite === 'strict'
        ? 'Strict'
        : 'None';
    flags.push(`SameSite=${label}`);
  }
  if (!hasExpiration(cookie)) flags.push('Session');
  return flags;
}

/** 隐藏值时不泄露长度，统一用固定掩码 */
export function maskCookieValue() {
  return '••••••';
}
