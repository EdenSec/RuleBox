/**
 * 原页自由批注的数据模型与绘制（纯函数，无 DOM 依赖）。
 *
 * 坐标统一按页面宽高归一化到 0..1，线宽、字号按页面宽度归一化，
 * 这样同一份批注在缩放、重绘、导出不同分辨率图片时都能落在同一位置。
 * 覆盖层 canvas 与导出图片共用 drawAnnotations，保证所见即所得。
 */

export const ANNOTATION_COLORS = ['#d93025', '#e37400', '#f9ab00', '#188038', '#1a73e8', '#202124'];
export const ANNOTATION_LIMIT = 800;
const MAX_POINTS = 4000;
const MAX_TEXT_LENGTH = 600;
const PEN_WIDTH = 0.0032;
const HIGHLIGHTER_WIDTH = 0.02;
const TEXT_SIZE = 0.018;
const WIDTH_RANGES = {
  pen: [0.001, 0.03],
  highlighter: [0.006, 0.06]
};
const FONT_STACK = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif';

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function newId() {
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizeColor(value) {
  const color = String(value || '').toLowerCase();
  return ANNOTATION_COLORS.includes(color) ? color : ANNOTATION_COLORS[0];
}

function sanitizePoints(points) {
  if (!Array.isArray(points)) return [];
  const out = [];
  const limit = Math.min(points.length, MAX_POINTS);
  for (let i = 0; i < limit; i += 1) {
    const point = points[i];
    if (!Array.isArray(point) || point.length < 2) continue;
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push([clamp(x, 0, 1), clamp(y, 0, 1)]);
  }
  return out;
}

function sanitizeText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, MAX_TEXT_LENGTH);
}

function sanitizeOne(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  const color = sanitizeColor(raw.color);
  if (type === 'pen' || type === 'highlighter') {
    const points = sanitizePoints(raw.points);
    if (!points.length) return null;
    const range = WIDTH_RANGES[type];
    const fallback = type === 'highlighter' ? HIGHLIGHTER_WIDTH : PEN_WIDTH;
    return {
      id: String(raw.id || '') || newId(),
      type,
      color,
      width: clamp(raw.width ?? fallback, range[0], range[1]),
      points
    };
  }
  if (type === 'text') {
    const text = sanitizeText(raw.text).trim();
    if (!text) return null;
    return {
      id: String(raw.id || '') || newId(),
      type: 'text',
      color,
      x: clamp(raw.x, 0, 1),
      y: clamp(raw.y, 0, 1),
      fontSize: clamp(raw.fontSize ?? TEXT_SIZE, 0.008, 0.08),
      text
    };
  }
  return null;
}

/** 过滤非法项、限制数量与体量，读写存储与导入前都走一遍 */
export function sanitizeAnnotations(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (out.length >= ANNOTATION_LIMIT) break;
    const item = sanitizeOne(raw);
    if (item) out.push(item);
  }
  return out;
}

export function cloneAnnotations(list) {
  return sanitizeAnnotations(list);
}

export function createStroke({ type = 'pen', color, width, points } = {}) {
  const safeType = type === 'highlighter' ? 'highlighter' : 'pen';
  return sanitizeOne({
    id: newId(),
    type: safeType,
    color,
    width: width ?? (safeType === 'highlighter' ? HIGHLIGHTER_WIDTH : PEN_WIDTH),
    points
  });
}

export function createTextAnnotation({ color, x, y, fontSize, text } = {}) {
  return sanitizeOne({
    id: newId(),
    type: 'text',
    color,
    x: clamp(x, 0, 0.96),
    y: clamp(y, 0, 0.96),
    fontSize: fontSize ?? TEXT_SIZE,
    text
  });
}

function charWidthRatio(char) {
  // 粗略估算：中日韩字符接近全角，拉丁字符约半角多一点
  return char.codePointAt(0) > 0x2e80 ? 0.95 : 0.56;
}

function estimateLineWidth(line, fontSize) {
  let units = 0;
  for (const char of String(line)) units += charWidthRatio(char);
  return units * fontSize;
}

/** 按绘制时的可用宽度估算折行，保证命中框与画面上的文字位置一致 */
function estimateWrappedLines(text, fontSize, maxWidth) {
  const lines = [];
  for (const rawLine of String(text || '').split('\n')) {
    if (!rawLine) {
      lines.push('');
      continue;
    }
    let current = '';
    let width = 0;
    for (const char of rawLine) {
      const charWidth = charWidthRatio(char) * fontSize;
      if (current && width + charWidth > maxWidth) {
        lines.push(current);
        current = char;
        width = charWidth;
      } else {
        current += char;
        width += charWidth;
      }
    }
    lines.push(current);
  }
  return lines;
}

/** 文本批注的外接框（按页面宽度归一化），供橡皮命中与再次编辑使用 */
export function measureTextAnnotation(annotation, { aspect = 1 } = {}) {
  const fontSize = clamp(annotation?.fontSize, 0.008, 0.08);
  const x = clamp(annotation?.x, 0, 1);
  const y = clamp(annotation?.y, 0, 1);
  const maxWidth = Math.max(fontSize * 2, 1 - x - 0.02);
  const lines = estimateWrappedLines(annotation?.text || '', fontSize, maxWidth);
  let width = 0;
  for (const line of lines) width = Math.max(width, estimateLineWidth(line, fontSize));
  const height = lines.length * fontSize * 1.32;
  return {
    x0: x,
    y0: y,
    x1: Math.min(1.05, x + width),
    y1: Math.min(1.05, y + height / Math.max(0.01, aspect))
  };
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/**
 * 判断归一化坐标是否点中某条批注。
 * aspect = 页面高度 / 宽度，用来把纵坐标换算到与横坐标同一尺度。
 */
export function hitTestAnnotation(annotation, point, { radius = 0, aspect = 1 } = {}) {
  if (!annotation || !point) return false;
  const px = clamp(point.x, 0, 1);
  const py = clamp(point.y, 0, 1) * aspect;
  if (annotation.type === 'text') {
    const box = measureTextAnnotation(annotation, { aspect });
    return px >= box.x0 - radius &&
      px <= box.x1 + radius &&
      py >= box.y0 * aspect - radius &&
      py <= box.y1 * aspect + radius;
  }
  const points = annotation.points;
  if (!Array.isArray(points) || !points.length) return false;
  const tolerance = Math.max(annotation.width / 2, radius);
  if (points.length === 1) {
    return Math.hypot(px - points[0][0], py - points[0][1] * aspect) <= tolerance;
  }
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (distanceToSegment(px, py, a[0], a[1] * aspect, b[0], b[1] * aspect) <= tolerance) return true;
  }
  return false;
}

export function eraseAt(annotations, point, options = {}) {
  if (!Array.isArray(annotations)) return [];
  return annotations.filter((item) => !hitTestAnnotation(item, point, options));
}

function strokePath(ctx, points, width, height) {
  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(points[0][0] * width, points[0][1] * height, Math.max(0.6, ctx.lineWidth / 2), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(points[0][0] * width, points[0][1] * height);
  for (let i = 1; i < points.length - 1; i += 1) {
    const current = points[i];
    const next = points[i + 1];
    const midX = ((current[0] + next[0]) / 2) * width;
    const midY = ((current[1] + next[1]) / 2) * height;
    ctx.quadraticCurveTo(current[0] * width, current[1] * height, midX, midY);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last[0] * width, last[1] * height);
  ctx.stroke();
}

function wrapLines(ctx, text, maxWidth) {
  const out = [];
  for (const rawLine of String(text).split('\n')) {
    if (!rawLine) {
      out.push('');
      continue;
    }
    let current = '';
    for (const char of rawLine) {
      const next = current + char;
      if (current && ctx.measureText(next).width > maxWidth) {
        out.push(current);
        current = char;
      } else {
        current = next;
      }
    }
    out.push(current);
  }
  return out;
}

function drawText(ctx, annotation, width, height) {
  const fontSize = clamp(annotation.fontSize, 0.008, 0.08);
  const sizePx = Math.max(8, fontSize * width);
  const x = clamp(annotation.x, 0, 1) * width;
  const y = clamp(annotation.y, 0, 1) * height;
  ctx.font = `${sizePx}px ${FONT_STACK}`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  const maxWidth = Math.max(sizePx * 2, width - x - width * 0.02);
  const lines = wrapLines(ctx, annotation.text, maxWidth);
  const lineHeight = sizePx * 1.32;
  const halo = Math.max(2, sizePx * 0.26);
  lines.forEach((line, index) => {
    if (!line) return;
    const lineY = y + index * lineHeight;
    ctx.lineWidth = halo;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.strokeText(line, x, lineY);
    ctx.fillStyle = annotation.color;
    ctx.fillText(line, x, lineY);
  });
}

/** 把批注画到任意 canvas 上下文：覆盖层与导出图片共用这一套绘制 */
export function drawAnnotations(ctx, annotations, width, height) {
  if (!ctx || !Array.isArray(annotations) || !width || !height) return;
  ctx.save();
  for (const annotation of annotations) {
    if (!annotation) continue;
    if (annotation.type === 'text') {
      drawText(ctx, annotation, width, height);
      continue;
    }
    if (!Array.isArray(annotation.points) || !annotation.points.length) continue;
    const isHighlighter = annotation.type === 'highlighter';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1, annotation.width * width);
    ctx.globalAlpha = isHighlighter ? 0.32 : 1;
    ctx.strokeStyle = annotation.color;
    ctx.fillStyle = annotation.color;
    strokePath(ctx, annotation.points, width, height);
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}
