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

/**
 * 按句子边界切分文本，返回每句的起止偏移。
 * 译文与原文的句子顺序基本一致，句子级别的对齐比整段按比例缩放准得多。
 */
export function splitSentences(text) {
  const value = String(text ?? '');
  const out = [];
  if (!value) return out;
  const pattern = /[^.!?。！？；;\n]*[.!?。！？；;\n]+/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    out.push({ start: last, end: match.index + match[0].length });
    last = match.index + match[0].length;
  }
  if (last < value.length) out.push({ start: last, end: value.length });
  return out.length ? out : [{ start: 0, end: value.length }];
}

/**
 * 把译文里的划选区间映射回原文区间。
 * 先按句子配比找到对应的原文句子，再在句子内部按字符比例换算，
 * 机翻逐句输出时这样定位比整段等比缩放更贴近真实位置。
 */
export function mapSelectionToSource(sourceText, translatedText, selStart, selEnd) {
  const source = String(sourceText ?? '');
  const translated = String(translatedText ?? '');
  if (!source || !translated) return null;
  const from = Math.max(0, Math.min(Number(selStart) || 0, translated.length));
  const to = Math.max(from, Math.min(Number(selEnd) || 0, translated.length));

  const sourceSentences = splitSentences(source);
  const translatedSentences = splitSentences(translated);
  if (sourceSentences.length === 1 && translatedSentences.length === 1) {
    const ratio = source.length / translated.length;
    return {
      start: Math.min(source.length, Math.floor(from * ratio)),
      end: Math.min(source.length, Math.max(Math.floor(from * ratio) + 1, Math.ceil(to * ratio)))
    };
  }

  // 句子数量不等时按句子顺序对齐，句子内部再按字符比例换算
  const locate = (offset) => {
    let index = 0;
    for (let i = 0; i < translatedSentences.length; i += 1) {
      if (offset <= translatedSentences[i].end) {
        index = i;
        break;
      }
      index = i;
    }
    const sentence = translatedSentences[index];
    const ratioInSentence = sentence.end > sentence.start
      ? (offset - sentence.start) / (sentence.end - sentence.start)
      : 0;
    const sourceIndex = Math.min(sourceSentences.length - 1, index);
    const sourceSentence = sourceSentences[sourceIndex];
    const target = sourceSentence.start +
      Math.round(ratioInSentence * (sourceSentence.end - sourceSentence.start));
    return Math.max(0, Math.min(source.length, target));
  };

  const start = locate(from);
  const end = Math.max(start + 1, locate(to));
  return { start, end: Math.min(source.length, end) };
}

/** 取出与字符区间重叠的单词，用于在原页上框出具体位置 */
export function wordsInRange(words, start, end) {
  const list = Array.isArray(words) ? words : [];
  const from = Number(start) || 0;
  const to = Math.max(from, Number(end) || 0);
  return list.filter((word) => word && word.end > from && word.start < to);
}

/**
 * 合并原页上的图表区域：大块图形往往由很多细碎路径组成，
 * 先按面积阈值筛掉线条与底色，再把互相重叠的框并起来，避免同一个图被切成十几块。
 */
export function mergeFigureBoxes(boxes, {
  pageWidth = 1,
  pageHeight = 1,
  minWidthRatio = 0.18,
  minHeightRatio = 0.07,
  minAreaRatio = 0.015,
  maxAreaRatio = 0.6,
  maxFigures = 6
} = {}) {
  const width = Math.max(1, Number(pageWidth) || 1);
  const height = Math.max(1, Number(pageHeight) || 1);
  const pageArea = width * height;
  const candidates = [];
  for (const box of boxes || []) {
    if (!box) continue;
    const x0 = Math.max(0, Number(box.x0));
    const x1 = Math.min(width, Number(box.x1));
    const y0 = Math.max(0, Number(box.y0));
    const y1 = Math.min(height, Number(box.y1));
    if (![x0, x1, y0, y1].every(Number.isFinite)) continue;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < width * minWidthRatio || h < height * minHeightRatio) continue;
    if (w * h < pageArea * minAreaRatio) continue;
    // 铺满整页的底色或版心框不是插图，整页裁出来只会把正文重复一遍
    if (w * h > pageArea * maxAreaRatio) continue;
    candidates.push({ x0, y0, x1, y1 });
  }

  const merged = [];
  for (const box of candidates.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0))) {
    const hit = merged.find((item) => {
      const overlapW = Math.min(item.x1, box.x1) - Math.max(item.x0, box.x0);
      const overlapH = Math.min(item.y1, box.y1) - Math.max(item.y0, box.y0);
      if (overlapW <= 0 || overlapH <= 0) return false;
      const overlap = overlapW * overlapH;
      const smaller = Math.min((item.x1 - item.x0) * (item.y1 - item.y0), (box.x1 - box.x0) * (box.y1 - box.y0));
      return smaller > 0 && overlap / smaller > 0.35;
    });
    if (hit) {
      hit.x0 = Math.min(hit.x0, box.x0);
      hit.y0 = Math.min(hit.y0, box.y0);
      hit.x1 = Math.max(hit.x1, box.x1);
      hit.y1 = Math.max(hit.y1, box.y1);
    } else {
      merged.push({ ...box });
    }
  }

  return merged
    .sort((a, b) => (Math.abs(a.y0 - b.y0) <= height * 0.02 ? a.x0 - b.x0 : b.y1 - a.y1))
    .slice(0, maxFigures);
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
