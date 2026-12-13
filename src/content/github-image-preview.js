/**
 * GitHub Markdown 图片预览
 *
 * 背景：README、Issue、PR、Wiki、Gist 里的图片通常被 <a> 包着，
 * 点一下整页跳到图片地址或 blob 页，加载慢、还得后退回来。
 * 这个脚本就地接管这类点击，用一个轻量灯箱显示原图，不新增面板、不常驻按钮。
 *
 * 几个约束决定了这里的写法：
 * 1. 只在 github.com / gist.github.com 生效，未安装扩展的页面完全无感；
 * 2. 不做 MutationObserver：GitHub 是 SPA，内容会反复替换，
 *    直接在最外层做事件委托，点击时再取当前 DOM，路由切换不需要重新绑定；
 * 3. 页面有严格 CSP，样式全部走 github-image-preview.css，不写内联 <style>；
 *    界面用 DOM API 构建，不碰 innerHTML，避免 Trusted Types 页面直接抛错；
 * 4. 只接管「点开还是在看这张图」的链接，徽章、Logo 指向的外部页面保持原生跳转。
 */

(() => {
  'use strict';

  const core = globalThis.RuleBoxImagePreviewCore;
  if (!core) return;

  // 同一页面重复注入时不再挂第二套监听（例如扩展被重新加载）
  if (window.__rbGithubImagePreview) return;
  window.__rbGithubImagePreview = true;

  const HOST_ID = 'rb-gip-root';
  const SETTINGS_KEY = 'rb.settings';
  const CONTAINER_SELECTOR = '.markdown-body';
  const SKIP_SELECTOR = '.avatar, .avatar-user, .emoji, [data-testid="avatar"], a[data-hovercard-type="user"], [aria-hidden="true"]';
  const MIN_RENDER_SIZE = 24;
  const MAX_SCALE = 12;
  const MIN_SCALE = 0.05;
  const SWIPE_DISTANCE = 80;
  const DOUBLE_TAP_MS = 320;
  const ANIMATION_MS = 220;

  let enabled = false;
  let host = null;
  let refs = null;
  // 写进 html 的标记，便于在页面控制台确认内容脚本到底有没有注入
  const VERSION_TAG = (() => {
    try {
      return chrome.runtime.getManifest().version || 'on';
    } catch {
      return 'on';
    }
  })();

  let gallery = [];
  let index = 0;
  let open = false;
  let naturalWidth = 0;
  let naturalHeight = 0;
  let fit = 1;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let rotation = 0;

  let loadToken = 0;
  let pendingFlip = false;
  let flipRect = null;
  let animationTimer = 0;
  let resizeTimer = 0;
  let toastTimer = 0;

  let pointers = new Map();
  let drag = null;
  let pinch = null;
  let lastTap = 0;
  let lastDragEnd = 0;

  let previousFocus = null;
  let scrollLock = null;

  void boot();

  /* ------------------------------ 启动与开关 ------------------------------ */

  async function boot() {
    enabled = await readEnabled();
    syncEnabled();

    // 设置页改开关后，已打开的 GitHub 标签页立即生效，不必刷新
    try {
      chrome.storage?.onChanged?.addListener((changes, area) => {
        if (area !== 'local' || !changes?.[SETTINGS_KEY]) return;
        setEnabled(changes[SETTINGS_KEY].newValue?.features?.githubImagePreview !== false);
      });
    } catch {
      /* 没有 storage 权限时忽略，功能按默认值运行 */
    }

    // capture 阶段先于 GitHub 自己的处理；挂在 window 上，避免页面在 document
    // 捕获阶段先注册的处理器调用 stopImmediatePropagation 把我们的监听吃掉
    window.addEventListener('click', onClick, true);
    document.addEventListener('pointerover', onPointerOver, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
  }

  async function readEnabled() {
    try {
      const data = await chrome.storage.local.get(SETTINGS_KEY);
      return data?.[SETTINGS_KEY]?.features?.githubImagePreview !== false;
    } catch {
      // 读不到设置时按默认开启，避免存储异常把功能整体关掉
      return true;
    }
  }

  function setEnabled(value) {
    syncEnabled(Boolean(value));
    if (!enabled && open) closePreview(false);
  }

  function syncEnabled(next = enabled) {
    enabled = next;
    document.documentElement.classList.toggle('rb-gip-on', enabled);
    if (enabled) {
      document.documentElement.setAttribute('data-rb-gip', VERSION_TAG);
    } else {
      document.documentElement.removeAttribute('data-rb-gip');
      document.querySelectorAll('img.rb-gip-zoomable').forEach((img) => {
        img.classList.remove('rb-gip-zoomable');
      });
    }
  }

  /* ------------------------------ 页面接管 ------------------------------ */

  function onClick(event) {
    if (!enabled || event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(`#${HOST_ID}`)) return;

    const img = target.closest('img');
    if (!img || !isPreviewable(img)) return;

    const anchor = img.closest('a');
    const href = anchor ? anchor.getAttribute('href') : '';
    if (anchor && !core.shouldInterceptAnchor(href, location.href)) return;
    // Ctrl / Cmd / Shift 点击保留浏览器原生行为，方便需要时开新标签
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;

    event.preventDefault();
    event.stopPropagation();
    openFromImage(img);
  }

  function onPointerOver(event) {
    if (!enabled || open) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const img = target.closest('img');
    if (!img || img.closest(`#${HOST_ID}`) || !isPreviewable(img)) return;
    const anchor = img.closest('a');
    const href = anchor ? anchor.getAttribute('href') : '';
    const zoomable = !anchor || core.shouldInterceptAnchor(href, location.href);
    img.classList.toggle('rb-gip-zoomable', zoomable);
  }

  function isPreviewable(img) {
    if (!(img instanceof HTMLImageElement) || !img.isConnected) return false;
    if (img.classList.contains('rb-gip-thumb-img')) return false;
    if (img.closest(SKIP_SELECTOR)) return false;
    if (!img.closest(CONTAINER_SELECTOR)) return false;
    const src = img.currentSrc || img.src || '';
    if (!/^https?:\/\//i.test(src)) return false;
    // 表情、徽章、行内小图标不弹灯箱：点开也没有阅读价值，还会挡住外链
    const rect = img.getBoundingClientRect();
    if (rect.width < MIN_RENDER_SIZE || rect.height < MIN_RENDER_SIZE) return false;
    return true;
  }

  function buildItem(img) {
    const anchor = img.closest('a');
    const anchorHref = anchor ? anchor.getAttribute('href') : '';
    const previewUrl = img.currentSrc || img.src;
    const originalUrl = core.chooseOriginalUrl({
      currentSrc: previewUrl,
      src: img.getAttribute('src') || '',
      anchorHref,
      pageUrl: location.href
    });
    const alt = (img.alt || '').trim();
    return {
      element: img,
      previewUrl,
      originalUrl: originalUrl || previewUrl,
      alt,
      name: core.fileNameFromUrl(originalUrl || previewUrl, alt)
    };
  }

  /** 同屏多图按最近的 Markdown 容器分组，Issue 里每个评论各自成组 */
  function collectGallery(img) {
    const scope = img.closest(CONTAINER_SELECTOR) || document;
    const nodes = Array.from(scope.querySelectorAll('img')).filter(isPreviewable);
    if (!nodes.includes(img)) nodes.unshift(img);
    return nodes.map(buildItem);
  }

  function openFromImage(img) {
    const items = collectGallery(img);
    if (!items.length) return;
    const at = items.findIndex((item) => item.element === img);
    gallery = items;
    index = at < 0 ? 0 : at;
    flipRect = img.getBoundingClientRect();
    pendingFlip = true;
    buildUi();
    showPreview();
  }

  /* ------------------------------ 界面 ------------------------------ */

  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const child of [].concat(children || [])) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function icon(paths) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  const ICONS = {
    close: ['M5 5l10 10', 'M15 5L5 15'],
    plus: ['M10 5v10', 'M5 10h10'],
    minus: ['M5 10h10'],
    fit: ['M4 8V4h4', 'M16 12v4h-4', 'M4 4l5 5', 'M16 16l-5-5'],
    rotate: ['M16 10a6 6 0 1 1-2.2-4.6', 'M16 3.5V7h-3.5'],
    download: ['M10 3v9', 'M6.5 8.5 10 12l3.5-3.5', 'M4 16h12'],
    link: ['M8.5 11.5l3-3', 'M7.5 6.5 9 5a3 3 0 0 1 4.2 4.2l-1.5 1.5', 'M12.5 13.5 11 15a3 3 0 0 1-4.2-4.2l1.5-1.5'],
    external: ['M11.5 4H16v4.5', 'M16 4l-6.5 6.5', 'M14 12.5V15a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h2.5']
  };

  function toolButton(role, label, paths) {
    return h('button', {
      type: 'button',
      class: 'rb-gip-btn',
      'data-role': role,
      title: label,
      'aria-label': label
    }, icon(paths));
  }

  function buildUi() {
    if (host) return;

    const title = h('span', { class: 'rb-gip-title', 'data-role': 'title' });
    const count = h('span', { class: 'rb-gip-count', 'data-role': 'count' });
    const meta = h('div', { class: 'rb-gip-meta' }, [title, count]);

    const tools = h('div', { class: 'rb-gip-tools' }, [
      toolButton('zoom-out', '缩小（-）', ICONS.minus),
      h('button', {
        type: 'button',
        class: 'rb-gip-btn rb-gip-zoom',
        'data-role': 'zoom',
        title: '点击在适应窗口与 100% 之间切换',
        'aria-label': '缩放比例'
      }, '100%'),
      toolButton('zoom-in', '放大（+）', ICONS.plus),
      toolButton('fit', '适应窗口（0）', ICONS.fit),
      toolButton('rotate', '旋转（R）', ICONS.rotate),
      toolButton('download', '下载图片（D）', ICONS.download),
      toolButton('copy', '复制图片地址', ICONS.link),
      toolButton('open', '在新标签打开原图', ICONS.external)
    ]);

    const close = h('button', {
      type: 'button',
      class: 'rb-gip-btn rb-gip-close',
      'data-role': 'close',
      title: '关闭（Esc）',
      'aria-label': '关闭预览'
    }, icon(ICONS.close));

    const topbar = h('div', { class: 'rb-gip-topbar' }, [meta, tools, close]);

    const img = h('img', {
      class: 'rb-gip-img',
      'data-role': 'img',
      alt: '',
      draggable: 'false'
    });
    const spinner = h('div', { class: 'rb-gip-spinner', 'data-role': 'spinner', 'aria-hidden': 'true' });
    const errorText = h('p', { class: 'rb-gip-error-text', text: '图片加载失败，可能已被删除，或需要登录后才能查看。' });
    const errorOpen = h('button', {
      type: 'button',
      class: 'rb-gip-action',
      'data-role': 'error-open'
    }, '打开原图');
    const error = h('div', { class: 'rb-gip-error', 'data-role': 'error', hidden: true }, [errorText, errorOpen]);
    const stage = h('div', { class: 'rb-gip-stage', 'data-role': 'stage' }, [img, spinner, error]);

    const prev = h('button', {
      type: 'button',
      class: 'rb-gip-nav rb-gip-prev',
      'data-role': 'prev',
      title: '上一张（←）',
      'aria-label': '上一张'
    }, '‹');
    const next = h('button', {
      type: 'button',
      class: 'rb-gip-nav rb-gip-next',
      'data-role': 'next',
      title: '下一张（→）',
      'aria-label': '下一张'
    }, '›');

    const info = h('span', { class: 'rb-gip-info', 'data-role': 'info' });
    const thumbs = h('div', { class: 'rb-gip-thumbs', 'data-role': 'thumbs' });
    const hint = h('span', { class: 'rb-gip-hint', text: '滚轮缩放 · 双击切换 · ← → 换图 · Esc 关闭' });
    const footer = h('div', { class: 'rb-gip-footer' }, [
      h('div', { class: 'rb-gip-footer-main' }, [info]),
      thumbs,
      hint
    ]);

    const toast = h('div', { class: 'rb-gip-toast', 'data-role': 'toast', role: 'status', hidden: true });
    const backdrop = h('div', { class: 'rb-gip-backdrop', 'data-role': 'backdrop' });

    host = h('div', {
      id: HOST_ID,
      class: 'rb-gip',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '图片预览',
      hidden: true
    }, [backdrop, stage, topbar, prev, next, footer, toast]);

    (document.body || document.documentElement).append(host);

    refs = {
      host,
      backdrop,
      stage,
      img,
      spinner,
      error,
      errorOpen,
      title,
      count,
      zoom: host.querySelector('[data-role="zoom"]'),
      zoomIn: host.querySelector('[data-role="zoom-in"]'),
      zoomOut: host.querySelector('[data-role="zoom-out"]'),
      fit: host.querySelector('[data-role="fit"]'),
      rotate: host.querySelector('[data-role="rotate"]'),
      download: host.querySelector('[data-role="download"]'),
      copy: host.querySelector('[data-role="copy"]'),
      open: host.querySelector('[data-role="open"]'),
      close,
      prev,
      next,
      info,
      thumbs,
      toast
    };

    bindUi();
  }

  function bindUi() {
    refs.backdrop.addEventListener('click', () => closePreview());
    refs.close.addEventListener('click', () => closePreview());
    refs.prev.addEventListener('click', (event) => {
      event.stopPropagation();
      step(-1);
    });
    refs.next.addEventListener('click', (event) => {
      event.stopPropagation();
      step(1);
    });
    refs.zoomIn.addEventListener('click', () => zoomTo(core.stepScale(scale, 1), null, null, true));
    refs.zoomOut.addEventListener('click', () => zoomTo(core.stepScale(scale, -1), null, null, true));
    refs.zoom.addEventListener('click', () => {
      if (scale > fit * 1.05) resetView(true);
      else zoomTo(1, null, null, true);
    });
    refs.fit.addEventListener('click', () => resetView(true));
    refs.rotate.addEventListener('click', rotate);
    refs.download.addEventListener('click', () => void downloadCurrent());
    refs.copy.addEventListener('click', () => void copyCurrentLink());
    refs.open.addEventListener('click', openOriginal);
    refs.errorOpen.addEventListener('click', openOriginal);
    // stage 铺满可视区，空白处点击由它接住；拖动结束后的 click 不当作关闭
    refs.stage.addEventListener('click', (event) => {
      if (event.target !== refs.stage) return;
      if (Date.now() - lastDragEnd < 300) return;
      closePreview();
    });

    refs.thumbs.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const thumb = target.closest('.rb-gip-thumb');
      if (!thumb) return;
      const at = Number(thumb.dataset.index);
      if (!Number.isInteger(at) || at === index) return;
      index = Math.min(gallery.length - 1, Math.max(0, at));
      pendingFlip = false;
      renderItem();
    });

    refs.stage.addEventListener('wheel', onWheel, { passive: false });
    refs.stage.addEventListener('pointerdown', onPointerDown);
    refs.stage.addEventListener('pointermove', onPointerMove);
    refs.stage.addEventListener('pointerup', onPointerUp);
    refs.stage.addEventListener('pointercancel', onPointerUp);
    refs.stage.addEventListener('dblclick', onDoubleClick);
    refs.img.addEventListener('load', () => {
      if (open) handleLoad(loadToken);
    });
    refs.img.addEventListener('error', onImageError);
    refs.img.addEventListener('dragstart', (event) => event.preventDefault());
  }

  function showPreview() {
    const wasOpen = open;
    open = true;
    previousFocus = document.activeElement;
    lockScroll();

    host.hidden = false;
    // 先让浏览器记住 opacity:0 的起始帧，再加 is-open，淡入才有效
    void host.offsetWidth;
    host.classList.add('is-open');
    host.classList.remove('is-closing');

    renderItem();
    if (!wasOpen) {
      window.requestAnimationFrame(() => {
        if (open) refs.close.focus({ preventScroll: true });
      });
    }
  }

  function renderItem() {
    const item = gallery[index];
    if (!item) return;

    rotation = 0;
    naturalWidth = 0;
    naturalHeight = 0;
    fit = 1;
    scale = 1;
    tx = 0;
    ty = 0;
    const token = ++loadToken;

    refs.error.hidden = true;
    refs.spinner.hidden = false;
    refs.img.hidden = false;
    refs.img.classList.remove('is-animating');
    refs.img.style.transform = '';
    refs.img.alt = item.alt || item.name;
    // 加载完成前先保持居中，避免缓存的图片按左上角对齐闪一下
    refs.img.style.transform = 'translate(-50%, -50%) scale(1)';
    refs.title.textContent = item.alt || item.name;
    refs.title.title = item.alt || item.name;
    refs.count.textContent = gallery.length > 1 ? `${index + 1} / ${gallery.length}` : '';
    refs.prev.hidden = gallery.length <= 1;
    refs.next.hidden = gallery.length <= 1;
    refs.prev.disabled = index <= 0;
    refs.next.disabled = index >= gallery.length - 1;

    renderThumbs();
    updateInfo();

    refs.img.src = item.previewUrl;
    if (refs.img.complete && refs.img.naturalWidth > 0) handleLoad(token);
    preloadNeighbors();
  }

  function handleLoad(token) {
    if (!open || token !== loadToken) return;
    naturalWidth = refs.img.naturalWidth;
    naturalHeight = refs.img.naturalHeight;
    if (!naturalWidth || !naturalHeight) return;
    refs.spinner.hidden = true;
    refs.error.hidden = true;
    refs.img.hidden = false;

    computeFit();
    if (pendingFlip) {
      pendingFlip = false;
      flipFromSource();
    } else {
      applyTransform(true);
    }
    updateInfo();
  }

  function onImageError() {
    if (!open) return;
    pendingFlip = false;
    refs.spinner.hidden = true;
    refs.img.hidden = true;
    refs.error.hidden = false;
  }

  function renderThumbs() {
    if (!refs) return;
    refs.thumbs.replaceChildren();
    if (gallery.length <= 1) {
      refs.thumbs.hidden = true;
      return;
    }
    refs.thumbs.hidden = false;
    gallery.forEach((item, at) => {
      const thumbImg = h('img', {
        class: 'rb-gip-thumb-img',
        src: item.previewUrl,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        draggable: 'false'
      });
      const button = h('button', {
        type: 'button',
        class: `rb-gip-thumb${at === index ? ' is-active' : ''}`,
        'data-index': at,
        'aria-label': `查看第 ${at + 1} 张图片`,
        title: item.alt || item.name
      }, thumbImg);
      refs.thumbs.append(button);
    });

    const active = refs.thumbs.querySelector('.rb-gip-thumb.is-active');
    if (active) {
      // 只滚动缩略图条自身，避免 scrollIntoView 连带页面滚动
      const left = active.offsetLeft - (refs.thumbs.clientWidth - active.offsetWidth) / 2;
      refs.thumbs.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
    }
  }

  function preloadNeighbors() {
    for (const offset of [-1, 1]) {
      const item = gallery[index + offset];
      if (!item) continue;
      const img = new Image();
      img.src = item.previewUrl;
    }
  }

  /* ------------------------------ 视图状态 ------------------------------ */

  function viewportSize() {
    const rect = refs?.stage?.getBoundingClientRect();
    const width = rect ? rect.width : window.innerWidth;
    const height = rect ? rect.height : window.innerHeight * 0.7;
    // 留一点边距，图片不至于贴着工具栏
    return { width: Math.max(80, width - 24), height: Math.max(80, height - 24) };
  }

  function minScale() {
    return Math.min(fit, MIN_SCALE);
  }

  function computeFit() {
    const size = viewportSize();
    fit = core.fitScale({
      imageWidth: naturalWidth,
      imageHeight: naturalHeight,
      viewportWidth: size.width,
      viewportHeight: size.height,
      rotation,
      maxUpscale: 2
    });
    scale = fit;
    tx = 0;
    ty = 0;
  }

  function resetView(animate) {
    computeFit();
    applyTransform(animate);
    updateInfo();
  }

  function applyTransform(animate) {
    if (!refs) return;
    const img = refs.img;
    const next = `translate(-50%, -50%) translate(${round(tx)}px, ${round(ty)}px) scale(${round(scale, 4)}) rotate(${rotation}deg)`;
    img.classList.toggle('is-animating', Boolean(animate));
    img.style.transform = next;
    if (animate) {
      window.clearTimeout(animationTimer);
      animationTimer = window.setTimeout(() => {
        img.classList.remove('is-animating');
      }, ANIMATION_MS);
    }
    updateZoomState();
  }

  function updateZoomState() {
    if (!refs) return;
    refs.zoom.textContent = core.formatPercent(scale);
    refs.zoom.title = `当前 ${core.formatPercent(scale)}，点击在适应窗口与 100% 之间切换`;
    const low = minScale();
    refs.zoomOut.disabled = scale <= low + 0.0001;
    refs.zoomIn.disabled = scale >= MAX_SCALE - 0.0001;
  }

  function updateInfo() {
    if (!refs) return;
    const item = gallery[index];
    const parts = [];
    if (naturalWidth && naturalHeight) parts.push(`${naturalWidth} × ${naturalHeight}`);
    if (rotation) parts.push(`旋转 ${rotation}°`);
    if (item) parts.push(item.name);
    refs.info.textContent = parts.join(' · ');
    updateZoomState();
  }

  function zoomTo(nextScale, anchorX, anchorY, animate) {
    if (!open || !refs || !naturalWidth) return;
    const stageRect = refs.stage.getBoundingClientRect();
    const centerX = stageRect.left + stageRect.width / 2;
    const centerY = stageRect.top + stageRect.height / 2;
    const result = core.zoomAtPoint({
      scale,
      tx,
      ty,
      nextScale: core.clampScale(nextScale, minScale(), MAX_SCALE),
      pointX: (anchorX == null ? centerX : anchorX) - centerX,
      pointY: (anchorY == null ? centerY : anchorY) - centerY,
      rotation
    });
    scale = result.scale;
    tx = result.tx;
    ty = result.ty;
    clampPan();
    applyTransform(animate);
  }

  function clampPan() {
    const size = viewportSize();
    const clamped = core.clampTranslate({
      scale,
      tx,
      ty,
      imageWidth: naturalWidth,
      imageHeight: naturalHeight,
      viewportWidth: size.width,
      viewportHeight: size.height,
      rotation
    });
    tx = clamped.tx;
    ty = clamped.ty;
  }

  function rotate() {
    if (!open || !naturalWidth) return;
    rotation = core.normalizeRotation(rotation + 90);
    resetView(true);
  }

  /**
   * 从缩略图原位放大：先把图片摆到源图的位置与大小，再过渡到适应窗口。
   * 源图可能已经滚出屏幕或尺寸异常，取不到就退回普通淡入。
   */
  function flipFromSource() {
    const rect = flipRect;
    flipRect = null;
    if (!rect || rect.width < 8 || rect.height < 8) {
      applyTransform(true);
      return;
    }
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      applyTransform(false);
      return;
    }
    const stageRect = refs.stage.getBoundingClientRect();
    const centerX = stageRect.left + stageRect.width / 2;
    const centerY = stageRect.top + stageRect.height / 2;
    const sourceWidth = rotation % 180 === 0 ? naturalWidth : naturalHeight;
    const startScale = rect.width / sourceWidth;
    if (!Number.isFinite(startScale) || startScale <= 0) {
      applyTransform(true);
      return;
    }

    const startTx = rect.left + rect.width / 2 - centerX;
    const startTy = rect.top + rect.height / 2 - centerY;
    const img = refs.img;
    img.classList.remove('is-animating');
    img.style.transform = `translate(-50%, -50%) translate(${round(startTx)}px, ${round(startTy)}px) scale(${round(startScale, 4)})`;
    void img.offsetWidth;

    window.requestAnimationFrame(() => {
      if (!open) return;
      img.classList.add('is-animating');
      img.style.transform = `translate(-50%, -50%) translate(0px, 0px) scale(${round(fit, 4)})`;
      window.setTimeout(() => {
        if (!open) return;
        applyTransform(false);
      }, ANIMATION_MS);
    });
  }

  function step(delta) {
    if (!open || gallery.length <= 1) return;
    const next = core.nextIndex(index, gallery.length, delta);
    if (next === index) return;
    index = next;
    pendingFlip = false;
    renderItem();
  }

  /* ------------------------------ 缩放与拖动 ------------------------------ */

  function onWheel(event) {
    if (!open || !naturalWidth) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
    const delta = event.deltaY * unit;
    if (!delta) return;
    const factor = Math.exp(-delta * 0.0016);
    zoomTo(scale * factor, event.clientX, event.clientY, false);
  }

  function onPointerDown(event) {
    if (!open || !naturalWidth) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target;
    if (target instanceof Element && target.closest('.rb-gip-btn, .rb-gip-nav')) return;

    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
    try {
      refs.stage.setPointerCapture(event.pointerId);
    } catch {
      /* 某些环境不支持指针捕获，退化为普通拖动 */
    }

    if (pointers.size === 1) {
      drag = {
        startX: event.clientX,
        startY: event.clientY,
        originX: tx,
        originY: ty,
        moved: false,
        swiping: scale <= fit * 1.01
      };
    } else if (pointers.size === 2) {
      startPinch();
    }
    event.preventDefault();
  }

  function onPointerMove(event) {
    if (!open || !pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });

    if (pointers.size >= 2 && pinch) {
      updatePinch();
      return;
    }
    if (!drag) return;

    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
    // 处于适应比例时先不跟手，留给左右滑动换图
    if (drag.swiping && scale <= fit * 1.01) return;

    tx = drag.originX + dx;
    ty = drag.originY + dy;
    clampPan();
    refs.stage.classList.add('is-grabbing');
    applyTransform(false);
  }

  function onPointerUp(event) {
    if (!pointers.has(event.pointerId)) return;
    const moved = Boolean(drag?.moved) || Boolean(pinch);
    const point = pointers.get(event.pointerId) || { x: event.clientX, y: event.clientY, type: event.pointerType };
    pointers.delete(event.pointerId);

    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      // 双指变单指：以剩下那根手指为新起点，避免图片突然跳一下
      const remaining = Array.from(pointers.values())[0];
      drag = {
        startX: remaining.x,
        startY: remaining.y,
        originX: tx,
        originY: ty,
        moved: true,
        swiping: false
      };
      return;
    }

    if (drag) {
      const dx = point.x - drag.startX;
      const dy = point.y - drag.startY;
      if (!drag.moved && point.type !== 'mouse') {
        const now = Date.now();
        if (now - lastTap < DOUBLE_TAP_MS) {
          toggleZoom(point.x, point.y);
          lastTap = 0;
        } else {
          lastTap = now;
        }
      } else if (drag.swiping && Math.abs(dx) > SWIPE_DISTANCE && Math.abs(dy) < Math.abs(dx) * 0.6) {
        step(dx < 0 ? 1 : -1);
      }
      if (drag.moved) lastTap = 0;
    }

    drag = null;
    if (moved) lastDragEnd = Date.now();
    refs.stage.classList.remove('is-grabbing');
  }

  function startPinch() {
    const [a, b] = Array.from(pointers.values());
    pinch = {
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      scale,
      tx,
      ty,
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2
    };
    drag = null;
  }

  function updatePinch() {
    if (!pinch || !refs) return;
    const [a, b] = Array.from(pointers.values());
    const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    const stageRect = refs.stage.getBoundingClientRect();
    const centerX = stageRect.left + stageRect.width / 2;
    const centerY = stageRect.top + stageRect.height / 2;
    const next = core.clampScale(pinch.scale * (distance / pinch.distance), minScale(), MAX_SCALE);
    const result = core.zoomAtPoint({
      scale: pinch.scale,
      tx: pinch.tx,
      ty: pinch.ty,
      nextScale: next,
      pointX: pinch.midX - centerX,
      pointY: pinch.midY - centerY,
      rotation
    });
    scale = result.scale;
    // 双指整体移动时顺带平移
    tx = result.tx + (midX - pinch.midX);
    ty = result.ty + (midY - pinch.midY);
    clampPan();
    applyTransform(false);
  }

  function onDoubleClick(event) {
    if (!open || !naturalWidth) return;
    const target = event.target;
    if (target instanceof Element && target.closest('.rb-gip-btn, .rb-gip-nav')) return;
    event.preventDefault();
    toggleZoom(event.clientX, event.clientY);
  }

  function toggleZoom(x, y) {
    if (!naturalWidth) return;
    if (scale > fit * 1.05) {
      resetView(true);
      return;
    }
    // 小图适应时已经被放大过，双击回到 100%；大图则放大到 100%
    const target = fit < 1 ? 1 : fit * 2;
    zoomTo(target, x, y, true);
  }

  /* ------------------------------ 工具栏动作 ------------------------------ */

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 剪贴板 API 不可用时退回 execCommand */
    }
    try {
      const area = h('textarea', {
        readonly: true,
        class: 'rb-gip-hidden-input'
      });
      area.value = text;
      // 放进灯箱内部，才能命中 scoped 样式，不会在页面底部闪一下
      (host || document.body).append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copyCurrentLink() {
    const item = gallery[index];
    if (!item) return;
    const ok = await copyText(item.originalUrl);
    toast(ok ? '已复制图片地址' : '复制失败，请手动复制');
  }

  async function downloadCurrent() {
    const item = gallery[index];
    if (!item || !/^https?:\/\//i.test(item.originalUrl)) return;
    try {
      // 图片域同源时走 fetch 拿二进制，跨域被拦时再退到复制地址
      const response = await fetch(item.originalUrl, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(String(response.status));
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = h('a', { href: objectUrl, download: item.name, hidden: true });
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
      toast('已开始下载');
    } catch {
      const copied = await copyText(item.originalUrl);
      toast(copied ? '直接下载被拦截，已复制原图地址' : '下载失败，请打开原图后右键另存');
    }
  }

  function openOriginal() {
    const item = gallery[index];
    if (!item) return;
    const opened = window.open(item.originalUrl, '_blank', 'noopener,noreferrer');
    if (!opened) toast('浏览器拦截了新标签，请手动打开原图');
  }

  function toast(text) {
    if (!refs) return;
    refs.toast.textContent = text;
    refs.toast.hidden = false;
    refs.toast.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      refs?.toast.classList.remove('is-visible');
      window.setTimeout(() => {
        if (refs) refs.toast.hidden = true;
      }, 180);
    }, 2200);
  }

  /* ------------------------------ 键盘与关闭 ------------------------------ */

  function onKeyDown(event) {
    if (!open) return;
    if (event.key === 'Tab') {
      trapFocus(event);
      return;
    }

    const handled = new Set([
      'Escape', 'ArrowLeft', 'ArrowRight', '+', '=', '-', '_', '0', '1',
      'r', 'R', 'Home', 'End', 'd', 'D'
    ]);
    // 灯箱打开时挡住 GitHub 的全局快捷键，避免按 t / ? 之类跳走
    event.stopPropagation();
    if (!handled.has(event.key)) return;

    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        closePreview();
        break;
      case 'ArrowLeft':
        event.preventDefault();
        step(-1);
        break;
      case 'ArrowRight':
        event.preventDefault();
        step(1);
        break;
      case '+':
      case '=':
        event.preventDefault();
        zoomTo(core.stepScale(scale, 1), null, null, true);
        break;
      case '-':
      case '_':
        event.preventDefault();
        zoomTo(core.stepScale(scale, -1), null, null, true);
        break;
      case '0':
        event.preventDefault();
        resetView(true);
        break;
      case '1':
        event.preventDefault();
        zoomTo(1, null, null, true);
        break;
      case 'r':
      case 'R':
        event.preventDefault();
        rotate();
        break;
      case 'd':
      case 'D':
        event.preventDefault();
        void downloadCurrent();
        break;
      case 'Home':
        event.preventDefault();
        if (gallery.length) {
          index = 0;
          pendingFlip = false;
          renderItem();
        }
        break;
      case 'End':
        event.preventDefault();
        if (gallery.length) {
          index = gallery.length - 1;
          pendingFlip = false;
          renderItem();
        }
        break;
      default:
        break;
    }
  }

  function trapFocus(event) {
    if (!refs) return;
    const focusables = Array.from(host.querySelectorAll('button:not([disabled])'))
      .filter((node) => node.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function onResize() {
    if (!open || !naturalWidth) return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      if (!open || !naturalWidth) return;
      const wasFit = scale <= fit * 1.01;
      const previousFit = fit;
      const size = viewportSize();
      fit = core.fitScale({
        imageWidth: naturalWidth,
        imageHeight: naturalHeight,
        viewportWidth: size.width,
        viewportHeight: size.height,
        rotation,
        maxUpscale: 2
      });
      if (wasFit) {
        scale = fit;
        tx = 0;
        ty = 0;
      } else {
        // 相对放大倍数保持不变，窗口变大变小后观感不会突变
        scale = core.clampScale(scale * (fit / previousFit), minScale(), MAX_SCALE);
      }
      clampPan();
      applyTransform(false);
      updateInfo();
    }, 120);
  }

  function closePreview(animate = true) {
    if (!open || !host) return;
    open = false;
    loadToken += 1;
    pendingFlip = false;
    flipRect = null;
    pointers = new Map();
    drag = null;
    pinch = null;
    lastTap = 0;
    window.clearTimeout(animationTimer);
    refs.stage.classList.remove('is-grabbing');

    host.classList.remove('is-open');
    host.classList.add('is-closing');

    const finish = () => {
      if (open) return;
      host.hidden = true;
      host.classList.remove('is-closing');
      refs.img.removeAttribute('src');
      refs.img.style.transform = '';
      refs.thumbs.replaceChildren();
      refs.toast.hidden = true;
      refs.toast.classList.remove('is-visible');
      gallery = [];
      index = 0;
      unlockScroll();
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
      previousFocus = null;
    };

    if (animate) window.setTimeout(finish, 180);
    else finish();
  }

  function lockScroll() {
    if (scrollLock) return;
    const root = document.documentElement;
    const gap = window.innerWidth - root.clientWidth;
    scrollLock = {
      overflow: root.style.overflow,
      paddingRight: document.body ? document.body.style.paddingRight : ''
    };
    root.style.overflow = 'hidden';
    // 有滚动条时补上等宽内边距，避免页面横向抖一下
    if (gap > 0 && document.body) document.body.style.paddingRight = `${gap}px`;
  }

  function unlockScroll() {
    if (!scrollLock) return;
    document.documentElement.style.overflow = scrollLock.overflow;
    if (document.body) document.body.style.paddingRight = scrollLock.paddingRight;
    scrollLock = null;
  }

  function round(value, digits = 2) {
    const factor = 10 ** digits;
    return Math.round((Number(value) || 0) * factor) / factor;
  }
})();
