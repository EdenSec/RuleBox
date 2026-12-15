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

/** 划选摘录笔记：选中文本 + 对应的原文（划译文时补上原句）+ 出处与阅读页深链 */
export function buildSelectionNote({ docTitle, page, selected = '', source = '', readerLink = '' }) {
  const title = truncate(`${docTitle || 'PDF 文档'} · 第 ${page} 页 · 摘录`, MAX_TITLE);
  const picked = String(selected || '').trim();
  const from = String(source || '').trim();
  const parts = [`<h3>${escapeHtml(title)}</h3>`];
  if (from && from !== picked) parts.push(`<blockquote>${multiline(from)}</blockquote>`);
  parts.push(`<p>${multiline(picked || from)}</p>`);
  const link = noteLinkHtml(readerLink, `回到 PDF 阅读页第 ${page} 页`);
  if (link) parts.push(link);
  return { title, html: parts.join('') };
}

/** 图片笔记：原页、框选区域或插图直接保存为笔记，正文只放图片与出处 */
export function buildImageNote({ docTitle, page, imageSrc = '', caption = '', readerLink = '' }) {
  const title = truncate(`${docTitle || 'PDF 文档'} · 第 ${page} 页${caption ? ` · ${caption}` : ''}`, MAX_TITLE);
  const src = String(imageSrc || '').trim();
  const safeSrc = /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src) ? src : '';
  const parts = [`<h3>${escapeHtml(title)}</h3>`];
  if (safeSrc) parts.push(`<p><img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(caption || 'PDF 页面图片')}"></p>`);
  if (caption) parts.push(`<p>${escapeHtml(caption)}</p>`);
  const link = noteLinkHtml(readerLink, `回到 PDF 阅读页第 ${page} 页`);
  if (link) parts.push(link);
  return { title, html: parts.join('') };
}

/** 划词问 AI 的提问文本：带上文档、页码与所在段落，解释才不会脱离上下文 */
export function buildAskAiQuestion({ docTitle, page, selected = '', source = '', translation = '' }) {
  const picked = truncate(selected, 1200);
  const original = truncate(source, 1200);
  const target = truncate(translation, 1200);
  const lines = [`文档：《${truncate(docTitle || 'PDF 文档', 120)}》第 ${Number(page) || 1} 页`, ''];
  lines.push('【选中的内容】', picked || '（空）');
  if (original) lines.push('', '【所在段落原文】', original);
  if (target && target !== original) lines.push('', '【所在段落译文】', target);
  lines.push(
    '',
    '请结合上下文解释上面选中的内容：先说明它在本文里的含义；如果是专业术语或缩写，给出中文译名、英文原词与简要背景；必要时举一个直观例子。',
    '如果原文对应位置确实没有相关信息，直接说明，不要编造。用中文回答。'
  );
  return lines.join('\n');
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

/** 按逗号类标点切分分句，保留标点，用于句子内部的更细对齐 */
function splitClauses(text) {
  const value = String(text ?? '');
  const out = [];
  if (!value) return out;
  const pattern = /[^,，、]*[,，、]+/g;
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
 * 对齐两组按序切好的片段，允许 1 对多 / 多对 1（模型合并或拆分了句子、分句）。
 * 以字符长度比例作为期望值做动态规划，返回每个译方片段对应的原文片段区间。
 */
function alignSegmentRanges(srcSegs, dstSegs, srcText, dstText) {
  const n = srcSegs.length;
  const m = dstSegs.length;
  if (!n || !m) return null;
  const source = String(srcText ?? '');
  const translated = String(dstText ?? '');
  const ratio = Math.max(0.05, source.length / Math.max(1, translated.length));
  const srcLens = srcSegs.map((seg) => Math.max(1, seg.end - seg.start));
  const dstLens = dstSegs.map((seg) => Math.max(1, seg.end - seg.start));
  const inf = Number.POSITIVE_INFINITY;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(inf));
  const back = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(null));
  dp[0][0] = 0;
  const steps = [[1, 1], [2, 1], [3, 1], [1, 2], [1, 3]];

  for (let i = 0; i <= n; i += 1) {
    for (let j = 0; j <= m; j += 1) {
      const base = dp[i][j];
      if (base === inf) continue;
      for (const [si, dj] of steps) {
        const ni = i + si;
        const nj = j + dj;
        if (ni > n || nj > m) continue;
        let srcLen = 0;
        for (let k = i; k < ni; k += 1) srcLen += srcLens[k];
        let dstLen = 0;
        for (let k = j; k < nj; k += 1) dstLen += dstLens[k];
        const expected = dstLen * ratio;
        const mismatch = Math.abs(srcLen - expected) / Math.max(1, srcLen + expected);
        // 合并 / 拆分只在句数不等或长度明显异常时才划算：
        // 惩罚太低会让「一句原文对一句译文」的均匀文本被错配成跨句合并
        const penalty = (si + dj - 2) * 0.9;
        const cost = base + mismatch + penalty;
        if (cost < dp[ni][nj]) {
          dp[ni][nj] = cost;
          back[ni][nj] = { si, dj };
        }
      }
    }
  }
  if (dp[n][m] === inf) return null;

  const groups = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const step = back[i][j];
    if (!step) return null;
    groups.push({ si: step.si, dj: step.dj, srcI: i - step.si, srcJ: i, dstI: j - step.dj, dstJ: j });
    i -= step.si;
    j -= step.dj;
  }
  const mapped = new Array(m).fill(null);
  for (const group of groups) {
    const srcStart = srcSegs[group.srcI].start;
    const srcEnd = srcSegs[group.srcJ - 1].end;
    for (let d = group.dstI; d < group.dstJ; d += 1) {
      mapped[d] = { start: srcStart, end: srcEnd };
    }
  }
  return mapped;
}

/** 抽出译文与原文都原样保留的编号、英文词、大写符号与希腊字母，作为句内对齐锚点 */
function collectAnchors(sourceText, srcStart, srcEnd, transText, transStart, transEnd) {
  const pattern = /[A-Za-z][A-Za-z0-9]{1,}|[A-Z]|[0-9]+(?:\.[0-9]+)?|[\u0370-\u03ff]+/g;
  const tokensOf = (slice, base) => {
    const list = [];
    let match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(slice)) !== null) {
      const value = match[0];
      if (value.length === 1 && !/[A-Z\u0370-\u03ff0-9]/.test(value)) continue;
      list.push({ key: value.toLowerCase(), start: base + match.index, end: base + match.index + value.length });
    }
    return list;
  };
  const srcTokens = tokensOf(sourceText.slice(srcStart, srcEnd), srcStart);
  const dstTokens = tokensOf(transText.slice(transStart, transEnd), transStart);
  const anchors = [];
  let cursor = 0;
  for (const dst of dstTokens) {
    for (let k = cursor; k < srcTokens.length; k += 1) {
      if (srcTokens[k].key === dst.key) {
        anchors.push({ tStart: dst.start, tEnd: dst.end, sStart: srcTokens[k].start, sEnd: srcTokens[k].end, key: dst.key });
        cursor = k + 1;
        break;
      }
    }
  }
  return anchors;
}

/** 在原文句子上按字符比例定位 */
function proportionalOffset(srcStart, srcEnd, transStart, transEnd, offset) {
  const span = Math.max(0, transEnd - transStart);
  if (!span) return srcStart;
  const ratio = (srcEnd - srcStart) / span;
  return Math.max(srcStart, Math.min(srcEnd, Math.round(srcStart + (offset - transStart) * ratio)));
}

/** 用原文与译文共有的编号 / 英文词作锚点，把译文偏移压到相邻两个锚点之间 */
function mapByAnchors(anchors, srcStart, srcEnd, transStart, transEnd, offset) {
  if (!anchors.length) return null;
  for (const anchor of anchors) {
    if (offset > anchor.tStart && offset < anchor.tEnd) {
      const ratio = (anchor.sEnd - anchor.sStart) / Math.max(1, anchor.tEnd - anchor.tStart);
      return Math.max(anchor.sStart, Math.min(anchor.sEnd, Math.round(anchor.sStart + (offset - anchor.tStart) * ratio)));
    }
  }
  let prev = null;
  let next = null;
  for (const anchor of anchors) {
    if (anchor.tEnd <= offset) prev = anchor;
    if (anchor.tStart >= offset && !next) next = anchor;
  }
  const leftT = prev ? prev.tEnd : transStart;
  const leftS = prev ? prev.sEnd : srcStart;
  const rightT = next ? next.tStart : transEnd;
  const rightS = next ? next.sStart : srcEnd;
  if (rightT <= leftT) return leftS;
  const ratio = (rightS - leftS) / (rightT - leftT);
  return Math.max(srcStart, Math.min(srcEnd, Math.round(leftS + (offset - leftT) * ratio)));
}

/**
 * 基准映射：在一个已对齐的句对里按分句对齐、再按字符比例换算。
 * 不依赖任何跨语言猜测，结果长度与选区长度成正比，不会一下覆盖整段。
 */
function baseOffsetInSentence({ source, translated, srcStart, srcEnd, transStart, transEnd, offset }) {
  const srcText = source.slice(srcStart, srcEnd);
  const transText = translated.slice(transStart, transEnd);
  const local = Math.max(0, Math.min(transEnd - transStart, offset - transStart));
  const srcClauses = splitClauses(srcText);
  const transClauses = splitClauses(transText);
  if (srcClauses.length > 1 && transClauses.length > 1) {
    const clauseMap = alignSegmentRanges(srcClauses, transClauses, srcText, transText);
    if (clauseMap) {
      let clauseIndex = transClauses.length - 1;
      for (let i = 0; i < transClauses.length; i += 1) {
        if (local < transClauses[i].end || i === transClauses.length - 1) {
          clauseIndex = i;
          break;
        }
      }
      const mapped = clauseMap[clauseIndex];
      if (mapped) {
        const clause = transClauses[clauseIndex];
        return proportionalOffset(
          srcStart + mapped.start,
          srcStart + mapped.end,
          transStart + clause.start,
          transStart + clause.end,
          offset
        );
      }
    }
  }
  return proportionalOffset(srcStart, srcEnd, transStart, transEnd, offset);
}

/** 只保留相对位置与按比例预期一致的锚点：贪心配对错位的编号、符号会在这里被丢掉 */
function keepConsistentAnchors(anchors, srcStart, srcEnd, transStart, transEnd) {
  const srcLen = Math.max(0, srcEnd - srcStart);
  const transLen = Math.max(0, transEnd - transStart);
  if (!srcLen || !transLen || anchors.length < 2) return [];
  const ratio = srcLen / transLen;
  const tolerance = Math.max(20, srcLen * 0.22);
  return anchors.filter((anchor) => {
    const tMid = (anchor.tStart + anchor.tEnd) / 2;
    const sMid = (anchor.sStart + anchor.sEnd) / 2;
    const expected = srcStart + (tMid - transStart) * ratio;
    return Math.abs(sMid - expected) <= tolerance;
  });
}

/** 译文里原样保留了英文术语、编号或公式片段时，判断选区是否属于这类拉丁字符片段 */
function isLatinOnlySelection(text) {
  const picked = String(text || '').trim();
  if (!picked || picked.length > 40) return false;
  if (/[\u3000-\u9fff]/.test(picked)) return false;
  if (!/^[\x20-\x7e\u0370-\u03ff]+$/.test(picked)) return false;
  return /[A-Za-z0-9\u0370-\u03ff]/.test(picked);
}

/** 在原文里按字符位置取中心点最近的同形片段，重复词按选区在句中的相对位置挑最可能的一处 */
function closestTokenMatch(haystack, needle, slice, base, rel, srcLen) {
  const matches = [];
  let cursor = 0;
  while (cursor <= haystack.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index < 0) break;
    matches.push({ start: base + index, end: base + index + needle.length });
    cursor = index + Math.max(1, needle.length);
  }
  if (!matches.length) return null;
  matches.sort((a, b) => Math.abs(((a.start + a.end) / 2 - base) / srcLen - rel)
    - Math.abs(((b.start + b.end) / 2 - base) / srcLen - rel));
  return matches[0];
}

/**
 * 译文把英文术语翻成“连写/变体”形式时（例如原文 n never begun 被写成 nnever started），
 * 同形检索会落空。这里用选区里的长英文词做模糊锚点：忽略空格后在原文查同形片段，
 * 再按锚点长度比例向两侧外推，得到接近原词长度的源文区间，而不是整句按中英比例放大。
 */
function findFuzzyTokenRange(selectedText, source, srcStart, srcEnd, transStart, transEnd, from, to) {
  const raw = String(selectedText || '');
  const picked = raw.trim();
  if (!isLatinOnlySelection(picked)) return null;
  const lead = raw.length - raw.trimStart().length;
  const pickFrom = from + lead;
  const pickTo = pickFrom + picked.length;
  const slice = source.slice(srcStart, srcEnd);
  const compact = [];
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i].toLowerCase();
    if (/[a-z0-9\u0370-\u03ff]/.test(ch)) compact.push({ ch, index: i });
  }
  if (!compact.length) return null;
  const compactText = compact.map((item) => item.ch).join('');
  const tokenPattern = /[a-z0-9\u0370-\u03ff]{3,}/g;
  const transLen = Math.max(1, transEnd - transStart);
  const srcLen = Math.max(1, srcEnd - srcStart);
  const anchors = [];
  let match;
  while ((match = tokenPattern.exec(picked.toLowerCase())) !== null) {
    const token = match[0];
    const tokenFrom = pickFrom + match.index;
    const tokenTo = tokenFrom + token.length;
    const rel = ((tokenFrom + tokenTo) / 2 - transStart) / transLen;
    const median = srcStart + rel * srcLen;
    const occurrences = [];
    let pos = 0;
    while (pos <= compactText.length) {
      const index = compactText.indexOf(token, pos);
      if (index < 0) break;
      const sStart = srcStart + compact[index].index;
      const sEnd = srcStart + compact[index + token.length - 1].index + 1;
      occurrences.push({ sStart, sEnd, distance: Math.abs((sStart + sEnd) / 2 - median) });
      pos = index + 1;
    }
    if (!occurrences.length) continue;
    occurrences.sort((a, b) => a.distance - b.distance);
    const best = occurrences[0];
    if (anchors.some((anchor) => anchor.tStart < tokenTo && anchor.tEnd > tokenFrom)) continue;
    const matchedWords = source.slice(best.sStart, best.sEnd).match(/[A-Za-z0-9\u0370-\u03ff]+/g) || [];
    anchors.push({
      tStart: tokenFrom,
      tEnd: tokenTo,
      sStart: best.sStart,
      sEnd: best.sEnd,
      // 选区里的一个连写词可能对应原文多个词（如 nnever ↔ n never），记下多出来的词数
      extraWords: Math.max(0, matchedWords.length - 1),
      scale: Math.max(0.5, Math.min(2, (best.sEnd - best.sStart) / Math.max(1, tokenTo - tokenFrom)))
    });
  }
  if (!anchors.length) return null;
  anchors.sort((a, b) => a.tStart - b.tStart);
  const ordered = [];
  for (const anchor of anchors) {
    const last = ordered[ordered.length - 1];
    if (last && (anchor.sStart < last.sEnd || anchor.tStart < last.tEnd)) continue;
    ordered.push(anchor);
  }
  if (!ordered.length) return null;
  const mapOffset = (offset) => {
    for (const anchor of ordered) {
      if (offset >= anchor.tStart && offset <= anchor.tEnd) {
        return anchor.sStart + (offset - anchor.tStart) * anchor.scale;
      }
    }
    const first = ordered[0];
    if (offset < first.tStart) return first.sStart - (first.tStart - offset) * first.scale;
    const last = ordered[ordered.length - 1];
    if (offset > last.tEnd) return last.sEnd + (offset - last.tEnd) * last.scale;
    let prev = first;
    let next = last;
    for (let i = 0; i < ordered.length - 1; i += 1) {
      if (offset > ordered[i].tEnd && offset < ordered[i + 1].tStart) {
        prev = ordered[i];
        next = ordered[i + 1];
        break;
      }
    }
    const gapT = next.tStart - prev.tEnd;
    const gapS = next.sStart - prev.sEnd;
    const ratio = gapT > 0 ? gapS / gapT : (prev.scale + next.scale) / 2;
    return prev.sEnd + (offset - prev.tEnd) * ratio;
  };
  let start = Math.round(mapOffset(pickFrom));
  let end = Math.round(mapOffset(pickTo));
  start = Math.max(srcStart, Math.min(srcEnd, start));
  end = Math.max(start, Math.min(srcEnd, end));
  if (end === start) end = Math.min(srcEnd, start + 1);
  // 锚点外推时尾部容易被拉到相邻词上（例如 nnever started 把后面的 assumes 蹭进来），
  // 这里按“选区词数 + 锚点合并多出的词数”收紧到完整单词，避免高亮范围越界
  const selectedWordCount = (picked.match(/[A-Za-z0-9\u0370-\u03ff]+/g) || []).length || 1;
  const extraWords = ordered.reduce((sum, anchor) => sum + anchor.extraWords, 0);
  return trimToWordBudget(source, start, end, selectedWordCount + extraWords);
}

/** 把模糊映射得到的字符区间收紧到至多 maxWords 个完整单词，优先保留与区间重叠过半的词 */
function trimToWordBudget(source, start, end, maxWords) {
  const words = [];
  const pattern = /[A-Za-z0-9\u0370-\u03ff]+/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    words.push({ start: match.index, end: match.index + match[0].length });
  }
  if (!words.length) return snapToWordBounds(source, start, end);
  const from = Math.max(0, Math.min(source.length, start));
  const to = Math.max(from, Math.min(source.length, end));
  const overlapping = words.filter((word) => word.end > from && word.start < to);
  const strong = overlapping.filter((word) => {
    const overlap = Math.min(to, word.end) - Math.max(from, word.start);
    return overlap / Math.max(1, word.end - word.start) >= 0.5;
  });
  const picked = (strong.length ? strong : overlapping).slice(0, Math.max(1, maxWords));
  if (!picked.length) {
    const center = (from + to) / 2;
    let nearest = words[0];
    for (const word of words) {
      if (Math.abs((word.start + word.end) / 2 - center) < Math.abs((nearest.start + nearest.end) / 2 - center)) {
        nearest = word;
      }
    }
    return { start: nearest.start, end: nearest.end };
  }
  return { start: picked[0].start, end: picked[picked.length - 1].end };
}

/** 选中的内容如果本身就是原样保留的编号、英文词或公式片段，优先在原句里找同形片段 */
function findExactTokenRange(selectedText, source, srcStart, srcEnd, transStart, transEnd, from, to) {
  const raw = String(selectedText || '');
  const picked = raw.trim();
  if (!picked || picked.length > 40) return null;
  // 只处理英文、数字与希腊字母组成的片段；中文选区走基准映射
  if (/[\u3000-\u9fff]/.test(picked)) return null;
  if (!/^[\x20-\x7e\u0370-\u03ff]+$/.test(picked)) return null;
  if (!/[A-Za-z0-9\u0370-\u03ff]/.test(picked)) return null;
  const slice = source.slice(srcStart, srcEnd);
  const haystack = slice.toLowerCase();
  const needle = picked.toLowerCase();
  const transLen = Math.max(1, transEnd - transStart);
  const rel = ((from + to) / 2 - transStart) / transLen;
  const srcLen = Math.max(1, srcEnd - srcStart);
  const exact = closestTokenMatch(haystack, needle, slice, srcStart, rel, srcLen);
  if (exact) return exact;
  return findFuzzyTokenRange(selectedText, source, srcStart, srcEnd, transStart, transEnd, from, to);
}

/** 把源文区间两端吸附到完整单词边界，避免只框住半个词 */
function snapToWordBounds(source, start, end) {
  const isWordChar = (ch) => /[A-Za-z0-9\u0370-\u03ff]/.test(ch || '');
  let from = Math.max(0, Math.min(source.length, start));
  let to = Math.max(from, Math.min(source.length, end));
  let guard = 0;
  while (from > 0 && guard < 40 && isWordChar(source[from - 1]) && isWordChar(source[from])) {
    from -= 1;
    guard += 1;
  }
  guard = 0;
  while (to < source.length && guard < 40 && isWordChar(source[to]) && isWordChar(source[to - 1])) {
    to += 1;
    guard += 1;
  }
  if (to <= from) to = Math.min(source.length, from + 1);
  return { start: from, end: to };
}

/**
 * 把译文里的划选区间映射回原文区间。
 * 先做句子级的动态规划对齐（允许模型合并或拆分句子），
 * 句内以「分句对齐 + 字符比例」作为基准；编号、英文术语等锚点只用于微调，
 * 且要求偏移与基准一致、结果长度与选区匹配，避免个别错配锚点把高亮拉成整段。
 */
export function mapSelectionToSource(sourceText, translatedText, selStart, selEnd) {
  const source = String(sourceText ?? '');
  const translated = String(translatedText ?? '');
  if (!source || !translated) return null;
  const from = Math.max(0, Math.min(Number(selStart) || 0, translated.length));
  const to = Math.max(from, Math.min(Number(selEnd) || 0, translated.length));

  const sourceSentences = splitSentences(source);
  const translatedSentences = splitSentences(translated);
  const sentenceMap = alignSegmentRanges(sourceSentences, translatedSentences, source, translated);

  const locate = (offset, preferNext) => {
    let index = translatedSentences.length - 1;
    for (let i = 0; i < translatedSentences.length; i += 1) {
      const seg = translatedSentences[i];
      const atEnd = offset === seg.end;
      if (offset < seg.end || (atEnd && !preferNext) || i === translatedSentences.length - 1) {
        index = i;
        break;
      }
    }
    return index;
  };

  let startSentence = locate(from, true);
  let endSentence = locate(to, false);
  if (sentenceMap) {
    if (!sentenceMap[startSentence]) startSentence = sentenceMap.findIndex(Boolean) >= 0 ? sentenceMap.findIndex(Boolean) : 0;
    if (!sentenceMap[endSentence]) {
      let found = 0;
      for (let i = endSentence; i >= 0; i -= 1) {
        if (sentenceMap[i]) {
          found = i;
          break;
        }
      }
      endSentence = found;
    }
  }
  const sentenceSpan = (idx) => {
    const dstSeg = translatedSentences[idx];
    const mapped = sentenceMap ? sentenceMap[idx] : {
      start: sourceSentences[idx]?.start ?? 0,
      end: sourceSentences[idx]?.end ?? source.length
    };
    return {
      srcStart: mapped.start,
      srcEnd: mapped.end,
      transStart: dstSeg.start,
      transEnd: dstSeg.end
    };
  };
  const baseAt = (idx, offset) => baseOffsetInSentence({
    source,
    translated,
    ...sentenceSpan(idx),
    offset
  });

  const baseStart = baseAt(startSentence, from);
  const baseEnd = Math.max(baseStart, baseAt(endSentence, to));

  // 选区落在同一句里时，再用同形编号/术语与锚点做细化
  if (startSentence === endSentence) {
    const span = sentenceSpan(startSentence);
    const exact = findExactTokenRange(
      translated.slice(from, to), source, span.srcStart, span.srcEnd,
      span.transStart, span.transEnd, from, to
    );
    if (exact) return { start: exact.start, end: exact.end };

    // 纯英文选区找不到任何同形锚点时，按选区长度在基准中心附近截取，
    // 而不是沿用中英字符比例换算出的长区间（中文更紧凑，比例会把英文选区放大好几倍）
    const picked = translated.slice(from, to);
    if (isLatinOnlySelection(picked)) {
      const trimmed = picked.trim();
      const estimate = Math.max(1, Math.round(trimmed.length * 1.15));
      const baseSpan = Math.max(1, baseEnd - baseStart);
      if (baseSpan > estimate + 4) {
        const center = (baseStart + baseEnd) / 2;
        return snapToWordBounds(
          source,
          Math.round(center - estimate / 2),
          Math.round(center + estimate / 2)
        );
      }
      return snapToWordBounds(source, baseStart, baseEnd);
    }

    const anchors = keepConsistentAnchors(
      collectAnchors(source, span.srcStart, span.srcEnd, translated, span.transStart, span.transEnd),
      span.srcStart, span.srcEnd, span.transStart, span.transEnd
    );
    if (anchors.length >= 2) {
      const baseSpan = Math.max(1, baseEnd - baseStart);
      const limit = Math.max(16, Math.min(80, baseSpan * 0.75 + 8));
      const refine = (base, offset) => {
        const mapped = mapByAnchors(anchors, span.srcStart, span.srcEnd, span.transStart, span.transEnd, offset);
        if (!Number.isFinite(mapped)) return base;
        return Math.abs(mapped - base) <= limit ? mapped : base;
      };
      let start = refine(baseStart, from);
      let end = Math.max(start, refine(baseEnd, to));
      // 锚点修正不能把结果拉长到远离选区本身应有的长度
      const maxSpan = Math.max(18, baseSpan * 2 + 12);
      if (end - start > maxSpan) {
        start = baseStart;
        end = baseEnd;
      }
      start = Math.max(0, Math.min(source.length, start));
      end = Math.max(start, Math.min(source.length, end));
      if (end === start) end = Math.min(source.length, start + 1);
      return { start, end };
    }
  }

  // 选区落在同一字上时也至少给出一个字符范围，保证能吸附到单词框
  let start = Math.max(0, Math.min(source.length, baseStart));
  let end = Math.max(start, Math.min(source.length, baseEnd));
  if (end === start) end = Math.min(source.length, start + 1);
  return { start, end };
}

/** 取出与字符区间重叠的单词，用于在原页上框出具体位置 */
export function wordsInRange(words, start, end) {
  const list = Array.isArray(words) ? words : [];
  const from = Number(start) || 0;
  const to = Math.max(from, Number(end) || 0);
  return list.filter((word) => word && word.end > from && word.start < to);
}

/**
 * 划词高亮实际使用的取词：
 * 区间落在词间空格或标点上时，吸附到离区间中心最近的一个词，
 * 避免没有命中词框后又退回到整段高亮。
 */
export function pickWordsForRange(words, start, end) {
  const list = Array.isArray(words) ? words.filter(Boolean) : [];
  const matched = wordsInRange(list, start, end);
  if (!list.length) return matched;
  const from = Number(start) || 0;
  const to = Math.max(from, Number(end) || 0);
  if (matched.length) {
    // 译文按比例映射回原文时，区间边缘常会擦到相邻词；
    // 只保留重叠过半的词，避免把旁边只蹭到一点的词也框出来。
    const strong = matched.filter((word) => {
      const overlap = Math.min(to, word.end) - Math.max(from, word.start);
      const length = Math.max(1, word.end - word.start);
      return overlap / length >= 0.5;
    });
    if (strong.length) return strong;
    let best = matched[0];
    let bestOverlap = -1;
    for (const word of matched) {
      const overlap = Math.min(to, word.end) - Math.max(from, word.start);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = word;
      }
    }
    return [best];
  }
  const center = (from + to) / 2;
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const word of list) {
    const distance = center < word.start
      ? word.start - center
      : (center > word.end ? center - word.end : 0);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = word;
    }
  }
  return best ? [best] : [];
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

/**
 * 原页覆盖模式：按文本框实际尺寸估算一个不溢出的初始字号。
 * 中文按全角 1、西文按约 0.55 个全角宽计，再用行高反推能放下的最大字号；
 * 真实渲染后阅读页还会按滚动尺寸做一次精确收缩，这里只需要一个接近的起点。
 */
export function estimateOverlayFontSize(text, width, height, { min = 5, max = 18, lineHeight = 1.25, padding = 4 } = {}) {
  const usableW = Math.max(0, Number(width) - padding * 2);
  const usableH = Math.max(0, Number(height) - padding * 2);
  const raw = String(text || '');
  if (!usableW || !usableH || !raw.trim()) return min;
  let units = 0;
  for (const ch of raw) {
    if (ch === ' ' || ch === '\t') units += 0.3;
    else if (ch === '\n') units += 0;
    else if ((ch.codePointAt(0) || 0) > 0x2e80) units += 1;
    else units += 0.55;
  }
  if (units <= 0) return min;
  const fit = Math.sqrt((usableW * usableH) / (units * lineHeight));
  if (!Number.isFinite(fit) || fit <= 0) return min;
  const clamped = Math.max(min, Math.min(max, fit));
  return Math.round(clamped * 10) / 10;
}

/** 覆盖模式排版约束：最小可读字号与分档行高，先压行高再缩字号 */
export const OVERLAY_MIN_READABLE_FONT = 7;
export const OVERLAY_MAX_FONT = 18;
export const OVERLAY_LINE_HEIGHTS = [1.25, 1.15, 1.05];

/**
 * 计算同一页覆盖框共用的基准字号：取各框估算字号的中位数，避免个别长段落把整页字号拉得很小。
 * 没有可用条目时返回 fallback，调用方仍会按单框估算再做上限裁剪。
 */
export function resolveOverlayBaseFont(entries, { min = OVERLAY_MIN_READABLE_FONT, max = OVERLAY_MAX_FONT, fallback = 10 } = {}) {
  const sizes = (Array.isArray(entries) ? entries : [])
    .map((entry) => estimateOverlayFontSize(entry?.text, entry?.width, entry?.height, { min, max }))
    .filter((size) => Number.isFinite(size) && size > 0)
    .sort((a, b) => a - b);
  if (!sizes.length) return Math.min(max, Math.max(min, fallback));
  const median = sizes[Math.floor(sizes.length / 2)];
  return Math.round(Math.min(max, Math.max(fallback, median)) * 10) / 10;
}

const NBSP = '\u00A0';
const OVERLAY_UNITS = [
  'Gbps', 'Mbps', 'kbps', 'mmol', 'kPa', 'MPa', 'GPa', 'kHz', 'MHz', 'GHz', 'rpm', 'bit', 'byte',
  'min', 'mol', 'μm', 'μs', 'μL', 'mL', 'mg', 'kg', 'μg', 'ug', 'mm', 'cm', 'km', 'nm', 'um', 'ul',
  'ml', 'ms', 'us', 'dB', 'GB', 'MB', 'KB', 'TB', 'kW', 'MW', 'mV', 'mA', 'kN', 'Hz', 'Pa', '°C', '°F',
  '℃', '℉', 'm', 'g', 's', 'h', 'K', 'V', 'A', 'W', 'J', 'N', 'L', 'M', '%'
];
const OVERLAY_UNIT_PATTERN = OVERLAY_UNITS
  .slice()
  .sort((a, b) => b.length - a.length)
  .map((unit) => unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');
const OVERLAY_REF_WORDS = '(?:图|表|式|公式|方程|节|章|页|附录|定理|引理|定义|步骤|案例|实验|卷|期|篇|项|条|(?<![A-Za-z])(?:Fig\\.?|Figure|Table|Tab\\.?|Eq\\.?|Equation|Section|Sec\\.?|Chapter|Ch\\.?|Appendix|Ref\\.?|Reference))';

/**
 * 覆盖模式防断行：通过不换行空格把“图 2.7”“300 K”“第 3 章”“Fig. 2.7”这类内容粘在一起。
 * 只影响覆盖层显示文本，导出、复制仍使用原文，不改变数据。
 */
export function protectOverlayLineBreaks(text) {
  let value = String(text || '');
  if (!value) return value;
  const refNumber = new RegExp(`(${OVERLAY_REF_WORDS})[ \\t]+(\\(\\d+(?:[.\\-–—]\\d+)*\\)|\\d+(?:[.\\-–—]\\d+)*)`, 'gi');
  value = value.replace(refNumber, (match) => match.replace(/[ \t]+/g, NBSP));
  value = value.replace(/第[ \t]*(\d+)[ \t]*([章节条款篇项页卷期])/g, (match) => match.replace(/[ \t]+/g, NBSP));
  const numberUnit = new RegExp(`(\\d(?:[.,]\\d+)?)[ \\t]+(${OVERLAY_UNIT_PATTERN})(?![A-Za-z])`, 'g');
  value = value.replace(numberUnit, `$1${NBSP}$2`);
  value = value.replace(/(\d(?:[.,]\d+)?)[ \t]*([–—~-])[ \t]*(\d(?:[.,]\d+)?)/g, `$1${NBSP}$2${NBSP}$3`);
  value = value.replace(/([A-Z][a-z]?)[ \t]*([-–=])[ \t]*([A-Z][a-z]?)(?![a-z])/g, `$1${NBSP}$2${NBSP}$3`);
  return value;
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
