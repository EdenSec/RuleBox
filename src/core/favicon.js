/**
 * 站点图标候选解析与图片内容识别。
 *
 * 低权限测绘账号拿不到平台返回的图标摘要，需要由扩展读取结果页面的
 * <link rel="icon"> 再下载图标本地计算指纹。这里只做纯字符串与字节判断，
 * 不依赖 DOM / chrome，便于 Service Worker 与测试直接复用。
 */

import { htmlEntityDecode } from './codec.js';
import { isPrivateUrl } from './net-guard.js';

const MAX_HTML_CHARS = 256 * 1024;
const MAX_CANDIDATES = 6;

/** 解析单个标签的属性；同名属性只取第一次出现的值 */
function parseAttributes(tag) {
  const attrs = {};
  const body = String(tag || '')
    .replace(/^<[a-z][a-z0-9-]*/i, '')
    .replace(/\/?>$/, '');
  const attrRe = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRe.exec(body))) {
    const name = match[1].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(attrs, name)) continue;
    attrs[name] = htmlEntityDecode(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function resolveHttpUrl(href, baseUrl) {
  const raw = String(href || '').trim();
  if (!raw) return '';
  // data: 内联图标没有稳定文件指纹，直接跳过
  if (/^(?:data|javascript|blob|about|chrome|file):/i.test(raw)) return '';
  try {
    const parsed = new URL(raw, baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (isPrivateUrl(parsed.href)) return '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return '';
  }
}

function iconPriority(relTokens) {
  if (relTokens.includes('icon') && relTokens.includes('shortcut')) return 0;
  if (relTokens.includes('icon')) return 1;
  if (relTokens.includes('apple-touch-icon') || relTokens.includes('apple-touch-icon-precomposed')) return 2;
  if (relTokens.includes('mask-icon')) return 3;
  return -1;
}

/**
 * 从页面 HTML 中提取图标候选地址，按常见优先级排序并附带 /favicon.ico 兜底。
 * @param {string} html 页面 HTML 文本
 * @param {string} pageUrl 页面最终地址（用于解析相对路径）
 * @returns {string[]} 去重后的 http(s) 图标地址
 */
export function extractHtmlIconUrls(html, pageUrl) {
  const text = typeof html === 'string' ? html.slice(0, MAX_HTML_CHARS) : '';
  let base = '';
  let pageOrigin = '';
  try {
    const parsed = new URL(String(pageUrl || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];
    base = parsed.href;
    pageOrigin = parsed.origin;
  } catch {
    return [];
  }

  const baseTag = /<base\b[^>]*>/i.exec(text);
  if (baseTag) {
    const href = parseAttributes(baseTag[0]).href;
    const resolved = resolveHttpUrl(href, base);
    if (resolved) base = resolved;
  }

  const found = [];
  const linkRe = /<link\b[^>]*>/gi;
  let match;
  while ((match = linkRe.exec(text))) {
    const attrs = parseAttributes(match[0]);
    const rel = String(attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    const priority = iconPriority(rel);
    if (priority < 0) continue;
    const url = resolveHttpUrl(attrs.href, base);
    if (url) found.push({ url, priority });
  }

  found.sort((a, b) => a.priority - b.priority);
  const urls = [];
  for (const item of found) {
    if (!urls.includes(item.url)) urls.push(item.url);
    if (urls.length >= MAX_CANDIDATES) break;
  }

  const fallback = resolveHttpUrl('/favicon.ico', `${pageOrigin}/`);
  if (fallback && !urls.includes(fallback) && urls.length < MAX_CANDIDATES) urls.push(fallback);
  return urls;
}

/** 按文件头判断是否为可计算指纹的位图（ICO / PNG / JPEG / GIF / WebP） */
export function looksLikeImageBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  const starts = (...prefix) => prefix.every((value, index) => bytes[index] === value);
  if (bytes.length >= 6 && starts(0, 0, 1, 0)) return true;
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return true;
  if (starts(255, 216, 255)) return true;
  if (starts(71, 73, 70, 56, 55, 97) || starts(71, 73, 70, 56, 57, 97)) return true;
  if (bytes.length >= 12 && starts(82, 73, 70, 70) && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') {
    return true;
  }
  return false;
}
