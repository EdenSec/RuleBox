/**
 * PDF 文字层重建：把 PDF.js 的 textContent 条目还原成可读段落。
 *
 * PDF 里只有「一段段文字 + 坐标」，没有段落概念，直接按顺序拼接会把双栏论文
 * 的左右栏混在一起，也会把公式碎片混进正文。这里用坐标做三件事：
 *   1. 按基线聚成行，行内按 x 拼接并补回空格；
 *   2. 检测双栏版式的中间留白，按「左栏 → 右栏」排序，通栏内容排在最前；
 *   3. 按行距、字号、末行长度判定段落边界，并剔除页码、纯公式行。
 *
 * 纯函数，不依赖浏览器与 PDF.js，便于单元测试。
 */

/** 同一行内允许的基线偏移（相对字号） */
const LINE_TOLERANCE = 0.55;
/** 同一行内两块文字的最大横向间距（相对字号）：超过就当作两块独立内容，双栏版式的栏间留白正是靠它分开 */
const LINE_GAP = 1.3;
/** 同一行内两块文字的最小间距下限（点）：字号很小时也要留出余量 */
const LINE_GAP_MIN = 6;
/** 与正文朝向相差超过这个角度（度）的文字视为印章、竖排图表标签，不参与正文 */
const ROTATION_TOLERANCE = 6;
/** 小于这个字号的文字基本是图注坐标、脚注角标，不参与正文 */
const MIN_FONT_SIZE = 4.5;
/** 行内两块文字之间超过这个比例的字号就补一个空格 */
const WORD_GAP = 0.22;
/** 行距超过字号的这个倍数认为换段 */
const PARAGRAPH_GAP = 1.55;
/** 上一行右端比栏右边界短这么多（按字号计），且行距偏大，认为段落结束 */
const SHORT_LAST_LINE = 2.2;
/** 正文里字母/汉字占比低于这个值，判定为公式、表格碎片或符号 */
const MIN_LETTER_RATIO = 0.55;

const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const LETTER_PATTERN = /[A-Za-z\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;
const NO_SPACE_BEFORE = /^[\s,.;:!?%)\]}\u3001\u3002\uff0c\uff1b\uff1a\uff01\uff1f\uff09]/;
const NO_SPACE_AFTER = /[\s(\[{/\u2014\u2018\u201c]$/;

/** 文字旋转角度（度）；PDF 文本矩阵的 a、b 分量决定文字基线方向 */
function textAngle(transform) {
  const a = Number(transform[0]) || 0;
  const b = Number(transform[1]) || 0;
  if (!a && !b) return 0;
  return (Math.atan2(b, a) * 180) / Math.PI;
}

function normalizeAngle(degree) {
  let value = degree % 360;
  if (value > 180) value -= 360;
  if (value <= -180) value += 360;
  return value;
}

/** 出现次数最多的文字朝向，作为这一页的正文方向（旋转页也能自动适配） */
function dominantAngle(candidates) {
  const buckets = new Map();
  for (const item of candidates) {
    const key = Math.round(normalizeAngle(item.angle) / 5) * 5;
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  let best = 0;
  let bestCount = -1;
  for (const [angle, count] of buckets) {
    if (count > bestCount) {
      best = angle;
      bestCount = count;
    }
  }
  return best;
}

/**
 * 把 PDF.js 的 textContent 条目转成行对象。
 * 坐标沿用 PDF 自身坐标系：x 向右增大，y 向上增大，因此行首 y 更大。
 */
export function toLines(items) {
  const candidates = [];
  for (const item of items || []) {
    const raw = typeof item?.str === 'string' ? item.str : '';
    if (!raw) continue;
    // 很多 PDF 会把词间空格输出成独立的空白条目（width 为实际空格宽度）。
    // 直接丢掉会让整行单词粘在一起，翻译和显示都会变形；这里保留成一个空格参与拼接。
    const text = raw.trim() ? raw : ' ';
    const transform = Array.isArray(item.transform) ? item.transform : [];
    const size = Math.abs(item.height || transform[3] || 0) || 10;
    if (size < MIN_FONT_SIZE) continue;
    const x = Number(transform[4]) || 0;
    const y = Number(transform[5]) || 0;
    const width = Number(item.width) || 0;
    candidates.push({ text, x0: x, x1: x + width, y, size, angle: textAngle(transform) });
  }
  if (!candidates.length) return [];

  // 侧边盖章、图表里的竖排坐标轴与正文朝向不同，混进来会把分行打乱，先剔除
  const dominant = dominantAngle(candidates);
  const chunks = candidates.filter(
    (item) => Math.abs(normalizeAngle(item.angle - dominant)) <= ROTATION_TOLERANCE
  );
  if (!chunks.length) return [];

  chunks.sort((a, b) => (b.y - a.y) || (a.x0 - b.x0));

  const lines = [];
  let bucket = null;
  for (const chunk of chunks) {
    const tolerance = Math.max(2.5, Math.min(chunk.size, bucket?.size || chunk.size) * LINE_TOLERANCE);
    // 同一 baseline 上可能有多块内容：只有横向也挨得够近才算同一行。
    // 取两个方向的最近距离，后一条落在当前行左侧时不能算出负数（否则栏间距会被当成 0）
    const gap = bucket
      ? Math.max(chunk.x0 - bucket.x1, bucket.x0 - chunk.x1)
      : Infinity;
    const sameRow = bucket
      && Math.abs(bucket.y - chunk.y) <= tolerance
      && gap <= Math.max(LINE_GAP * chunk.size, LINE_GAP_MIN);
    if (sameRow) {
      bucket.chunks.push(chunk);
      bucket.y = (bucket.y * (bucket.chunks.length - 1) + chunk.y) / bucket.chunks.length;
      bucket.size = Math.max(bucket.size, chunk.size);
      bucket.x0 = Math.min(bucket.x0, chunk.x0);
      bucket.x1 = Math.max(bucket.x1, chunk.x1);
      continue;
    }
    bucket = { y: chunk.y, size: chunk.size, chunks: [chunk], x0: chunk.x0, x1: chunk.x1 };
    lines.push(bucket);
  }

  return lines.map(toLineObject).filter((line) => line.text.trim());
}

/**
 * 目录页常用连续点号把标题和页码连起来（"1. Introduction…… 4"）。
 * 这类点号会让字母占比骤降，被误判成公式而整页不翻译，因此在行文本里先收成一个空格。
 * 只处理三个及以上连续点号：小数点、编号（1.2.1.）只有单个点，不受影响。
 */
function cleanLineText(raw) {
  const chars = [];
  const source = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      if (!chars.length || chars[chars.length - 1] === ' ') continue;
      chars.push(' ');
      source.push(i);
      continue;
    }
    chars.push(ch);
    source.push(i);
  }
  const collapsed = chars.join('');
  const out = [];
  const outSource = [];
  const pushChar = (ch, index) => {
    if (ch === ' ' && (!out.length || out[out.length - 1] === ' ')) return;
    out.push(ch);
    outSource.push(index);
  };
  const pattern = /(?:[.·] ?){3,}|…{2,}/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(collapsed)) !== null) {
    for (let k = last; k < match.index; k += 1) pushChar(collapsed[k], source[k]);
    pushChar(' ', source[match.index]);
    last = match.index + match[0].length;
  }
  for (let k = last; k < collapsed.length; k += 1) pushChar(collapsed[k], source[k]);
  let start = 0;
  let end = out.length;
  while (start < end && out[start] === ' ') start += 1;
  while (end > start && out[end - 1] === ' ') end -= 1;
  return { text: out.slice(start, end).join(''), map: outSource.slice(start, end) };
}

/**
 * 行内按 x 拼接，遇到明显间距补空格；连字符换行交给段落合并处理。
 * 同时保留每个原始文字块的横向区间（spans），供阅读页按真实几何生成单词框，
 * 不再把整行宽度按字符数均分（PDF.js 的条目通常是一段短语，位置信息更可靠）。
 */
function toLineObject(bucket) {
  const chunks = bucket.chunks.slice().sort((a, b) => a.x0 - b.x0);
  let text = '';
  const ranges = [];
  let cursor = null;
  for (const chunk of chunks) {
    if (cursor !== null) {
      const gap = chunk.x0 - cursor;
      const needsSpace = gap > chunk.size * WORD_GAP
        && !NO_SPACE_AFTER.test(text)
        && !NO_SPACE_BEFORE.test(chunk.text)
        && !CJK_PATTERN.test(text.slice(-1) + chunk.text.slice(0, 1));
      if (needsSpace) text += ' ';
    }
    const start = text.length;
    text += chunk.text;
    ranges.push({ start, end: text.length, x0: chunk.x0, x1: chunk.x1 });
    cursor = chunk.x1;
  }
  const cleaned = cleanLineText(text);
  const line = {
    text: cleaned.text,
    x0: Math.min(...chunks.map((c) => c.x0)),
    x1: Math.max(...chunks.map((c) => c.x1)),
    y: bucket.y,
    size: bucket.size
  };
  if (cleaned.text) {
    const spans = [];
    let chunkIndex = 0;
    for (let i = 0; i < cleaned.map.length; i += 1) {
      const rawIndex = cleaned.map[i];
      while (chunkIndex < ranges.length && rawIndex >= ranges[chunkIndex].end) chunkIndex += 1;
      const range = ranges[chunkIndex];
      if (!range || rawIndex < range.start) continue;
      const last = spans[spans.length - 1];
      if (last && last.chunk === chunkIndex) {
        last.end = i + 1;
        continue;
      }
      spans.push({ start: i, end: i + 1, x0: range.x0, x1: range.x1, chunk: chunkIndex });
    }
    if (spans.length) {
      line.spans = spans.map(({ start, end, x0, x1 }) => ({ start, end, x0, x1 }));
    }
  }
  return line;
}

/**
 * 两栏在纵向上的重叠程度：真实双栏两栏高度接近、并排充满版面；
 * 单栏页里零星落在右侧的公式只会占页面一角，重叠比例很低。
 */
function verticalOverlapRatio(left, right) {
  const ysLeft = left.map((line) => line.y);
  const ysRight = right.map((line) => line.y);
  const top = Math.max(Math.max(...ysLeft), Math.max(...ysRight));
  const bottom = Math.min(Math.min(...ysLeft), Math.min(...ysRight));
  const span = top - bottom;
  if (span <= 0) return 0;
  const overlapTop = Math.min(Math.max(...ysLeft), Math.max(...ysRight));
  const overlapBottom = Math.max(Math.min(...ysLeft), Math.min(...ysRight));
  return Math.max(0, overlapTop - overlapBottom) / span;
}

/**
 * 检测双栏版式的右栏起始位置；找不到可靠证据则返回 null（按单栏处理）。
 *
 * 不能只看「中间有没有空白」：题名、作者这些居中短行会横跨页面中部，把留白抹掉。
 * 也不能只看「左右都有文字」：单栏论文里居中的公式、图注同样会在中间留下一列文字，
 * 一旦误判成双栏，正文会被拆成「通栏→左栏→右栏」三段，阅读顺序彻底打乱。
 * 因此要求：通栏内容是少数、两栏都有足量整行、两栏纵向并排。
 */
export function detectColumnStart(lines, pageWidth) {
  if (!pageWidth || lines.length < 12) return null;

  const tolerance = Math.max(4, pageWidth * 0.018);
  const minX0 = Math.min(...lines.map((line) => line.x0));
  const maxX1 = Math.max(...lines.map((line) => line.x1));
  if (maxX1 - minX0 < pageWidth * 0.5) return null;

  const starts = lines.map((line) => line.x0).sort((a, b) => a - b);
  const clusters = [];
  for (const start of starts) {
    const last = clusters[clusters.length - 1];
    if (last && start - last.end <= tolerance) {
      last.count += 1;
      last.end = start;
      last.center = (last.center * (last.count - 1) + start) / last.count;
      continue;
    }
    clusters.push({ center: start, end: start, count: 1 });
  }

  const candidates = clusters
    // 右栏起点会积累大量行，只出现一两次的起点是公式或图注
    .filter((cluster) => cluster.count >= 5)
    .filter((cluster) => cluster.center > minX0 + pageWidth * 0.22)
    .filter((cluster) => cluster.center < minX0 + pageWidth * 0.75)
    .sort((a, b) => b.count - a.count);

  for (const candidate of candidates) {
    const split = candidate.center - tolerance / 2;
    const left = lines.filter((line) => line.x1 <= split);
    const right = lines.filter((line) => line.x0 >= split);
    const crossing = lines.length - left.length - right.length;
    if (left.length < 6 || right.length < 6) continue;
    // 双栏版式里只有题名、跨栏图表会横跨栏间留白，占比很低；
    // 单栏页的大部分行都会跨过中线，这一条足以把误判挡掉
    if (crossing > Math.max(3, Math.round(lines.length * 0.18))) continue;
    // 两栏各自都要有足量整行顶到本栏的右边界，零星短行不算一栏。
    // 边界按各自栏内的分位数取，不按切分点：栏间留白的宽度各家排版不同，
    // 用切分点当基准会把正常双栏（左栏收在留白前）误判成「不满」。
    const leftEdge = percentile(left.map((line) => line.x1), 0.9);
    const leftFull = left.filter((line) => line.x1 >= leftEdge - Math.max(4, 1.5 * line.size)).length;
    if (leftFull < 5) continue;
    const rightEdge = percentile(right.map((line) => line.x1), 0.9);
    const rightFull = right.filter((line) => line.x1 >= rightEdge - Math.max(4, 1.5 * line.size)).length;
    if (rightFull < 5) continue;
    if (verticalOverlapRatio(left, right) < 0.45) continue;
    return split;
  }
  return null;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[index];
}

/**
 * 按阅读顺序把行拆成若干「流」：通栏内容 → 左栏 → 右栏。
 *
 * 必须分流后再各自合并段落：一条通栏行和左栏行混在一起算栏宽，左栏每行都会被
 * 判成「末行偏短」，结果整段被逐行切开。分流后每段的栏宽由自己那一栏决定。
 */
export function splitReadingOrder(lines, columnStart) {
  const sorted = lines.slice().sort((a, b) => (b.y - a.y) || (a.x0 - b.x0));
  if (columnStart === null || columnStart === undefined) return [sorted];

  const left = sorted.filter((line) => line.x1 <= columnStart);
  const right = sorted.filter((line) => line.x0 >= columnStart);
  // 题名、作者单位、跨栏图表这类横跨栏间留白的内容，按纵向位置整体放在两栏之前
  const crossing = sorted
    .filter((line) => line.x1 > columnStart && line.x0 < columnStart)
    .sort((a, b) => (b.y - a.y) || (a.x0 - b.x0));

  const streams = [];
  if (crossing.length) streams.push(crossing);
  if (left.length) streams.push(left);
  if (right.length) streams.push(right);
  return streams;
}

function lettersRatio(text) {
  const compact = text.replace(/\s/g, '');
  if (!compact) return 0;
  const letters = (compact.match(LETTER_PATTERN) || []).length;
  return letters / compact.length;
}

/** 数字串（含小数、编号）：目录行里章节号与页码都很多，但它们不是公式特征 */
const NUMBER_TOKEN = /\d+(?:[.,:]\d+)*/g;

/**
 * 去掉数字后还剩下真正的单词，说明这是正文（目录行、带编号的小标题）。
 * 只看「有没有词」还不够：公式里的 max、cos、exp 同样像单词，
 * 因此要求长词（≥5 字母）或者两个以上带元音的短词，公式碎片很难凑齐。
 */
function hasWordContent(text) {
  if (lettersRatio(text) < MIN_LETTER_RATIO) return false;
  if (/[\u3400-\u4dbf\u4e00-\u9fff]{2,}/.test(text)) return true;
  const words = String(text).match(/[A-Za-z]{3,}/g) || [];
  const strong = words.filter((word) => /[aeiou]/i.test(word));
  return strong.some((word) => word.length >= 5) || strong.length >= 2;
}

/** 判断一段文本是否值得翻译：公式、表格碎片、页码直接跳过 */
export function isTranslatable(text) {
  // 先收掉目录里的连续点号，否则 "1. Introduction...... 4" 会被当成符号行跳过
  const value = cleanLineText(String(text || '')).text;
  if (value.length < 3) return false;
  if (/^[\d\s.,;:!?+\-*/=<>()[\]{}|\\^~#$%&@"'`_]+$/.test(value)) return false;
  const compact = value.replace(/\s/g, '');
  // 纯英文单字母/符号噪声，例如表格里的 "a b c d e" 或公式下标
  if (compact.length < 6 && !/[aeiouAEIOU]/.test(compact)) return false;
  if (lettersRatio(value) >= MIN_LETTER_RATIO) return true;
  // 目录行「4.3.4. Progress 49」：章节号与页码把字母占比压到门槛以下，
  // 但去掉数字后确实是正文，不能当公式碎片丢掉
  return hasWordContent(value.replace(NUMBER_TOKEN, ' '));
}

/** 去掉页码、短横线之类的噪声行，同时保留标题等短文本 */
function isNoiseLine(text) {
  const value = text.trim();
  if (!value) return true;
  if (/^\d{1,4}$/.test(value)) return true;
  if (/^[ivxlcdm]{1,6}$/i.test(value)) return true;
  if (/^[\s\-–—_=*·•.]+$/.test(value)) return true;
  return false;
}

/** 行末连字符 + 下一行小写开头，说明是断词换行，拼回原词 */
function joinHyphenated(previous, next) {
  if (!previous) return next;
  if (!/[A-Za-z]-$/.test(previous)) return `${previous} ${next}`.trim();
  if (!/^[a-z]/.test(next)) return `${previous} ${next}`.trim();
  return `${previous.slice(0, -1)}${next}`;
}

/**
 * 判断一行是不是正文的角标（上标 / 下标）。
 * PDF 把角标当成独立文字块，字号比正文小一截，行距跳变就会触发换段，
 * 一句话因此被切成「正文 → 角标 → 正文」三段，译文也跟着碎。
 * 特征组合：字号明显更小、纵向紧贴上一行、横向落在本行范围内、只含符号与短记号。
 * 三个条件必须同时满足，避免把真正的行间公式并进正文。
 */
function isScriptFragment(line, current) {
  if (!current) return false;
  if (current.size - line.size < 1.2) return false;
  const gap = current.lastY - line.y;
  if (gap < -0.6 * current.size || gap > Math.max(2 * line.size, 6)) return false;
  const slack = 2 * current.size;
  if (line.x0 < current.x0 - slack) return false;
  if (line.x1 > current.maxX1 + slack) return false;
  const text = String(line.text || '').trim();
  if (!text || text.length > 12) return false;
  // 出现三个字母以上的成词、汉字、句读，就说明这是正文而不是角标
  if (/[A-Za-z]{3,}/.test(text)) return false;
  if (CJK_PATTERN.test(text)) return false;
  if (/[.!?;:,。！？；：]/.test(text)) return false;
  return true;
}

/** 把一行追加到段落文本后，返回新行文本在段落里的起始偏移 */
function appendedOffset(previous, next) {
  if (/[A-Za-z]-$/.test(previous) && /^[a-z]/.test(next)) return previous.length - 1;
  return previous.length + 1;
}

/** 记录一行在段落文本中的位置与几何信息，供阅读页精确生成单词框 */
function pushParagraphLine(paragraph, line) {
  const start = paragraph.lines.length ? appendedOffset(paragraph.text, line.text) : 0;
  paragraph.text = paragraph.lines.length ? joinHyphenated(paragraph.text, line.text) : line.text;
  paragraph.lines.push({
    start,
    end: start + String(line.text || '').length,
    text: line.text,
    x0: line.x0,
    x1: line.x1,
    y: line.y,
    size: line.size,
    ...(Array.isArray(line.spans) && line.spans.length ? { spans: line.spans } : {})
  });
}

/** 把一栏（或一段通栏内容）的行合并成段落 */
export function mergeParagraphs(lines) {
  const stream = lines.filter((line) => !isNoiseLine(line.text));
  if (!stream.length) return [];

  // 栏右边界取高分位数而非最大值：偶发的宽表格行、图注会把最大值撑大，
  // 一旦偏大，正常行就全被当成「末行偏短」而逐行切段
  const rightEdge = percentile(stream.map((line) => line.x1), 0.9);
  const paragraphs = [];
  let current = null;

  for (const line of stream) {
    // 角标先并回当前段落：它属于上一行的一部分，既不算换段，也不该独立成块
    if (isScriptFragment(line, current)) {
      pushParagraphLine(current, line);
      current.lastY = line.y;
      current.lastX1 = Math.max(current.lastX1, line.x1);
      current.maxX1 = Math.max(current.maxX1, line.x1);
      current.minY = Math.min(current.minY, line.y);
      current.reachedEdge = current.reachedEdge || line.x1 >= rightEdge - Math.max(2, 1.5 * line.size);
      continue;
    }

    const edge = rightEdge - Math.max(2, 1.5 * line.size);
    const reachedEdge = line.x1 >= edge;
    const gap = current ? current.lastY - line.y : Infinity;
    const sizeJump = current ? Math.abs(line.size - current.size) > 1.8 : false;
    // 只有本段已有整行顶到栏宽，短行才算段落结尾；
    // 否则题名、作者行这种本来就短的内容会被逐行拆开。
    // 另外新段落一定从段首缩进处起排，行中公式后面的续写虽然也短，但起点明显靠右
    const shortLastLine = current
      && current.reachedEdge
      && current.lastX1 < rightEdge - SHORT_LAST_LINE * line.size
      && line.x0 - current.x0 <= 2 * line.size;
    const startsNew = !current
      || gap > Math.max(PARAGRAPH_GAP * line.size, 1.15 * current.size + 3)
      || sizeJump
      || shortLastLine;

    if (startsNew) {
      current = {
        text: '',
        lines: [],
        size: line.size,
        x0: line.x0,
        y: line.y,
        topY: line.y,
        minY: line.y,
        lastY: line.y,
        lastX1: line.x1,
        maxX1: line.x1,
        reachedEdge
      };
      pushParagraphLine(current, line);
      paragraphs.push(current);
      continue;
    }
    pushParagraphLine(current, line);
    current.lastY = line.y;
    current.lastX1 = line.x1;
    current.maxX1 = Math.max(current.maxX1, line.x1);
    current.minY = Math.min(current.minY, line.y);
    current.reachedEdge = current.reachedEdge || reachedEdge;
  }

  return paragraphs.map((paragraph) => ({
    text: paragraph.text,
    size: Math.round(paragraph.size * 10) / 10,
    y: paragraph.y,
    // 行偏移与行几何一起带出去：阅读页按它生成单词框，避免回查字符串时对不上
    lines: paragraph.lines,
    // PDF 坐标系 y 向上：top 取首行基线以上的字高，bottom 取末行基线以下的降部
    rect: {
      x0: paragraph.x0,
      x1: paragraph.maxX1,
      top: paragraph.topY + paragraph.size * 0.82,
      bottom: paragraph.minY - paragraph.size * 0.22
    },
    translatable: isTranslatable(paragraph.text)
  }));
}

/**
 * 一页 PDF 的入口：条目 → 段落。
 * meta 里的 width/height 来自 page.getViewport({scale:1})，rotated 为 true 时不做分栏判断。
 */
export function groupPageText(items, meta = {}) {
  const lines = toLines(items);
  if (!lines.length) return [];
  const columnStart = meta.rotated ? null : detectColumnStart(lines, meta.width || 0);
  return splitReadingOrder(lines, columnStart).flatMap((stream) => mergeParagraphs(stream));
}

/* ------------------------------------------------------------------ */
/* 版面分块：段落 / 表格 / 公式碎片                                     */
/* ------------------------------------------------------------------ */

/**
 * 同一基线的多行聚成一条带（band）。
 * PDF 表格的每个单元格是独立的文字条目，且单元格之间有较大间距，
 * 所以 toLines 不会把它们拼成一行，而是留下多个 x0/x1 不同的行对象。
 * 同一 y 上出现多个行对象，正好是「这一行有多个单元格」的特征。
 */
function toBands(lines) {
  const sorted = lines.slice().sort((a, b) => (b.y - a.y) || (a.x0 - b.x0));
  const bands = [];
  for (const line of sorted) {
    const last = bands[bands.length - 1];
    const tolerance = Math.max(2.5, line.size * 0.4);
    if (last && Math.abs(last.y - line.y) <= tolerance) {
      last.lines.push(line);
      last.y = (last.y + line.y) / 2;
      continue;
    }
    bands.push({ y: line.y, size: line.size, lines: [line] });
  }
  return bands;
}

/** 一条带能不能算表格行：至少两格，且相邻格之间有明显留白 */
function bandCells(band) {
  const sorted = band.lines.slice().sort((a, b) => a.x0 - b.x0);
  // 先合并相互贴住的片段：公式里的上下标、拆开的字距会各自成为一个文字条目，
  // 它们属于同一个单元格，不能当成两列
  const merged = [];
  const mergeGap = Math.max(2.5, band.size * 0.45);
  for (const line of sorted) {
    const last = merged[merged.length - 1];
    if (last && line.x0 - last.x1 < mergeGap) {
      last.text = `${last.text} ${line.text}`.trim();
      last.x1 = Math.max(last.x1, line.x1);
      continue;
    }
    merged.push({ text: line.text, x0: line.x0, x1: line.x1 });
  }
  if (merged.length < 2) return null;
  for (let index = 1; index < merged.length; index += 1) {
    const gap = merged[index].x0 - merged[index - 1].x1;
    if (gap < Math.max(6, band.size * 0.9)) return null;
  }
  return merged;
}

/** 出现次数最多的列数，作为整张表的列数基准 */
function modeOf(values) {
  const counts = new Map();
  values.forEach((value) => counts.set(value, (counts.get(value) || 0) + 1));
  let best = values[0] || 0;
  let bestCount = 0;
  counts.forEach((count, value) => {
    if (count > bestCount || (count === bestCount && value > best)) {
      best = value;
      bestCount = count;
    }
  });
  return best;
}

/** 表格行组装成块：列数取众数，缺的补空、多的并进最后一格 */
function makeTableBlock(region) {
  const columns = Math.max(2, modeOf(region.rows.map((row) => row.cells.length)));
  const rows = region.rows.map((row, rowIndex) => {
    const cells = row.cells.slice(0, columns);
    if (row.cells.length > columns) {
      const first = row.cells[columns - 1];
      const last = row.cells[row.cells.length - 1];
      cells[columns - 1] = {
        text: row.cells.slice(columns - 1).map((cell) => cell.text).join(' '),
        x0: first.x0,
        x1: last.x1 ?? first.x1
      };
    }
    while (cells.length < columns) cells.push({ text: '', x0: 0, x1: 0 });
    const rowSize = row.size || region.size || 10;
    const top = row.y + rowSize * 0.82;
    const bottom = row.y - rowSize * 0.22;
    return cells.map((cell) => {
      const hasCoords = typeof cell.x0 === 'number' && cell.x0 > 0 && typeof cell.x1 === 'number' && cell.x1 >= cell.x0;
      return {
        text: cell.text,
        // 表头多为单词（Implementation、Rule），单独放宽；正文单元格只翻成句的说明，
        // 代号、函数名、数字一律保留原样
        translatable: isTranslatable(cell.text) && (rowIndex === 0
          ? cell.text.length >= 4
          : cell.text.length >= 10 && /\s/.test(cell.text)),
        ...(hasCoords ? { rect: { x0: cell.x0, x1: cell.x1, top, bottom } } : {})
      };
    });
  });
  return { type: 'table', rows, columns, y: region.rows[0].y, rect: unionRects(region.rows.flatMap((row) => row.cells.map((cell) => {
    if (typeof cell.x0 !== 'number' || !cell.x0 || typeof cell.x1 !== 'number') return null;
    const rowSize = row.size || region.size || 10;
    return { x0: cell.x0, x1: cell.x1, top: row.y + rowSize * 0.82, bottom: row.y - rowSize * 0.22 };
  }).filter(Boolean))) };
}

/** 中位数 */
function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * 区分「表格」与「双栏正文」。
 * 双栏论文里同一基线上也有左右两段文字，和两列表格长得几乎一样，
 * 关键差别在正文会续行：上一行没写完、下一行接着写，续行比例很高；
 * 表格的每个单元格都是独立短语，几乎不续行。再叠上「单元格文本短」「列左边界稳定」两条。
 */
function looksLikeTableRegion(rows) {
  if (rows.length < 3) return false;
  const columns = modeOf(rows.map((row) => row.cells.length));
  if (columns < 2 || columns > 6) return false;

  const lengths = [];
  rows.forEach((row) => row.cells.forEach((cell) => {
    if (cell.text) lengths.push(cell.text.length);
  }));
  if (!lengths.length) return false;
  if (median(lengths) > 80) return false;

  // 续行比例：双栏正文的两列都会续行（上一行没写完，下一行接着说），
  // 而表格里通常至少有一列是「短词、代号、数值」这类独立单元格，几乎不续行。
  // 因此按列统计，只要有一列几乎不续行就认定是表格。
  const ratios = [];
  for (let column = 0; column < columns; column += 1) {
    let pairs = 0;
    let continued = 0;
    for (let index = 1; index < rows.length; index += 1) {
      const before = String(rows[index - 1].cells[column]?.text || '').trim();
      const after = String(rows[index].cells[column]?.text || '').trim();
      if (!before || !after) continue;
      pairs += 1;
      if (!/[.!?:;)\]"”]$/.test(before) && /^[a-z(]/.test(after)) continued += 1;
    }
    if (pairs >= 3) ratios.push(continued / pairs);
  }
  if (!ratios.length || Math.min(...ratios) > 0.25) return false;

  // 列左边界要基本对齐，否则只是零散的居中片段
  let aligned = 0;
  for (let column = 0; column < columns; column += 1) {
    const xs = rows
      .map((row) => row.cells[column]?.x0)
      .filter((x0) => typeof x0 === 'number' && x0 > 0);
    if (xs.length < 3) continue;
    const min = Math.min(...xs);
    const max = Math.max(...xs);
    if (max - min <= 8) aligned += 1;
  }
  return aligned >= Math.min(2, columns);
}

/**
 * 从行里抠出表格区域，返回表格块与剩余行。
 * 只对单栏页生效：双栏页里「同一 y 有两段文字」本身就是正常版式，无法与表格区分。
 */
function extractTables(lines, pageWidth) {
  const bands = toBands(lines);
  const tables = [];
  const rest = [];
  let region = null;

  const flush = () => {
    if (!region) return;
    if (region.rows.length >= 2 && looksLikeTableRegion(region.rows)) {
      tables.push(makeTableBlock(region));
    } else {
      // 没通过校验就不是表格，行要原样回到普通段落流，不能丢
      region.rows.forEach((row) => rest.push(...row.lines));
    }
    region = null;
  };

  for (const band of bands) {
    const cells = bandCells(band);
    const span = cells ? cells[cells.length - 1].x1 - cells[0].x0 : 0;
    const rowLike = Boolean(cells) && cells.length >= 2 && span >= pageWidth * 0.3;

    if (rowLike) {
      const gap = region ? region.lastY - band.y : Infinity;
      if (!region || gap > Math.max(6, band.size * 2.8)) {
        flush();
        region = { rows: [], lastY: band.y, size: band.size };
      }
      region.rows.push({
        y: band.y,
        size: band.size,
        cells: cells.map((cell) => ({ text: cell.text, x0: cell.x0, x1: cell.x1 })),
        lines: band.lines
      });
      region.lastY = band.y;
      continue;
    }

    // 表格里被折行的单元格会单独占一条带：紧贴着上一行时并回最后一格
    if (region && region.lastY - band.y <= Math.max(6, band.size * 2.4) && band.lines.length === 1) {
      const lastRow = region.rows[region.rows.length - 1];
      if (lastRow) {
        const lastCell = lastRow.cells[lastRow.cells.length - 1];
        lastCell.text += ` ${band.lines[0].text}`.trim();
        region.lastY = band.y;
        continue;
      }
    }

    flush();
    band.lines.forEach((line) => rest.push(line));
  }
  flush();
  return { tables, rest };
}

/** 多个矩形求并集，用于公式碎片 / 表格整体在原文页上的定位高亮 */
function unionRects(rects) {
  const list = (rects || []).filter(Boolean);
  if (!list.length) return null;
  let x0 = Infinity;
  let x1 = -Infinity;
  let top = -Infinity;
  let bottom = Infinity;
  for (const rect of list) {
    x0 = Math.min(x0, rect.x0);
    x1 = Math.max(x1, rect.x1);
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  }
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || x1 <= x0 || top <= bottom) return null;
  return { x0, x1, top, bottom };
}

/** 纯符号碎片（箭头、连字残片、表格线）既翻不了也没有阅读价值 */
function isJunkText(text) {
  if (!text) return true;
  return !/[A-Za-z0-9\u0370-\u03ff\u1d00-\u1dbf\u3000-\u9fff]/.test(text);
}

/**
 * 把连续的公式/表格碎片合并成一个块。
 * 逐条渲染会让一页公式变成几十个独立卡片，占满屏幕且没有信息量；
 * 合并后一个等宽块就能读完，也能整体复制。
 */
function collapseBlocks(blocks) {
  const result = [];
  for (const block of blocks) {
    if (block.type === 'table') {
      result.push(block);
      continue;
    }
    if (block.translatable) {
      result.push({
        type: 'paragraph',
        text: block.text,
        size: block.size,
        y: block.y,
        rect: block.rect || null,
        lines: block.lines || null,
        translatable: true
      });
      continue;
    }
    if (isJunkText(block.text)) continue;
    const last = result[result.length - 1];
    if (last?.type === 'formula') {
      last.text += `\n${block.text}`;
      if (block.rect) last.rects.push(block.rect);
      last.rect = unionRects(last.rects);
      continue;
    }
    const rects = block.rect ? [block.rect] : [];
    result.push({
      type: 'formula',
      text: block.text,
      size: block.size,
      y: block.y,
      rects,
      rect: unionRects(rects)
    });
  }
  return result;
}

/**
 * 一页 PDF 的版式化入口：返回段落 / 表格 / 公式三类块，供阅读页按块渲染。
 * 单栏页先抠表格，再按 y 交错排序；双栏页沿用「通栏 → 左栏 → 右栏」的流，
 * 只做碎片合并（双栏里同一 y 的双段文字与表格无法区分，不做表格推断）。
 */
export function groupPageBlocks(items, meta = {}) {
  const lines = toLines(items);
  if (!lines.length) return [];

  // 先抠表格：单栏页的表格横跨整页，双栏页的表格页也常常长得像两栏正文，
  // 靠续行比例区分之后，两类页面都能走对分支
  const { tables, rest } = extractTables(lines, meta.width || 0);
  const columnStart = meta.rotated ? null : detectColumnStart(rest, meta.width || 0);

  if (columnStart === null) {
    return collapseBlocks([...mergeParagraphs(rest), ...tables].sort((a, b) => b.y - a.y));
  }

  // 双栏页必须保持「通栏 → 左栏 → 右栏」的阅读顺序，不能按 y 统一排序，
  // 否则左右栏会交错。表格基本都是跨栏内容，跟在通栏流里按 y 排。
  const [crossing, ...columns] = splitReadingOrder(rest, columnStart);
  return [
    ...collapseBlocks([...mergeParagraphs(crossing), ...tables].sort((a, b) => b.y - a.y)),
    ...columns.flatMap((stream) => collapseBlocks(mergeParagraphs(stream)))
  ];
}

/**
 * 没有 PDF 书签时的目录兜底：按字号挑出页面里明显大于正文的短行作为标题。
 * 只返回本页候选，跨页合并与去重由调用方负责。
 */
export function extractHeadings(items) {
  const lines = toLines(items);
  if (!lines.length) return [];
  const sizes = lines.map((line) => line.size).filter((size) => size > 0);
  if (!sizes.length) return [];
  const bodySize = median(sizes);
  if (!(bodySize > 0)) return [];
  const threshold = Math.max(bodySize * 1.18, bodySize + 1.5);
  const headings = [];
  for (const line of lines) {
    if (line.size < threshold) continue;
    const text = String(line.text || '').trim();
    if (text.length < 2 || text.length > 120) continue;
    if (!/[A-Za-z\u3400-\u9fff]/.test(text)) continue;
    if (isNoiseLine(text)) continue;
    const last = headings[headings.length - 1];
    if (last && Math.abs(last.y - line.y) <= 1.5) {
      // 同一标题被 PDF 拆成多个文字块时拼回一行
      last.text = `${last.text} ${text}`.trim();
      continue;
    }
    headings.push({ text, y: line.y, size: Math.round(line.size * 10) / 10 });
  }
  return headings;
}

