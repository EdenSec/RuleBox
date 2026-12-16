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

/** 只有未指定有效页码时才续读，显式指定第一页同样有效。 */
export function resolveInitialPage(requested, saved, total) {
  const page = Number(requested);
  return clampPage(Number.isFinite(page) && page >= 1 ? page : saved, total);
}

export function truncate(value, max = MAX_TITLE) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** 阅读页深链路径（不带扩展 origin），未指定页码时才省略 page 参数 */
export function buildReaderPath({ src = '', title = '', page = 0 } = {}) {
  const params = new URLSearchParams();
  if (src) params.set('src', src);
  if (title) params.set('title', truncate(title, 200));
  const target = Math.floor(Number(page));
  if (Number.isFinite(target) && target >= 1) params.set('page', String(target));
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

/** 学术文本里常见的缩写：点号出现在这些词后面时不是句子结束 */
const ABBREVIATIONS = new Set([
  'fig', 'figs', 'eq', 'eqs', 'sec', 'secs', 'ch', 'chap', 'no', 'nos', 'vol', 'vols',
  'pp', 'p', 'ref', 'refs', 'tab', 'tabs', 'al', 'etc', 'vs', 'cf', 'approx', 'resp',
  'dr', 'mr', 'mrs', 'ms', 'prof', 'inc', 'ltd', 'co', 'ed', 'eds', 'trans', 'repr',
  'dept', 'univ', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept',
  'oct', 'nov', 'dec', 'st', 'mt', 'jr', 'sr'
]);

/** 取点号前一个词（允许中间带点，用来识别 e.g. / U.S. 这类缩写） */
function wordBeforeDot(value, dotIndex) {
  let start = dotIndex - 1;
  while (start >= 0 && /[A-Za-z.]/.test(value[start])) start -= 1;
  return value.slice(start + 1, dotIndex);
}

/**
 * 按句子边界切分文本，返回每句的起止偏移。
 * 译文与原文的句子顺序基本一致，句子级别的对齐比整段按比例缩放准得多。
 * 扫描式处理：小数、编号、学术缩写、首字母缩写与省略号都不算句末，
 * 否则 “Fig. 3”“et al.”“1.25” 会把一句话切碎，整句对齐随之错位。
 */
export function splitSentences(text) {
  const value = String(text ?? '');
  const out = [];
  if (!value) return out;
  let segStart = 0;
  const flush = (end) => {
    if (end > segStart) out.push({ start: segStart, end });
    segStart = end;
  };
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === '\n') {
      flush(i + 1);
      i += 1;
      continue;
    }
    if (ch === '。' || ch === '！' || ch === '？') {
      let j = i + 1;
      while (j < value.length && /[。！？!?.”"’）)\]】》]/.test(value[j])) j += 1;
      flush(j);
      i = j;
      continue;
    }
    if (ch === '；' || ch === ';') {
      flush(i + 1);
      i += 1;
      continue;
    }
    if (ch === '!' || ch === '?' || ch === '.') {
      const prev = value[i - 1];
      const next = value[i + 1];
      if (ch === '.' && /\d/.test(prev || '') && /\d/.test(next || '')) {
        i += 1;
        continue;
      }
      if (ch === '.') {
        if (next === '.' || prev === '.') {
          while (i < value.length && value[i] === '.') i += 1;
          continue;
        }
      }
      let j = i + 1;
      while (j < value.length && /[.!?。！？“”"'’）)\]】》]/.test(value[j])) j += 1;
      if (ch === '.') {
        const word = wordBeforeDot(value, i);
        const lower = word.toLowerCase();
        let skip = ABBREVIATIONS.has(lower) || /^[a-z](\.[a-z])+$/i.test(word);
        if (!skip && /^[A-Z]$/.test(word)) {
          // 人名首字母缩写：A. Smith / J. K. Rowling
          if (/^[A-Z]/.test(value.slice(j).replace(/^[ \t]+/, ''))) skip = true;
        }
        if (!skip) {
          const rest = value.slice(j).replace(/^[ \t]+/, '');
          // 句点后面紧跟小写字母，通常是句中缩写而非句末
          if (/^[a-z]/.test(rest)) skip = true;
        }
        if (skip) {
          i = j;
          continue;
        }
      }
      flush(j);
      i = j;
      continue;
    }
    i += 1;
  }
  if (segStart < value.length) out.push({ start: segStart, end: value.length });
  return out.length ? out : [{ start: 0, end: value.length }];
}

/** 按逗号、分号类标点切分分句，保留标点，用于句子内部的更细对齐 */
function splitClauses(text) {
  const value = String(text ?? '');
  const out = [];
  if (!value) return out;
  const pattern = /[^,，、:：]*[,，、:：]+/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    out.push({ start: last, end: match.index + match[0].length });
    last = match.index + match[0].length;
  }
  if (last < value.length) out.push({ start: last, end: value.length });
  return out.length ? out : [{ start: 0, end: value.length }];
}

/** 两段文本共有多少个编号/英文词锚点，用于片段对齐时给正确配对加分 */
function sharedAnchorCount(srcSlice, dstSlice) {
  const tokensOf = (text) => new Set(
    (String(text).match(/[A-Za-z][A-Za-z0-9]+|[0-9]+(?:\.[0-9]+)?|[\u0370-\u03ff]+/g) || [])
      .map((token) => token.toLowerCase())
  );
  const src = tokensOf(srcSlice);
  const dst = tokensOf(dstSlice);
  if (!src.size || !dst.size) return 0;
  let count = 0;
  for (const token of src) {
    if (dst.has(token)) count += 1;
  }
  return Math.min(count, 4);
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
        // 共享编号 / 英文术语的片段更可能是同一对，给长度打分补一个亲和度加成
        const shared = sharedAnchorCount(
          source.slice(srcSegs[i].start, srcSegs[ni - 1].end),
          translated.slice(dstSegs[j].start, dstSegs[nj - 1].end)
        );
        const cost = base + mismatch + penalty - shared * 0.18;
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

/**
 * NFKC 归一同时保留「归一后字符 → 原文字符下标」的映射。
 * 数学斜体字母（𝑛、𝑏）、上下标（₁、²）与全角字符会被归一成普通字符，
 * 否则译文里的公式变量与原文永远对不上，句内锚点全部失效。
 */
function normalizeWithOffsets(text) {
  const value = String(text ?? '');
  let out = '';
  const map = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    const normalized = typeof ch.normalize === 'function' ? ch.normalize('NFKC') : ch;
    if (!normalized) continue;
    for (const part of normalized) {
      out += part;
      map.push(i);
    }
  }
  return { text: out, map };
}

const ANCHOR_TOKEN_PATTERN = /[A-Za-z][A-Za-z0-9]*|[0-9]+(?:\.[0-9]+)?|[\u0370-\u03ff]+/g;

function collectAnchorTokens(text, start, end) {
  const slice = text.slice(start, end);
  const normalized = normalizeWithOffsets(slice);
  const list = [];
  const pattern = new RegExp(ANCHOR_TOKEN_PATTERN.source, 'g');
  let match;
  while ((match = pattern.exec(normalized.text)) !== null) {
    const value = match[0];
    const firstRaw = normalized.map[match.index];
    const lastRaw = normalized.map[match.index + value.length - 1];
    if (firstRaw === undefined || lastRaw === undefined) continue;
    list.push({
      key: value.toLowerCase(),
      start: start + firstRaw,
      end: start + lastRaw + 1
    });
  }
  return list;
}

/**
 * 单调动态规划配对锚点：既要求数量多，又尽量让配对位置与两边相对位置一致。
 * 贪心配对在重复编号 / 单字母变量多的时候会一路错位，DP 会宁可跳过局部也不整体漂移。
 */
function alignAnchorTokens(srcTokens, dstTokens, srcStart, srcEnd, transStart, transEnd) {
  const n = srcTokens.length;
  const m = dstTokens.length;
  if (!n || !m) return [];
  const srcSpan = Math.max(1, srcEnd - srcStart);
  const transSpan = Math.max(1, transEnd - transStart);
  const scoreOf = (src, dst) => {
    if (src.key !== dst.key) return null;
    const strong = src.key.length >= 2 || /[0-9\u0370-\u03ff]/.test(src.key);
    const srcPos = ((src.start + src.end) / 2 - srcStart) / srcSpan;
    const dstPos = ((dst.start + dst.end) / 2 - transStart) / transSpan;
    return (strong ? 1.35 : 0.85) - Math.abs(srcPos - dstPos) * 0.5;
  };
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      let best = Math.max(dp[i - 1][j], dp[i][j - 1]);
      const pairScore = scoreOf(srcTokens[i - 1], dstTokens[j - 1]);
      if (pairScore !== null && pairScore > 0) {
        const candidate = dp[i - 1][j - 1] + pairScore;
        if (candidate > best) best = candidate;
      }
      dp[i][j] = best;
    }
  }
  const matched = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const pairScore = scoreOf(srcTokens[i - 1], dstTokens[j - 1]);
    if (pairScore !== null && pairScore > 0
      && Math.abs(dp[i][j] - (dp[i - 1][j - 1] + pairScore)) < 1e-9) {
      matched.push({ src: srcTokens[i - 1], dst: dstTokens[j - 1] });
      i -= 1;
      j -= 1;
      continue;
    }
    if (dp[i - 1][j] >= dp[i][j - 1]) i -= 1;
    else j -= 1;
  }
  matched.reverse();
  return matched.map(({ src, dst }) => ({
    tStart: dst.start,
    tEnd: dst.end,
    sStart: src.start,
    sEnd: src.end,
    key: dst.key
  }));
}

/** 抽出译文与原文都原样保留的编号、英文词、公式变量与希腊字母，作为句内对齐锚点 */
function collectAnchors(sourceText, srcStart, srcEnd, transText, transStart, transEnd) {
  const srcTokens = collectAnchorTokens(sourceText, srcStart, srcEnd);
  const dstTokens = collectAnchorTokens(transText, transStart, transEnd);
  return alignAnchorTokens(srcTokens, dstTokens, srcStart, srcEnd, transStart, transEnd);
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

/**
 * 锚点已经过单调 DP 配对，这里只做最后的顺序与重叠清理。
 * 不再用整句长度比例做严格过滤：译文语序调整（如“A 的 B”对应 “B of A”）
 * 本来就会让正确的锚点偏离按比例算出的位置，旧过滤会把它们全部丢掉。
 */
function keepConsistentAnchors(anchors) {
  if (!Array.isArray(anchors) || !anchors.length) return [];
  const out = [];
  for (const anchor of anchors) {
    const last = out[out.length - 1];
    if (last && (anchor.sStart < last.sEnd || anchor.tStart < last.tEnd)) continue;
    out.push(anchor);
  }
  return out;
}

/** 单个字符的相对排版宽度：块内定位比按字符数均分更接近真实字形宽度 */
export function charWidth(ch) {
  const value = String(ch ?? '');
  if (!value) return 0;
  if (/\s/.test(value)) return 0.32;
  if (/[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/.test(value)) return 1;
  if (/[iljI.,;:'!|]/.test(value)) return 0.3;
  if (/[ftr()\[\]\-]/.test(value)) return 0.38;
  if (/[mwMW]/.test(value)) return 0.86;
  if (/[A-Z]/.test(value)) return 0.68;
  if (/[0-9]/.test(value)) return 0.56;
  return 0.5;
}

function cumulativeWidths(text) {
  const prefix = [0];
  for (let i = 0; i < text.length; i += 1) {
    prefix.push(prefix[prefix.length - 1] + Math.max(0.05, charWidth(text[i])));
  }
  return prefix;
}

/**
 * 构造「字符下标 → 横向坐标」查询函数。
 * 优先使用 PDF.js 原始文字块的真实 x 区间（line.spans），在块内按字符宽度插值；
 * 没有 spans 时退回整行宽度按字符宽度加权分配。
 */
function createLineXLookup(text, line) {
  const spans = Array.isArray(line?.spans) ? line.spans : null;
  const prepared = [];
  if (spans) {
    for (const span of spans) {
      if (!span || !Number.isFinite(Number(span.x0)) || !Number.isFinite(Number(span.x1))) continue;
      const start = Math.max(0, Math.min(text.length, Number(span.start)));
      const end = Math.max(start, Math.min(text.length, Number(span.end)));
      if (end <= start) continue;
      const x0 = Number(span.x0);
      const x1 = Number(span.x1) < x0 ? x0 : Number(span.x1);
      const widths = cumulativeWidths(text.slice(start, end));
      prepared.push({ start, end, x0, x1, widths });
    }
    prepared.sort((a, b) => a.start - b.start);
  }
  if (prepared.length) {
    const lookup = (index) => {
      const clamped = Math.max(0, Math.min(text.length, index));
      let chosen = null;
      for (const span of prepared) {
        if (clamped >= span.start && clamped <= span.end) {
          chosen = span;
          break;
        }
      }
      if (!chosen) {
        let nearest = prepared[0];
        let bestDistance = Infinity;
        for (const span of prepared) {
          const distance = clamped < span.start ? span.start - clamped : (clamped > span.end ? clamped - span.end : 0);
          if (distance < bestDistance) {
            bestDistance = distance;
            nearest = span;
          }
        }
        const total = nearest.widths[nearest.widths.length - 1] || 1;
        const unit = (nearest.x1 - nearest.x0) / total;
        return clamped < nearest.start
          ? nearest.x0 - (nearest.start - clamped) * unit
          : nearest.x1 + (clamped - nearest.end) * unit;
      }
      const total = chosen.widths[chosen.widths.length - 1] || 0;
      if (!(total > 0)) return chosen.x0;
      const offset = clamped - chosen.start;
      return chosen.x0 + (chosen.x1 - chosen.x0) * (chosen.widths[offset] / total);
    };
    return lookup;
  }
  const x0 = Number(line?.x0);
  const x1 = Number(line?.x1);
  const width = x1 - x0;
  if (!Number.isFinite(width) || width <= 0) return null;
  const prefix = cumulativeWidths(text);
  const total = prefix[prefix.length - 1] || 1;
  return (index) => {
    const clamped = Math.max(0, Math.min(text.length, index));
    return x0 + width * (prefix[clamped] / total);
  };
}

/**
 * 按行（或单元格）生成单词框。
 * line.spans 来自 PDF 文字层重建，记录了每个原始文字块的真实横向区间，
 * 单词先按块定位、块内再按字符宽度插值；没有原始块时退回整行加权分配。
 */
export function buildWordsForLine(line, textOffset = 0) {
  const words = [];
  const text = String(line?.text ?? '');
  if (!text) return words;
  const size = Number(line?.size) || 10;
  const explicitTop = Number(line?.top);
  const explicitBottom = Number(line?.bottom);
  const top = Number.isFinite(explicitTop) ? explicitTop : Number(line.y) + size * 0.82;
  const bottom = Number.isFinite(explicitBottom) ? explicitBottom : Number(line.y) - size * 0.24;
  const xLookup = createLineXLookup(text, line);
  if (!xLookup) return words;
  const pattern = /\S+/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const rawStart = xLookup(match.index);
    const rawEnd = xLookup(match.index + match[0].length);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const x0 = Math.min(rawStart, rawEnd);
    const x1 = Math.max(rawStart, rawEnd);
    if (x1 - x0 <= 0) continue;
    words.push({
      start: textOffset + match.index,
      end: textOffset + match.index + match[0].length,
      rect: { x0, x1, top, bottom }
    });
  }
  return words;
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
  const rawFrom = Math.max(0, Math.min(Number(selStart) || 0, translated.length));
  const rawTo = Math.max(rawFrom, Math.min(Number(selEnd) || 0, translated.length));

  // 去掉选区首尾空白：划选时很容易带上换行或空格，按原长度映射会把范围撑大
  const rawPicked = translated.slice(rawFrom, rawTo);
  let from = rawFrom;
  let to = rawTo;
  if (rawPicked.trim()) {
    const lead = rawPicked.length - rawPicked.trimStart().length;
    const trail = rawPicked.length - rawPicked.trimEnd().length;
    from = Math.min(rawTo, rawFrom + lead);
    to = Math.max(from, rawTo - trail);
  }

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

  const anchorCache = new Map();
  const anchorsFor = (idx) => {
    if (anchorCache.has(idx)) return anchorCache.get(idx);
    const span = sentenceSpan(idx);
    const anchors = keepConsistentAnchors(
      collectAnchors(source, span.srcStart, span.srcEnd, translated, span.transStart, span.transEnd)
    );
    anchorCache.set(idx, anchors);
    return anchors;
  };
  const refineAt = (idx, offset) => {
    const base = baseAt(idx, offset);
    const anchors = anchorsFor(idx);
    if (!anchors.length) return base;
    const span = sentenceSpan(idx);
    const mapped = mapByAnchors(anchors, span.srcStart, span.srcEnd, span.transStart, span.transEnd, offset);
    return Number.isFinite(mapped) ? mapped : base;
  };

  const baseStart = baseAt(startSentence, from);
  const baseEnd = Math.max(baseStart, baseAt(endSentence, to));

  // 选区落在同一句里时，再用同形编号/术语与锚点做细化
  if (startSentence === endSentence) {
    const span = sentenceSpan(startSentence);
    const picked = translated.slice(from, to);
    const exact = findExactTokenRange(
      picked, source, span.srcStart, span.srcEnd,
      span.transStart, span.transEnd, from, to
    );
    if (exact) return { start: exact.start, end: exact.end };

    // 纯英文选区找不到任何同形锚点时，按选区长度在基准中心附近截取，
    // 而不是沿用中英字符比例换算出的长区间（中文更紧凑，比例会把英文选区放大好几倍）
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

    const anchors = anchorsFor(startSentence);
    if (anchors.length) {
      let start = refineAt(startSentence, from);
      let end = Math.max(start, refineAt(startSentence, to));
      const baseSpan = Math.max(1, baseEnd - baseStart);
      // 锚点修正不能把结果拉长到远离选区本身应有的长度
      const maxSpan = Math.max(24, baseSpan * 2.5 + 16);
      if (end - start > maxSpan) {
        start = baseStart;
        end = baseEnd;
      }
      start = Math.max(0, Math.min(source.length, start));
      end = Math.max(start, Math.min(source.length, end));
      if (end === start) end = Math.min(source.length, start + 1);
      return { start, end };
    }
  } else {
    // 跨句选区：首尾分别用各自句子的锚点定位，中间自然覆盖到整段
    const anchorsStart = anchorsFor(startSentence);
    const anchorsEnd = anchorsFor(endSentence);
    if (anchorsStart.length || anchorsEnd.length) {
      let start = refineAt(startSentence, from);
      let end = Math.max(start, refineAt(endSentence, to));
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

/* ---------------- 回译校正：用短片段回译后的英文反查原词 ---------------- */

/** 回译结果里的功能词不携带内容，匹配原文时直接忽略，避免把匹配拉偏 */
const BACK_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'and', 'or',
  'but', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'that', 'this', 'these', 'those',
  'it', 'its', 'as', 'into', 'than', 'then', 'so', 'such', 'which', 'who', 'whom', 'whose',
  'where', 'when', 'while', 'not', 'no', 'can', 'could', 'may', 'might', 'must', 'shall',
  'should', 'will', 'would', 'do', 'does', 'did', 'have', 'has', 'had', 'there', 'their',
  'they', 'we', 'our', 'you', 'your', 'he', 'she', 'his', 'her', 'i', 'me', 'my', 'use',
  'used', 'using', 'also', 'more', 'most', 'very', 'some', 'any', 'all', 'each', 'other'
]);

/** 英文/数字词（含小数）；标点与中文不参与词对齐 */
function tokenizeLatinWords(text) {
  const out = [];
  const pattern = /[A-Za-z][A-Za-z0-9]*(?:['’][A-Za-z]+)*|[0-9]+(?:\.[0-9]+)?/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    out.push({ word: match[0].toLowerCase().replace(/['’]s$/, ''), start: match.index, end: match.index + match[0].length });
  }
  return out;
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * 轻量词干归一：只处理回译里最常见的屈折与英美拼写差异
 * （models / model、parallelized / parallelization、fibres / fibre / fiber）。
 * 目标不是完整词形还原，而是让同源词在匹配阶段不因后缀不同而失配。
 */
function stemWord(word) {
  let value = String(word || '');
  if (value.length > 4 && value.endsWith('ies')) value = `${value.slice(0, -3)}y`;
  else if (value.length > 4 && /(?:s|x|z|ch|sh)es$/.test(value)) value = value.slice(0, -2);
  else if (value.length > 3 && value.endsWith('s') && !value.endsWith('ss')) value = value.slice(0, -1);
  if (value.length > 5 && value.endsWith('ing')) value = value.slice(0, -3);
  else if (value.length > 4 && value.endsWith('ed')) value = value.slice(0, -2);
  else if (value.length > 5 && value.endsWith('ation')) value = value.slice(0, -5);
  else if (value.length > 5 && value.endsWith('ize')) value = value.slice(0, -3);
  if (value.length > 3 && value.endsWith('re')) value = `${value.slice(0, -2)}er`;
  if (value.length > 4 && value.endsWith('er')) value = value.slice(0, -2);
  return value;
}

/**
 * 两个英文词的相似度：精确命中 1；词干一致（屈折/英美拼写变化）给高分；
 * 长短词共享长前缀给次高分；其余按编辑距离做容错。单字母变量、两位以内缩写只认精确匹配。
 */
function tokenSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3) return 0;
  const stemA = stemWord(a);
  const stemB = stemWord(b);
  if (stemA.length >= 3 && stemA === stemB) return 0.92;
  const maxLen = Math.max(a.length, b.length);
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) common += 1;
  if (common >= 4 && common / maxLen >= 0.5) return 0.8 + 0.15 * (common / maxLen);
  if (Math.abs(a.length - b.length) > 4) return 0;
  const sim = 1 - editDistance(a, b) / maxLen;
  return sim >= 0.74 ? sim * 0.9 : 0;
}

/**
 * 把回译得到的英文短语对齐回原句。
 * 借鉴 SimAlign 的单调约束与位置失真先验（distortion prior）：
 * 每个回译内容词按「相似度 × 位置先验」与原文词打分，再走单调 DP 选出整体最优的连续词区间，
 * 重复词（如 model、fiber）靠位置先验消歧；没有任何可信匹配就返回 null 由调用方保留基准高亮。
 */
export function matchBackTranslation(sentence, backText, { priorStart = 0, priorEnd = 1 } = {}) {
  const source = String(sentence ?? '');
  const srcTokens = tokenizeLatinWords(source);
  const backTokens = tokenizeLatinWords(String(backText ?? '')).filter((token) => !BACK_STOPWORDS.has(token.word));
  if (!srcTokens.length || !backTokens.length) return null;
  const n = backTokens.length;
  const m = srcTokens.length;
  const p0 = Math.max(0, Math.min(1, Math.min(priorStart, priorEnd)));
  const p1 = Math.max(0, Math.min(1, Math.max(priorStart, priorEnd)));
  const width = Math.max(0.04, p1 - p0);
  const srcLen = Math.max(1, source.length);
  const expected = backTokens.map((_, i) => p0 + ((i + 0.5) / n) * width);
  const actual = srcTokens.map((token) => (token.start + token.end) / 2 / srcLen);

  const weights = [];
  for (let i = 0; i < n; i += 1) {
    const row = new Array(m).fill(0);
    for (let j = 0; j < m; j += 1) {
      const sim = tokenSimilarity(backTokens[i].word, srcTokens[j].word);
      if (sim < 0.7) continue;
      const diff = expected[i] - actual[j];
      row[j] = sim * Math.max(0.4, 1 - 0.5 * diff * diff);
    }
    weights.push(row);
  }

  const SKIP = 0.3;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(-Infinity));
  const pick = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(''));
  for (let j = 0; j <= m; j += 1) dp[0][j] = 0;
  for (let i = 1; i <= n; i += 1) dp[i][0] = dp[i - 1][0] - SKIP;
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      let best = dp[i][j - 1];
      let action = 'skip-src';
      if (dp[i - 1][j] - SKIP > best) {
        best = dp[i - 1][j] - SKIP;
        action = 'skip-back';
      }
      const w = weights[i - 1][j - 1];
      if (w > 0 && dp[i - 1][j - 1] + w > best) {
        best = dp[i - 1][j - 1] + w;
        action = 'match';
      }
      dp[i][j] = best;
      pick[i][j] = action;
    }
  }

  const matches = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const action = pick[i][j];
    if (action === 'match') {
      matches.push([i - 1, j - 1, weights[i - 1][j - 1]]);
      i -= 1;
      j -= 1;
    } else if (action === 'skip-src') {
      j -= 1;
    } else {
      i -= 1;
    }
  }
  matches.reverse();
  if (!matches.length) return null;
  const required = Math.max(1, Math.ceil(n * 0.6));
  if (matches.length < required) return null;
  const total = matches.reduce((sum, item) => sum + item[2], 0);
  const score = total / n;
  if (score < 0.6) return null;
  const first = srcTokens[matches[0][1]];
  const last = srcTokens[matches[matches.length - 1][1]];
  return { start: first.start, end: last.end, score };
}

/**
 * 回译校正入口：按基准区间定位原句，再用回译文本在原句内对齐出更精确的词区间。
 * 返回的 start / end 是相对整段原文的字符偏移；匹配不可信时返回 null。
 */
export function refineSelectionByBackTranslation(sourceText, backText, hintStart = 0, hintEnd = 0) {
  const source = String(sourceText ?? '');
  if (!source || !backText) return null;
  const sentences = splitSentences(source);
  if (!sentences.length) return null;
  const from = Math.max(0, Math.min(source.length, Number(hintStart) || 0));
  const to = Math.max(from, Math.min(source.length, Number(hintEnd) || from));
  const center = (from + to) / 2;
  let segment = sentences[sentences.length - 1];
  for (const candidate of sentences) {
    if (center >= candidate.start && center <= candidate.end) {
      segment = candidate;
      break;
    }
    if (center < candidate.start) {
      segment = candidate;
      break;
    }
  }
  const sentence = source.slice(segment.start, segment.end);
  const length = Math.max(1, segment.end - segment.start);
  const matched = matchBackTranslation(sentence, backText, {
    priorStart: (from - segment.start) / length,
    priorEnd: (to - segment.start) / length
  });
  if (!matched) return null;
  return { start: segment.start + matched.start, end: segment.start + matched.end, score: matched.score };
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
