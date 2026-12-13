/**
 * GitHub 图片预览的纯函数
 *
 * 内容脚本不能用 ES Module，这里写成挂到全局的经典脚本：
 * 1. manifest 先加载本文件，再加载 github-image-preview.js，后者从 globalThis 取用；
 * 2. Node 单元测试用 vm 运行同一份文件并取 module.exports，
 *    避免把判定逻辑复制两份、改一处漏一处。
 *
 * 只放与 DOM 无关的计算：地址判定、文件名、适应比例、缩放锚点、平移边界。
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
    formatPercent
  };

  root.RuleBoxImagePreviewCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
