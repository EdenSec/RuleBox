/**
 * 原页自由批注的数据模型与绘制（纯函数，无 DOM 依赖）。
 *
 * 坐标统一按页面宽高归一化到 0..1，线宽、字号按页面宽度归一化，
 * 这样同一份批注在缩放、重绘、导出不同分辨率图片时都能落在同一位置。
 * 覆盖层 canvas 与导出图片共用 drawAnnotations，保证所见即所得。
 */

export const ANNOTATION_COLORS = ['#d93025', '#e37400', '#f9ab00', '#188038', '#1a73e8', '#202124'];
export const ANNOTATION_LIMIT = 800;
/** 图片类批注（抠图片段、贴图）体积大，单独设一个更紧的条数上限 */
const IMAGE_ANNOTATION_LIMIT = 80;
const MAX_POINTS = 4000;
const MAX_TEXT_LENGTH = 600;
const PEN_WIDTH = 0.0032;
const HIGHLIGHTER_WIDTH = 0.02;
const TEXT_SIZE = 0.018;
const SHAPE_WIDTH = 0.0032;
const TEXT_SIZE_RANGE = [0.004, 0.7];
const SCALE_RANGE = [0.15, 12];
const WIDTH_RANGES = {
  pen: [0.001, 0.03],
  highlighter: [0.006, 0.06],
  arrow: [0.0005, 0.05],
  rect: [0.0005, 0.05],
  ellipse: [0.0005, 0.05]
};
const FONT_STACK = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif';
/** 只接受常见位图的 base64 data URL，拒绝 svg 等可携带脚本的类型 */
const IMAGE_DATA_URL = /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/]+=*$/i;
const MAX_IMAGE_DATA_LENGTH = 3 * 1024 * 1024;

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function newId() {
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 预设色与自定义 hex 都接受：吸管取色会得到任意颜色，统一转成小写 #rrggbb */
export function sanitizeColor(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (ANNOTATION_COLORS.includes(raw)) return raw;
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
  return ANNOTATION_COLORS[0];
}

function sanitizeImageData(value) {
  if (typeof value !== 'string') return '';
  if (value.length > MAX_IMAGE_DATA_LENGTH) return '';
  return IMAGE_DATA_URL.test(value) ? value : '';
}

function isImageType(type) {
  return type === 'patch' || type === 'sticker';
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
      fontSize: clamp(raw.fontSize ?? TEXT_SIZE, TEXT_SIZE_RANGE[0], TEXT_SIZE_RANGE[1]),
      scaleX: clamp(raw.scaleX ?? 1, SCALE_RANGE[0], SCALE_RANGE[1]),
      scaleY: clamp(raw.scaleY ?? 1, SCALE_RANGE[0], SCALE_RANGE[1]),
      text
    };
  }
  if (type === 'arrow') {
    return {
      id: String(raw.id || '') || newId(),
      type: 'arrow',
      color,
      width: clamp(raw.width ?? SHAPE_WIDTH, WIDTH_RANGES.arrow[0], WIDTH_RANGES.arrow[1]),
      x1: clamp(raw.x1, 0, 1),
      y1: clamp(raw.y1, 0, 1),
      x2: clamp(raw.x2, 0, 1),
      y2: clamp(raw.y2, 0, 1)
    };
  }
  if (type === 'rect' || type === 'ellipse') {
    const w = clamp(raw.w, 0, 1);
    const h = clamp(raw.h, 0, 1);
    if (!(w > 0) || !(h > 0)) return null;
    return {
      id: String(raw.id || '') || newId(),
      type,
      color,
      width: clamp(raw.width ?? SHAPE_WIDTH, WIDTH_RANGES[type][0], WIDTH_RANGES[type][1]),
      x: clamp(raw.x, 0, 1),
      y: clamp(raw.y, 0, 1),
      w,
      h
    };
  }
  if (type === 'mosaic' || type === 'fill') {
    const w = clamp(raw.w, 0, 1);
    const h = clamp(raw.h, 0, 1);
    if (!(w > 0) || !(h > 0)) return null;
    const item = {
      id: String(raw.id || '') || newId(),
      type,
      x: clamp(raw.x, 0, 1),
      y: clamp(raw.y, 0, 1),
      w,
      h
    };
    if (type === 'fill') item.color = color;
    return item;
  }
  if (type === 'patch') {
    const w = clamp(raw.w, 0, 1);
    const h = clamp(raw.h, 0, 1);
    const snapData = sanitizeImageData(raw.snapData);
    if (!(w > 0) || !(h > 0) || !snapData) return null;
    return {
      id: String(raw.id || '') || newId(),
      type: 'patch',
      x: clamp(raw.x, 0, 1),
      y: clamp(raw.y, 0, 1),
      w,
      h,
      sx: clamp(raw.sx, 0, 1),
      sy: clamp(raw.sy, 0, 1),
      sw: clamp(raw.sw, 0, 1) || w,
      sh: clamp(raw.sh, 0, 1) || h,
      pad: clamp(raw.pad ?? 0, 0, 0.05),
      snapData
    };
  }
  if (type === 'sticker') {
    const w = clamp(raw.w, 0, 1);
    const h = clamp(raw.h, 0, 1);
    const data = sanitizeImageData(raw.data);
    if (!(w > 0) || !(h > 0) || !data) return null;
    return {
      id: String(raw.id || '') || newId(),
      type: 'sticker',
      x: clamp(raw.x, 0, 1),
      y: clamp(raw.y, 0, 1),
      w,
      h,
      aspect: Number(raw.aspect) > 0 ? Number(raw.aspect) : w / h,
      srcW: Math.max(0, Number(raw.srcW) || 0),
      srcH: Math.max(0, Number(raw.srcH) || 0),
      data
    };
  }
  return null;
}

/** 过滤非法项、限制数量与体量，读写存储与导入前都走一遍 */
export function sanitizeAnnotations(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  let imageCount = 0;
  for (const raw of list) {
    if (out.length >= ANNOTATION_LIMIT) break;
    const item = sanitizeOne(raw);
    if (!item) continue;
    if (isImageType(item.type)) {
      if (imageCount >= IMAGE_ANNOTATION_LIMIT) continue;
      imageCount += 1;
    }
    out.push(item);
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
  const fontSize = clamp(annotation?.fontSize ?? TEXT_SIZE, TEXT_SIZE_RANGE[0], TEXT_SIZE_RANGE[1]);
  const scaleX = clamp(annotation?.scaleX ?? 1, SCALE_RANGE[0], SCALE_RANGE[1]);
  const scaleY = clamp(annotation?.scaleY ?? 1, SCALE_RANGE[0], SCALE_RANGE[1]);
  const x = clamp(annotation?.x, 0, 1);
  const y = clamp(annotation?.y, 0, 1);
  const maxWidth = Math.max(fontSize * 2, 1 - x - 0.02) / scaleX;
  const lines = estimateWrappedLines(annotation?.text || '', fontSize, maxWidth);
  let width = 0;
  for (const line of lines) width = Math.max(width, estimateLineWidth(line, fontSize));
  width *= scaleX;
  const height = lines.length * fontSize * 1.32 * scaleY;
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
  if (annotation.type === 'arrow') {
    const x1 = clamp(annotation.x1, 0, 1);
    const x2 = clamp(annotation.x2, 0, 1);
    const y1 = clamp(annotation.y1, 0, 1) * aspect;
    const y2 = clamp(annotation.y2, 0, 1) * aspect;
    const tolerance = Math.max((Number(annotation.width) || 0) / 2, radius);
    return distanceToSegment(px, py, x1, y1, x2, y2) <= tolerance;
  }
  if (annotation.type === 'rect' || annotation.type === 'ellipse' || annotation.type === 'mosaic' ||
    annotation.type === 'fill' || annotation.type === 'patch' || annotation.type === 'sticker') {
    const x = clamp(annotation.x, 0, 1);
    const y = clamp(annotation.y, 0, 1) * aspect;
    const w = clamp(annotation.w, 0, 1);
    const h = clamp(annotation.h, 0, 1) * aspect;
    if (!(w > 0) || !(h > 0)) return false;
    const tolerance = Math.max((Number(annotation.width) || 0) / 2, radius);
    return px >= x - tolerance && px <= x + w + tolerance &&
      py >= y - tolerance && py <= y + h + tolerance;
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
  const fontSize = clamp(annotation.fontSize ?? TEXT_SIZE, TEXT_SIZE_RANGE[0], TEXT_SIZE_RANGE[1]);
  const sizePx = Math.max(8, fontSize * width);
  const scaleX = clamp(annotation.scaleX ?? 1, SCALE_RANGE[0], SCALE_RANGE[1]);
  const scaleY = clamp(annotation.scaleY ?? 1, SCALE_RANGE[0], SCALE_RANGE[1]);
  const x = clamp(annotation.x, 0, 1) * width;
  const y = clamp(annotation.y, 0, 1) * height;
  ctx.save();
  // 与控制器一致：以落点为原点再按拉伸倍数缩放，横向、纵向变形各自生效
  ctx.translate(x, y);
  ctx.scale(scaleX, scaleY);
  ctx.font = `${sizePx}px ${FONT_STACK}`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  const maxWidth = Math.max(sizePx * 2, width - x - width * 0.02);
  const lines = wrapLines(ctx, annotation.text, maxWidth / Math.max(0.01, scaleX));
  const lineHeight = sizePx * 1.32;
  const halo = Math.max(2, sizePx * 0.26);
  lines.forEach((line, index) => {
    if (!line) return;
    const lineY = index * lineHeight;
    ctx.lineWidth = halo;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.strokeText(line, 0, lineY);
    ctx.fillStyle = annotation.color;
    ctx.fillText(line, 0, lineY);
  });
  ctx.restore();
}

function drawArrow(ctx, annotation, width, height) {
  const x1 = clamp(annotation.x1, 0, 1) * width;
  const y1 = clamp(annotation.y1, 0, 1) * height;
  const x2 = clamp(annotation.x2, 0, 1) * width;
  const y2 = clamp(annotation.y2, 0, 1) * height;
  const lineWidth = Math.max(1, (Number(annotation.width) || SHAPE_WIDTH) * width);
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const head = Math.max(lineWidth * 4, 12);
  ctx.save();
  ctx.strokeStyle = annotation.color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2 - head * Math.cos(angle - Math.PI / 7), y2 - head * Math.sin(angle - Math.PI / 7));
  ctx.lineTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 7), y2 - head * Math.sin(angle + Math.PI / 7));
  ctx.stroke();
  ctx.restore();
}

function drawShape(ctx, annotation, width, height) {
  const x = clamp(annotation.x, 0, 1) * width;
  const y = clamp(annotation.y, 0, 1) * height;
  const w = clamp(annotation.w, 0, 1) * width;
  const h = clamp(annotation.h, 0, 1) * height;
  if (!(w > 0) || !(h > 0)) return;
  const lineWidth = Math.max(1, (Number(annotation.width) || SHAPE_WIDTH) * width);
  ctx.save();
  ctx.strokeStyle = annotation.color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  if (annotation.type === 'ellipse') {
    ctx.ellipse(x + w / 2, y + h / 2, Math.max(0.5, w / 2), Math.max(0.5, h / 2), 0, 0, Math.PI * 2);
  } else {
    ctx.rect(x, y, w, h);
  }
  ctx.stroke();
  ctx.restore();
}

function drawFill(ctx, annotation, width, height) {
  const x = clamp(annotation.x, 0, 1) * width;
  const y = clamp(annotation.y, 0, 1) * height;
  const w = clamp(annotation.w, 0, 1) * width;
  const h = clamp(annotation.h, 0, 1) * height;
  if (!(w > 0) || !(h > 0)) return;
  ctx.save();
  ctx.fillStyle = annotation.color;
  ctx.fillRect(x, y, w, h);
  ctx.restore();
}

/** 取不到像素（例如跨域画布）时退回实心遮挡块，至少把敏感内容盖住 */
function drawMosaic(ctx, annotation, width, height) {
  const x = Math.round(clamp(annotation.x, 0, 1) * width);
  const y = Math.round(clamp(annotation.y, 0, 1) * height);
  const w = Math.round(clamp(annotation.w, 0, 1) * width);
  const h = Math.round(clamp(annotation.h, 0, 1) * height);
  if (w < 1 || h < 1) return;
  const block = Math.max(4, Math.round(Math.min(width, height) / 110));
  if (typeof ctx.getImageData === 'function' && typeof ctx.putImageData === 'function') {
    try {
      const image = ctx.getImageData(x, y, w, h);
      const data = image.data;
      for (let by = 0; by < h; by += block) {
        for (let bx = 0; bx < w; bx += block) {
          const bw = Math.min(block, w - bx);
          const bh = Math.min(block, h - by);
          let red = 0;
          let green = 0;
          let blue = 0;
          let alpha = 0;
          let count = 0;
          for (let py = 0; py < bh; py += 1) {
            for (let px = 0; px < bw; px += 1) {
              const at = ((by + py) * w + (bx + px)) * 4;
              red += data[at];
              green += data[at + 1];
              blue += data[at + 2];
              alpha += data[at + 3];
              count += 1;
            }
          }
          if (!count) continue;
          red = Math.round(red / count);
          green = Math.round(green / count);
          blue = Math.round(blue / count);
          alpha = Math.round(alpha / count);
          for (let py = 0; py < bh; py += 1) {
            for (let px = 0; px < bw; px += 1) {
              const at = ((by + py) * w + (bx + px)) * 4;
              data[at] = red;
              data[at + 1] = green;
              data[at + 2] = blue;
              data[at + 3] = alpha;
            }
          }
        }
      }
      ctx.putImageData(image, x, y);
      return;
    } catch {
      // 读不到像素时继续走下面的遮挡块兜底
    }
  }
  ctx.save();
  ctx.fillStyle = 'rgba(28, 30, 33, 0.96)';
  ctx.fillRect(x, y, w, h);
  ctx.restore();
}

/**
 * 把批注画到任意 canvas 上下文：覆盖层与导出图片共用这一套绘制。
 * 抠图片段与贴图需要异步解码图片，这里跳过；完整合成走标注控制器的 composeCanvas。
 */
export function drawAnnotations(ctx, annotations, width, height) {
  if (!ctx || !Array.isArray(annotations) || !width || !height) return;
  ctx.save();
  for (const annotation of annotations) {
    if (!annotation) continue;
    if (annotation.type === 'text') {
      drawText(ctx, annotation, width, height);
      continue;
    }
    if (annotation.type === 'arrow') {
      drawArrow(ctx, annotation, width, height);
      continue;
    }
    if (annotation.type === 'rect' || annotation.type === 'ellipse') {
      drawShape(ctx, annotation, width, height);
      continue;
    }
    if (annotation.type === 'fill') {
      drawFill(ctx, annotation, width, height);
      continue;
    }
    if (annotation.type === 'mosaic') {
      drawMosaic(ctx, annotation, width, height);
      continue;
    }
    if (annotation.type === 'patch' || annotation.type === 'sticker') continue;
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

/**
 * 归一化批注 → 控制器操作（像素坐标）。
 * 控制器内部一切按像素算，PDF 阅读页固定用参考宽度换算，缩放时只改显示变换。
 */
export function toPixelOps(annotations, width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Array.isArray(annotations) || !(w > 0) || !(h > 0)) return [];
  const ops = [];
  for (const item of sanitizeAnnotations(annotations)) {
    if (item.type === 'pen' || item.type === 'highlighter') {
      ops.push({
        id: item.id,
        tool: item.type,
        color: item.color,
        size: item.width * w,
        points: item.points.map(([x, y]) => ({ x: x * w, y: y * h }))
      });
      continue;
    }
    if (item.type === 'text') {
      ops.push({
        id: item.id,
        tool: 'text',
        x: item.x * w,
        y: item.y * h,
        text: item.text,
        size: item.fontSize * w,
        color: item.color,
        scaleX: item.scaleX,
        scaleY: item.scaleY
      });
      continue;
    }
    if (item.type === 'arrow') {
      ops.push({
        id: item.id,
        tool: 'arrow',
        color: item.color,
        size: item.width * w,
        x1: item.x1 * w,
        y1: item.y1 * h,
        x2: item.x2 * w,
        y2: item.y2 * h
      });
      continue;
    }
    if (item.type === 'rect' || item.type === 'ellipse') {
      ops.push({
        id: item.id,
        tool: item.type,
        color: item.color,
        size: item.width * w,
        x: item.x * w,
        y: item.y * h,
        w: item.w * w,
        h: item.h * h
      });
      continue;
    }
    if (item.type === 'mosaic') {
      ops.push({
        id: item.id,
        tool: 'mosaic',
        x: item.x * w,
        y: item.y * h,
        w: item.w * w,
        h: item.h * h
      });
      continue;
    }
    if (item.type === 'fill') {
      ops.push({
        id: item.id,
        tool: 'fill',
        color: item.color,
        x: item.x * w,
        y: item.y * h,
        w: item.w * w,
        h: item.h * h
      });
      continue;
    }
    if (item.type === 'patch') {
      ops.push({
        id: item.id,
        tool: 'patch',
        x: item.x * w,
        y: item.y * h,
        w: item.w * w,
        h: item.h * h,
        sx: item.sx * w,
        sy: item.sy * h,
        sw: item.sw * w,
        sh: item.sh * h,
        pad: item.pad * w,
        snapData: item.snapData
      });
      continue;
    }
    if (item.type === 'sticker') {
      ops.push({
        id: item.id,
        tool: 'sticker',
        x: item.x * w,
        y: item.y * h,
        w: item.w * w,
        h: item.h * h,
        aspect: item.aspect,
        srcW: item.srcW,
        srcH: item.srcH,
        data: item.data
      });
    }
  }
  return ops;
}

/**
 * 控制器操作（像素坐标）→ 归一化批注，写入 IndexedDB 前统一走一遍校验。
 * 生成 id 优先沿用操作自带的，保证同一份数据的 id 在来回转换时稳定。
 */
export function fromPixelOps(ops, width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Array.isArray(ops) || !(w > 0) || !(h > 0)) return [];
  const out = [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const id = typeof op.id === 'string' && op.id ? op.id : newId();
    if (op.tool === 'pen' || op.tool === 'highlighter') {
      const points = Array.isArray(op.points)
        ? op.points.map((point) => [Number(point?.x) / w, Number(point?.y) / h])
        : [];
      out.push({ id, type: op.tool, color: op.color, width: Number(op.size) / w, points });
      continue;
    }
    if (op.tool === 'text') {
      out.push({
        id,
        type: 'text',
        color: op.color,
        x: Number(op.x) / w,
        y: Number(op.y) / h,
        fontSize: Number(op.size) / w,
        scaleX: op.scaleX,
        scaleY: op.scaleY,
        text: op.text
      });
      continue;
    }
    if (op.tool === 'arrow') {
      out.push({
        id,
        type: 'arrow',
        color: op.color,
        width: Number(op.size) / w,
        x1: Number(op.x1) / w,
        y1: Number(op.y1) / h,
        x2: Number(op.x2) / w,
        y2: Number(op.y2) / h
      });
      continue;
    }
    if (op.tool === 'rect' || op.tool === 'ellipse') {
      out.push({
        id,
        type: op.tool,
        color: op.color,
        width: Number(op.size) / w,
        x: Number(op.x) / w,
        y: Number(op.y) / h,
        w: Number(op.w) / w,
        h: Number(op.h) / h
      });
      continue;
    }
    if (op.tool === 'mosaic') {
      out.push({
        id,
        type: 'mosaic',
        x: Number(op.x) / w,
        y: Number(op.y) / h,
        w: Number(op.w) / w,
        h: Number(op.h) / h
      });
      continue;
    }
    if (op.tool === 'fill') {
      out.push({
        id,
        type: 'fill',
        color: op.color,
        x: Number(op.x) / w,
        y: Number(op.y) / h,
        w: Number(op.w) / w,
        h: Number(op.h) / h
      });
      continue;
    }
    if (op.tool === 'patch') {
      out.push({
        id,
        type: 'patch',
        x: Number(op.x) / w,
        y: Number(op.y) / h,
        w: Number(op.w) / w,
        h: Number(op.h) / h,
        sx: Number(op.sx) / w,
        sy: Number(op.sy) / h,
        sw: Number(op.sw) / w,
        sh: Number(op.sh) / h,
        pad: Number(op.pad) / w,
        snapData: op.snapData
      });
      continue;
    }
    if (op.tool === 'sticker') {
      out.push({
        id,
        type: 'sticker',
        x: Number(op.x) / w,
        y: Number(op.y) / h,
        w: Number(op.w) / w,
        h: Number(op.h) / h,
        aspect: op.aspect,
        srcW: op.srcW,
        srcH: op.srcH,
        data: op.data
      });
    }
  }
  return sanitizeAnnotations(out);
}
