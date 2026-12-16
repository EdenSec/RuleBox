/**
 * 笔记内的图片查看器（灯箱）
 *
 * 与 GitHub 页内查看器共用 image-preview-core.js 的几何计算与文字层判定，
 * 样式复用 github-image-preview.css 的 .rb-gip-* 类，两处手感保持一致。
 * 与内容脚本那份的区别：
 * 1. 图片来自笔记里的 data URL，不是页面上的链接，所以没有下载与「打开原图」；
 * 2. 识别结果可以直接「插入到笔记」，由调用方传回调，查看器不碰编辑器；
 * 3. 用 ES module 编写，只在扩展页面里跑，不需要考虑站点 CSP。
 */

import { el, copyText } from '../core/utils.js';

const core = globalThis.RuleBoxImagePreviewCore;

const MIN_SCALE = 0.05;
const MAX_SCALE = 12;
const SWIPE_DISTANCE = 80;
const DOUBLE_TAP_MS = 320;
const ANIMATION_MS = 220;
const DEFAULT_HINT = '滚轮缩放 · 双击切换 · ← → 换图 · Esc 关闭 · T 识别文字 · E 标注';
const TEXT_HINT = '划选文字即可复制 · 点词选中，可「选整行」· Ctrl+A 全选';
const ANNO_HINT = '选工具后在图上拖动 · 贴图可粘贴或拖入，选中后拉四角或浮条缩放 · 抠图拿走一块、复印复制一块 · 底部可复制或保存';
/** 送识别的图片长边上限，控制消息体大小 */
const OCR_MAX_SIDE = 2600;

let refs = null;
let items = [];
let index = 0;
let onInsert = null;
let onInsertImage = null;
let onClose = null;

let naturalWidth = 0;
let naturalHeight = 0;
let fit = 1;
let scale = 1;
let tx = 0;
let ty = 0;
let rotation = 0;

let pointers = new Map();
let drag = null;
let pinch = null;
let lastTap = 0;
let lastDragEnd = 0;
let loadToken = 0;
let animationTimer = 0;
let toastTimer = 0;

const textCache = new Map();
let text = { enabled: false, loading: false, lines: [] };
/** 当前原生选区里的文字，供复制 / 翻译 / 插入使用 */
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
/** 本次查看中用户主动要过文字：之后翻到别的图就自动跟上，别再让他一张张点 */
let ocrRequested = false;
/** 内置翻译器按语言方向缓存：划词翻译与面板翻译共用，避免来回创建模型 */
const builtinTranslators = new Map();
let lastTranslation = '';
/** 面板翻译任务号：重新翻译、收起译文或换图时自增，用来丢弃迟到的译文 */
let panelTransSeq = 0;
/** 标注控制器：只在这次查看里存在，关闭灯箱就销毁 */
let annotator = null;
/** 是否正在标注模式 */
let editing = false;

/* ------------------------------ 小工具 ------------------------------ */

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

/** 光标是不是落在输入类控件里：这时候快捷键要让位给输入框自己 */
function isTextField(node) {
  if (!(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  return tag === 'TEXTAREA' || tag === 'INPUT' || node.isContentEditable;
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

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const node = new Image();
    node.onload = () => resolve(node);
    node.onerror = () => reject(new Error('图片解码失败'));
    node.src = src;
  });
}

/**
 * 把图片压成适合送识别的 data URL：长边不超过 1800，透明底铺白。
 * 笔记里的原图可能有好几 MB，直接塞进消息体又慢又容易超限。
 */
export async function toOcrSource(node) {
  const src = (node && (node.currentSrc || node.src)) || '';
  if (!src) throw new Error('取不到这张图片');
  const image = await loadImage(src);
  const width = image.naturalWidth || image.width || 0;
  const height = image.naturalHeight || image.height || 0;
  if (!width || !height) throw new Error('图片尺寸异常，无法识别');

  const ratio = Math.min(1, OCR_MAX_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('图片处理失败');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);

  // 截图类图片优先保留 PNG；体积过大再转 JPEG，避免消息体过大
  const png = canvas.toDataURL('image/png');
  return png.length > 4 * 1024 * 1024 ? canvas.toDataURL('image/jpeg', 0.92) : png;
}

/* ------------------------------ 界面 ------------------------------ */

function toolButton(role, title, paths) {
  const node = el('button', {
    className: role === 'text' ? 'rb-gip-btn rb-gip-textbtn' : 'rb-gip-btn',
    attrs: { type: 'button', title, 'aria-label': title, 'data-role': role }
  });
  node.append(icon2(paths));
  return node;
}

/** 画一个 20 网格的线性图标，与 GitHub 页内查看器保持同一套线条 */
function icon2(paths) {
  const list = Array.isArray(paths) ? paths : [paths];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  list.forEach((d) => {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  });
  return svg;
}

const ICONS = {
  fit: ['M4 7V4h3', 'M16 7V4h-3', 'M4 13v3h3', 'M16 13v3h-3', 'M7 10h6'],
  rotate: ['M15.5 6.5A6 6 0 1 0 16 12', 'M16 3.5V7h-3.5'],
  text: ['M4 6h12', 'M4 10h12', 'M4 14h7'],
  close: ['M5.5 5.5l9 9', 'M14.5 5.5l-9 9'],
  zoomIn: ['M9 4v10', 'M4 9h10', 'M15.5 15.5L13 13'],
  zoomOut: ['M4 9h10', 'M15.5 15.5L13 13'],
  prev: ['M12.5 4.5L7 10l5.5 5.5'],
  next: ['M7.5 4.5L13 10l-5.5 5.5'],
  edit: ['M4.5 15.5l.9-3.3 7.4-7.4a1.6 1.6 0 0 1 2.3 0l.1.1a1.6 1.6 0 0 1 0 2.3l-7.4 7.4-3.3.9z', 'M11.8 5.8l2.4 2.4']
};

function buildUi() {
  const title = el('span', { className: 'rb-gip-title', attrs: { 'data-role': 'title' } });
  const count = el('span', { className: 'rb-gip-count', attrs: { 'data-role': 'count' } });
  const zoom = el('button', {
    className: 'rb-gip-btn rb-gip-zoom',
    attrs: { type: 'button', 'data-role': 'zoom', title: '在适应窗口与 100% 之间切换' }
  });

  const topbar = el('div', { className: 'rb-gip-topbar' }, [
    el('div', { className: 'rb-gip-meta' }, [title, count]),
    el('div', { className: 'rb-gip-tools' }, [
      toolButton('zoomOut', '缩小（-）', ICONS.zoomOut),
      zoom,
      toolButton('zoomIn', '放大（+）', ICONS.zoomIn),
      toolButton('fit', '适应窗口（0）', ICONS.fit),
      toolButton('rotate', '旋转（R）', ICONS.rotate),
      toolButton('edit', '在图片上标注：涂鸦、文字、马赛克、箭头、框选（E）', ICONS.edit),
      toolButton('text', '识别图片文字，可直接划选复制（T）', ICONS.text),
      toolButton('close', '关闭（Esc）', ICONS.close)
    ])
  ]);

  const img = el('img', {
    className: 'rb-gip-img',
    attrs: { alt: '', draggable: 'false', 'data-role': 'img' }
  });
  const textlayer = el('div', { className: 'rb-gip-textlayer', attrs: { 'data-role': 'textlayer', hidden: 'true' } });
  const spinner = el('div', { className: 'rb-gip-spinner', attrs: { 'data-role': 'spinner' } });
  const errorText = el('span', { className: 'rb-gip-error-text', text: '这张图片打不开，可能数据已损坏' });
  const error = el('div', { className: 'rb-gip-error', attrs: { 'data-role': 'error', hidden: 'true' } }, [errorText]);
  const stage = el('div', { className: 'rb-gip-stage', attrs: { 'data-role': 'stage' } }, [
    img,
    textlayer,
    spinner,
    error
  ]);

  const prev = el('button', {
    className: 'rb-gip-nav rb-gip-prev',
    attrs: { type: 'button', 'data-role': 'prev', title: '上一张（←）', 'aria-label': '上一张' }
  }, [icon2(ICONS.prev)]);
  const next = el('button', {
    className: 'rb-gip-nav rb-gip-next',
    attrs: { type: 'button', 'data-role': 'next', title: '下一张（→）', 'aria-label': '下一张' }
  }, [icon2(ICONS.next)]);

  const info = el('span', { className: 'rb-gip-info', attrs: { 'data-role': 'info' } });
  const hint = el('span', { className: 'rb-gip-hint', attrs: { 'data-role': 'hint', text: DEFAULT_HINT } });
  const footer = el('div', { className: 'rb-gip-footer' }, [
    el('div', { className: 'rb-gip-footer-main' }, [info]),
    hint
  ]);

  // 选中文字后跟在选区上方的操作条，跟微信桌面版一样划完就出现
  const selStatus = el('span', { className: 'rb-gip-sel-status', attrs: { 'data-role': 'sel-status' } });
  const selLine = el('button', { className: 'rb-gip-action', attrs: { type: 'button', title: '把选区扩到整行' } }, '选整行');
  const selCopy = el('button', { className: 'rb-gip-action', attrs: { type: 'button' } }, '复制');
  const selInsert = el('button', { className: 'rb-gip-action', attrs: { type: 'button', hidden: 'true' } }, '插入到笔记');
  const selTrans = el('button', { className: 'rb-gip-action', attrs: { type: 'button' } }, '翻译');
  const selbar = el('div', {
    className: 'rb-gip-selbar',
    attrs: { 'data-role': 'selbar', role: 'toolbar', 'aria-label': '选中文字操作', hidden: 'true' }
  }, [selStatus, selLine, selCopy, selInsert, selTrans]);

  const transText = el('p', { className: 'rb-gip-trans-text', attrs: { 'data-role': 'trans-text' } });
  const transCopy = el('button', { className: 'rb-gip-action', attrs: { type: 'button' } }, '复制译文');
  const transClose = el('button', {
    className: 'rb-gip-btn',
    attrs: { type: 'button', title: '关闭译文', 'aria-label': '关闭译文' }
  }, [icon2(ICONS.close)]);
  const trans = el('div', { className: 'rb-gip-trans', attrs: { 'data-role': 'trans', hidden: 'true' } }, [
    el('div', { className: 'rb-gip-trans-head' }, [
      el('span', { className: 'rb-gip-trans-title', text: '译文' }),
      transClose
    ]),
    transText,
    el('div', { className: 'rb-gip-trans-foot' }, [transCopy])
  ]);

  // 识别出来的全文放在右侧面板：可改、可全选、可复制，噪声就地删掉再拿走
  const panelMeta = el('span', { className: 'rb-gip-panel-meta', attrs: { 'data-role': 'panel-meta' } });
  const panelClose = el('button', {
    className: 'rb-gip-btn',
    attrs: { type: 'button', 'data-role': 'panel-close', title: '收起文字面板（文字层保留）', 'aria-label': '收起文字面板' }
  }, [icon2(ICONS.close)]);
  const panelText = el('textarea', {
    className: 'rb-gip-panel-text',
    attrs: {
      'data-role': 'panel-text',
      spellcheck: 'false',
      autocapitalize: 'off',
      autocomplete: 'off',
      placeholder: '这张图里没有识别到文字'
    }
  });
  const panelCopy = el('button', { className: 'rb-gip-action', attrs: { type: 'button', 'data-role': 'panel-copy' } }, '复制全部');
  const panelTranslate = el('button', {
    className: 'rb-gip-action',
    attrs: { type: 'button', 'data-role': 'panel-translate', title: '把面板里的文字翻成中文或英文' }
  }, '翻译');
  const panelCopyTrans = el('button', { className: 'rb-gip-action', attrs: { type: 'button', 'data-role': 'panel-copy-trans', hidden: 'true' } }, '复制译文');
  const panelInsert = el('button', { className: 'rb-gip-action', attrs: { type: 'button', 'data-role': 'panel-insert', hidden: 'true' } }, '插入到笔记');
  const panelRetry = el('button', { className: 'rb-gip-action', attrs: { type: 'button', 'data-role': 'panel-retry', title: '丢掉这次的识别结果重跑一遍' } }, '重新识别');

  // 面板内译文区：识别结果可以直接翻，译文可单独复制、可收起
  const panelTransMeta = el('span', { className: 'rb-gip-panel-meta', attrs: { 'data-role': 'panel-trans-meta' } });
  const panelTransClose = el('button', {
    className: 'rb-gip-btn',
    attrs: { type: 'button', title: '收起译文', 'aria-label': '收起译文' }
  }, [icon2(ICONS.close)]);
  const panelTransText = el('textarea', {
    className: 'rb-gip-panel-text rb-gip-panel-trans-text',
    attrs: {
      'data-role': 'panel-trans-text',
      readonly: 'true',
      spellcheck: 'false',
      placeholder: '点击下方「翻译」生成译文'
    }
  });
  const panelTrans = el('div', { className: 'rb-gip-panel-trans', attrs: { 'data-role': 'panel-trans', hidden: 'true' } }, [
    el('div', { className: 'rb-gip-panel-head' }, [
      el('span', { className: 'rb-gip-panel-title', text: '译文' }),
      panelTransMeta,
      panelTransClose
    ]),
    panelTransText
  ]);

  const panel = el('div', { className: 'rb-gip-panel', attrs: { 'data-role': 'panel', hidden: 'true' } }, [
    el('div', { className: 'rb-gip-panel-head' }, [
      el('span', { className: 'rb-gip-panel-title', text: '图中文字' }),
      panelMeta,
      panelClose
    ]),
    panelText,
    panelTrans,
    el('div', { className: 'rb-gip-panel-foot' }, [panelTranslate, panelCopyTrans, panelCopy, panelInsert, panelRetry])
  ]);

  const backdrop = el('div', { className: 'rb-gip-backdrop', attrs: { 'aria-hidden': 'true' } });
  // 选区高亮自己画：原生 ::selection 按整个行框涂色，压在扫描件上又粗又糊
  const highlight = el('canvas', { className: 'rb-gip-highlight', attrs: { 'data-role': 'highlight', 'aria-hidden': 'true' } });
  const toastNode = el('div', { className: 'rb-gip-toast', attrs: { 'data-role': 'toast', role: 'status', 'aria-live': 'polite', hidden: 'true' } });

  const root = el('div', {
    className: 'rb-gip-root',
    attrs: {
      id: 'rb-gip-root',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '图片查看器',
      tabindex: '-1'
    }
  }, [backdrop, stage, highlight, topbar, prev, next, footer, selbar, trans, panel, toastNode]);

  refs = {
    root,
    backdrop,
    stage,
    highlight,
    img,
    textlayer,
    spinner,
    error,
    title,
    count,
    zoom,
    zoomIn: root.querySelector('[data-role="zoomIn"]'),
    zoomOut: root.querySelector('[data-role="zoomOut"]'),
    fit: root.querySelector('[data-role="fit"]'),
    rotate: root.querySelector('[data-role="rotate"]'),
    edit: root.querySelector('[data-role="edit"]'),
    text: root.querySelector('[data-role="text"]'),
    close: root.querySelector('[data-role="close"]'),
    prev,
    next,
    info,
    hint,
    selbar,
    selStatus,
    selLine,
    selCopy,
    selInsert,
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
    panelInsert,
    panelRetry,
    panelClose,
    panelTrans,
    panelTransMeta,
    panelTransText,
    panelTransClose,
    toast: toastNode
  };
  return root;
}

/* ------------------------------ 标注 ------------------------------ */

function exportFileName() {
  const item = items[index];
  const base = String(item?.label || '图片')
    .replace(/\.[^.\\/]+$/, '')
    .trim();
  return `${base || '图片'}-标注.png`;
}

function createAnnotator() {
  const factory = globalThis.RuleBoxImageAnnotate;
  if (!factory || !refs) return null;
  return factory.create({
    stage: refs.stage,
    root: refs.root,
    getView: () => ({ scale, rotation }),
    getName: exportFileName,
    // 笔记侧才给得出回调，GitHub 页内预览没有笔记可插
    onInsert: onInsertImage ? (blob) => onInsertImage(blob) : undefined,
    onToast: toast
  });
}

/** 进入 / 退出标注模式；进退都要把文字层的浮条收掉，免得压着画布挡手 */
function toggleEdit(force) {
  const next = typeof force === 'boolean' ? force : !editing;
  if (next === editing) return;
  if (!annotator) {
    toast('标注模块未加载');
    return;
  }
  if (next && !naturalWidth) return;
  editing = next;
  refs.edit.classList.toggle('is-active', editing);
  refs.edit.setAttribute('aria-pressed', editing ? 'true' : 'false');
  if (editing) {
    clearSelection();
    hideSelbar();
    hideTextPanel();
    hideTranslate();
    toast('选一个工具，在图上按住拖动即可标注');
  }
  annotator.setActive(editing);
  refs.hint.textContent = editing ? ANNO_HINT : text.enabled ? TEXT_HINT : DEFAULT_HINT;
}

/* ------------------------------ 视图 ------------------------------ */

function viewportSize() {
  const rect = refs?.stage?.getBoundingClientRect();
  const width = rect ? rect.width : window.innerWidth;
  const height = rect ? rect.height : window.innerHeight * 0.7;
  return { width: Math.max(80, width - 24), height: Math.max(80, height - 24) };
}

function minScale() {
  return Math.min(fit, MIN_SCALE);
}

/** 顶栏与底栏的实际高度：适应窗口时把它们让出来，整张图才完整露在外面 */
function barInsets() {
  const root = refs?.root;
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

function applyTransform(animate) {
  if (!refs) return;
  const next = `translate(-50%, -50%) translate(${round(tx)}px, ${round(ty)}px) scale(${round(scale, 4)}) rotate(${rotation}deg)`;
  refs.img.classList.toggle('is-animating', Boolean(animate));
  refs.img.style.transform = next;
  if (annotator) annotator.setTransform(next);
  if (text.enabled && refs.textlayer) {
    refs.textlayer.classList.toggle('is-animating', Boolean(animate));
    refs.textlayer.style.transform = next;
  }
  if (animate) {
    window.clearTimeout(animationTimer);
    animationTimer = window.setTimeout(() => {
      refs?.img.classList.remove('is-animating');
    }, ANIMATION_MS);
  }
  updateZoomState();
  // 缩放后词在屏幕上大小变了，命中留白跟着重算，小字也点得中
  refreshWordHitAreas();
  // 缩放 / 平移 / 旋转后选区跟着动，操作条与高亮要重新贴回选区旁边
  if (selectionText) scheduleSelection();
}

function updateZoomState() {
  if (!refs) return;
  refs.zoom.textContent = core.formatPercent(scale);
  refs.zoomOut.disabled = scale <= minScale() + 0.0001;
  refs.zoomIn.disabled = scale >= MAX_SCALE - 0.0001;
  // 放大超过适应比例后收起工具栏，图片不再被上下两栏挡住；缩回来再显示
  const immersive = scale > fit * 1.02;
  refs.root.classList.toggle('is-immersive', immersive);
  if (!immersive) refs.root.classList.remove('is-bars');
}

function updateInfo() {
  if (!refs) return;
  const item = items[index];
  const parts = [];
  if (naturalWidth && naturalHeight) parts.push(`${naturalWidth} × ${naturalHeight}`);
  if (rotation) parts.push(`旋转 ${rotation}°`);
  if (item?.label) parts.push(item.label);
  refs.info.textContent = parts.join(' · ');
  updateZoomState();
}

function renderItem() {
  if (!refs) return;
  clearTextLayer();
  hideTranslate();
  // 标注是跟着这一张图走的，换图先整层重置，避免带到下一张
  if (annotator) annotator.setImage(null, 0, 0);

  rotation = 0;
  scale = 1;
  tx = 0;
  ty = 0;
  naturalWidth = 0;
  naturalHeight = 0;
  pointers = new Map();
  drag = null;
  pinch = null;
  lastTap = 0;
  loadToken += 1;

  const item = items[index];
  if (!item) return;

  refs.error.hidden = true;
  refs.img.hidden = false;
  refs.img.style.opacity = '0';
  refs.spinner.hidden = false;
  refs.title.textContent = item.label || '图片';
  refs.count.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : '';
  refs.prev.hidden = items.length <= 1;
  refs.next.hidden = items.length <= 1;
  refs.prev.disabled = index <= 0;
  refs.next.disabled = index >= items.length - 1;
  refs.img.src = item.src;
  updateInfo();
}

function handleLoad() {
  if (!refs) return;
  naturalWidth = refs.img.naturalWidth || 0;
  naturalHeight = refs.img.naturalHeight || 0;
  if (!naturalWidth || !naturalHeight) return;
  refs.spinner.hidden = true;
  refs.error.hidden = true;
  refs.img.hidden = false;
  // 直接以适应比例出现，不做放大入场
  computeFit();
  applyTransform(false);
  refs.img.style.opacity = '1';
  updateInfo();
  // 尺寸确定后再交给标注层，画布才能按真实像素铺满
  if (annotator) {
    annotator.setImage(refs.img, naturalWidth, naturalHeight);
    if (editing) annotator.setActive(true);
  }
  // 面板尺寸可能在图片解码之后才定下来，下一帧再按一次适应窗口，避免一进来就缩得很小
  requestAnimationFrame(() => {
    if (refs && naturalWidth) onResize();
  });
  // 打开图片不自动识别：识别要占 CPU，图大会先卡一下。
  // 只有用户这次查看里主动要过文字，翻到别的图才自动跟上。
  if (ocrRequested) void ensureTextLayer(true);
}

function handleError() {
  if (!refs) return;
  refs.spinner.hidden = true;
  refs.img.hidden = true;
  refs.error.hidden = false;
}

function zoomTo(nextScale, anchorX, anchorY, animate) {
  if (!refs || !naturalWidth) return;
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

function toggleActualSize() {
  if (!naturalWidth) return;
  const next = scale > fit * 1.05 ? fit : 1;
  zoomTo(next, null, null, true);
}

function rotate() {
  if (!naturalWidth) return;
  rotation = core.normalizeRotation(rotation + 90);
  computeFit();
  applyTransform(true);
  updateInfo();
}

function step(delta) {
  if (items.length <= 1) return;
  const next = core.nextIndex(index, items.length, delta);
  if (next === index) return;
  index = next;
  renderItem();
}

/* ------------------------------ 指针交互 ------------------------------ */

function startPinch() {
  const [a, b] = [...pointers.values()];
  if (!a || !b) return;
  pinch = {
    startDistance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
    startScale: scale,
    startCenterX: (a.x + b.x) / 2,
    startCenterY: (a.y + b.y) / 2,
    startTx: tx,
    startTy: ty
  };
}

function updatePinch() {
  const [a, b] = [...pointers.values()];
  if (!pinch || !a || !b) return;
  const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
  const centerX = (a.x + b.x) / 2;
  const centerY = (a.y + b.y) / 2;
  scale = core.clampScale(pinch.startScale * (distance / pinch.startDistance), minScale(), MAX_SCALE);
  tx = pinch.startTx + (centerX - pinch.startCenterX);
  ty = pinch.startTy + (centerY - pinch.startCenterY);
  clampPan();
  applyTransform(false);
}

function onWheel(event) {
  if (!refs || !naturalWidth) return;
  event.preventDefault();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
  const delta = event.deltaY * unit;
  if (!delta) return;
  zoomTo(scale * Math.exp(-delta * 0.0016), event.clientX, event.clientY, false);
}

function onPointerDown(event) {
  if (!refs || !naturalWidth) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const target = event.target;
  if (target instanceof Element) {
    if (target.closest('.rb-gip-btn, .rb-gip-nav, .rb-gip-selbar, .rb-gip-trans')) return;
    // 开始新的划选 / 拖动前先把浮条收起来，别压着图挡手，松手后按新选区再出现
    if (refs.selbar && !refs.selbar.hidden) hideSelbar();
    const word = target.closest('.rb-gip-word');
    if (word) {
      const entry = wordNodes.find((item) => item.node === word);
      // 旋转后按屏幕坐标算字符位置不准，退回浏览器原生选区
      if (entry && !rotation) {
        dragSelect = {
          anchorIdx: wordNodes.indexOf(entry),
          anchorChar: charOffsetAt(entry, event.clientX),
          picks: []
        };
        selectingDrag = true;
        lastSelectAt = Date.now();
        // 拖选期间关掉原生选区，否则浏览器会一边跟鼠标一边自己贴字，手感发跳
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
    /* 不支持指针捕获时退化为普通拖动 */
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
  if (!refs) return;
  // 沉浸模式下把鼠标移到上下边缘，才把工具栏叫回来
  if (refs.root.classList.contains('is-immersive')) {
    const nearEdge = event.clientY <= 96 || event.clientY >= window.innerHeight - 130;
    refs.root.classList.toggle('is-bars', nearEdge);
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
  // 适应比例下先不跟手，横向拖动留给换图
  if (drag.swiping && scale <= fit * 1.01) return;

  tx = drag.originX + dx;
  ty = drag.originY + dy;
  clampPan();
  refs.stage.classList.add('is-grabbing');
  applyTransform(false);
  event.preventDefault();
}

function onPointerUp(event) {
  const point = pointers.get(event.pointerId);
  pointers.delete(event.pointerId);
  try {
    refs?.stage.releasePointerCapture(event.pointerId);
  } catch {
    /* 指针已释放 */
  }
  if (pointers.size < 2) pinch = null;
  if (pointers.size === 0) refs?.stage.classList.remove('is-grabbing');

  if (!drag) return;
  const record = drag;
  drag = null;
  if (!point) return;

  const dx = event.clientX - record.startX;
  const dy = event.clientY - record.startY;

  // 适应比例下的横向滑动换图
  if (record.swiping && Math.abs(dx) > SWIPE_DISTANCE && Math.abs(dy) < Math.abs(dx) * 0.7) {
    lastDragEnd = Date.now();
    step(dx < 0 ? 1 : -1);
    return;
  }

  if (record.moved) {
    lastDragEnd = Date.now();
    return;
  }

  // 双击在适应窗口与 100% 之间切换
  const now = Date.now();
  if (now - lastTap < DOUBLE_TAP_MS) {
    lastTap = 0;
    toggleActualSize();
    return;
  }
  lastTap = now;
}

/* ------------------------------ 文字层 ------------------------------ */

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
/** 行距按行算：某一行的上下间隙大，这一行的词框就可以多留白 */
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
      const node = el('span', { className: 'rb-gip-word' });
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
  if (!refs) return;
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
  const value = composeWords(list);
  refs.panelText.value = value;
  if (refs.panelMeta) {
    const lines = value ? value.split('\n').length : 0;
    refs.panelMeta.textContent = value ? `${lines} 行 · ${value.length} 字` : '';
  }
  resetPanelTranslation();
}

/** 面板打开时给图片让出空间：宽屏收窄右侧，窄屏抬高底边，图片都能完整露出来 */
function syncPanelLayout() {
  if (!refs) return;
  const visible = Boolean(refs.panel && !refs.panel.hidden);
  refs.root.classList.toggle('has-textpanel', visible);
  // 面板刚显示时高度还没定下来，等下一帧量准了再重排图片
  requestAnimationFrame(() => {
    if (!refs) return;
    updatePanelInset();
    onResize();
  });
}

/** 窄屏下把抽屉高度写进变量，stage 的底边按它让位，避免整块盖住图片 */
function updatePanelInset() {
  if (!refs?.root || !refs?.panel) return;
  if (refs.panel.hidden) {
    refs.root.style.removeProperty('--rb-panel-h');
    return;
  }
  const hostRect = refs.root.getBoundingClientRect();
  const panelRect = refs.panel.getBoundingClientRect();
  if (!panelRect.height) return;
  const inset = Math.max(0, Math.round(hostRect.bottom - panelRect.top) + 8);
  refs.root.style.setProperty('--rb-panel-h', `${inset}px`);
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

function insertPanelText() {
  const value = String(refs?.panelText?.value || '').trim();
  if (!value || typeof onInsert !== 'function') return;
  onInsert(value);
  closeViewer();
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
      for (let offset = 0; offset < line.length; offset += MAX) chunks.push(line.slice(offset, offset + MAX));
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

/** 重新识别：丢掉这张图的缓存，再跑一遍 */
async function retryOcr() {
  if (!refs || !naturalWidth || text.loading) return;
  textCache.delete(index);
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

/** 清掉画布上的选区：只在选区落在文字层里时才动，别影响编辑器自己的选区 */
function clearSelection() {
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) {
    const anchor = selection.anchorNode;
    if (refs?.textlayer?.contains(anchor)) selection.removeAllRanges();
  }
  hideSelbar();
}

function selectAllText() {
  if (!refs || !text.enabled) return;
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
 * @param {Array<{text: string, row: number, x: number, w: number, h: number}>} words 已按阅读顺序排好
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

/** 选区变化合并到下一帧处理 */
function scheduleSelection() {
  if (selectionFrame) return;
  selectionFrame = requestAnimationFrame(() => {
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

/**
 * 点一下词就选中整个词。
 * 适应窗口时一行字在屏幕上可能只有两三像素，拖选很难对准，
 * 单击选中整词后直接点「复制」比反复放大了划更省事。
 */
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

function onWordClick(event) {
  if (!refs || !text.enabled) return;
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
  if (!refs || !text.enabled) return;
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
  if (!text.enabled || !wordNodes.length || rotation) return null;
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
  const textValue = entry.node.textContent || '';
  if (!layer || !textValue) return 0;
  const box = layer.getBoundingClientRect();
  const localX = (clientX - box.left) / scale;
  const ratio = (localX - entry.x) / Math.max(1, entry.w);
  return Math.max(0, Math.min(textValue.length, Math.round(ratio * textValue.length)));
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

/** 松手：把自绘的选区落成一次原生 Range，复制、翻译、插入都走原来的逻辑 */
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

/* ------------------------------ 识别与翻译 ------------------------------ */

/**
 * 工具栏的文字按钮。
 * 识别按需触发：打开图片时不跑引擎，图大时先卡几秒不值得；
 * 用户点过一次之后，本次查看里翻到别的图会自动跟上（ocrRequested）。
 * 文字层开着但面板收起了，再点一次只把面板叫回来。
 */
async function toggleTextLayer() {
  if (!refs || !naturalWidth || text.loading) return;
  if (text.enabled) {
    if (refs.panel?.hidden) showTextPanel();
    else clearTextLayer();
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
 * 运行一次文字识别：同一张图只跑一次，结果按图片缓存，来回翻图不会重复跑引擎。
 * auto 为 true 表示是翻图时自动补跑，失败与“没识别到文字”都不打扰用户。
 */
async function ensureTextLayer(auto) {
  if (!refs || !naturalWidth || text.loading || text.enabled) return;
  const cached = textCache.get(index);
  if (cached) {
    applyTextLayer(cached);
    return;
  }

  const token = loadToken;
  text.loading = true;
  refs.text.classList.add('is-busy');
  refs.text.disabled = true;
  try {
    const source = await toOcrSource(refs.img);
    const response = await chrome.runtime.sendMessage({ type: 'rb:ocr-image', source });
    if (!refs || token !== loadToken) return;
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
    textCache.set(index, result);
    applyTextLayer(result);
  } catch (error) {
    if (refs && token === loadToken) toast(error?.message || '文字识别失败，请稍后重试', 3200);
  } finally {
    text.loading = false;
    if (refs) {
      refs.text.classList.remove('is-busy');
      refs.text.disabled = false;
      // 识别途中换了图：对当前这张补跑一次，别让新图一直没有文字层
      if (token !== loadToken && naturalWidth && !text.enabled) void ensureTextLayer(true);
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

function insertSelection() {
  const value = selectionText || readSelection()?.value || '';
  if (!value || typeof onInsert !== 'function') return;
  onInsert(value);
  closeViewer();
}

function looksChinese(value) {
  const source = String(value || '');
  if (!source) return false;
  const cjk = (source.match(/[\u3400-\u9fff]/g) || []).length;
  return cjk / source.length > 0.3;
}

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

/* ------------------------------ 事件绑定 ------------------------------ */

function onKeyDown(event) {
  if (!refs) return;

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

  // 文字层开着时 Ctrl / Cmd + A 全选识别出的文字；Ctrl+C 交给浏览器原生复制
  if (text.enabled && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    selectAllText();
    return;
  }

  const handled = new Set([
    'Escape', 'ArrowLeft', 'ArrowRight', '+', '=', '-', '_', '0', '1', 'r', 'R', 't', 'T', 'e', 'E', 'Home', 'End'
  ]);
  if (!handled.has(event.key)) return;

  event.preventDefault();
  event.stopPropagation();

  if (event.key === 'Escape') {
    // 逐层退：先退标注，再关译文，再清选区，再收面板，都没有才关灯箱
    if (editing) toggleEdit(false);
    else if (refs.trans && !refs.trans.hidden) hideTranslate();
    else if (refs.selbar && !refs.selbar.hidden) clearSelection();
    else if (refs.panel && !refs.panel.hidden) hideTextPanel();
    else closeViewer();
    return;
  }

  switch (event.key) {
    case 'ArrowLeft':
      step(-1);
      break;
    case 'ArrowRight':
      step(1);
      break;
    case 'Home':
      step(-index);
      break;
    case 'End':
      step(items.length - 1 - index);
      break;
    case '+':
    case '=':
      zoomTo(scale * 1.25, null, null, true);
      break;
    case '-':
    case '_':
      zoomTo(scale / 1.25, null, null, true);
      break;
    case '0':
      computeFit();
      applyTransform(true);
      updateInfo();
      break;
    case '1':
      zoomTo(1, null, null, true);
      break;
    case 'r':
    case 'R':
      rotate();
      break;
    case 't':
    case 'T':
      void toggleTextLayer();
      break;
    case 'e':
    case 'E':
      toggleEdit();
      break;
    default:
      break;
  }
}

function onStageClick(event) {
  if (!refs) return;
  const target = event.target;
  if (target !== refs.stage && target !== refs.img) return;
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
  // 点图片本身不做任何事，避免双击放大时第一下就把灯箱关掉
  if (target !== refs.stage) return;
  // 空白处单击只用来取消选区：划错了能点一下重来，不会顺手把整个灯箱关掉。
  // 关闭统一走右上角的 × 和 Esc。
  clearSelection();
  clearHighlight();
  hideTextPanel();
}

function onResize() {
  if (!refs || !naturalWidth) return;
  // 窗口或面板尺寸变了，先把让位高度更新，再按新的可用区域重排
  updatePanelInset();
  // 只有还停在适应比例时才跟着重排，用户自己放过大的图不打断
  if (scale > fit * 1.02) return;
  computeFit();
  applyTransform(false);
  updateInfo();
}

function bind() {
  const { root, stage } = refs;
  root.addEventListener('wheel', onWheel, { passive: false });
  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', onPointerUp);
  stage.addEventListener('click', onStageClick);
  refs.img.addEventListener('load', handleLoad);
  refs.img.addEventListener('error', handleError);
  refs.prev.addEventListener('click', () => step(-1));
  refs.next.addEventListener('click', () => step(1));
  refs.zoomIn.addEventListener('click', () => zoomTo(scale * 1.25, null, null, true));
  refs.zoomOut.addEventListener('click', () => zoomTo(scale / 1.25, null, null, true));
  refs.zoom.addEventListener('click', () => toggleActualSize());
  refs.fit.addEventListener('click', () => {
    computeFit();
    applyTransform(true);
    updateInfo();
  });
  refs.rotate.addEventListener('click', rotate);
  refs.edit.addEventListener('click', () => toggleEdit());
  refs.text.addEventListener('click', () => void toggleTextLayer());
  refs.panelClose.addEventListener('click', hideTextPanel);
  refs.panelCopy.addEventListener('click', () => void copyPanelText());
  refs.panelInsert.addEventListener('click', insertPanelText);
  refs.panelRetry.addEventListener('click', () => void retryOcr());
  refs.panelTranslate.addEventListener('click', () => void translatePanelText());
  refs.panelCopyTrans.addEventListener('click', () => void copyPanelTranslation());
  refs.panelTransClose.addEventListener('click', hidePanelTranslation);
  refs.panelText.addEventListener('input', () => {
    const value = refs?.panelText?.value || '';
    if (refs?.panelMeta) {
      const lines = value ? value.split('\n').length : 0;
      refs.panelMeta.textContent = value ? `${lines} 行 · ${value.length} 字` : '';
    }
    // 原文被改过，旧译文已经对不上，直接收起避免误用
    resetPanelTranslation();
  });
  refs.close.addEventListener('click', () => closeViewer());
  refs.selCopy.addEventListener('click', () => void copySelection());
  refs.selLine.addEventListener('click', selectWholeLines);
  refs.selInsert.addEventListener('click', insertSelection);
  refs.selTrans.addEventListener('click', () => void translateSelection());
  // 点操作条上的按钮时保住选区，别让 mousedown 把选中清掉
  refs.selbar.addEventListener('pointerdown', (event) => {
    if (event.target instanceof Element && event.target.closest('button')) event.preventDefault();
  });
  document.addEventListener('selectionchange', scheduleSelection);
  document.addEventListener('copy', onCopy);
  window.addEventListener('pointerup', onSelectEnd);
  window.addEventListener('pointercancel', onSelectEnd);
  window.addEventListener('pointermove', onDragMove, { passive: false });
  refs.textlayer.addEventListener('click', onWordClick);
  refs.transClose.addEventListener('click', hideTranslate);
  refs.transCopy.addEventListener('click', () => void copyTranslation());
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onResize);
}

/* ------------------------------ 对外入口 ------------------------------ */

/**
 * 打开图片查看器。
 * @param {object} options
 * @param {Array<{src: string, label?: string}>} options.items 同一篇笔记里的图片
 * @param {number} [options.index] 从第几张开始
 * @param {(text: string) => void} [options.onInsert] 提供后才会出现「插入到笔记」
 * @param {(blob: Blob) => Promise<void>|void} [options.onInsertImage] 提供后标注工具栏才会出现「插入到笔记」
 * @param {() => void} [options.onClose] 关闭后的回调，用于把焦点还给编辑器
 * @returns {{ close: () => void } | null}
 */
export function openImageViewer(options) {
  if (!core) throw new Error('图片查看器依赖未加载');
  const list = Array.isArray(options?.items) ? options.items.filter((item) => item?.src) : [];
  if (!list.length) return null;

  if (refs) closeViewer();
  textCache.clear();
  textHintShown = false;
  ocrRequested = false;
  editing = false;

  items = list;
  index = Math.min(Math.max(0, Math.floor(Number(options.index) || 0)), list.length - 1);
  onInsert = typeof options.onInsert === 'function' ? options.onInsert : null;
  onInsertImage = typeof options.onInsertImage === 'function' ? options.onInsertImage : null;
  onClose = typeof options.onClose === 'function' ? options.onClose : null;

  const root = buildUi();
  refs.selInsert.hidden = typeof onInsert !== 'function';
  refs.panelInsert.hidden = typeof onInsert !== 'function';
  document.body.append(root);
  renderItem();
  bind();
  annotator = createAnnotator();
  // 首帧后再加 is-open，遮罩才有淡入；焦点放在容器上，避免关闭按钮一进来就带蓝框
  requestAnimationFrame(() => refs?.root.classList.add('is-open'));
  root.focus({ preventScroll: true });

  return { close: closeViewer };
}

export function closeViewer() {
  if (!refs) return;
  clearTextLayer();
  hideTranslate();

  window.removeEventListener('keydown', onKeyDown, true);
  window.removeEventListener('resize', onResize);
  document.removeEventListener('selectionchange', scheduleSelection);
  document.removeEventListener('copy', onCopy);
  window.removeEventListener('pointerup', onSelectEnd);
  window.removeEventListener('pointercancel', onSelectEnd);
  window.removeEventListener('pointermove', onDragMove);
  dragSelect = null;
  dragCommit = null;
  if (selectionFrame) {
    cancelAnimationFrame(selectionFrame);
    selectionFrame = 0;
  }
  selectingDrag = false;
  window.clearTimeout(animationTimer);
  window.clearTimeout(toastTimer);

  if (annotator) {
    annotator.destroy();
    annotator = null;
  }
  editing = false;

  const root = refs.root;
  refs = null;
  root.classList.remove('is-open');
  window.setTimeout(() => root.remove(), 200);

  items = [];
  index = 0;
  naturalWidth = 0;
  naturalHeight = 0;
  textCache.clear();
  textHintShown = false;
  ocrRequested = false;
  text = { enabled: false, loading: false, lines: [] };
  selectionText = '';
  pointers = new Map();
  drag = null;
  pinch = null;

  const done = onClose;
  onInsert = null;
  onInsertImage = null;
  onClose = null;
  if (typeof done === 'function') done();
}
