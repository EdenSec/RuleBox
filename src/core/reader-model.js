/**
 * PDF 对照阅读的纯函数工具：文档指纹、译文缓存校验、笔记 HTML、搜索命中、术语表解析。
 * 不依赖浏览器与 PDF.js，便于单元测试；DOM 与网络逻辑留在 reader.js。
 */

const MAX_TITLE = 80;
const MAX_TERM = 60;

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

/** FNV-1a：把文档标识压成短字符串，用作缓存与偏好设置的键 */
export function hashText(value) {
  const input = String(value ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 文档指纹：同一个地址内容更新、或本地文件替换后指纹会变化，旧译文不会被错误复用。
 * sample 取第一页前若干字符，足以区分同一地址下重新生成的不同版本 PDF。
 */
export function documentFingerprint({ src = '', name = '', bytes = 0, numPages = 0, sample = '' } = {}) {
  return hashText([src, name, bytes, numPages, String(sample || '').slice(0, 4000)].join('|'));
}

export function cacheKey(fingerprint, pageNo, engine, direction) {
  const from = direction?.source || 'en';
  const to = direction?.target || 'zh';
  return `${fingerprint}:${pageNo}:${engine}:${from}>${to}`;
}

/** 一页的缓存载荷：原文文本用于校验版面是否变化，译文数组与单元下标一一对应 */
export function buildCachePayload(units, translations) {
  const list = units || [];
  return {
    texts: list.map((unit) => String(unit.text ?? '')),
    translations: list.map((_, index) => {
      const value = translations?.[index];
      return typeof value === 'string' && value ? value : null;
    })
  };
}

/**
 * 校验并还原缓存译文。只要有一个单元原文对不上就整体放弃，
 * 避免版面变化后把上一段译文贴到别的段落上。
 */
export function matchCachedTranslations(units, payload) {
  const list = units || [];
  if (!payload || !Array.isArray(payload.texts) || !Array.isArray(payload.translations)) return null;
  if (payload.texts.length !== list.length || payload.translations.length !== list.length) return null;
  const out = new Array(list.length);
  let usable = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (String(list[i].text ?? '') !== String(payload.texts[i] ?? '')) return null;
    const value = payload.translations[i];
    if (typeof value === 'string' && value) {
      out[i] = value;
      usable += 1;
    }
  }
  return usable ? out : null;
}

export function clampPage(value, total = 1) {
  const max = Math.max(1, Math.floor(Number(total) || 1));
  const page = Math.floor(Number(value));
  if (!Number.isFinite(page)) return 1;
  return Math.min(max, Math.max(1, page));
}

export function truncate(value, max = MAX_TITLE) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** 阅读页深链路径（不带扩展 origin），page=1 时省略页码保持地址干净 */
export function buildReaderPath({ src = '', title = '', page = 0 } = {}) {
  const params = new URLSearchParams();
  if (src) params.set('src', src);
  if (title) params.set('title', truncate(title, 200));
  if (Number(page) > 1) params.set('page', String(Math.floor(Number(page))));
  const query = params.toString();
  return `src/reader/reader.html${query ? `?${query}` : ''}`;
}

export function buildReaderLink(origin, info) {
  if (!info?.src) return '';
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) return '';
  return `${base}/${buildReaderPath(info)}`;
}

export function buildCitation(docTitle, page) {
  const title = String(docTitle || '').trim();
  const pageLabel = page ? `第 ${page} 页` : '';
  if (title && pageLabel) return `（来源：${title} ${pageLabel}）`;
  if (pageLabel) return `（${pageLabel}）`;
  if (title) return `（来源：${title}）`;
  return '';
}

function noteLinkHtml(readerLink, label) {
  if (!readerLink) return '';
  return `<p><a href="${escapeHtml(readerLink)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a></p>`;
}

function multiline(value) {
  return escapeHtml(String(value ?? '').trim()).replace(/\n/g, '<br>');
}

/** 单段笔记：原文 + 译文 + 页码出处 + 回到阅读页的深链 */
export function buildParagraphNote({ docTitle, page, original = '', translation = '', readerLink = '' }) {
  const title = truncate(`${docTitle || 'PDF 文档'} · 第 ${page} 页`, MAX_TITLE);
  const parts = [`<h3>${escapeHtml(title)}</h3>`];
  const source = String(original || '').trim();
  const target = String(translation || '').trim();
  if (source && source !== target) parts.push(`<blockquote>${multiline(source)}</blockquote>`);
  parts.push(`<p>${multiline(target || source)}</p>`);
  const link = noteLinkHtml(readerLink, `回到 PDF 阅读页第 ${page} 页`);
  if (link) parts.push(link);
  return { title, html: parts.join('') };
}

function renderNoteItems(items, includeOriginal) {
  const parts = [];
  for (const item of items || []) {
    const text = String(item?.text ?? '').trim();
    if (!text) continue;
    if (item.kind === 'formula') {
      parts.push(`<pre>${escapeHtml(text)}</pre>`);
      continue;
    }
    const translation = String(item?.translation ?? '').trim();
    if (includeOriginal && translation && translation !== text) {
      parts.push(`<blockquote>${multiline(text)}</blockquote>`);
    }
    parts.push(`<p>${multiline(translation || text)}</p>`);
  }
  return parts;
}

/** 整页笔记：表格单元格按原顺序输出为段落，公式保留等宽块 */
export function buildPageNote({ docTitle, page, items = [], readerLink = '', includeOriginal = false }) {
  const title = truncate(`${docTitle || 'PDF 文档'} · 第 ${page} 页`, MAX_TITLE);
  const parts = [`<h3>${escapeHtml(title)}</h3>`, ...renderNoteItems(items, includeOriginal)];
  const link = noteLinkHtml(readerLink, `回到 PDF 阅读页第 ${page} 页`);
  if (link) parts.push(link);
  return { title, html: parts.join('') };
}

/** 整篇笔记：pages 为 [{ page, items }]，按页码顺序输出并给每页附深链 */
export function buildDocumentNote({
  docTitle,
  pages = [],
  linkForPage = () => '',
  includeOriginal = false
}) {
  const baseTitle = truncate(docTitle || 'PDF 文档', 64);
  const title = truncate(`${baseTitle} · 译文`, MAX_TITLE);
  const parts = [`<h2>${escapeHtml(baseTitle)}</h2>`];
  for (const page of pages || []) {
    const itemsHtml = renderNoteItems(page?.items, includeOriginal);
    if (!itemsHtml.length) continue;
    parts.push(`<h3>第 ${page.page} 页</h3>`, ...itemsHtml);
    const link = noteLinkHtml(linkForPage(page.page), `打开 PDF 阅读页第 ${page.page} 页`);
    if (link) parts.push(link);
  }
  return { title, html: parts.join('') };
}

/** 搜索高亮：返回所有匹配区间，大小写不敏感，最多保留 300 处避免长文卡顿 */
export function findMatchRanges(text, query, { caseSensitive = false, limit = 300 } = {}) {
  const haystack = String(text ?? '');
  const needle = String(query ?? '');
  if (!needle) return [];
  const source = caseSensitive ? haystack : haystack.toLowerCase();
  const target = caseSensitive ? needle : needle.toLowerCase();
  if (!target) return [];
  const ranges = [];
  let from = 0;
  while (ranges.length < limit) {
    const index = source.indexOf(target, from);
    if (index < 0) break;
    ranges.push({ start: index, end: index + needle.length });
    from = index + Math.max(1, needle.length);
  }
  return ranges;
}

/** 术语表文本解析：每行 `term = 译名`、`term -> 译名` 或 `term: 译名`，# 开头为注释 */
export function parseGlossary(text, limit = 60) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(.+?)\s*(?:=>|->|=|：|:)\s*(.+)$/);
    if (!match) continue;
    const term = match[1].replace(/\s+/g, ' ').trim().slice(0, MAX_TERM);
    const target = match[2].replace(/\s+/g, ' ').trim().slice(0, MAX_TERM);
    if (!term || !target) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ term, target });
    if (out.length >= limit) break;
  }
  return out;
}

export function formatGlossaryText(list) {
  return (list || []).map((item) => `${item.term} = ${item.target}`).join('\n');
}

/** 把译文单元转成笔记/导出用的条目列表 */
export function unitsToNoteItems(units, translations) {
  return (units || []).map((unit, index) => ({
    kind: unit.kind,
    text: unit.text,
    translation: translations?.[index] ?? '',
    translatable: Boolean(unit.translatable)
  }));
}
