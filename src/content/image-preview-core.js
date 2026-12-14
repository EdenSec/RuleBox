/**
 * GitHub 图片预览的纯函数
 *
 * 内容脚本不能用 ES Module，这里写成挂到全局的经典脚本：
 * 1. manifest 先加载本文件，再加载 github-image-preview.js，后者从 globalThis 取用；
 * 2. Node 单元测试用 vm 运行同一份文件并取 module.exports，
 *    避免把判定逻辑复制两份、改一处漏一处。
 *
 * 主要放与 DOM 无关的计算：地址判定、文件名、适应比例、缩放锚点、平移边界、
 * 文字层的框选命中与文本拼接；另有两个跑在浏览器里的文字层辅助函数
 * （按字符裁剪选区、词框命中留白），两处查看器共用，避免各写一份。
 */

(function (root) {
  'use strict';

  const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
  const ROOT_HOSTS = new Set([
    'raw.githubusercontent.com',
    'private-user-images.githubusercontent.com',
    'camo.githubusercontent.com',
    'objects.githubusercontent.com',
    'user-images.githubusercontent.com'
  ]);
  const FALLBACK_NAME = 'image';
  const MAX_NAME_LENGTH = 120;

  function toUrl(value, base) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return null;
    try {
      return new URL(text, base || 'https://github.com/');
    } catch {
      return null;
    }
  }

  /** 地址本身是不是一张图片（只看路径后缀，查询串与锚点不影响） */
  function isImageUrl(value, base) {
    const url = toUrl(value, base);
    return Boolean(url) && IMAGE_EXT_RE.test(url.pathname);
  }

  /** 后缀像图片、并且确实是图片文件本身（GitHub 的 blob 页只是网页） */
  function isDirectImageUrl(value, base) {
    const url = toUrl(value, base);
    if (!url || !IMAGE_EXT_RE.test(url.pathname)) return false;
    if (url.hostname === 'github.com' || url.hostname === 'gist.github.com') {
      if (/^\/[^/]+\/[^/]+\/blob\//.test(url.pathname)) return false;
    }
    return true;
  }

  /** GitHub 的图片 CDN 与用户附件域 */
  function isImageHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    if (!host) return false;
    return ROOT_HOSTS.has(host) || host.endsWith('.githubusercontent.com');
  }

  /**
   * 点击图片时要不要接管。
   * 只接管「本来就是在看这张图」的链接：图片直链、GitHub 的附件 / blob / raw 页。
   * 徽章、Logo 这类指向站点首页或文档的外链保持原生跳转，避免把正常链接弄坏。
   */
  function shouldInterceptAnchor(anchorHref, pageUrl) {
    const href = typeof anchorHref === 'string' ? anchorHref.trim() : '';
    if (!href) return true;
    if (href.startsWith('#')) return true;
    const target = toUrl(href, pageUrl);
    if (!target) return false;
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return false;
    if (isImageUrl(target.href)) return true;
    if (isImageHost(target.hostname)) return true;
    const page = toUrl(pageUrl);
    if (page && page.hostname === target.hostname) {
      return /\/(?:blob|raw|user-attachments)\//.test(target.pathname);
    }
    return false;
  }

  /**
   * 原图地址：优先用图片型外链（可能比页面里渲染的更大），
   * 其次用浏览器实际加载的 currentSrc；blob 页面不是图片，不能当原图。
   */
  function chooseOriginalUrl(input) {
    const pageUrl = input?.pageUrl;
    const anchorHref = typeof input?.anchorHref === 'string' ? input.anchorHref : '';
    if (anchorHref && isDirectImageUrl(anchorHref, pageUrl)) {
      const url = toUrl(anchorHref, pageUrl);
      if (url) return url.href;
    }
    const current = typeof input?.currentSrc === 'string' ? input.currentSrc : '';
    if (current) return current;
    return typeof input?.src === 'string' ? input.src : '';
  }

  /** 从地址取一个能落盘的文件名，去掉路径、查询串与非法字符 */
  function fileNameFromUrl(value, fallback) {
    const url = toUrl(value);
    let name = '';
    if (url) {
      const segments = url.pathname.split('/').filter(Boolean);
      name = segments.length ? segments[segments.length - 1] : '';
      try {
        name = decodeURIComponent(name);
      } catch {
        /* 编码不合法时保留原样 */
      }
    }
    name = name
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
      .replace(/^\.+/, '')
      .trim();
    if (!name) {
      name = String(fallback || '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
        .replace(/^\.+/, '')
        .trim();
    }
    if (!name) name = FALLBACK_NAME;
    return name.slice(0, MAX_NAME_LENGTH);
  }

  function rotatedSize(imageWidth, imageHeight, rotation) {
    const width = Number(imageWidth) > 0 ? Number(imageWidth) : 0;
    const height = Number(imageHeight) > 0 ? Number(imageHeight) : 0;
    const swapped = normalizeRotation(rotation) % 180 !== 0;
    return swapped ? { width: height, height: width } : { width, height };
  }

  /** 适应窗口的比例：小图最多放大 maxUpscale 倍，避免图标被拉成马赛克 */
  function fitScale(input) {
    const width = Number(input?.imageWidth) || 0;
    const height = Number(input?.imageHeight) || 0;
    const viewWidth = Number(input?.viewportWidth) || 0;
    const viewHeight = Number(input?.viewportHeight) || 0;
    if (width <= 0 || height <= 0 || viewWidth <= 0 || viewHeight <= 0) return 1;
    const size = rotatedSize(width, height, input?.rotation);
    const maxUpscale = Number(input?.maxUpscale) > 0 ? Number(input.maxUpscale) : 2;
    const fit = Math.min(viewWidth / size.width, viewHeight / size.height, maxUpscale);
    return fit > 0 ? fit : 1;
  }

  function clampScale(value, min, max) {
    const low = Number(min) > 0 ? Number(min) : 0.05;
    const high = Number(max) > low ? Number(max) : Math.max(low, 1);
    const scale = Number(value);
    if (!Number.isFinite(scale)) return low;
    return Math.min(high, Math.max(low, scale));
  }

  /**
   * 以某个屏幕点为锚缩放：缩放前后，该点下方的图像内容保持不动。
   * pointX / pointY 是相对图片容器中心的屏幕坐标；rotation 与 CSS 的顺时针角度一致。
   */
  function zoomAtPoint(input) {
    const scale = Number(input?.scale) > 0 ? Number(input.scale) : 1;
    const nextScale = Number(input?.nextScale) > 0 ? Number(input.nextScale) : scale;
    const tx = Number(input?.tx) || 0;
    const ty = Number(input?.ty) || 0;
    const pointX = Number(input?.pointX) || 0;
    const pointY = Number(input?.pointY) || 0;
    const rad = (normalizeRotation(input?.rotation) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    // 屏幕位移 → 去旋转 → 图像本地坐标，再按新比例缩放并转回屏幕
    const dx = pointX - tx;
    const dy = pointY - ty;
    const localX = dx * cos + dy * sin;
    const localY = -dx * sin + dy * cos;
    const ratio = nextScale / scale;
    const anchorX = (localX * cos - localY * sin) * ratio;
    const anchorY = (localX * sin + localY * cos) * ratio;
    return {
      scale: nextScale,
      tx: pointX - anchorX,
      ty: pointY - anchorY
    };
  }

  /** 平移边界：图比容器小时居中不动，比容器大时最多推到边缘 */
  function clampTranslate(input) {
    const scale = Number(input?.scale) > 0 ? Number(input.scale) : 1;
    const size = rotatedSize(input?.imageWidth, input?.imageHeight, input?.rotation);
    const viewWidth = Number(input?.viewportWidth) || 0;
    const viewHeight = Number(input?.viewportHeight) || 0;
    const margin = Number(input?.margin) > 0 ? Number(input.margin) : 0;
    const maxX = Math.max(0, (size.width * scale - viewWidth) / 2 + margin);
    const maxY = Math.max(0, (size.height * scale - viewHeight) / 2 + margin);
    const tx = Number(input?.tx) || 0;
    const ty = Number(input?.ty) || 0;
    return {
      // + 0 把 -0 归一成 0，避免断言与序列化时出现 -0
      tx: Math.min(maxX, Math.max(-maxX, tx)) + 0,
      ty: Math.min(maxY, Math.max(-maxY, ty)) + 0
    };
  }

  /** 索引夹取：到第一张 / 最后一张就停住，不绕圈，方向键行为可预期 */
  function nextIndex(index, length, delta) {
    const total = Math.floor(Number(length) || 0);
    if (total <= 0) return 0;
    const current = Math.floor(Number(index) || 0);
    const step = Number(delta) || 0;
    return Math.min(total - 1, Math.max(0, current + step));
  }

  function stepScale(value, direction) {
    const scale = Number(value) > 0 ? Number(value) : 1;
    const factor = Number(direction) < 0 ? 1 / 1.25 : 1.25;
    return scale * factor;
  }

  function normalizeRotation(value) {
    const degrees = Math.round((Number(value) || 0) / 90) * 90;
    return ((degrees % 360) + 360) % 360;
  }

  function formatPercent(scale) {
    const value = Number(scale);
    if (!Number.isFinite(value) || value <= 0) return '100%';
    return `${Math.round(value * 100)}%`;
  }

  /* ------------------------------------------------------------------ */
  /* 图片文字层                                                          */
  /* 文字框、坐标统一用相对整张图的 0~1 比例，与图片显示尺寸、缩放无关。      */
  /* ------------------------------------------------------------------ */

  const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
  /** 这些标点前面不加空格，否则中文里会出现「你好 ，世界」 */
  const NO_SPACE_HEAD = /^[，。、；：！？）》」』】…—·%]/;
  /** 这些标点后面不加空格 */
  const NO_SPACE_TAIL = /[（《「『【]$/;

  function clamp01(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return Math.min(1, Math.max(0, number));
  }

  /** 两个点围成的选区，允许反向拖拽，结果夹在图片范围内 */
  function ocrRectFromPoints(from, to) {
    const x1 = clamp01(from?.x);
    const y1 = clamp01(from?.y);
    const x2 = clamp01(to?.x);
    const y2 = clamp01(to?.y);
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      w: Math.abs(x2 - x1),
      h: Math.abs(y2 - y1)
    };
  }

  function boxOf(word) {
    return {
      x: Number(word?.x) || 0,
      y: Number(word?.y) || 0,
      w: Math.max(0, Number(word?.w) || 0),
      h: Math.max(0, Number(word?.h) || 0)
    };
  }

  /** 点是否落在某个词上；pad 是相对整图的比例，手指点选时留一点容错 */
  function ocrPickAt(lines, point, pad = 0.004) {
    const list = Array.isArray(lines) ? lines : [];
    const px = clamp01(point?.x);
    const py = clamp01(point?.y);
    const margin = Math.max(0, Number(pad) || 0);
    for (let li = 0; li < list.length; li += 1) {
      const words = Array.isArray(list[li]?.words) ? list[li].words : [];
      for (let wi = 0; wi < words.length; wi += 1) {
        const box = boxOf(words[wi]);
        if (
          px >= box.x - margin && px <= box.x + box.w + margin &&
          py >= box.y - margin && py <= box.y + box.h + margin
        ) {
          return { line: li, word: wi };
        }
      }
    }
    return null;
  }

  function ocrLinePicks(lines, lineIndex) {
    const index = Math.floor(Number(lineIndex));
    const words = Array.isArray(lines?.[index]?.words) ? lines[index].words : [];
    return words.map((_, wi) => ({ line: index, word: wi }));
  }

  function ocrAllPicks(lines) {
    const picks = [];
    const list = Array.isArray(lines) ? lines : [];
    list.forEach((line, li) => {
      const words = Array.isArray(line?.words) ? line.words : [];
      words.forEach((_, wi) => picks.push({ line: li, word: wi }));
    });
    return picks;
  }

  /** 选区内覆盖到一定比例的词才算选中，避免只擦到边就算进去 */
  function ocrPicksInRect(lines, rect, minOverlap = 0.4) {
    const list = Array.isArray(lines) ? lines : [];
    const area = ocrRectFromPoints(
      { x: rect?.x, y: rect?.y },
      { x: (Number(rect?.x) || 0) + (Number(rect?.w) || 0), y: (Number(rect?.y) || 0) + (Number(rect?.h) || 0) }
    );
    const threshold = Math.min(0.95, Math.max(0.05, Number(minOverlap) || 0.4));
    const picks = [];
    if (area.w <= 0 || area.h <= 0) return picks;

    list.forEach((line, li) => {
      const words = Array.isArray(line?.words) ? line.words : [];
      words.forEach((word, wi) => {
        const box = boxOf(word);
        const own = box.w * box.h;
        if (own <= 0) return;
        const overlapW = Math.min(area.x + area.w, box.x + box.w) - Math.max(area.x, box.x);
        const overlapH = Math.min(area.y + area.h, box.y + box.h) - Math.max(area.y, box.y);
        if (overlapW <= 0 || overlapH <= 0) return;
        if ((overlapW * overlapH) / own >= threshold) picks.push({ line: li, word: wi });
      });
    });
    return picks;
  }

  function shouldJoinWithSpace(previous, next) {
    if (!previous || !next) return false;
    const tail = previous.slice(-1);
    const head = next.slice(0, 1);
    if (NO_SPACE_TAIL.test(previous) || NO_SPACE_HEAD.test(next)) return false;
    // 中英文混排：两侧都是中文就不加空格，都是西文才加
    if (CJK_RE.test(tail) || CJK_RE.test(head)) return false;
    return true;
  }

  /** 两个词框的垂直重叠比例，分母取较矮的一方 */
  function verticalOverlapRatio(a, b) {
    const top = Math.max(Number(a?.y) || 0, Number(b?.y) || 0);
    const bottom = Math.min(
      (Number(a?.y) || 0) + Math.max(0, Number(a?.h) || 0),
      (Number(b?.y) || 0) + Math.max(0, Number(b?.h) || 0)
    );
    if (bottom <= top) return 0;
    const own = Math.min(Math.max(0, Number(a?.h) || 0), Math.max(0, Number(b?.h) || 0));
    return own > 0 ? (bottom - top) / own : 0;
  }

  /**
   * 按词框实际位置重新分「逻辑行」。
   *
   * 引擎给的行是按版面分析切的，同一行里的两段内容（例如消息和时间戳、
   * 头像旁的名字和下面的说明）偶尔会被并进一行，复制出来就成了
   * 「重新编辑＋人名」这种连写。这里不看引擎的行号，只看框的位置：
   * 垂直方向重叠过半才算同一行，其余另起一行。返回与入参同序的行号。
   */
  function assignRows(items, options = {}) {
    const list = Array.isArray(items) ? items : [];
    const ratio = Number(options?.overlap);
    const threshold = ratio > 0 && ratio <= 1 ? ratio : 0.5;
    const order = list
      .map((item, at) => ({
        at,
        y: Number(item?.y) || 0,
        h: Math.max(1, Number(item?.h) || 1)
      }))
      .sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
    const rows = new Array(list.length).fill(0);
    let current = -1;
    let box = null;
    for (const entry of order) {
      const item = { y: entry.y, h: entry.h };
      if (!box || verticalOverlapRatio(box, item) < threshold) {
        current += 1;
        box = { y: item.y, h: item.h };
      } else {
        const top = Math.min(box.y, item.y);
        const bottom = Math.max(box.y + box.h, item.y + item.h);
        box = { y: top, h: bottom - top };
      }
      rows[entry.at] = current;
    }
    return rows;
  }

  /**
   * 同一个逻辑行里两个词之间要不要补空格。
   * 中文之间本来就不空格（哪怕原图里字距宽一点，多半是排版留白），
   * 中英交界处按中文排版惯例补一个空格；西文单词之间一律补。
   * @param {string} previous 前面已拼进结果的文本
   * @param {string} next 当前词
   * @param {number} gap 两个词框之间的水平间隙（图片像素）
   * @param {number} size 参考字号（取两个词框较矮的高度，图片像素）
   */
  function needsSpace(previous, next, gap, size) {
    const prev = String(previous || '');
    const value = String(next || '');
    if (!prev || !value) return false;
    if (NO_SPACE_TAIL.test(prev) || NO_SPACE_HEAD.test(value)) return false;
    const tailCjk = CJK_RE.test(prev.slice(-1));
    const headCjk = CJK_RE.test(value.slice(0, 1));
    const unit = Math.max(1, Number(size) || 1);
    const distance = Math.max(0, Number(gap) || 0);
    if (tailCjk && headCjk) {
      // 中文字对字不空格；只有拉开一整个字宽以上（表格分栏）才当两段处理
      return distance >= unit * 1.2;
    }
    // 中英交界与西文单词之间补空格，中文排版本来就该有这道缝
    return true;
  }

  function pickKey(pick) {
    return `${Number(pick?.line)}:${Number(pick?.word)}`;
  }

  /**
   * 把选中的词拼成可直接粘贴的文本：
   * 按行分组、组内按横坐标排序，中文不加空格，西文单词之间补空格。
   */
  function ocrComposeText(lines, picks) {
    const list = Array.isArray(lines) ? lines : [];
    const selected = new Set((Array.isArray(picks) ? picks : []).map(pickKey));
    if (!selected.size) return '';

    const output = [];
    list.forEach((line, li) => {
      const words = Array.isArray(line?.words) ? line.words : [];
      const chosen = words
        .map((word, wi) => ({ word, wi }))
        .filter(({ wi }) => selected.has(`${li}:${wi}`))
        .sort((a, b) => (Number(a.word?.x) || 0) - (Number(b.word?.x) || 0))
        .map(({ word }) => String(word?.text || '').trim())
        .filter(Boolean);
      if (!chosen.length) return;

      let text = chosen[0];
      for (let i = 1; i < chosen.length; i += 1) {
        text += shouldJoinWithSpace(chosen[i - 1], chosen[i]) ? ` ${chosen[i]}` : chosen[i];
      }
      output.push(text);
    });

    return output.join('\n').trim();
  }

  /* ------------------------------------------------------------------ */
  /* 文字层的点击与划选手感                                               */
  /* ------------------------------------------------------------------ */

  /** 词框上下留白（单位：图片原始像素） */
  const HIT_TARGET_PX = 16;

  /**
   * 透明文字块的上下命中留白。
   * 截图在适应窗口时只有两成多，一行字在屏幕上可能不到三像素，
   * 直接按文字大小接事件基本点不中；按当前缩放把命中高度补到十几个屏幕像素，
   * 同时不超过相邻行间隙的一半，避免点这一行却选中上一行。
   */
  function wordHitPad(input) {
    const height = Math.max(0, Number(input?.height) || 0);
    const lineGap = Math.max(0, Number(input?.lineGap) || 0);
    const scale = Number(input?.scale) > 0 ? Number(input.scale) : 1;
    const target = Number(input?.targetPx) > 0 ? Number(input.targetPx) : HIT_TARGET_PX;
    // 目标命中高度换算回图片坐标；行距不够就只留到行距为止
    const wantHeight = target / scale;
    const allowed = lineGap > 0 ? Math.min(wantHeight, lineGap) : wantHeight;
    if (allowed <= height) return 0;
    return Math.min((allowed - height) / 2, 24);
  }

  /** 词框左右留白：比上下保守，横向相邻的词挨得近，留太多会串词 */
  function wordHitPadX(scale) {
    const value = Number(scale) > 0 ? Number(scale) : 1;
    return Math.min(10, Math.max(2, 4 / value));
  }

  /**
   * 把原生选区的矩形整理成高亮块：去掉零面积碎片，上下各收一点。
   * 原生 ::selection 的高度是整个行框，压在扫描件上会显得又粗又糊；
   * 收掉 8% 左右、配上圆角，视觉上才像贴着文字，不像一大块色板。
   */
  function selectionBoxes(rects, options = {}) {
    const inset = Math.min(0.3, Math.max(0, Number(options?.insetRatio ?? 0.08) || 0));
    const list = [];
    for (const rect of rects || []) {
      const width = Number(rect?.width) || 0;
      const height = Number(rect?.height) || 0;
      if (width < 0.5 || height < 0.5) continue;
      const pad = height * inset;
      list.push({
        left: Number(rect.left) || 0,
        top: (Number(rect.top) || 0) + pad,
        width,
        height: Math.max(1, height - pad * 2)
      });
    }
    return list;
  }

  /**
   * 选区与某个词框的字符级交集：只取真正划到的那几个字。
   * 之前按「节点是否与选区相交」整词取用，划 "Alice" 会把同一块里的
   * "Alice Wang" 整段复制出去；按字符裁剪后，划一半就只复制一半。
   */
  function clipWordText(range, node) {
    const text = String(node?.textContent || '');
    if (!text || !range) return '';
    const ownerDocument = node.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!ownerDocument) return '';
    if (typeof range.intersectsNode === 'function' && !range.intersectsNode(node)) return '';

    const nodeRange = ownerDocument.createRange();
    nodeRange.selectNodeContents(node);
    const startToStart = typeof Range !== 'undefined' ? Range.START_TO_START : 0;
    const endToEnd = typeof Range !== 'undefined' ? Range.END_TO_END : 2;
    // 整个词都被划到：不用逐字判断
    if (
      range.compareBoundaryPoints(startToStart, nodeRange) <= 0 &&
      range.compareBoundaryPoints(endToEnd, nodeRange) >= 0
    ) {
      return text;
    }

    const textNode = node.firstChild;
    if (!textNode || textNode.nodeType !== 3) return text;
    const total = textNode.data.length;
    let start = -1;
    let end = -1;
    for (let offset = 0; offset <= total; offset += 1) {
      if (!range.isPointInRange(textNode, offset)) continue;
      if (start < 0) start = offset;
      end = offset;
    }
    if (start < 0 || end <= start) return '';
    return textNode.data.slice(start, end);
  }

  /* ------------------------------------------------------------------ */
  /* 图片标注                                                            */
  /* 标注层与图片共用同一串 CSS transform，坐标统一用图片原始像素。          */
  /* ------------------------------------------------------------------ */

  function clampRange(value, low, high) {
    const number = Number(value);
    if (!Number.isFinite(number)) return low;
    return Math.min(high, Math.max(low, number));
  }

  /**
   * 屏幕点换算成图片原始像素坐标。
   * 标注层已经缩放过，直接拿 boundingClientRect 换算在旋转后会偏，
   * 所以按「以图片中心为原点、先缩放再逆旋转」算回去。
   */
  function viewPointToImage(input) {
    const width = Math.max(1, Number(input?.imageWidth) || 1);
    const height = Math.max(1, Number(input?.imageHeight) || 1);
    const scale = Number(input?.scale) > 0 ? Number(input.scale) : 1;
    const rad = (normalizeRotation(input?.rotation) * Math.PI) / 180;
    const dx = (Number(input?.clientX) || 0) - (Number(input?.centerX) || 0);
    const dy = (Number(input?.clientY) || 0) - (Number(input?.centerY) || 0);
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const localX = (dx * cos + dy * sin) / scale;
    const localY = (-dx * sin + dy * cos) / scale;
    return {
      x: clampRange(localX + width / 2, 0, width),
      y: clampRange(localY + height / 2, 0, height)
    };
  }

  /** 两个点围成的标注矩形，允许反向拖拽，结果夹在图片范围内 */
  function annotationRect(from, to, imageWidth, imageHeight) {
    const width = Math.max(1, Number(imageWidth) || 1);
    const height = Math.max(1, Number(imageHeight) || 1);
    const x1 = clampRange(from?.x, 0, width);
    const y1 = clampRange(from?.y, 0, height);
    const x2 = clampRange(to?.x, 0, width);
    const y2 = clampRange(to?.y, 0, height);
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      w: Math.abs(x2 - x1),
      h: Math.abs(y2 - y1)
    };
  }

  /** 马赛克的块大小：按图片短边取比例，大图小图看起来颗粒感一致 */
  function mosaicBlockSize(imageWidth, imageHeight) {
    const shortSide = Math.min(Math.max(1, Number(imageWidth) || 1), Math.max(1, Number(imageHeight) || 1));
    return Math.max(4, Math.round(shortSide / 110));
  }

  /** 线条粗细与字号也按短边走，缩放后在各尺寸的图上观感一致 */
  function annotationStrokeWidth(imageWidth, imageHeight) {
    const shortSide = Math.min(Math.max(1, Number(imageWidth) || 1), Math.max(1, Number(imageHeight) || 1));
    return Math.max(2, Math.round(shortSide * 0.005));
  }

  function annotationFontSize(imageWidth, imageHeight) {
    const shortSide = Math.min(Math.max(1, Number(imageWidth) || 1), Math.max(1, Number(imageHeight) || 1));
    return Math.max(12, Math.round(shortSide * 0.035));
  }

  const api = {
    isImageUrl,
    isDirectImageUrl,
    isImageHost,
    shouldInterceptAnchor,
    chooseOriginalUrl,
    fileNameFromUrl,
    rotatedSize,
    fitScale,
    clampScale,
    zoomAtPoint,
    clampTranslate,
    nextIndex,
    stepScale,
    normalizeRotation,
    formatPercent,
    ocrRectFromPoints,
    ocrPickAt,
    ocrLinePicks,
    ocrAllPicks,
    ocrPicksInRect,
    ocrComposeText,
    shouldJoinWithSpace,
    assignRows,
    needsSpace,
    wordHitPad,
    wordHitPadX,
    selectionBoxes,
    clipWordText,
    viewPointToImage,
    annotationRect,
    mosaicBlockSize,
    annotationStrokeWidth,
    annotationFontSize
  };

  root.RuleBoxImagePreviewCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
