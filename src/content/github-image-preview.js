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
  const DEFAULT_HINT = '滚轮缩放 · 双击切换 · ← → 换图 · Esc 关闭 · T 识别文字 · E 标注';
  const TEXT_HINT = '划选文字即可复制 · 点词选中，可「选整行」· Ctrl+A 全选';
  const ANNO_HINT = '选工具后在图上拖动 · 抠图拿走一块、复印复制一块 · 吸管取色 · 底部可复制或保存';
  /** 文字层缓存上限：翻很多图时不至于一直占内存 */
  const TEXT_CACHE_MAX = 12;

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

  // 文字层：识别结果按图片地址缓存，切回来不用重新识别
  const textCache = new Map();
  let text = { enabled: false, loading: false, lines: [] };
  /** 当前原生选区里的文字，供复制 / 翻译使用 */
  let selectionText = '';
  /** 正在按下拖选：这期间只画高亮，不弹浮条，避免浮条跟着鼠标乱跳 */
  let selectingDrag = false;
  /** 自己驱动选区：按下起点、起点字符、当前选中的词段 */
  let dragSelect = null;
  /** 自绘拖选落成 Range 时算好的文字，保证复制字数和高亮完全一致 */
  let dragCommit = null;
  /** selectionchange 合并到每帧一次：拖动时浏览器会连续触发，逐次扫全部词会卡 */
  let selectionFrame = 0;
  /** 最近一次出现划选的时间：松手时浏览器会补一个 click，别把它当成“点空白” */
  let lastSelectAt = 0;
  /** 一次查看里只在第一次识别出文字时提示，翻图不反复弹 */
  let textHintShown = false;
  /** 本次查看中用户主动要过文字：之后翻到别的图就自动跟上，别再一张张点 */
  let ocrRequested = false;
  /** 内置翻译器按语言方向缓存：划词翻译与面板翻译共用，避免来回创建模型 */
  const builtinTranslators = new Map();
  let lastTranslation = '';
  /** 面板翻译任务号：重新翻译、收起译文或换图时自增，用来丢弃迟到的译文 */
  let panelTransSeq = 0;
  /** 标注控制器：这次预览期间存在，关掉就销毁 */
  let annotator = null;
  let editing = false;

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
    external: ['M11.5 4H16v4.5', 'M16 4l-6.5 6.5', 'M14 12.5V15a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h2.5'],
    text: ['M4 6h12', 'M4 10h12', 'M4 14h7'],
    edit: ['M4.5 15.5l.9-3.3 7.4-7.4a1.6 1.6 0 0 1 2.3 0l.1.1a1.6 1.6 0 0 1 0 2.3l-7.4 7.4-3.3.9z', 'M11.8 5.8l2.4 2.4']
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
      h('button', {
        type: 'button',
        class: 'rb-gip-btn',
        'data-role': 'edit',
        title: '在图片上标注：涂鸦、文字、马赛克、箭头、框选（E）',
        'aria-label': '在图片上标注',
        'aria-pressed': 'false'
      }, icon(ICONS.edit)),
      h('button', {
        type: 'button',
        class: 'rb-gip-btn rb-gip-textbtn',
        'data-role': 'text',
        title: '识别图片文字，可直接划选复制（T）',
        'aria-label': '识别图片文字',
        'aria-pressed': 'false'
      }, icon(ICONS.text)),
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
    // 文字层与图片共用同一套变换，识别出的词框直接按原图像素定位
    const textlayer = h('div', { class: 'rb-gip-textlayer', 'data-role': 'textlayer', hidden: true });
    const stage = h('div', { class: 'rb-gip-stage', 'data-role': 'stage' }, [img, textlayer, spinner, error]);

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
    const hint = h('span', { class: 'rb-gip-hint', 'data-role': 'hint', text: DEFAULT_HINT });
    const footer = h('div', { class: 'rb-gip-footer' }, [
      h('div', { class: 'rb-gip-footer-main' }, [info]),
      thumbs,
      hint
    ]);

    // 选中文字后浮在选区上方的操作条，划完就出现
    const selStatus = h('span', { class: 'rb-gip-sel-status', 'data-role': 'sel-status' });
    const selLine = h('button', { type: 'button', class: 'rb-gip-action', 'data-role': 'sel-line', title: '把选区扩到整行' }, '选整行');
    const selCopy = h('button', { type: 'button', class: 'rb-gip-action', 'data-role': 'sel-copy' }, '复制');
    const selTrans = h('button', { type: 'button', class: 'rb-gip-action', 'data-role': 'sel-trans' }, '翻译');
    const selBar = h('div', {
      class: 'rb-gip-selbar',
      'data-role': 'selbar',
      role: 'toolbar',
      'aria-label': '选中文字操作',
      hidden: true
    }, [selStatus, selLine, selCopy, selTrans]);

    const transText = h('p', { class: 'rb-gip-trans-text', 'data-role': 'trans-text' });
    const transCopy = h('button', { type: 'button', class: 'rb-gip-action', 'data-role': 'trans-copy' }, '复制译文');
    const transClose = h('button', {
      type: 'button',
      class: 'rb-gip-btn',
      'data-role': 'trans-close',
      title: '关闭译文',
      'aria-label': '关闭译文'
    }, icon(ICONS.close));
    const trans = h('div', { class: 'rb-gip-trans', 'data-role': 'trans', hidden: true }, [
      h('div', { class: 'rb-gip-trans-head' }, [
        h('span', { class: 'rb-gip-trans-title', text: '译文' }),
        transClose
      ]),
      transText,
      h('div', { class: 'rb-gip-trans-foot' }, [transCopy])
    ]);

    const toast = h('div', { class: 'rb-gip-toast', 'data-role': 'toast', role: 'status', hidden: true });
    const backdrop = h('div', { class: 'rb-gip-backdrop', 'data-role': 'backdrop' });
    // 选区高亮自己画：原生 ::selection 按整个行框涂色，压在网页截图上又粗又糊
    const highlight = h('canvas', { class: 'rb-gip-highlight', 'data-role': 'highlight', 'aria-hidden': 'true' });

    // 识别出的全文放在右侧面板：可改、可全选、可复制，噪声就地删掉再拿走
    const panelMeta = h('span', { class: 'rb-gip-panel-meta', 'data-role': 'panel-meta' });
    const panelClose = h('button', {
      type: 'button',
      class: 'rb-gip-btn',
      'data-role': 'panel-close',
      title: '收起文字面板（文字层保留）',
      'aria-label': '收起文字面板'
    }, icon(ICONS.close));
    const panelText = h('textarea', {
      class: 'rb-gip-panel-text',
      'data-role': 'panel-text',
      spellcheck: 'false',
      autocapitalize: 'off',
      autocomplete: 'off',
      placeholder: '这张图里没有识别到文字'
    });
    const panelCopy = h('button', { type: 'button', class: 'rb-gip-action', 'data-role': 'panel-copy' }, '复制全部');
    const panelTranslate = h('button', {
      type: 'button',
      class: 'rb-gip-action',
      'data-role': 'panel-translate',
      title: '把面板里的文字翻成中文或英文'
    }, '翻译');
    const panelCopyTrans = h('button', {
      type: 'button',
      class: 'rb-gip-action',
      'data-role': 'panel-copy-trans',
      hidden: true
    }, '复制译文');
    const panelRetry = h('button', {
      type: 'button',
      class: 'rb-gip-action',
      'data-role': 'panel-retry',
      title: '丢掉这次的识别结果重跑一遍'
    }, '重新识别');

    // 面板内译文区：识别结果可以直接翻，译文可单独复制、可收起
    const panelTransMeta = h('span', { class: 'rb-gip-panel-meta', 'data-role': 'panel-trans-meta' });
    const panelTransClose = h('button', {
      type: 'button',
      class: 'rb-gip-btn',
      'data-role': 'panel-trans-close',
      title: '收起译文',
      'aria-label': '收起译文'
    }, icon(ICONS.close));
    const panelTransText = h('textarea', {
      class: 'rb-gip-panel-text rb-gip-panel-trans-text',
      'data-role': 'panel-trans-text',
      readonly: 'true',
      spellcheck: 'false',
      placeholder: '点击下方「翻译」生成译文'
    });
    const panelTrans = h('div', { class: 'rb-gip-panel-trans', 'data-role': 'panel-trans', hidden: true }, [
      h('div', { class: 'rb-gip-panel-head' }, [
        h('span', { class: 'rb-gip-panel-title', text: '译文' }),
        panelTransMeta,
        panelTransClose
      ]),
      panelTransText
    ]);

    const panel = h('div', { class: 'rb-gip-panel', 'data-role': 'panel', hidden: true }, [
      h('div', { class: 'rb-gip-panel-head' }, [
        h('span', { class: 'rb-gip-panel-title', text: '图中文字' }),
        panelMeta,
        panelClose
      ]),
      panelText,
      panelTrans,
      h('div', { class: 'rb-gip-panel-foot' }, [panelTranslate, panelCopyTrans, panelCopy, panelRetry])
    ]);

    host = h('div', {
      id: HOST_ID,
      class: 'rb-gip',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '图片预览',
      hidden: true
    }, [backdrop, stage, highlight, topbar, prev, next, footer, selBar, trans, panel, toast]);

    (document.body || document.documentElement).append(host);

    refs = {
      host,
      backdrop,
      highlight,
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
      edit: host.querySelector('[data-role="edit"]'),
      download: host.querySelector('[data-role="download"]'),
      copy: host.querySelector('[data-role="copy"]'),
      open: host.querySelector('[data-role="open"]'),
      close,
      prev,
      next,
      info,
      thumbs,
      hint,
      text: host.querySelector('[data-role="text"]'),
      textlayer,
      selbar: selBar,
      selStatus,
      selLine,
      selCopy,
      selTrans,
      trans,
      transText,
      transCopy,
      transClose,
      panel,
      panelMeta,
      panelText,
      panelCopy,
      panelTranslate,
      panelCopyTrans,
      panelRetry,
      panelClose,
      panelTrans,
      panelTransMeta,
      panelTransText,
      panelTransClose,
      toast
    };

    bindUi();
  }

  /* ------------------------------ 标注 ------------------------------ */

  /** 标注导出用的文件名：沿用原图名，后缀换成 png */
  function annotationName() {
    const item = gallery[index];
    const base = String(item?.name || 'image')
      .replace(/\.[^.\\/]+$/, '')
      .trim();
    return `${base || 'image'}-标注.png`;
  }

  /**
   * 合成导出要一张没被跨域污染的原图：页面上的 <img> 直接画进 canvas 会 taint，
   * 之后 toBlob 会抛错，所以先 fetch 成位图。取不到就退回元素本身，导出时再提示。
   */
  async function loadAnnotationSource() {
    const item = gallery[index];
    const url = item?.originalUrl || item?.previewUrl || '';
    if (!url || !/^https?:/i.test(url) || !refs) return refs?.img || null;
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(String(response.status));
      const blob = await response.blob();
      if (typeof createImageBitmap === 'function') return await createImageBitmap(blob);
      return refs.img;
    } catch {
      return refs.img;
    }
  }

  function createAnnotator() {
    const factory = globalThis.RuleBoxImageAnnotate;
    if (!factory || !refs) return null;
    return factory.create({
      stage: refs.stage,
      root: refs.host,
      getView: () => ({ scale, rotation }),
      getName: annotationName,
      loadSource: loadAnnotationSource,
      onToast: toast
    });
  }

  /** 进入 / 退出标注模式：进退都先把文字层的浮条收掉，免得压着画布挡手 */
  function toggleEdit(force) {
    const next = typeof force === 'boolean' ? force : !editing;
    if (next === editing) return;
    if (!annotator) {
      toast('标注模块未加载');
      return;
    }
    if (next && !naturalWidth) return;
    editing = next;
    if (refs?.edit) {
      refs.edit.classList.toggle('is-active', editing);
      refs.edit.setAttribute('aria-pressed', editing ? 'true' : 'false');
    }
    if (editing) {
      clearSelection();
      hideSelbar();
      hideTextPanel();
      hideTranslate();
      toast('选一个工具，在图上按住拖动即可标注');
    }
    annotator.setActive(editing);
    if (refs?.hint) refs.hint.textContent = editing ? ANNO_HINT : text.enabled ? TEXT_HINT : DEFAULT_HINT;
  }

  function bindUi() {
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
    refs.edit.addEventListener('click', () => toggleEdit());
    refs.download.addEventListener('click', () => void downloadCurrent());
    refs.copy.addEventListener('click', () => void copyCurrentLink());
    refs.open.addEventListener('click', openOriginal);
    refs.errorOpen.addEventListener('click', openOriginal);
    // stage 铺满可视区，空白处点击由它接住；拖动结束后的 click 不当作关闭
    refs.stage.addEventListener('click', (event) => {
      if (event.target !== refs.stage && event.target !== refs.img) return;
      if (Date.now() - lastDragEnd < 300) return;
      // 划词松手时浏览器会按“按下与松开位置的共同祖先”补一个 click，这里不当成点空白。
      // 只挡松手那一瞬（补发的 click 与 mouseup 同一个事件循环），窗口给大了会让
      // 用户划完想立刻点空白取消选区时点了没反应。
      if (Date.now() - lastSelectAt < 200) return;
      // 点得离某个词很近（小字在适应比例下就这么大）就选中它，别当成点空白
      const near = pickWordNear(event.clientX, event.clientY);
      if (near) {
        selectWords([near]);
        return;
      }
      // 点图片本身不做任何事，避免双击放大时第一下就把预览关掉
      if (event.target !== refs.stage) return;
      // 空白处单击只用来取消选区：划错了能点一下重来，不会顺手把预览关掉。
      // 关闭统一走右上角的 × 和 Esc。
      clearSelection();
      clearHighlight();
      hideTextPanel();
    });

    refs.text.addEventListener('click', () => void toggleTextLayer());
    refs.panelClose.addEventListener('click', hideTextPanel);
    refs.panelCopy.addEventListener('click', () => void copyPanelText());
    refs.panelTranslate.addEventListener('click', () => void translatePanelText());
    refs.panelCopyTrans.addEventListener('click', () => void copyPanelTranslation());
    refs.panelRetry.addEventListener('click', () => void retryOcr());
    refs.panelText.addEventListener('input', () => {
      syncPanelMeta();
      resetPanelTranslation();
    });
    refs.panelTransClose.addEventListener('click', hidePanelTranslation);
    refs.selLine.addEventListener('click', selectWholeLines);
    refs.selCopy.addEventListener('click', () => void copySelection());
    refs.selTrans.addEventListener('click', () => void translateSelection());
    // 点操作条上的按钮时保住选区，别让 mousedown 把选中清掉
    refs.selbar.addEventListener('pointerdown', (event) => {
      if (event.target instanceof Element && event.target.closest('button')) event.preventDefault();
    });
    document.addEventListener('selectionchange', scheduleSelection);
    window.addEventListener('pointerup', onSelectEnd);
    window.addEventListener('pointercancel', onSelectEnd);
    window.addEventListener('pointermove', onDragMove, { passive: false });
    document.addEventListener('copy', onCopy);
    refs.textlayer.addEventListener('click', onWordClick);
    refs.transClose.addEventListener('click', hideTranslate);
    refs.transCopy.addEventListener('click', () => void copyTranslation());

    refs.thumbs.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const thumb = target.closest('.rb-gip-thumb');
      if (!thumb) return;
      const at = Number(thumb.dataset.index);
      if (!Number.isInteger(at) || at === index) return;
      index = Math.min(gallery.length - 1, Math.max(0, at));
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

    textHintShown = false;
    ocrRequested = false;
    editing = false;
    if (!annotator) annotator = createAnnotator();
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

    // 换图时文字层必须清掉，否则会把上一张的字留在新图上
    clearTextLayer();
    hideTranslate();
    // 标注跟着单张图走，换图先整层重置，别带到下一张
    if (annotator) annotator.setImage(null, 0, 0);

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
    // 新图解码完成前先不显示，避免旧图或半张图以 100% 比例闪一下
    refs.img.style.opacity = '0';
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
    refs.img.style.opacity = '1';

    // 加载完成直接落到适应比例，不做过渡：
    // 之前这里带过渡，切图时会从 100% 缩到适应比例，看起来像每张都有入场特效
    computeFit();
    applyTransform(false);
    updateInfo();
    // 尺寸确定后再交给标注层，画布才能按真实像素铺满
    if (annotator) {
      annotator.setImage(refs.img, naturalWidth, naturalHeight);
      if (editing) annotator.setActive(true);
    }
    // 面板尺寸可能在图片解码之后才定下来，再对一次适应窗口
    onResize();
    // 打开图片不自动识别：识别要占 CPU，大图会先卡一下。
    // 只有用户这次查看里主动要过文字，翻到别的图才自动跟上。
    if (ocrRequested) void ensureTextLayer(true);
  }

  function onImageError() {
    if (!open) return;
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

  /** 顶栏与底栏的实际高度：适应窗口时把它们让出来，整张图才完整露在外面 */
  function barInsets() {
    const root = refs?.host;
    if (!root) return { top: 0, bottom: 0 };
    const top = root.querySelector('.rb-gip-topbar');
    const bottom = root.querySelector('.rb-gip-footer');
    return { top: top ? top.offsetHeight : 0, bottom: bottom ? bottom.offsetHeight : 0 };
  }

  function computeFit() {
    const size = viewportSize();
    const insets = barInsets();
    fit = core.fitScale({
      imageWidth: naturalWidth,
      imageHeight: naturalHeight,
      viewportWidth: size.width,
      viewportHeight: Math.max(80, size.height - insets.top - insets.bottom),
      rotation,
      maxUpscale: 2
    });
    scale = fit;
    tx = 0;
    // 上下两栏高度一般不等，把图往可用区域的中间带一点，别贴着某一栏
    ty = (insets.top - insets.bottom) / 2;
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
    if (annotator) annotator.setTransform(next);
    // 文字层与图片用同一串变换，缩放、平移、旋转时文字才会一直贴着原文字
    if (text.enabled && refs.textlayer) {
      refs.textlayer.classList.toggle('is-animating', Boolean(animate));
      refs.textlayer.style.transform = next;
    }
    if (animate) {
      window.clearTimeout(animationTimer);
      animationTimer = window.setTimeout(() => {
        img.classList.remove('is-animating');
      }, ANIMATION_MS);
    }
    updateZoomState();
    // 缩放后词在屏幕上大小变了，命中留白跟着重算，小字也点得中
    refreshWordHitAreas();
    // 缩放 / 平移 / 旋转后选区跟着动，操作条要重新贴回选区旁边
    // 缩放 / 平移 / 旋转后选区跟着动，操作条与高亮要重新贴回选区旁边
    if (selectionText) scheduleSelection();
  }

  function updateZoomState() {
    if (!refs) return;
    refs.zoom.textContent = core.formatPercent(scale);
    refs.zoom.title = `当前 ${core.formatPercent(scale)}，点击在适应窗口与 100% 之间切换`;
    const low = minScale();
    refs.zoomOut.disabled = scale <= low + 0.0001;
    refs.zoomIn.disabled = scale >= MAX_SCALE - 0.0001;
    // 放大超过适应比例后收起工具栏，图片不再被上下两栏挡住；缩回来再显示
    const immersive = scale > fit * 1.02;
    refs.host.classList.toggle('is-immersive', immersive);
    if (!immersive) refs.host.classList.remove('is-bars');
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

  function step(delta) {
    if (!open || gallery.length <= 1) return;
    const next = core.nextIndex(index, gallery.length, delta);
    if (next === index) return;
    index = next;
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
    if (target instanceof Element) {
      if (target.closest('.rb-gip-btn, .rb-gip-nav, .rb-gip-selbar')) return;
      // 开始新的划选 / 拖动前先把浮条收起来，别压着图挡手，松手后按新选区再出现
      if (refs.selbar && !refs.selbar.hidden) hideSelbar();
      // 点在识别出来的词上：自己驱动选区，不再交给浏览器原生拖选
      const word = target.closest('.rb-gip-word');
      if (word) {
        const entry = wordNodes.find((item) => item.node === word);
        if (entry && !rotation) {
          dragSelect = {
            anchorIdx: wordNodes.indexOf(entry),
            anchorChar: charOffsetAt(entry, event.clientX),
            picks: []
          };
          selectingDrag = true;
          lastSelectAt = Date.now();
          refs.textlayer.classList.add('is-dragging');
          clearSelection();
          const length = (entry.node.textContent || '').length;
          dragSelect.picks = length ? [{ entry, from: 0, to: length }] : [];
          paintPicks(dragSelect.picks);
          return;
        }
        selectingDrag = true;
        lastSelectAt = Date.now();
        return;
      }
    }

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
    if (!open) return;
    // 沉浸模式下把鼠标移到上下边缘，才把工具栏叫回来
    if (refs?.host?.classList.contains('is-immersive')) {
      const nearEdge = event.clientY <= 96 || event.clientY >= window.innerHeight - 130;
      refs.host.classList.toggle('is-bars', nearEdge);
    }
    if (!pointers.has(event.pointerId)) return;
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
    if (target instanceof Element) {
      if (target.closest('.rb-gip-btn, .rb-gip-nav, .rb-gip-selbar')) return;
      // 双击在词上留给浏览器选词，不要顺便放大图片
      if (target.closest('.rb-gip-word')) return;
    }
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

  function toast(value, duration = 2200) {
    if (!refs) return;
    refs.toast.textContent = value;
    refs.toast.hidden = false;
    refs.toast.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      refs?.toast.classList.remove('is-visible');
      window.setTimeout(() => {
        if (refs) refs.toast.hidden = true;
      }, 180);
    }, Math.max(1200, Number(duration) || 2200));
  }

  /* ------------------------------ 文字层 ------------------------------ */

  /** 送识别的地址：优先原图，回退到当前显示的地址 */
  function ocrSourceFor(item) {
    if (!item) return '';
    const candidate = String(item.originalUrl || item.previewUrl || '').trim();
    if (!candidate) return '';
    try {
      return new URL(candidate, location.href).href;
    } catch {
      return '';
    }
  }

  function looksChinese(value) {
    const source = String(value || '');
    if (!source) return false;
    const cjk = (source.match(/[\u3400-\u9fff]/g) || []).length;
    return cjk / source.length > 0.3;
  }

  let measureContext = null;
  const TEXT_FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", Arial, sans-serif';

  /** 量一下这串字在给定字号下的宽度，用来把透明文字横向拉满原来的位置 */
  function measureText(value, font) {
    if (!measureContext) measureContext = document.createElement('canvas').getContext('2d');
    if (!measureContext) return 0;
    measureContext.font = font;
    return measureContext.measureText(value).width;
  }

  /**
   * 把识别出的词渲染成透明文字盖在原文字上。
   * 不做自定义框选：鼠标划过去就是浏览器原生选区，跟微信桌面版点开图片直接划词一样，
   * 蓝底高亮、双击选词、Shift 扩展、Ctrl+C 都是浏览器原生行为。
   */
  let wordNodes = [];

  function renderTextLayer() {
    const layer = refs?.textlayer;
    if (!layer) return;
    layer.replaceChildren();
    wordNodes = [];
    if (!naturalWidth || !naturalHeight) return;
    layer.style.width = `${naturalWidth}px`;
    layer.style.height = `${naturalHeight}px`;

    const fragment = document.createDocumentFragment();
    const lineBoxes = [];
    text.lines.forEach((line, li) => {
      const words = Array.isArray(line?.words) ? line.words : [];
      let top = Infinity;
      let bottom = -Infinity;
      words.forEach((word) => {
        const value = String(word?.text || '');
        if (!value) return;
        const left = (Number(word.x) || 0) * naturalWidth;
        const topPx = (Number(word.y) || 0) * naturalHeight;
        const width = Math.max(1, (Number(word.w) || 0) * naturalWidth);
        const height = Math.max(1, (Number(word.h) || 0) * naturalHeight);
        // 字号略小于框高避免上下溢出，再按实测宽度横向拉伸，让文字正好铺满原来的词
        const fontSize = Math.max(6, height * 0.94);
        const node = h('span', { class: 'rb-gip-word' });
        node.dataset.line = String(li);
        node.textContent = value;
        node.style.left = `${round(left)}px`;
        node.style.top = `${round(topPx)}px`;
        node.style.fontSize = `${round(fontSize)}px`;
        node.style.lineHeight = `${round(height)}px`;
        const measured = measureText(value, `${round(fontSize)}px ${TEXT_FONT_STACK}`);
        if (measured > 0) node.style.transform = `scaleX(${round(width / measured, 4)})`;
        fragment.append(node);
        wordNodes.push({ node, line: li, height, gap: 0, x: left, y: topPx, w: width, h: height });
        top = Math.min(top, topPx);
        bottom = Math.max(bottom, topPx + height);
      });
      if (Number.isFinite(top) && Number.isFinite(bottom)) lineBoxes.push({ li, top, bottom });
    });
    layer.append(fragment);
    const gaps = measureLineGaps(lineBoxes);
    wordNodes.forEach((entry) => {
      entry.gap = gaps.get(entry.line) || 0;
    });
    layoutWordRows();
    refreshWordHitAreas();
  }

  /**
   * 按词框实际位置排一次逻辑行，并算出同相邻词的水平间隙。
   * 复制时的换行与空格都按这两个值走，跟识别引擎怎么切行无关。
   */
  function layoutWordRows() {
    if (!wordNodes.length || !core) return;
    const rows = core.assignRows(wordNodes.map((entry) => ({ y: entry.y, h: entry.h })));
    const byRow = new Map();
    wordNodes.forEach((entry, at) => {
      entry.row = rows[at];
      if (!byRow.has(entry.row)) byRow.set(entry.row, []);
      byRow.get(entry.row).push(entry);
    });
    byRow.forEach((list) => {
      list.sort((a, b) => a.x - b.x);
      list.forEach((entry, at) => {
        const prev = list[at - 1];
        entry.gapBefore = prev ? Math.max(0, entry.x - (prev.x + prev.w)) : 0;
        entry.sizeBefore = prev ? Math.min(prev.h, entry.h) : entry.h;
      });
    });
  }

  /** 每行到相邻行的最小间隙；只有一行时返回空表，命中区按目标高度走 */
  function measureLineGaps(boxes) {
    const gaps = new Map();
    if (!Array.isArray(boxes) || !boxes.length) return gaps;
    const sorted = [...boxes].sort((a, b) => a.top - b.top);
    sorted.forEach((box, i) => {
      const prev = sorted[i - 1];
      const next = sorted[i + 1];
      const above = prev ? box.top - prev.bottom : 0;
      const below = next ? next.top - box.bottom : 0;
      const values = [above, below].filter((value) => value > 0);
      gaps.set(box.li, values.length ? Math.min(...values) : 0);
    });
    return gaps;
  }

  /**
   * 按当前缩放刷新词框命中留白：
   * 截图适应窗口时一行字在屏幕上只有两三像素，不补留白根本点不中。
   */
  function refreshWordHitAreas() {
    if (!wordNodes.length || !core) return;
    const padX = `${round(core.wordHitPadX(scale))}px`;
    wordNodes.forEach((entry) => {
      const padY = core.wordHitPad({ height: entry.height, lineGap: entry.gap, scale });
      entry.node.style.setProperty('--rb-pad-y', `${round(padY)}px`);
      entry.node.style.setProperty('--rb-pad-x', padX);
    });
  }

  function applyTextLayer(result) {
    if (!open || !refs) return;
    text.lines = Array.isArray(result?.lines) ? result.lines : [];
    if (!text.lines.length) return;
    text.enabled = true;
    renderTextLayer();
    refs.textlayer.hidden = false;
    refs.text.classList.add('is-active');
    refs.text.setAttribute('aria-pressed', 'true');
    refs.text.title = '关闭文字层（T）';
    refs.hint.textContent = TEXT_HINT;
    // 立即同步一次变换，文字层与图片从第一帧就重合
    applyTransform(false);
    fillTextPanel();
    showTextPanel();
  }

  /* ------------------------------ 文字面板 ------------------------------ */

  /** 识别出来的全文按逻辑行填进面板，用户直接在框里改掉噪声再复制 */
  function fillTextPanel() {
    if (!refs?.panelText) return;
    const list = orderedWords().map((entry) => ({
      ...entry,
      text: String(entry.node.textContent || '')
    }));
    refs.panelText.value = composeWords(list);
    syncPanelMeta();
    resetPanelTranslation();
  }

  /** 面板长文本按行分块翻译，避免超出内置翻译器单次输入上限 */
  function splitPanelChunks(text) {
    const MAX = 2000;
    const value = String(text || '');
    if (value.length <= MAX) return [value];
    const chunks = [];
    let current = '';
    for (const line of value.split('\n')) {
      if (line.length > MAX) {
        if (current) {
          chunks.push(current);
          current = '';
        }
        for (let offset = 0; offset < line.length; offset += MAX) {
          chunks.push(line.slice(offset, offset + MAX));
        }
        continue;
      }
      if (current && current.length + line.length + 1 > MAX) {
        chunks.push(current);
        current = '';
      }
      current = current ? `${current}\n${line}` : line;
    }
    if (current) chunks.push(current);
    return chunks.length ? chunks : [value];
  }

  /** 清空面板里的译文区并取消正在进行的翻译 */
  function resetPanelTranslation() {
    panelTransSeq += 1;
    if (!refs?.panelTrans) return;
    refs.panelTrans.hidden = true;
    refs.panelTransText.value = '';
    refs.panelTransMeta.textContent = '';
    refs.panelCopyTrans.hidden = true;
    refs.panelTranslate.disabled = false;
    refs.panelTranslate.textContent = '翻译';
    syncPanelLayout();
  }

  function hidePanelTranslation() {
    if (!refs?.panelTrans) return;
    panelTransSeq += 1;
    refs.panelTrans.hidden = true;
    refs.panelTransText.value = '';
    refs.panelTransMeta.textContent = '';
    refs.panelCopyTrans.hidden = true;
    refs.panelTranslate.disabled = false;
    refs.panelTranslate.textContent = '翻译';
    syncPanelLayout();
  }

  /** 把面板里的识别文字翻成另一种语言，结果直接显示在下方译文区 */
  async function translatePanelText() {
    if (!refs?.panelText) return;
    const value = String(refs.panelText.value || '').trim();
    if (!value) {
      toast('面板里还没有文字');
      return;
    }
    const source = looksChinese(value) ? 'zh' : 'en';
    const target = source === 'zh' ? 'en' : 'zh';
    const chunks = splitPanelChunks(value);
    const seq = ++panelTransSeq;
    refs.panelTrans.hidden = false;
    refs.panelTransText.value = '';
    refs.panelTransMeta.textContent = '正在翻译…';
    refs.panelCopyTrans.hidden = true;
    refs.panelTranslate.disabled = true;
    refs.panelTranslate.textContent = '翻译中…';
    syncPanelLayout();
    const outputs = [];
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        if (!refs || seq !== panelTransSeq) return;
        if (chunks.length > 1) refs.panelTransMeta.textContent = `正在翻译 ${index + 1}/${chunks.length}…`;
        const part = await translateText(chunks[index], { source, target });
        if (!refs || seq !== panelTransSeq) return;
        outputs.push(part);
        refs.panelTransText.value = outputs.join('\n');
      }
      const joined = outputs.join('\n');
      refs.panelTransMeta.textContent = `${source === 'zh' ? '中文 → 英文' : '英文 → 中文'} · ${joined.length} 字`;
      refs.panelCopyTrans.hidden = false;
      toast('翻译完成', 1800);
    } catch (error) {
      if (!refs || seq !== panelTransSeq) return;
      refs.panelTransMeta.textContent = error?.message || '翻译失败，请稍后重试';
    } finally {
      if (seq === panelTransSeq && refs?.panelTranslate) {
        refs.panelTranslate.disabled = false;
        refs.panelTranslate.textContent = '翻译';
      }
    }
  }

  async function copyPanelTranslation() {
    const value = String(refs?.panelTransText?.value || '').trim();
    if (!value) {
      toast('还没有译文');
      return;
    }
    const ok = await copyText(value);
    toast(ok ? `已复制译文 ${value.length} 字` : '复制失败，请手动全选复制');
  }

  function syncPanelMeta() {
    const value = String(refs?.panelText?.value || '');
    if (!refs?.panelMeta) return;
    const lines = value ? value.split('\n').length : 0;
    refs.panelMeta.textContent = value ? `${lines} 行 · ${value.length} 字` : '';
  }

  /** 面板打开时给图片让出空间：宽屏收窄右侧，窄屏抬高底边，图片都能完整露出来 */
  function syncPanelLayout() {
    if (!refs) return;
    const visible = Boolean(refs.panel && !refs.panel.hidden);
    refs.host.classList.toggle('has-textpanel', visible);
    // 面板刚显示时高度还没定下来，等下一帧量准了再重排图片
    window.requestAnimationFrame(() => {
      if (!refs) return;
      updatePanelInset();
      onResize();
    });
  }

  /** 窄屏下把抽屉高度写进变量，stage 的底边按它让位，避免整块盖住图片 */
  function updatePanelInset() {
    if (!refs?.host || !refs?.panel) return;
    if (refs.panel.hidden) {
      refs.host.style.removeProperty('--rb-panel-h');
      return;
    }
    const hostRect = refs.host.getBoundingClientRect();
    const panelRect = refs.panel.getBoundingClientRect();
    if (!panelRect.height) return;
    const inset = Math.max(0, Math.round(hostRect.bottom - panelRect.top) + 8);
    refs.host.style.setProperty('--rb-panel-h', `${inset}px`);
  }

  function showTextPanel() {
    if (!refs?.panel) return;
    refs.panel.hidden = false;
    syncPanelLayout();
  }

  function hideTextPanel() {
    if (!refs?.panel || refs.panel.hidden) return;
    refs.panel.hidden = true;
    syncPanelLayout();
  }

  async function copyPanelText() {
    const value = String(refs?.panelText?.value || '').trim();
    if (!value) {
      toast('面板里还没有文字');
      return;
    }
    const ok = await copyText(value);
    toast(ok ? `已复制 ${value.length} 字` : '复制失败，请手动全选复制');
  }

  /** 重新识别：丢掉这张图的缓存，再跑一遍 */
  async function retryOcr() {
    if (!open || !naturalWidth || text.loading) return;
    const source = ocrSourceFor(gallery[index]);
    if (source) textCache.delete(source);
    clearTextLayer();
    ocrRequested = true;
    toast('正在重新识别…', 3000);
    await ensureTextLayer(false);
  }

  /** 关掉文字层方便纯看图；识别结果留在缓存里，再打开不用重新识别 */
  function clearTextLayer() {
    text.enabled = false;
    text.lines = [];
    wordNodes = [];
    clearSelection();
    clearHighlight();
    hideTextPanel();
    if (!refs) return;
    refs.textlayer.replaceChildren();
    refs.textlayer.hidden = true;
    refs.textlayer.style.transform = '';
    refs.textlayer.style.width = '';
    refs.textlayer.style.height = '';
    refs.text.classList.remove('is-active');
    refs.text.setAttribute('aria-pressed', 'false');
    refs.text.title = '识别图片文字，可直接划选复制（T）';
    refs.hint.textContent = DEFAULT_HINT;
    refs.panelText.value = '';
    if (refs.panelMeta) refs.panelMeta.textContent = '';
    resetPanelTranslation();
  }

  /** 清掉画布上的选区：只在选区落在文字层里时才动，别影响页面自己的选区 */
  function clearSelection() {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      const anchor = selection.anchorNode;
      if (refs?.textlayer?.contains(anchor)) selection.removeAllRanges();
    }
    hideSelbar();
  }

  function selectAllText() {
    if (!open || !refs || !text.enabled) return;
    const range = document.createRange();
    range.selectNodeContents(refs.textlayer);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
    onSelectionChange();
  }

  /* ------------------------------ 选区操作条 ------------------------------ */

  /**
   * 按逻辑行从上到下、行内从左到右排一遍，复制顺序才跟人读的一致。
   * 引擎给的行号只用来渲染，复制一律按词框位置重排。
   */
  function orderedWords() {
    return wordNodes.slice().sort((a, b) => (a.row - b.row) || (a.x - b.x));
  }

  /** 同一逻辑行里两个词之间的水平间隙（图片像素）；跨行按 0 算 */
  function gapBetween(from, to) {
    if (!from || !to || from.row !== to.row) return 0;
    return Math.max(0, to.x - (from.x + from.w));
  }

  /**
   * 把一串词拼成可粘贴的文本：行号变了就换行，同一行按原图间隙补空格。
   * 划词、自绘拖选、文字面板三处都走这一份，口径不会再各算一套。
   */
  function composeWords(words) {
    let output = '';
    let previous = null;
    (Array.isArray(words) ? words : []).forEach((word) => {
      const value = String(word?.text || '');
      if (!value) return;
      if (previous && word.row !== previous.row) {
        output += '\n';
      } else if (output) {
        const gap = previous ? gapBetween(previous, word) : 0;
        const size = Math.min(previous?.h || word.h || 1, word.h || 1);
        if (core.needsSpace(output, value, gap, size)) output += ' ';
      }
      output += value;
      previous = word;
    });
    return output.trim();
  }

  /**
   * 按词把选中的部分拼回文字：浏览器原生选区不会自己补空格与换行。
   * 每个词只取真正划到的那几个字——之前整词取用，划 "Alice" 会把整块
   * "Alice Wang" 一起复制出去。
   */
  function selectionToText(range) {
    if (!refs?.textlayer) return '';
    const picked = [];
    orderedWords().forEach((entry) => {
      const value = core.clipWordText(range, entry.node);
      if (value) picked.push({ ...entry, text: value });
    });
    return composeWords(picked);
  }

  function hideSelbar() {
    if (refs?.selbar) refs.selbar.hidden = true;
    selectionText = '';
  }

  /** 高亮画在 canvas 上：圆角、上下收一点，比原生选区贴字 */
  function paintHighlight(range) {
    paintBoxes(range ? range.getClientRects() : null);
  }

  function paintBoxes(input) {
    const canvas = refs?.highlight;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    const boxes = core.selectionBoxes(input || []);
    if (!boxes.length) return;
    context.fillStyle = 'rgba(88, 166, 255, 0.32)';
    for (const box of boxes) {
      const radius = Math.min(3, box.height / 2);
      context.beginPath();
      if (typeof context.roundRect === 'function') {
        context.roundRect(box.left, box.top, box.width, box.height, radius);
      } else {
        context.rect(box.left, box.top, box.width, box.height);
      }
      context.fill();
    }
  }

  function clearHighlight() {
    const canvas = refs?.highlight;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (context) context.clearRect(0, 0, canvas.width, canvas.height);
  }

  function scheduleSelection() {
    if (selectionFrame) return;
    selectionFrame = window.requestAnimationFrame(() => {
      selectionFrame = 0;
      onSelectionChange();
    });
  }

  /** 松开鼠标 / 手指后浮条才出现，拖选过程中只跟手画高亮 */
  function onSelectEnd() {
    if (!selectingDrag && !dragSelect) return;
    selectingDrag = false;
    if (dragSelect) {
      finishDragSelection();
      return;
    }
    scheduleSelection();
  }

  /** 取当前原生选区：必须是从文字层里划出来的，才认 */
  /** 只取当前选区，不做任何文字计算 */
  function currentRange() {
    if (!refs?.textlayer || refs.textlayer.hidden) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    if (!refs.textlayer.contains(selection.anchorNode)) return null;
    return selection.getRangeAt(0);
  }

  function readSelection(range = currentRange()) {
    if (!range) return null;
    const commit = dragCommit;
    const sameAsCommit = commit
      && range.startContainer === commit.startNode
      && range.startOffset === commit.startOffset
      && range.endContainer === commit.endNode
      && range.endOffset === commit.endOffset;
    const value = sameAsCommit ? commit.text : selectionToText(range);
    if (!value) return null;
    // 用最后一行的高亮框定位，操作条跟着鼠标松手的位置走
    const rects = range.getClientRects();
    const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    return { value, rect, range };
  }

  /** 选区一变就跟着摆位置；靠近视口边缘时夹回来，避免浮条跑出屏幕 */
  function onSelectionChange() {
    if (!refs?.selbar || !refs.selStatus) return;
    const range = currentRange();
    // 拖选过程中只要高亮：此时既不需要拼接文字，也不需要给浮条定位。
    // 自绘拖选时原生选区还空着，高亮由 paintPicks 负责，这里不要清掉它
    if (selectingDrag) {
      selectionText = '';
      lastSelectAt = Date.now();
      refs.selbar.hidden = true;
      if (range) paintHighlight(range);
      return;
    }
    const picked = readSelection(range);
    paintHighlight(picked?.range || null);
    if (!picked) {
      hideSelbar();
      return;
    }
    selectionText = picked.value;
    lastSelectAt = Date.now();
    refs.selStatus.textContent = `已选 ${picked.value.length} 字`;
    refs.selbar.hidden = false;

    const barWidth = refs.selbar.offsetWidth;
    const barHeight = refs.selbar.offsetHeight;
    const maxLeft = Math.max(8, window.innerWidth - barWidth - 8);
    const left = Math.min(Math.max(8, picked.rect.left + picked.rect.width / 2 - barWidth / 2), maxLeft);
    // 选在上半部分就放到选区下方，选在下半部分就放上方：尽量不压住正在看的那几行
    const spaceAbove = picked.rect.top - 8;
    const spaceBelow = window.innerHeight - picked.rect.bottom - 8;
    const preferBelow = picked.rect.top < window.innerHeight * 0.45 || spaceAbove < barHeight + 10;
    let top = preferBelow && spaceBelow >= barHeight + 10 ? picked.rect.bottom + 10 : picked.rect.top - barHeight - 10;
    top = Math.min(Math.max(8, top), Math.max(8, window.innerHeight - barHeight - 8));
    refs.selbar.style.left = `${round(left)}px`;
    refs.selbar.style.top = `${round(top)}px`;
  }

  /** 选中给定的词节点（按 DOM 顺序连续的一段） */
  function selectWords(nodes) {
    const list = (Array.isArray(nodes) ? nodes : []).filter(Boolean);
    if (!list.length) return;
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.setStartBefore(list[0]);
    range.setEndAfter(list[list.length - 1]);
    selection.removeAllRanges();
    selection.addRange(range);
    onSelectionChange();
  }

  /**
   * 点一下词就选中整个词。
   * 适应窗口时一行字在屏幕上可能只有两三像素，拖选很难对准，
   * 单击选中整词后直接点「复制」比反复放大了划更省事。
   */
  function onWordClick(event) {
    if (!open || !refs || !text.enabled) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const node = target.closest('.rb-gip-word');
    if (!node || !refs.textlayer.contains(node)) return;
    const selection = window.getSelection();
    if (!selection) return;
    // 刚拖选完的那一段保留用户的选区，不要换成单个词
    if (!selection.isCollapsed && refs.textlayer.contains(selection.anchorNode)) return;
    if (Date.now() - lastDragEnd < 300) return;
    selectWords([node]);
  }

  /** 把选区扩到它覆盖到的整行：一行里有 Alice 和 Wang 两个词，一次就能整行复制 */
  function selectWholeLines() {
    if (!open || !refs || !text.enabled) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    const nodes = [...refs.textlayer.querySelectorAll('.rb-gip-word')];
    const lines = new Set();
    nodes.forEach((node) => {
      if (core.clipWordText(range, node)) lines.add(node.dataset.line);
    });
    if (!lines.size) return;
    selectWords(nodes.filter((node) => lines.has(node.dataset.line)));
  }

  /** 小字在屏幕上只有两三像素高，屏幕上离词框这么近也算点中 */
  const NEAR_WORD_PX = 10;

  function pickWordNear(clientX, clientY) {
    if (!open || !text.enabled || !wordNodes.length || rotation) return null;
    const layer = refs?.textlayer;
    if (!layer) return null;
    // 用文字层自己的外框换算：它和图片共用同一串变换，左上角就是图片左上角
    const box = layer.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const localX = (clientX - box.left) / scale;
    const localY = (clientY - box.top) / scale;
    const tolerance = NEAR_WORD_PX / Math.max(scale, 0.01);
    let best = null;
    wordNodes.forEach((entry) => {
      const dx = Math.max(entry.x - localX, 0, localX - (entry.x + entry.w));
      const dy = Math.max(entry.y - localY, 0, localY - (entry.y + entry.h));
      const distance = Math.hypot(dx, dy);
      if (distance > tolerance) return;
      if (!best || distance < best.distance) best = { entry, distance };
    });
    return best ? best.entry.node : null;
  }

  /* ---------------------- 自己驱动拖选：跟手、不跳字 ---------------------- */

  /** 指针落在哪个词框上；落在空白处就取最近的一个，保证拖过空白也连续 */
  function pickEntryForDrag(clientX, clientY) {
    const layer = refs?.textlayer;
    if (!layer || !wordNodes.length || rotation) return null;
    const box = layer.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const localX = (clientX - box.left) / scale;
    const localY = (clientY - box.top) / scale;
    let best = null;
    for (const entry of wordNodes) {
      const dx = Math.max(entry.x - localX, 0, localX - (entry.x + entry.w));
      const dy = Math.max(entry.y - localY, 0, localY - (entry.y + entry.h));
      const distance = Math.hypot(dx, dy);
      if (!best || distance < best.distance) best = { entry, distance };
    }
    return best ? best.entry : null;
  }

  /** 指针横坐标落在词的哪个字符位置，用来支持只划半个词 */
  function charOffsetAt(entry, clientX) {
    const layer = refs?.textlayer;
    const value = entry.node.textContent || '';
    if (!layer || !value) return 0;
    const box = layer.getBoundingClientRect();
    const localX = (clientX - box.left) / scale;
    const ratio = (localX - entry.x) / Math.max(1, entry.w);
    return Math.max(0, Math.min(value.length, Math.round(ratio * value.length)));
  }

  /** 按按下点与当前点，算出应该选中哪些词的哪几个字 */
  function buildDragPicks(clientX, clientY) {
    if (!dragSelect) return [];
    const target = pickEntryForDrag(clientX, clientY);
    if (!target) return [];
    const targetIdx = wordNodes.indexOf(target);
    if (targetIdx < 0) return [];
    const targetChar = charOffsetAt(target, clientX);
    const forward = dragSelect.anchorIdx <= targetIdx;
    const lo = forward ? dragSelect.anchorIdx : targetIdx;
    const hi = forward ? targetIdx : dragSelect.anchorIdx;
    const startChar = forward ? dragSelect.anchorChar : targetChar;
    const endChar = forward ? targetChar : dragSelect.anchorChar;
    const picks = [];
    for (let i = lo; i <= hi; i += 1) {
      const entry = wordNodes[i];
      if (!entry) continue;
      const length = (entry.node.textContent || '').length;
      let from = 0;
      let to = length;
      if (lo === hi) {
        from = Math.min(startChar, endChar);
        to = Math.max(startChar, endChar);
      } else if (i === lo) {
        from = startChar;
      } else if (i === hi) {
        to = endChar;
      }
      from = Math.max(0, Math.min(length, from));
      to = Math.max(0, Math.min(length, to));
      if (to > from) picks.push({ entry, from, to });
    }
    return picks;
  }

  /** 直接把选中的词段画成高亮，不经过浏览器选区，指针到哪就画到哪 */
  function paintPicks(picks) {
    const layer = refs?.textlayer;
    if (!layer) return;
    const box = layer.getBoundingClientRect();
    if (!box.width) return;
    const rects = [];
    picks.forEach(({ entry, from, to }) => {
      const length = Math.max(1, (entry.node.textContent || '').length);
      const left = box.left + (entry.x + entry.w * (from / length)) * scale;
      const right = box.left + (entry.x + entry.w * (to / length)) * scale;
      if (right - left < 0.5) return;
      rects.push({ left, top: box.top + entry.y * scale, width: right - left, height: entry.h * scale });
    });
    paintBoxes(rects);
  }

  function onDragMove(event) {
    if (!dragSelect || !refs) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) return;
    event.preventDefault();
    const picks = buildDragPicks(event.clientX, event.clientY);
    if (!picks.length) return;
    dragSelect.picks = picks;
    paintPicks(picks);
  }

  /** 按逻辑行拼接自绘选中的词段，空格规则与划词完全一致 */
  function composePicks(picks) {
    const list = (Array.isArray(picks) ? picks : [])
      .map(({ entry, from, to }) => ({
        ...entry,
        text: String(entry.node.textContent || '').slice(from, to)
      }))
      .filter((item) => item.text)
      .sort((a, b) => (a.row - b.row) || (a.x - b.x));
    return composeWords(list);
  }

  /** 松手：把自绘的选区落成一次原生 Range，复制与翻译都走原来的逻辑 */
  function finishDragSelection() {
    const picks = dragSelect?.picks || [];
    dragSelect = null;
    refs?.textlayer?.classList.remove('is-dragging');
    if (!picks.length) {
      clearSelection();
      clearHighlight();
      return;
    }
    const first = picks[0];
    const last = picks[picks.length - 1];
    const startNode = first.entry.node.firstChild;
    const endNode = last.entry.node.firstChild;
    if (!startNode || !endNode) return;
    const range = document.createRange();
    const startOffset = Math.min(first.from, startNode.length);
    const endOffset = Math.min(last.to, endNode.length);
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
    // 用词段原文拼一遍：浏览器按几何裁字，边界上偶尔会多算或少算一个字
    dragCommit = {
      text: composePicks(picks),
      startNode,
      startOffset,
      endNode,
      endOffset
    };
    onSelectionChange();
  }

  /* ------------------------------ 识别 ------------------------------ */

  /**
   * 工具栏的文字按钮。
   * 识别按需触发：打开图片时不跑引擎，图大时先卡几秒不值得；
   * 用户点过一次之后，本次查看里翻到别的图会自动跟上（ocrRequested）。
   * 文字层开着但面板收起了，再点一次只把面板叫回来。
   */
  async function toggleTextLayer() {
    if (!open || !naturalWidth || text.loading) return;
    if (text.enabled) {
      if (refs.panel?.hidden) showTextPanel();
      else clearTextLayer();
      return;
    }
    if (!ocrSourceFor(gallery[index])) {
      toast('取不到图片地址，这张图暂不支持识别');
      return;
    }
    ocrRequested = true;
    if (!textHintShown) {
      textHintShown = true;
      toast('正在识别图中文字…', 3000);
    }
    await ensureTextLayer(false);
  }

  /**
   * 运行一次文字识别：同一张图只跑一次，结果按图片地址缓存，来回切图不会重复跑引擎。
   * auto 为 true 表示是翻图时自动补跑，失败与“没识别到文字”都不打扰用户。
   */
  async function ensureTextLayer(auto) {
    if (!open || !naturalWidth || text.loading || text.enabled) return;
    const source = ocrSourceFor(gallery[index]);
    if (!source) return;

    const cached = textCache.get(source);
    if (cached) {
      applyTextLayer(cached);
      return;
    }

    const token = loadToken;
    text.loading = true;
    refs.text.classList.add('is-busy');
    refs.text.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'rb:ocr-image', source });
      if (!open || token !== loadToken) return;
      if (!response?.ok) throw new Error(response?.error || '文字识别失败，请稍后重试');

      const result = {
        lines: Array.isArray(response.lines) ? response.lines : [],
        text: String(response.text || '')
      };
      if (!result.lines.length) {
        // 自动识别没结果就当普通图片看，不打扰；用户主动点按钮时才说明
        if (!auto) toast(result.text ? '识别完成，但没能定位到文字位置' : '这张图片里没有识别到文字');
        return;
      }
      if (textCache.size >= TEXT_CACHE_MAX) {
        textCache.delete(textCache.keys().next().value);
      }
      textCache.set(source, result);
      applyTextLayer(result);
    } catch (error) {
      if (open && token === loadToken) toast(error?.message || '文字识别失败，请稍后重试', 3200);
    } finally {
      text.loading = false;
      if (refs?.text) {
        refs.text.classList.remove('is-busy');
        refs.text.disabled = false;
        // 识别途中换了图：对当前这张补跑一次，别让新图一直没有文字层
        if (open && token !== loadToken && naturalWidth && !text.enabled) void ensureTextLayer(true);
      }
    }
  }

  async function copySelection() {
    const value = selectionText || readSelection()?.value || '';
    if (!value) return;
    const ok = await copyText(value);
    toast(ok ? `已复制 ${value.length} 字` : '复制失败，请手动选择复制');
  }

  /** 原生 Ctrl+C 会把相邻的透明文字直接连起来，这里换成规整过的文本 */
  function onCopy(event) {
    if (!refs || !event.clipboardData) return;
    const picked = readSelection();
    if (!picked) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', picked.value);
  }

  /* ------------------------------ 划词翻译 ------------------------------ */

  /** 内置翻译可用但不一定装了模型，迟迟不回就转 AI，避免一直停在「正在翻译…」 */
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => resolve(''), ms);
      promise.then(
        (value) => {
          window.clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          window.clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  async function builtinTranslate(value, source = 'en', target = 'zh') {
    if (typeof Translator === 'undefined') return '';
    const availability = await Translator.availability({ sourceLanguage: source, targetLanguage: target });
    if (availability !== 'available' && availability !== 'readily') return '';
    const key = `${source}-${target}`;
    let translator = builtinTranslators.get(key);
    if (!translator) {
      translator = await Translator.create({ sourceLanguage: source, targetLanguage: target });
      builtinTranslators.set(key, translator);
    }
    const output = await translator.translate(value);
    return output ? String(output).trim() : '';
  }

  async function translateText(value, { source = 'en', target = 'zh' } = {}) {
    // 内置翻译走本机模型，离线、不把选中内容发出去
    try {
      const local = await withTimeout(builtinTranslate(value, source, target), 8000);
      if (local) return local;
    } catch {
      /* 内置模型不可用就退回 AI 精翻 */
    }

    const response = await chrome.runtime.sendMessage({ type: 'rb:page-translate', texts: [value] });
    if (!response?.ok) throw new Error(response?.error || '翻译失败，请稍后重试');
    const output = Array.isArray(response.texts) ? String(response.texts[0] || '') : '';
    if (!output.trim()) throw new Error('没有拿到译文');
    return output.trim();
  }

  async function translateSelection() {
    const value = selectionText || readSelection()?.value || '';
    if (!value) return;
    const source = looksChinese(value) ? 'zh' : 'en';
    const target = source === 'zh' ? 'en' : 'zh';
    lastTranslation = '';
    showTranslate('正在翻译…', true);
    try {
      const result = await translateText(value, { source, target });
      lastTranslation = result;
      showTranslate(result);
    } catch (error) {
      showTranslate(error?.message || '翻译失败，请稍后重试');
    }
  }

  function showTranslate(value, pending = false) {
    if (!refs) return;
    refs.transText.textContent = value;
    refs.transText.classList.toggle('is-pending', Boolean(pending));
    refs.transCopy.disabled = Boolean(pending) || !value;
    refs.trans.hidden = false;
  }

  function hideTranslate() {
    lastTranslation = '';
    if (!refs) return;
    refs.trans.hidden = true;
    refs.transText.textContent = '';
    refs.transText.classList.remove('is-pending');
  }

  async function copyTranslation() {
    if (!lastTranslation) return;
    const ok = await copyText(lastTranslation);
    toast(ok ? '已复制译文' : '复制失败，请手动复制');
  }

  /* ------------------------------ 键盘与关闭 ------------------------------ */

  function onKeyDown(event) {
    if (!open) return;
    // 标注中先让标注层接管：撤销、退工具、文字输入框里的按键
    if (annotator && annotator.handleKeyDown(event)) return;
    // 光标在文字面板里时，输入、全选、方向键都该按输入框的规矩来
    if (isTextField(event.target)) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hideTextPanel();
      }
      return;
    }
    if (event.key === 'Tab') {
      trapFocus(event);
      return;
    }

    // 文字层开着时 Ctrl / Cmd + A 全选识别出的文字；Ctrl+C 交给浏览器原生复制
    if (text.enabled && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      event.stopPropagation();
      selectAllText();
      return;
    }

    const handled = new Set([
      'Escape', 'ArrowLeft', 'ArrowRight', '+', '=', '-', '_', '0', '1',
      'r', 'R', 'd', 'D', 't', 'T', 'e', 'E', 'Home', 'End'
    ]);
    // 灯箱打开时挡住 GitHub 的全局快捷键，避免按 t / ? 之类跳走
    event.stopPropagation();
    if (!handled.has(event.key)) return;

    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        // 逐层退：先退标注，再关译文，再清选区，再收面板，都没有才关预览
        if (editing) toggleEdit(false);
        else if (refs.trans && !refs.trans.hidden) hideTranslate();
        else if (refs.selbar && !refs.selbar.hidden) clearSelection();
        else if (refs.panel && !refs.panel.hidden) hideTextPanel();
        else closePreview();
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
      case 't':
      case 'T':
        event.preventDefault();
        void toggleTextLayer();
        break;
      case 'e':
      case 'E':
        event.preventDefault();
        toggleEdit();
        break;
      case 'Home':
        event.preventDefault();
        if (gallery.length) {
          index = 0;
          renderItem();
        }
        break;
      case 'End':
        event.preventDefault();
        if (gallery.length) {
          index = gallery.length - 1;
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
      // 窗口或面板尺寸变了，先把让位高度更新，再按新的可用区域重排
      updatePanelInset();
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
    pointers = new Map();
    drag = null;
    pinch = null;
    lastTap = 0;
    clearTextLayer();
    hideTranslate();
    if (selectionFrame) {
      window.cancelAnimationFrame(selectionFrame);
      selectionFrame = 0;
    }
    selectingDrag = false;
    dragSelect = null;
    dragCommit = null;
    ocrRequested = false;
    window.clearTimeout(animationTimer);
    refs.stage.classList.remove('is-grabbing');
    if (annotator) {
      annotator.destroy();
      annotator = null;
    }
    editing = false;

    host.classList.remove('is-open');
    host.classList.add('is-closing');

    const finish = () => {
      if (open) return;
      host.hidden = true;
      host.classList.remove('is-closing');
      refs.img.removeAttribute('src');
      refs.img.style.transform = '';
      refs.img.style.opacity = '';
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

  /** 光标是不是落在输入类控件里：这时候快捷键要让位给输入框自己 */
  function isTextField(node) {
    if (!(node instanceof HTMLElement)) return false;
    const tag = node.tagName;
    return tag === 'TEXTAREA' || tag === 'INPUT' || node.isContentEditable;
  }

  function round(value, digits = 2) {
    const factor = 10 ** digits;
    return Math.round((Number(value) || 0) * factor) / factor;
  }
})();
