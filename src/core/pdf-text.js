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
    const text = typeof item?.str === 'string' ? item.str : '';
    if (!text.trim()) continue;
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
function stripDotLeaders(text) {
  return text
    .replace(/\s+/g, ' ')
    .replace(/(?:[.·]\s*){3,}/g, ' ')
    .replace(/…{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 行内按 x 拼接，遇到明显间距补空格；连字符换行交给段落合并处理 */
function toLineObject(bucket) {
  const chunks = bucket.chunks.slice().sort((a, b) => a.x0 - b.x0);
  let text = '';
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
    text += chunk.text;
    cursor = chunk.x1;
  }
  return {
    text: stripDotLeaders(text),
    x0: Math.min(...chunks.map((c) => c.x0)),
    x1: Math.max(...chunks.map((c) => c.x1)),
    y: bucket.y,
    size: bucket.size
  };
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

/** 判断一段文本是否值得翻译：公式、表格碎片、页码直接跳过 */
export function isTranslatable(text) {
  // 先收掉目录里的连续点号，否则 "1. Introduction...... 4" 会被当成符号行跳过
  const value = stripDotLeaders(String(text || ''));
  if (value.length < 3) return false;
  if (/^[\d\s.,;:!?+\-*/=<>()[\]{}|\\^~#$%&@"'`_]+$/.test(value)) return false;
  const compact = value.replace(/\s/g, '');
  // 纯英文单字母/符号噪声，例如表格里的 "a b c d e" 或公式下标
  if (compact.length < 6 && !/[aeiouAEIOU]/.test(compact)) return false;
  return lettersRatio(value) >= MIN_LETTER_RATIO;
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
        text: line.text,
        size: line.size,
        x0: line.x0,
        lastY: line.y,
        lastX1: line.x1,
        reachedEdge
      };
      paragraphs.push(current);
      continue;
    }
    current.text = joinHyphenated(current.text, line.text);
    current.lastY = line.y;
    current.lastX1 = line.x1;
    current.reachedEdge = current.reachedEdge || reachedEdge;
  }

  return paragraphs.map((paragraph) => ({
    text: paragraph.text,
    size: Math.round(paragraph.size * 10) / 10,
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
