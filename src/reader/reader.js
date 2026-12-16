/**
 * PDF 对照阅读页
 *
 * 解决的场景：浏览器自带的 PDF 阅读器是内置扩展页，第三方扩展的 content script
 * 注入不进去，所以没法像网页那样整页对照翻译。这里在扩展自己的页面里用 PDF.js
 * 解析文档：左侧渲染原页图像，右侧给出这一页的译文，并支持段落 ↔ 原页双向定位、
 * 本页缓存、目录、搜索、OCR、存入笔记与导出。
 *
 * 约定：
 * - PDF 只在本机解析，解析结果不写入存储，关闭页面即销毁；只有用户主动翻译产生的
 *   译文按文档指纹缓存在本机 IndexedDB，便于下次打开直接恢复；
 * - 版面还原交给 core/pdf-text.js（纯函数，有单元测试），笔记与深链交给
 *   core/reader-model.js，本文件只负责渲染与调度；
 * - 翻译复用面板里的两条链路：内置本地模型（离线）与 AI 精翻（用户自己的 Key）；
 * - 内置模型首次使用需要下载，且浏览器要求下载必须由用户点击触发，
 *   因此遇到 downloadable 时停下来给一个「下载并开始」按钮，而不是静默失败。
 */

import * as pdfjsLib from '../../vendor/pdfjs/pdf.min.mjs';
import { getSettings } from '../core/storage.js';
import { applyTheme } from '../ui/theme.js';
import { groupPageBlocks, extractHeadings, isTranslatable, toLines } from '../core/pdf-text.js';
import {
  translateLocal,
  translateAI,
  translateAIBatch,
  planTextBatches,
  detectDirection,
  mathDensity,
  localAvailability,
  hasLocalTranslator,
  prewarmLocalTranslator
} from '../core/translate.js';
import {
  ONLINE_PROVIDER_IDS,
  getOnlineProvider,
  checkProviderReady,
  translateOnline
} from '../core/translate-providers.js';
import { getActiveProfile, requestAI } from '../core/ai-client.js';
import {
  documentFingerprint,
  cacheKey,
  buildCachePayload,
  matchCachedTranslations,
  clampPage,
  truncate,
  buildReaderPath,
  buildReaderLink,
  buildCitation,
  buildParagraphNote,
  buildSelectionNote,
  buildImageNote,
  buildAskAiQuestion,
  buildPageNote,
  buildDocumentNote,
  findMatchRanges,
  parseGlossary,
  formatGlossaryText,
  unitsToNoteItems,
  mapSelectionToSource,
  refineSelectionByBackTranslation,
  pickWordsForRange,
  buildWordsForLine,
  mergeFigureBoxes,
  estimateOverlayFontSize,
  protectOverlayLineBreaks,
  resolveOverlayBaseFont,
  OVERLAY_MIN_READABLE_FONT,
  OVERLAY_MAX_FONT,
  OVERLAY_LINE_HEIGHTS
} from '../core/reader-model.js';
import {
  getReaderPrefs,
  saveReaderPrefs,
  getPageCache,
  putPageCache,
  getPageAnnotations,
  putPageAnnotations
} from '../core/reader-store.js';
import {
  createStroke,
  createTextAnnotation,
  drawAnnotations,
  eraseAt,
  hitTestAnnotation,
  sanitizeAnnotations,
  cloneAnnotations,
  sanitizeColor
} from '../core/annotation-model.js';
import { putNote } from '../core/notebook-store.js';
import {
  canOpenNotebookSidePanel,
  openNotebookPanel,
  announceNotebookSaved,
  primeNotebookWindow
} from '../core/notebook-bridge.js';
import {
  sanitizeNoteHtml,
  htmlToPlainText,
  exportNoteAsTxt,
  exportNoteAsDocx,
  exportNoteAsPdf
} from '../core/notebook-export.js';
import { uid, copyText, sanitizeFilename } from '../core/utils.js';
import { openImageViewer } from '../ui/image-viewer.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

/** 缩放范围：原文页默认按栏宽适配，公式密集时可以放大到 3 倍 */
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.2;
/** 阅读页只处理常见论文/报告，过大的文件直接拒绝，避免一次读入内存把页面拖死 */
const MAX_PDF_BYTES = 200 * 1024 * 1024;
/** 远程读取 PDF：连续这么久没有新数据就按超时处理，避免界面一直停在“正在读取 PDF…” */
const PDF_FETCH_IDLE_MS = 45000;
/** 远程读取的总时长上限，避免连接低速滴答却永远读不完 */
const PDF_FETCH_TOTAL_MS = 180000;
/** 推断目录时最多扫描的页数与条目数 */
const OUTLINE_SCAN_PAGES = 60;
const OUTLINE_MAX_ITEMS = 150;
/** 跨文档共用的术语表存放位置 */
const GLOSSARY_KEY = 'rb.readerGlossary';

const state = {
  src: '',  localFile: null,
  fileName: '',
  doc: null,
  numPages: 0,
  pageNo: 1,
  engine: 'local',
  settings: null,
  direction: { source: 'en', target: 'zh', label: '英文 → 中文' },
  glossary: [],
  /** 跨文档共用的术语表：换一篇论文也沿用同一套译名 */
  sharedGlossary: [],
  /** 页码 → entry */
  pages: new Map(),
  /** 页码 → 正在读取的 Promise，避免同一页重复解析 */
  pageLoads: new Map(),
  /** 当前页翻译任务号，每次翻页或重译自增，用来丢弃迟到的结果 */
  job: 0,
  controller: null,
  docJob: null,
  renderToken: 0,
  canvasWidth: 0,
  canvasInfo: null,
  resizeTimer: 0,
  zoom: 1,
  bilingual: false,
  textOnly: false,
  /** 原页覆盖译文：在原页对应段落矩形上盖一层译文，保留原版式 */
  overlay: false,
  /** 内置模型正在下载，避免重复点击创建多个下载任务 */
  downloading: false,
  /** 本次会话里已经成功拿到内置翻译器：availability 查询可能滞后，用它避免重复提示下载 */
  localReady: false,
  /** 内置模型在本机的可用状态，用来决定默认引擎（没下载过就别让用户先等下载） */
  localStatus: 'unknown',
  aiNoticeShown: false,
  /** 在线引擎的“文字会发送给第三方”提示每次切换引擎后只弹一次 */
  onlineNoticeShown: false,
  fingerprint: '',
  docTitle: 'PDF 对照阅读',
  docBytes: 0,
  initialPage: 1,
  savedPage: 1,
  prefsTimer: 0,
  search: { open: false, query: '', matches: [], index: 0, timer: 0, refreshTimer: 0 },
  outline: { loaded: false, loading: false, items: [], inferred: false },
  ocrBusy: false,
  toastTimer: 0,
  activeUnit: null,
  pendingHighlightScroll: false,
  noticeMode: '',
  lastPanAt: 0,
  unitBusy: false,
  docsSeq: 0,
  pageToken: 0,
  /** 划选浮条当前指向的选区快照：{ entry, index, text, isSource, sourceText, translation } */
  selection: null,
  /** 划选高亮令牌：每次刷新自增，用来丢弃过期的异步回译校正结果 */
  highlightSeq: 0,
  /** 短片段回译缓存与可用状态，避免每次拖拽都重复请求本地翻译器 */
  backCache: new Map(),
  backStatus: { status: '', checkedAt: 0 },
  /** 底部段落操作条当前目标：{ entry, index } */
  dock: null,
  /** 原页框选模式：active 为开关，drag 保存当前拖动起点与选框节点 */
  region: { active: false, drag: null, marquee: null },
  /** 原页自由批注：按页加载与自动保存，undo/redo 存快照 */
  annot: {
    active: false,
    tool: 'pen',
    color: '#d93025',
    pageNo: 0,
    loadedKey: '',
    loading: false,
    loadSeq: 0,
    annotations: [],
    undo: [],
    redo: [],
    drawing: null,
    drawPointerId: null,
    beforeErase: null,
    editor: null,
    cache: null
  },
  /** 划词问 AI 的请求控制器，关闭弹窗时中止流式读取 */
  aiController: null
};

const el = {
  title: document.getElementById('doc-title'),
  meta: document.getElementById('doc-meta'),
  back: document.getElementById('btn-back'),
  prev: document.getElementById('btn-prev'),
  next: document.getElementById('btn-next'),
  pageInput: document.getElementById('page-input'),
  pageTotal: document.getElementById('page-total'),
  status: document.getElementById('reader-status'),
  engine: document.getElementById('reader-engine'),
  outlineBtn: document.getElementById('btn-outline'),
  searchBtn: document.getElementById('btn-search'),
  bilingual: document.getElementById('btn-bilingual'),
  textOnly: document.getElementById('btn-text-only'),
  overlay: document.getElementById('btn-overlay'),
  retry: document.getElementById('btn-retry'),
  stop: document.getElementById('btn-stop'),
  translateAll: document.getElementById('btn-translate-all'),
  toolsBtn: document.getElementById('btn-tools'),
  toolsMenu: document.getElementById('tools-menu'),
  notebookBtn: document.getElementById('btn-notebook'),
  localFile: document.getElementById('local-file'),
  searchBar: document.getElementById('search-bar'),
  searchInput: document.getElementById('search-input'),
  searchCount: document.getElementById('search-count'),
  searchPrev: document.getElementById('search-prev'),
  searchNext: document.getElementById('search-next'),
  searchClose: document.getElementById('search-close'),
  docProgress: document.getElementById('doc-progress'),
  docProgressText: document.getElementById('doc-progress-text'),
  docPause: document.getElementById('doc-pause'),
  docStop: document.getElementById('doc-stop'),
  docSave: document.getElementById('doc-save'),
  docClose: document.getElementById('doc-close'),
  outlinePanel: document.getElementById('outline-panel'),
  outlineClose: document.getElementById('outline-close'),
  outlineList: document.getElementById('outline-list'),
  canvasHost: document.getElementById('canvas-host'),
  srcEmpty: document.getElementById('src-empty'),
  paragraphs: document.getElementById('paragraphs'),
  hint: document.getElementById('reader-hint'),
  notice: document.getElementById('reader-notice'),
  noticeText: document.getElementById('reader-notice-text'),
  noticeAction: document.getElementById('reader-notice-action'),
  toast: document.getElementById('reader-toast'),
  dialog: document.getElementById('reader-dialog'),
  dialogTitle: document.getElementById('reader-dialog-title'),
  dialogClose: document.getElementById('reader-dialog-close'),
  dialogBody: document.getElementById('reader-dialog-body'),
  dropOverlay: document.getElementById('drop-overlay'),
  paneSrc: document.querySelector('.rb-reader-pane--src'),
  paneDst: document.querySelector('.rb-reader-pane--dst'),
  viewSrc: document.getElementById('view-src'),
  viewDst: document.getElementById('view-dst'),
  zoomIn: document.getElementById('zoom-in'),
  zoomOut: document.getElementById('zoom-out'),
  zoomFit: document.getElementById('zoom-fit'),
  btnRegion: document.getElementById('btn-region'),
  btnCopyPageImage: document.getElementById('btn-copy-page-image'),
  btnSavePageImage: document.getElementById('btn-save-page-image'),
  btnAnnotate: document.getElementById('btn-annotate'),
  annotBar: document.getElementById('annot-bar'),
  annotUndo: document.getElementById('annot-undo'),
  annotRedo: document.getElementById('annot-redo'),
  annotClear: document.getElementById('annot-clear'),
  regionHint: document.getElementById('region-hint'),
  paraDock: document.getElementById('para-dock'),
  paraDockLabel: document.getElementById('para-dock-label'),
  selectionBar: document.getElementById('selection-bar')
};

/* ------------------------------------------------------------------ */
/* 基础提示与状态                                                      */
/* ------------------------------------------------------------------ */

function setStatus(text, stateName = '') {
  el.status.textContent = text || '';
  if (stateName) el.status.dataset.state = stateName;
  else delete el.status.dataset.state;
}

function showToast(text, kind = '') {
  if (!text) {
    el.toast.hidden = true;
    el.toast.textContent = '';
    return;
  }
  el.toast.textContent = text;
  if (kind) el.toast.dataset.kind = kind;
  else delete el.toast.dataset.kind;
  el.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 3200);
}

function showHint(text) {
  if (!text) {
    el.hint.hidden = true;
    el.hint.textContent = '';
    return;
  }
  el.hint.textContent = text;
  el.hint.hidden = false;
}

/** notification：runtime 提示优先级高于 scan 提示，避免扫描页提示盖掉翻译错误 */
function showNotice(text, action, mode = 'runtime') {
  if (!text) {
    hideNotice();
    return;
  }
  if (mode === 'scan' && state.noticeMode === 'runtime' && !el.notice.hidden) return;
  state.noticeMode = mode;
  el.noticeText.textContent = text;
  if (action) {
    el.noticeAction.hidden = false;
    el.noticeAction.textContent = action.label;
    el.noticeAction.onclick = action.onClick;
  } else {
    el.noticeAction.hidden = true;
    el.noticeAction.onclick = null;
  }
  el.notice.hidden = false;
}

function hideNotice(mode) {
  if (mode && state.noticeMode !== mode) return;
  state.noticeMode = '';
  el.noticeText.textContent = '';
  el.noticeAction.hidden = true;
  el.noticeAction.onclick = null;
  el.notice.hidden = true;
}

function isNarrow() {
  return window.matchMedia('(max-width: 900px)').matches;
}

function openOptions(section) {
  try {
    if (chrome?.runtime?.openOptionsPage) {
      // section 为字符串时直接定位到设置页对应分区；点击事件等非字符串参数忽略
      if (typeof section === 'string' && section && chrome.runtime.getURL && chrome.tabs?.create) {
        void chrome.tabs.create({ url: chrome.runtime.getURL(`src/options/options.html#${section}`) });
        return;
      }
      void chrome.runtime.openOptionsPage();
      return;
    }
  } catch {
    // 无法打开设置页时保持当前页面
  }
}

function describeError(error) {
  const name = error?.name || '';
  const code = String(error?.code || '');
  const message = String(error?.message || '').trim();
  if (name === 'PasswordException') return '这篇 PDF 有打开密码，暂不支持。';
  if (name === 'InvalidPDFException') return '文件不是有效的 PDF，或已损坏。';
  if (name === 'NotAllowedError') return '浏览器要求下载离线模型时必须由点击触发，请点「下载并开始」。';
  if (name === 'QuotaExceededError') return '单段文字超出内置模型的输入上限，已尝试拆分，仍失败可改用 AI 精翻。';
  if (!code) {
    if (error?.status === 401 || error?.status === 403) return '这篇 PDF 需要登录或没有访问权限，请先在原标签页确认能正常打开。';
    if (error?.status === 404) return '这篇 PDF 已经不存在（404）。';
  }
  if (code === 'config' || code === 'permission') return message || '请到设置页检查翻译配置。';
  if (code) return message || '翻译失败，请稍后重试。';
  return message || '载入失败，请重试。';
}

/* ------------------------------------------------------------------ */
/* 弹窗与工具菜单                                                      */
/* ------------------------------------------------------------------ */

const ASK_AI_SYSTEM_PROMPT = [
  '你是学术与技术文档的阅读助手。用户会给出文档中选中的一段内容，以及它所在的段落上下文。',
  '请直接解释用户选中的内容，用中文回答：先给出结论或定义，再结合上下文说明它在本文里的含义与作用；专业术语补充常见英文原词；必要时给一个简短例子。',
  '回答要准确、克制，不确定时明确说明；不要编造原文没有的信息，不要输出无关套话。'
].join('\n');

function stopAskAi() {
  if (!state.aiController) return;
  try {
    state.aiController.abort();
  } catch {
    // 已经结束时忽略
  }
  state.aiController = null;
}

function openDialog(title, children) {
  stopAskAi();
  hideSelectionBar();
  el.dialogTitle.textContent = title;
  el.dialogBody.replaceChildren(...children);
  el.dialog.hidden = false;
}

function closeDialog() {
  stopAskAi();
  if (el.dialog.hidden) return;
  el.dialog.hidden = true;
  el.dialogTitle.textContent = '';
  el.dialogBody.replaceChildren();
}

function setToolsMenuOpen(open) {
  el.toolsMenu.hidden = !open;
  el.toolsBtn.setAttribute('aria-expanded', String(Boolean(open)));
  const style = el.toolsMenu.style;
  style.left = '';
  style.right = '';
  style.top = '';
  style.bottom = '';
  style.maxHeight = '';
  style.overflowY = '';
  if (!open) return;
  // 窄屏操作区换行后，菜单按固定方向展开可能顶出屏幕：按剩余空间决定展开方向与最大高度
  const wrap = el.toolsBtn.parentElement;
  if (!wrap) return;
  const wrapRect = wrap.getBoundingClientRect();
  const margin = 8;
  const menuWidth = el.toolsMenu.offsetWidth || 188;
  const fitsRight = wrapRect.left + menuWidth <= window.innerWidth - margin;
  style.left = fitsRight ? '0' : 'auto';
  style.right = fitsRight ? 'auto' : '0';
  // 横屏手机等高度较低的场景：默认向下展开，空间不足时优先向上或限高滚动
  const gap = 4;
  const below = Math.max(0, window.innerHeight - wrapRect.bottom - gap - margin);
  const above = Math.max(0, wrapRect.top - gap - margin);
  const menuHeight = el.toolsMenu.scrollHeight || 0;
  if (menuHeight > below && above > below) {
    style.top = 'auto';
    style.bottom = `calc(100% + ${gap}px)`;
    style.maxHeight = `${above}px`;
  } else {
    style.maxHeight = `${below}px`;
  }
  if (menuHeight > Math.max(above, below)) style.overflowY = 'auto';
}

/** 打开侧边栏笔记本；浏览器不支持侧边栏时退回标签页打开，保证功能可用 */
async function openReaderNotebook() {
  const mode = await openNotebookPanel({ settings: state.settings, fallbackTab: true });
  if (mode === 'tab') showToast('已在新标签页打开笔记本');
  else if (mode === 'failed') showToast('打开笔记本失败，请检查浏览器是否支持侧边栏', 'danger');
}

function handleTool(tool) {
  setToolsMenuOpen(false);
  if (tool === 'open-notebook') void openReaderNotebook();
  else if (tool === 'save-page') void savePageToNotebook();
  else if (tool === 'save-doc') void saveDocToNotebook();
  else if (tool === 'export') openExportDialog();
  else if (tool === 'glossary') openGlossaryDialog();
  else if (tool === 'copy-page-image') void copyPageImage();
  else if (tool === 'print') window.print();
  else if (tool === 'open-local') openLocalPicker();
  else if (tool === 'help') openHelpDialog();
}

/* ------------------------------------------------------------------ */
/* 地址栏参数与文档打开                                                */
/* ------------------------------------------------------------------ */

function readerOrigin() {
  return `${location.protocol}//${location.host}`;
}

function readQuery() {
  const params = new URL(location.href).searchParams;
  const srcRaw = params.get('src') || '';
  let src = '';
  try {
    const parsed = new URL(srcRaw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') src = srcRaw;
  } catch {
    src = '';
  }
  const title = truncate(params.get('title') || '', 200);
  const pageRaw = Number(params.get('page'));
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
  return { src, title, page };
}

function guessTitle(src) {
  try {
    const url = new URL(src);
    const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
    if (last && /\.pdf$/i.test(last)) return last.replace(/\.pdf$/i, '').slice(0, 80) || 'PDF 文档';
    return url.hostname || 'PDF 文档';
  } catch {
    return 'PDF 文档';
  }
}

function looksLikePdf(buffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 1024));
  for (let i = 0; i <= bytes.length - 5; i += 1) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) {
      return true;
    }
  }
  return false;
}

/**
 * 读取远程 PDF：边下载边回报进度，并加空闲/总时长超时兜底。
 * 之前直接 await response.arrayBuffer()，大文件或网络半断时页面会长期停在“正在读取 PDF…”。
 */
async function fetchPdfBuffer(src, { onProgress } = {}) {
  const controller = new AbortController();
  let stopReason = '';
  let idleTimer = 0;
  let totalTimer = 0;

  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      stopReason = 'idle';
      controller.abort();
    }, PDF_FETCH_IDLE_MS);
  };
  totalTimer = setTimeout(() => {
    stopReason = 'total';
    controller.abort();
  }, PDF_FETCH_TOTAL_MS);
  armIdle();

  const report = (loaded, total) => {
    if (!onProgress) return;
    try {
      onProgress({ loaded, total });
    } catch {
      // 进度展示异常不影响读取
    }
  };

  try {
    const response = await fetch(src, { credentials: 'include', signal: controller.signal });
    if (!response.ok) {
      const error = new Error('读取失败');
      error.status = response.status;
      throw error;
    }
    const total = Number(response.headers.get('content-length') || 0);
    if (total > MAX_PDF_BYTES) throw new Error('文件超过 200MB，暂不支持在阅读页直接打开。');

    const reader = response.body && typeof response.body.getReader === 'function'
      ? response.body.getReader()
      : null;
    if (!reader) {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_PDF_BYTES) throw new Error('文件超过 200MB，暂不支持在阅读页直接打开。');
      report(buffer.byteLength, total);
      return buffer;
    }

    const chunks = [];
    let received = 0;
    for (;;) {
      armIdle();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > MAX_PDF_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // 忽略取消异常
        }
        throw new Error('文件超过 200MB，暂不支持在阅读页直接打开。');
      }
      chunks.push(value);
      report(received, total);
    }

    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  } catch (error) {
    if (stopReason) {
      const timeout = new Error(
        stopReason === 'idle'
          ? '读取 PDF 超时：长时间没有收到数据，请检查网络后重试。'
          : '读取 PDF 超时：下载时间过长，请检查网络后重试。'
      );
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    try {
      controller.abort();
    } catch {
      // 已经结束
    }
  }
}

function syncUrl() {
  try {
    if (state.src) {
      const path = buildReaderPath({ src: state.src, title: state.docTitle, page: state.pageNo });
      history.replaceState(null, '', `${readerOrigin()}/${path}`);
    } else {
      history.replaceState(null, '', location.pathname);
    }
  } catch {
    // 某些嵌套环境不允许改地址，忽略即可
  }
}

function currentReaderLink(page) {
  if (!state.src) return '';
  return buildReaderLink(readerOrigin(), { src: state.src, title: state.docTitle, page });
}

/* ------------------------------------------------------------------ */
/* 阅读偏好与译文缓存                                                  */
/* ------------------------------------------------------------------ */

function aiReady() {
  const ai = state.settings?.ai;
  if (!ai || ai.enabled !== true) return false;
  const profile = getActiveProfile(state.settings);
  return Boolean(profile?.baseUrl && profile?.model);
}

function defaultEngine() {
  // 内置模型在本机、毫秒级，优先用它；但没下载过模型时先走已配好的 AI，
  // 免得一打开就停在“下载模型”这一步（用户也可以随时切回内置翻译）
  if (hasLocalTranslator()) {
    if (state.localStatus === 'downloadable' && aiReady()) return 'ai';
    return 'local';
  }
  return aiReady() ? 'ai' : 'local';
}

/** 给本地缓存这类“可失败、不该挡首屏”的操作加超时，卡住时按没有缓存处理 */
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
  ]);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function activeEngine() {
  if (state.engine === 'ai') return 'ai';
  if (ONLINE_PROVIDER_IDS.includes(state.engine)) return state.engine;
  return 'local';
}

function collectPrefs() {
  return {
    // version 用来区分“用户手动选的引擎”和旧版本自动写入的默认值
    version: 1,
    page: state.pageNo,
    zoom: state.zoom,
    bilingual: state.bilingual,
    textOnly: state.textOnly,
    overlay: state.overlay,
    engine: activeEngine(),
    glossary: state.glossary.map((item) => ({ term: item.term, target: item.target }))
  };
}

function schedulePrefsSave() {
  if (!state.fingerprint) return;
  clearTimeout(state.prefsTimer);
  state.prefsTimer = setTimeout(() => {
    state.prefsTimer = 0;
    void saveReaderPrefs(state.fingerprint, collectPrefs());
  }, 300);
}

function flushPrefs() {
  if (state.prefsTimer) {
    clearTimeout(state.prefsTimer);
    state.prefsTimer = 0;
  }
  if (state.fingerprint) void saveReaderPrefs(state.fingerprint, collectPrefs());
}

function createEntry({ pageNo, page, units, direction }) {
  return {
    pageNo,
    page,
    units,
    translations: new Array(units.length).fill(''),
    sources: new Array(units.length).fill(''),
    failed: new Set(),
    nodes: new Array(units.length).fill(null),
    ocr: false,
    translating: false,
    translatePromise: null,
    currentTask: null,
    direction,
    fingerprint: state.fingerprint,
    persistEngines: new Set(),
    persistTimer: 0,
    missingLabel: ''
  };
}

function schedulePersist(entry, engine) {
  if (!entry.fingerprint) return;
  entry.persistEngines.add(engine);
  if (entry.persistTimer) return;
  entry.persistTimer = window.setTimeout(() => {
    entry.persistTimer = 0;
    void flushPersist(entry);
  }, 500);
}

async function persistPageCache(entry, engine) {
  const fp = entry.fingerprint || state.fingerprint;
  if (!fp) return;
  const translations = entry.translations.map((value, index) => (entry.sources[index] === engine ? value : ''));
  if (!translations.some((value) => typeof value === 'string' && value.trim())) return;
  const payload = buildCachePayload(entry.units, translations);
  const key = cacheKey(fp, entry.pageNo, engine, entry.direction);
  await withTimeout(putPageCache(key, payload), 4000, undefined);
}

async function flushPersist(entry) {
  if (!entry) return;
  if (entry.persistTimer) {
    window.clearTimeout(entry.persistTimer);
    entry.persistTimer = 0;
  }
  const engines = Array.from(entry.persistEngines);
  entry.persistEngines.clear();
  for (const engine of engines) {
    await persistPageCache(entry, engine);
  }
}

function flushPersistCurrent() {
  const entry = state.pages.get(state.pageNo);
  if (entry) void flushPersist(entry);
}

async function restoreCache(entry, engine) {
  const fp = entry?.fingerprint || state.fingerprint;
  if (!entry || !fp) return false;
  const key = cacheKey(fp, entry.pageNo, engine, entry.direction);
  // 本地缓存读不出来（首次打开、库被占用）不能把整页卡住，超时按没有缓存继续
  const payload = await withTimeout(getPageCache(key), 1200, null);
  if (!payload || state.pages.get(entry.pageNo) !== entry) return false;
  const cached = matchCachedTranslations(entry.units, payload);
  if (!cached) return false;
  let changed = false;
  entry.units.forEach((unit, index) => {
    if (!unit.translatable) return;
    const value = cached[index];
    if (typeof value !== 'string' || !value) return;
    // 同引擎已经有更新过的译文时不回退成缓存里的旧值
    if (hasTranslation(entry, index) && entry.sources[index] === engine) return;
    entry.translations[index] = value;
    entry.sources[index] = engine;
    entry.failed.delete(index);
    changed = true;
  });
  if (changed) {
    refreshAllUnits(entry);
    scheduleSearchRefresh();
  }
  return changed;
}

function normalizeGlossaryList(list) {
  return (Array.isArray(list) ? list : [])
    .filter((item) => item && item.term && item.target)
    .slice(0, 60)
    .map((item) => ({
      term: String(item.term).slice(0, 60),
      target: String(item.target).slice(0, 60)
    }));
}

/** 术语表跨文档复用：换一篇论文时不用重新录一遍译名 */
async function loadSharedGlossary() {
  try {
    const got = await chrome.storage.local.get(GLOSSARY_KEY);
    state.sharedGlossary = normalizeGlossaryList(got?.[GLOSSARY_KEY]);
  } catch {
    state.sharedGlossary = [];
  }
}

function saveSharedGlossary(list) {
  state.sharedGlossary = normalizeGlossaryList(list);
  try {
    void chrome.storage.local.set({ [GLOSSARY_KEY]: state.sharedGlossary });
  } catch {
    // 写入失败只影响下次复用
  }
}

function applyPrefs(prefs) {
  if (prefs) {
    const zoom = Number(prefs.zoom);
    if (Number.isFinite(zoom)) {
      state.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(zoom * 10) / 10));
    }
    applyBilingualUi(Boolean(prefs.bilingual));
    applyTextOnlyUi(Boolean(prefs.textOnly));
    applyOverlayUi(Boolean(prefs.overlay));
    state.savedPage = clampPage(prefs.page || 1, state.numPages || 1);
    state.glossary = normalizeGlossaryList(
      Array.isArray(prefs.glossary) && prefs.glossary.length ? prefs.glossary : state.sharedGlossary
    );
  } else {
    applyBilingualUi(false);
    applyTextOnlyUi(false);
    applyOverlayUi(false);
    state.glossary = normalizeGlossaryList(state.sharedGlossary);
    state.savedPage = 1;
  }
  const savedEngine = Number(prefs?.version) >= 1 &&
    (prefs.engine === 'ai' || prefs.engine === 'local' || ONLINE_PROVIDER_IDS.includes(prefs.engine))
    ? prefs.engine
    : '';
  const preferred = savedEngine || defaultEngine();
  state.engine = preferred;
  el.engine.value = preferred;
  applyZoomButtons();
}

/**
 * 重置当前文档状态，返回本次打开的序号。
 * 其它异步流程用序号判断自己是否已经过期，避免旧文档的渲染或翻译结果写进新文档。
 */
function resetDocumentState() {
  state.docsSeq += 1;
  const seq = state.docsSeq;
  state.pageToken += 1;
  state.renderToken += 1;
  stopPageJob();
  stopDocJobAndClear();
  removeAnnotEditor({ commit: true });
  flushPersistCurrent();
  flushAnnotationsSave();
  flushPrefs();
  if (state.doc) {
    try {
      void Promise.resolve(state.doc.destroy()).catch(() => {});
    } catch {
      // 忽略销毁异常
    }
  }
  state.doc = null;
  state.numPages = 0;
  state.docBytes = 0;
  state.fingerprint = '';
  state.src = '';
  state.localFile = null;
  state.fileName = '';
  state.docTitle = 'PDF 对照阅读';
  state.pages = new Map();
  state.pageLoads = new Map();
  state.glossary = [];
  state.outline = { loaded: false, loading: false, items: [], inferred: false };
  state.search = { open: false, query: '', matches: [], index: 0, timer: 0, refreshTimer: 0 };
  state.zoom = 1;
  state.bilingual = false;
  state.textOnly = false;
  state.canvasWidth = 0;
  state.canvasInfo = null;
  state.savedPage = 1;
  state.initialPage = 1;
  state.activeUnit = null;
  state.pendingHighlightScroll = false;
  state.unitBusy = false;
  closeSearch();
  closeDialog();
  setToolsMenuOpen(false);
  closeOutline();
  clearActiveUnit();
  hideDock();
  hideSelectionBar();
  setRegionMode(false);
  setAnnotationMode(false);
  state.annot = createAnnotState();
  updateAnnotUi();
  el.paragraphs.replaceChildren();
  el.canvasHost.replaceChildren();
  el.srcEmpty.hidden = true;
  el.pageTotal.textContent = '/ -';
  el.pageInput.value = '1';
  el.pageInput.removeAttribute('max');
  el.prev.disabled = true;
  el.next.disabled = true;
  el.title.textContent = 'PDF 对照阅读';
  el.title.title = '';
  showHint('');
  hideNotice();
  setStatus('');
  applyBilingualUi(false);
  applyTextOnlyUi(false);
  applyOverlayUi(false, { rebuild: false });
  applyZoomButtons();
  renderOutline();
  renderDocProgressUi('');
  return seq;
}

async function openRemote(src, { title = '', page = 1 } = {}) {
  setStatus('正在读取 PDF…', 'loading');
  el.meta.textContent = '正在载入文档…';
  let lastProgressAt = 0;
  try {
    const buffer = await fetchPdfBuffer(src, {
      onProgress: ({ loaded, total }) => {
        const now = Date.now();
        if (now - lastProgressAt < 120) return;
        lastProgressAt = now;
        const megabytes = loaded / (1024 * 1024);
        if (total > 0) {
          const percent = Math.min(100, Math.round((loaded / total) * 100));
          setStatus(`正在读取 PDF… ${percent}%`, 'loading');
          el.meta.textContent = `正在下载 PDF：${megabytes.toFixed(1)} / ${(total / (1024 * 1024)).toFixed(1)} MB`;
        } else {
          setStatus(`正在读取 PDF… 已接收 ${megabytes.toFixed(1)} MB`, 'loading');
          el.meta.textContent = '正在下载 PDF…';
        }
      }
    });
    if (!looksLikePdf(buffer)) {
      const error = new Error('无效 PDF');
      error.name = 'InvalidPDFException';
      throw error;
    }
    await openBuffer({
      buffer,
      src,
      localFile: null,
      fileName: '',
      title: title || guessTitle(src),
      page,
      retry: () => void openRemote(src, { title, page })
    });
  } catch (error) {
    const message = describeError(error);
    setStatus(message, 'danger');
    el.meta.textContent = '载入失败';
    showHint('读取这篇 PDF 失败，可以换一个文件或回到原标签页确认文档能正常打开。');
    showNotice(message, {
      label: '重新载入',
      onClick: () => void openRemote(src, { title, page })
    });
  }
}

async function openBuffer({ buffer, src = '', localFile = null, fileName = '', title = '', page = 1, retry = null }) {
  const seq = resetDocumentState();
  state.src = src;
  state.localFile = localFile;
  state.fileName = fileName;
  state.docTitle = title || 'PDF 文档';
  state.initialPage = page;
  el.title.textContent = state.docTitle;
  el.title.title = state.docTitle;
  el.meta.textContent = '正在解析文档…';

  try {
    const doc = await pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false
    }).promise;
    if (seq !== state.docsSeq) {
      try {
        void Promise.resolve(doc.destroy()).catch(() => {});
      } catch {
        // 忽略销毁异常
      }
      return;
    }
    state.doc = doc;
    state.numPages = doc.numPages;
    state.docBytes = buffer.byteLength;
    el.meta.textContent = `${doc.numPages} 页 · 解析与翻译都在本机完成`;
    el.pageTotal.textContent = `/ ${doc.numPages}`;
    el.pageInput.max = String(doc.numPages);

    let sample = '';
    try {
      const firstPage = await doc.getPage(1);
      if (seq !== state.docsSeq) return;
      const firstContent = await firstPage.getTextContent();
      if (seq !== state.docsSeq) return;
      sample = (firstContent.items || []).map((item) => String(item?.str || '')).join(' ').slice(0, 4000);
    } catch {
      sample = '';
    }

    state.fingerprint = documentFingerprint({
      src,
      name: fileName,
      bytes: state.docBytes,
      numPages: doc.numPages,
      sample
    });

    let prefs = null;
    try {
      prefs = await withTimeout(getReaderPrefs(state.fingerprint), 1200, null);
    } catch {
      prefs = null;
    }
    if (seq !== state.docsSeq) return;
    applyPrefs(prefs || null);

    const target = page > 1 ? clampPage(page, doc.numPages) : clampPage(prefs?.page || 1, doc.numPages);
    await showPage(target, { autoTranslate: true });
  } catch (error) {
    if (seq !== state.docsSeq) return;
    if (error?.name === 'AbortError') return;
    const message = describeError(error);
    setStatus(message, 'danger');
    el.meta.textContent = '载入失败';
    showHint('读取这篇 PDF 失败，可以换一个文件或回到原标签页确认文档能正常打开。');
    const local = Boolean(state.localFile);
    showNotice(message, {
      label: local ? '重新选择文件' : '重新载入',
      onClick: local ? openLocalPicker : (retry || (() => void openRemote(state.src, { title: state.docTitle, page: state.initialPage })))
    });
  }
}

/* ------------------------------------------------------------------ */
/* 本地文件与拖拽打开                                                  */
/* ------------------------------------------------------------------ */

function openLocalPicker() {
  el.localFile.value = '';
  el.localFile.click();
}

async function readLocalFile(file) {
  if (!file) return;
  const name = String(file.name || 'document.pdf');
  if (!/\.pdf$/i.test(name) && file.type !== 'application/pdf') {
    showToast('只支持打开 PDF 文件', 'danger');
    return;
  }
  if (file.size > MAX_PDF_BYTES) {
    showToast('文件超过 200MB，暂不支持在阅读页直接打开', 'danger');
    return;
  }
  try {
    const buffer = await file.arrayBuffer();
    if (buffer.byteLength > MAX_PDF_BYTES) {
      showToast('文件超过 200MB，暂不支持在阅读页直接打开', 'danger');
      return;
    }
    if (!looksLikePdf(buffer)) {
      const error = new Error('不是有效的 PDF 文件');
      error.name = 'InvalidPDFException';
      throw error;
    }
    const title = name.replace(/\.pdf$/i, '') || '本地 PDF';
    await openBuffer({ buffer, src: '', localFile: file, fileName: name, title, page: 1 });
  } catch (error) {
    const message = describeError(error);
    setStatus(message, 'danger');
    showToast(message, 'danger');
  }
}

/* ------------------------------------------------------------------ */
/* 页面文本提取与渲染                                                  */
/* ------------------------------------------------------------------ */

function buildUnits(blocks) {
  const units = [];
  let tableCounter = 0;
  for (const block of blocks || []) {
    if (block.type === 'paragraph') {
      units.push({
        kind: 'paragraph',
        text: block.text,
        translatable: Boolean(block.translatable),
        heavy: mathDensity(block.text) >= 0.18,
        rect: block.rect || null,
        lines: Array.isArray(block.lines) ? block.lines : null,
        ocrRects: null
      });
    } else if (block.type === 'table') {
      tableCounter += 1;
      const tableId = tableCounter;
      const columns = block.columns || 0;
      (block.rows || []).forEach((row, rowIndex) => {
        (row || []).forEach((cell, colIndex) => {
          if (!cell) return;
          units.push({
            kind: 'cell',
            text: cell.text,
            translatable: Boolean(cell.translatable),
            tableId,
            row: rowIndex,
            col: colIndex,
            columns,
            rect: cell.rect || null,
            ocrRects: null
          });
        });
      });
    } else if (block.type === 'formula') {
      const rects = Array.isArray(block.rects) && block.rects.length
        ? block.rects
        : (block.rect ? [block.rect] : []);
      units.push({
        kind: 'formula',
        text: block.text,
        translatable: false,
        rects,
        rect: block.rect || null,
        ocrRects: null
      });
    }
  }
  return units;
}

/**
 * 把一行文字按词切成定位框。
 * 几何计算放在 reader-model.js 的纯函数里：优先使用 PDF 原始文字块的真实 x 区间，
 * 块内按字符宽度插值，避免整行按字符数均分带来的明显偏移。
 */
function buildLineWords(line, textOffset) {
  return buildWordsForLine(line, textOffset);
}

/** 给每个可翻译单元补一份词框，划选译文时用它反查原页上的具体单词 */
function attachUnitWords(units, lines) {
  const list = (lines || []).slice().sort((a, b) => Number(b.y) - Number(a.y));
  for (const unit of units || []) {
    const text = String(unit.text || '');
    const rect = unit.rect;
    if (!text || !rect) continue;
    if (unit.kind === 'paragraph') {
      const words = [];
      // 版面解析阶段已经记录了每行在段落文本里的偏移，直接用这份偏移生成词框，
      // 不再靠 indexOf 回查：公式、连字、角标拼接后字符串对不上会让整段词框丢失
      if (Array.isArray(unit.lines) && unit.lines.length) {
        for (const line of unit.lines) {
          words.push(...buildLineWords(line, line.start));
        }
        if (words.length) unit.words = words;
        continue;
      }
      let cursor = 0;
      for (const line of list) {
        // 只取落在这个段落纵向范围内的行，避免把上下段落或图注的字算进来
        if (Number(line.y) + Number(line.size) * 0.6 < rect.bottom) continue;
        if (Number(line.y) - Number(line.size) * 0.6 > rect.top) continue;
        const index = text.indexOf(String(line.text || ''), cursor);
        if (index < 0) continue;
        words.push(...buildLineWords(line, index));
        cursor = index + String(line.text || '').length;
      }
      if (words.length) unit.words = words;
      continue;
    }
    if (unit.kind === 'cell') {
      const width = Math.max(0, rect.x1 - rect.x0);
      if (!width) continue;
      const words = buildWordsForLine({
        text,
        x0: rect.x0,
        x1: rect.x1,
        top: rect.top,
        bottom: rect.bottom,
        size: Number(rect.bottom) - Number(rect.top)
      }, 0);
      if (words.length) unit.words = words;
    }
  }
}

function bboxOfPoints(points) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  if (!Number.isFinite(x0) || x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

/**
 * 从绘图指令里找出原页上的图片与矢量图区域。
 * 论文里的插图常是矢量绘制的，只认图片对象会漏掉，所以连路径坐标一起统计，
 * 再按面积阈值筛掉分隔线、底色与公式碎片。
 */
async function collectDrawingBoxes(page) {
  const ops = pdfjsLib.OPS;
  const util = pdfjsLib.Util;
  if (!ops || !util) return [];
  let list;
  try {
    list = await page.getOperatorList();
  } catch {
    return [];
  }
  const boxes = [];
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const fnArray = list.fnArray || [];
  const argsArray = list.argsArray || [];
  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === ops.save || fn === ops.paintFormXObjectBegin) {
      stack.push(ctm.slice());
      if (fn === ops.paintFormXObjectBegin && Array.isArray(args?.[0]) && args[0].length === 6) {
        ctm = util.transform(ctm, args[0]);
      }
      continue;
    }
    if (fn === ops.restore || fn === ops.paintFormXObjectEnd) {
      ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      continue;
    }
    if (fn === ops.transform) {
      if (Array.isArray(args) && args.length === 6) ctm = util.transform(ctm, args);
      continue;
    }
    if (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject ||
      fn === ops.paintImageMaskXObject || fn === ops.paintSolidColorImageMask) {
      const box = bboxOfPoints([[0, 0], [1, 0], [0, 1], [1, 1]]
        .map(([x, y]) => util.applyTransform([x, y], ctm)));
      if (box) boxes.push(box);
      continue;
    }
    if (fn === ops.constructPath) {
      // args[2] 是这条路径的 [minX, minY, maxX, maxY]；没有时退回按坐标点估算
      const minMax = Array.isArray(args?.[2]) && args[2].length === 4 ? args[2] : null;
      let points = [];
      if (minMax) {
        const [mx0, my0, mx1, my1] = minMax.map(Number);
        if ([mx0, my0, mx1, my1].every(Number.isFinite)) {
          points = [[mx0, my0], [mx1, my0], [mx0, my1], [mx1, my1]];
        }
      }
      if (!points.length) {
        const numbers = Array.isArray(args?.[1]) ? args[1] : (Array.isArray(args?.[0]) ? args[0] : []);
        for (let k = 0; k + 1 < numbers.length; k += 2) {
          const x = Number(numbers[k]);
          const y = Number(numbers[k + 1]);
          if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
        }
      }
      if (!points.length) continue;
      const box = bboxOfPoints(points.map((point) => util.applyTransform(point, ctm)));
      if (box) boxes.push(box);
    }
  }
  return boxes;
}

/** 图块里如果压着大量正文，说明它只是版心底色或段落阴影，不是插图 */
function figureCoversText(figure, units) {
  let chars = 0;
  for (const unit of units) {
    if (!unit.rect || unit.kind === 'figure') continue;
    const overlapW = Math.min(unit.rect.x1, figure.x1) - Math.max(unit.rect.x0, figure.x0);
    const overlapH = Math.min(unit.rect.top, figure.y1) - Math.max(unit.rect.bottom, figure.y0);
    if (overlapW <= 0 || overlapH <= 0) continue;
    const unitArea = Math.max(1e-6, (unit.rect.x1 - unit.rect.x0) * (unit.rect.top - unit.rect.bottom));
    if ((overlapW * overlapH) / unitArea > 0.6) chars += String(unit.text || '').length;
  }
  return chars > 120;
}

/** 图表单元插到“它上方最后一个段落”之后，译文排版尽量贴近原文顺序 */
function insertFigureUnits(units, figures, viewport) {
  const pageWidth = Number(viewport?.width) || 1;
  const prepared = (figures || []).map((box) => ({
    kind: 'figure',
    text: '',
    translatable: false,
    rect: { x0: box.x0, x1: box.x1, top: box.y1, bottom: box.y0 },
    figureBox: box,
    side: (box.x0 + box.x1) / 2 > pageWidth / 2 ? 'right' : 'left',
    src: ''
  }));
  for (const figure of prepared) {
    let insertAt = -1;
    units.forEach((unit, index) => {
      if (unit.rect && unit.rect.top >= figure.figureBox.y1) insertAt = index;
    });
    units.splice(insertAt + 1, 0, figure);
  }
}

/** 用已经渲染好的原页 canvas 裁出图块；失败就保留占位，不影响正文阅读 */
function fillFigureImages(entry, canvas, viewport) {
  if (!entry || !canvas || !viewport) return;
  entry.units.forEach((unit, index) => {
    if (unit.kind !== 'figure' || !unit.figureBox || unit.src) return;
    try {
      const box = unit.figureBox;
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle([box.x0, box.y0, box.x1, box.y1]);
      const sx = Math.max(0, Math.floor(Math.min(x1, x2)));
      const sy = Math.max(0, Math.floor(Math.min(y1, y2)));
      const sw = Math.min(canvas.width - sx, Math.ceil(Math.abs(x2 - x1)));
      const sh = Math.min(canvas.height - sy, Math.ceil(Math.abs(y2 - y1)));
      if (sw < 12 || sh < 12) return;
      const temp = document.createElement('canvas');
      temp.width = sw;
      temp.height = sh;
      const ctx = temp.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, sw, sh);
      ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
      unit.src = temp.toDataURL('image/png');
      const figure = entry.nodes[index]?.article;
      if (!figure) return;
      let img = figure.querySelector('img');
      if (!img) {
        // 原页先画好、文字后到时，图块位置还是占位符，这里换成真图；
        // 只替换占位节点，保留图下方的「存笔记 / 查看 / 标注」工具条
        const placeholder = figure.querySelector('.rb-figure-pending');
        if (placeholder) placeholder.remove();
        img = document.createElement('img');
        img.alt = '原页插图';
        img.loading = 'lazy';
        figure.prepend(img);
      }
      img.src = unit.src;
    } catch {
      // 裁剪失败时保留占位块
    }
  });
}

async function loadPage(pageNo) {
  const existing = state.pages.get(pageNo);
  if (existing) return existing;
  const pending = state.pageLoads.get(pageNo);
  if (pending) return pending;
  const doc = state.doc;
  if (!doc) {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  }
  const promise = (async () => {
    const page = await doc.getPage(pageNo);
    if (state.doc !== doc) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    if (state.doc !== doc) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const blocks = groupPageBlocks(content.items, {
      width: viewport.width,
      rotated: Math.abs(viewport.rotation % 180) === 90
    });
    const units = buildUnits(blocks);
    // 词框与图表位置都只用于定位与排版，失败不能影响这一页的正文
    try {
      attachUnitWords(units, toLines(content.items));
    } catch {
      // 词框失败时划选只能回到整段定位
    }
    try {
      const boxes = await collectDrawingBoxes(page);
      const figures = mergeFigureBoxes(boxes, {
        pageWidth: viewport.width,
        pageHeight: viewport.height
      }).filter((figure) => !figureCoversText(figure, units));
      if (figures.length) insertFigureUnits(units, figures, viewport);
    } catch {
      // 图表提取失败时按纯文字排版
    }
    if (state.doc !== doc) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const direction = detectDirection(units.map((unit) => unit.text).join('\n').slice(0, 4000));
    const entry = createEntry({ pageNo, page, units, direction });
    state.pages.set(pageNo, entry);
    return entry;
  })();
  state.pageLoads.set(pageNo, promise);
  try {
    return await promise;
  } finally {
    if (state.pageLoads.get(pageNo) === promise) state.pageLoads.delete(pageNo);
  }
}

function hasTranslation(entry, index) {
  const value = entry.translations[index];
  return typeof value === 'string' && value.trim() !== '';
}

function paintUnit(entry, index) {
  const unit = entry.units[index];
  const node = entry.nodes[index];
  if (!node || !unit) return;
  syncOverlayUnit(entry, index);
  const translated = hasTranslation(entry, index) ? entry.translations[index] : '';
  const failed = entry.failed.has(index);

  if (unit.kind === 'cell') {
    const cellNode = node.article;
    if (!unit.translatable) {
      cellNode.textContent = unit.text;
      cellNode.classList.remove('is-pending', 'is-translated');
      return;
    }
    if (translated) {
      cellNode.textContent = translated;
      cellNode.classList.remove('is-pending');
      cellNode.classList.add('is-translated');
    } else if (failed) {
      cellNode.textContent = '翻译失败';
      cellNode.classList.remove('is-translated');
      cellNode.classList.add('is-pending');
    } else {
      cellNode.textContent = entry.missingLabel || '正在翻译…';
      cellNode.classList.remove('is-translated');
      cellNode.classList.add('is-pending');
    }
    return;
  }

  if (unit.kind === 'formula') {
    node.dst.textContent = unit.text;
    return;
  }

  if (unit.kind === 'figure') return;


  if (unit.kind !== 'paragraph') return;
  const article = node.article;
  if (!unit.translatable) {
    article.classList.remove('is-translatable');
    article.classList.add('rb-para--raw');
    article.classList.remove('rb-para--pending', 'rb-para--error');
    node.dst.textContent = unit.text;
    return;
  }
  article.classList.add('is-translatable');
  if (translated) {
    node.dst.textContent = translated;
    article.classList.remove('rb-para--pending', 'rb-para--error');
  } else if (failed) {
    node.dst.textContent = '这一段翻译失败，可点「重新翻译」再试。';
    article.classList.remove('rb-para--pending');
    article.classList.add('rb-para--error');
  } else {
    node.dst.textContent = entry.missingLabel || '正在翻译…';
    article.classList.remove('rb-para--error');
    article.classList.add('rb-para--pending');
  }
}

function refreshAllUnits(entry) {
  if (!entry) return;
  entry.units.forEach((_, index) => paintUnit(entry, index));
  scheduleSearchRefresh();
}

function createFigureButton(action, label, title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'rb-figure-tool';
  button.dataset.figureAction = action;
  button.textContent = label;
  if (title) button.title = title;
  return button;
}

/* ---------------- 段落操作条（停靠在译文栏底部，避免遮挡正文） ---------------- */

function showDock(entry, index) {
  const unit = entry?.units?.[index];
  if (!unit || unit.kind !== 'paragraph' || !unit.translatable) {
    hideDock();
    return;
  }
  state.dock = { entry, index };
  el.paraDockLabel.textContent = `当前段落：${truncate(getDisplayTranslation(entry, index), 26)}`;
  el.paraDock.hidden = false;
}

function hideDock() {
  state.dock = null;
  if (el.paraDock) el.paraDock.hidden = true;
  if (el.paraDockLabel) el.paraDockLabel.textContent = '';
}

function syncDock() {
  const target = state.dock;
  if (!target) return;
  if (state.pages.get(state.pageNo) !== target.entry || !target.entry.units[target.index]) hideDock();
}

function renderUnits(entry) {
  const frag = document.createDocumentFragment();
  entry.nodes = new Array(entry.units.length).fill(null);
  let tableWrap = null;
  let tableBody = null;
  let tableTbody = null;
  let tableRowKey = '';
  let tableRowNode = null;
  let currentTableId = -1;

  const flushTable = () => {
    tableWrap = null;
    tableBody = null;
    tableTbody = null;
    tableRowKey = '';
    tableRowNode = null;
    currentTableId = -1;
  };

  entry.units.forEach((unit, index) => {
    if (unit.kind === 'cell') {
      if (!tableWrap || currentTableId !== unit.tableId) {
        flushTable();
        tableWrap = document.createElement('div');
        tableWrap.className = 'rb-table-wrap';
        tableBody = document.createElement('table');
        tableBody.className = 'rb-table';
        tableWrap.appendChild(tableBody);
        currentTableId = unit.tableId;
        frag.appendChild(tableWrap);
      }
      const rowKey = `${unit.tableId}:${unit.row}`;
      if (rowKey !== tableRowKey) {
        const row = document.createElement('tr');
        if (unit.row === 0) {
          const thead = document.createElement('thead');
          thead.appendChild(row);
          tableBody.appendChild(thead);
        } else {
          if (!tableTbody) {
            tableTbody = document.createElement('tbody');
            tableBody.appendChild(tableTbody);
          }
          tableTbody.appendChild(row);
        }
        tableRowKey = rowKey;
        tableRowNode = row;
      }
      const cell = document.createElement(unit.row === 0 ? 'th' : 'td');
      cell.className = unit.row === 0 ? 'rb-cell rb-cell--head' : 'rb-cell';
      cell.dataset.unit = String(index);
      cell.title = unit.text;
      tableRowNode.appendChild(cell);
      entry.nodes[index] = { article: cell, dst: cell, src: null };
      return;
    }

    flushTable();

    if (unit.kind === 'formula') {
      const details = document.createElement('details');
      details.className = 'rb-block-formula';
      details.dataset.unit = String(index);
      const lineCount = String(unit.text || '').split('\n').length;
      details.open = lineCount <= 6;
      const summary = document.createElement('summary');
      summary.className = 'rb-block-formula-title';
      summary.textContent = '公式 / 代码块';
      const pre = document.createElement('pre');
      pre.className = 'rb-block-formula-body';
      pre.textContent = unit.text;
      details.append(summary, pre);
      entry.nodes[index] = { article: details, dst: pre, src: null };
      frag.appendChild(details);
      return;
    }

    if (unit.kind === 'figure') {
      const figure = document.createElement('figure');
      figure.className = `rb-figure rb-figure--${unit.side === 'left' ? 'left' : 'right'}`;
      figure.dataset.unit = String(index);
      if (unit.src) {
        const img = document.createElement('img');
        img.src = unit.src;
        img.alt = '原页插图';
        img.loading = 'lazy';
        figure.appendChild(img);
      } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'rb-figure-pending';
        placeholder.textContent = '原页插图';
        figure.appendChild(placeholder);
      }
      const tool = document.createElement('div');
      tool.className = 'rb-figure-tools';
      tool.append(
        createFigureButton('save', '存笔记', '把这张原页插图存进笔记本'),
        createFigureButton('annotate', '查看 / 标注', '放大查看，可标注、抠图、识别文字后再存进笔记')
      );
      figure.appendChild(tool);
      entry.nodes[index] = { article: figure, dst: figure, src: null };
      frag.appendChild(figure);
      return;
    }

    if (unit.kind !== 'paragraph') return;

    const article = document.createElement('article');
    article.dataset.unit = String(index);
    if (!unit.translatable) {
      article.className = 'rb-para rb-para--raw';
      const dst = document.createElement('div');
      dst.className = 'rb-para-dst';
      dst.textContent = unit.text;
      article.appendChild(dst);
      entry.nodes[index] = { article, dst, src: null };
      frag.appendChild(article);
      return;
    }

    article.className = 'rb-para is-translatable';
    article.tabIndex = 0;
    const dst = document.createElement('div');
    dst.className = 'rb-para-dst';
    const src = document.createElement('div');
    src.className = 'rb-para-src';
    src.textContent = unit.text;
    article.append(dst, src);
    if (unit.heavy) {
      const note = document.createElement('div');
      note.className = 'rb-para-note';
      note.textContent = '公式较多，机翻仅供对照，符号请以左侧原页为准。';
      article.appendChild(note);
    }
    entry.nodes[index] = { article, dst, src };
    frag.appendChild(article);
  });

  el.paragraphs.replaceChildren(frag);
  hideDock();

  if (state.activeUnit && state.activeUnit.entry === entry) {
    const node = entry.nodes[state.activeUnit.index];
    if (node?.article) node.article.classList.add('is-active');
    showDock(entry, state.activeUnit.index);
  }

  entry.units.forEach((_, index) => paintUnit(entry, index));

  if (state.search.open && el.searchInput.value.trim()) {
    refreshSearch({ keepIndex: false });
  }
}

/* ------------------------------------------------------------------ */
/* 原页渲染与双向定位                                                  */
/* ------------------------------------------------------------------ */

function applyZoomButtons() {
  el.zoomFit.textContent = `${Math.round(state.zoom * 100)}%`;
  el.zoomOut.disabled = state.zoom <= ZOOM_MIN + 0.001;
  el.zoomIn.disabled = state.zoom >= ZOOM_MAX - 0.001;
}

function applyBilingualUi(on) {
  state.bilingual = Boolean(on);
  document.body.classList.toggle('is-bilingual', state.bilingual);
  el.bilingual.setAttribute('aria-pressed', String(state.bilingual));
  el.bilingual.classList.toggle('is-active', state.bilingual);
  el.bilingual.textContent = state.bilingual ? '隐藏原文' : '显示原文';
}

function applyTextOnlyUi(on) {
  state.textOnly = Boolean(on);
  document.body.classList.toggle('is-text-only', state.textOnly);
  el.textOnly.setAttribute('aria-pressed', String(state.textOnly));
  el.textOnly.classList.toggle('is-active', state.textOnly);
  el.textOnly.textContent = state.textOnly ? '显示公式' : '只看正文';
}

function applyOverlayUi(on, { rebuild = true } = {}) {
  state.overlay = Boolean(on);
  document.body.classList.toggle('is-overlay', state.overlay);
  if (el.overlay) {
    el.overlay.setAttribute('aria-pressed', String(state.overlay));
    el.overlay.classList.toggle('is-active', state.overlay);
  }
  if (rebuild) rebuildOverlay(state.pages.get(state.pageNo));
}

/** 覆盖模式只处理有译文的正文段落与表格单元格，公式、插图保持原样 */
function overlayUnitTranslation(entry, index) {
  const unit = entry?.units?.[index];
  if (!unit || !unit.translatable) return '';
  if (unit.kind !== 'paragraph' && unit.kind !== 'cell') return '';
  return hasTranslation(entry, index) ? entry.translations[index] : '';
}

/** 最小可读字号仍放不下、且下方没有可扩展空间时的最后兜底字号，宁可略小也不裁掉整行 */
const OVERLAY_ABSOLUTE_MIN_FONT = 6;

function fitOverlayBox(box, text, widthPx, heightPx, baseFont = 0, maxHeightPx = heightPx) {
  // 显示文本只做不换行保护；原文仍保存在 title、导出与复制链路里
  const rendered = protectOverlayLineBreaks(text);
  if (box.textContent !== rendered) box.textContent = rendered;
  // 先还原原始框高，避免重复拟合时高度一直累加
  box.style.height = `${heightPx}px`;
  const estimate = estimateOverlayFontSize(text, widthPx, heightPx, { min: OVERLAY_MIN_READABLE_FONT, padding: 2 });
  const cap = Number.isFinite(baseFont) && baseFont > 0 ? baseFont : OVERLAY_MAX_FONT;
  let size = Math.max(OVERLAY_MIN_READABLE_FONT, Math.min(estimate, cap));
  let lineIndex = 0;
  box.style.fontSize = `${size}px`;
  box.style.lineHeight = String(OVERLAY_LINE_HEIGHTS[0]);
  const overflow = () => box.scrollHeight > box.clientHeight + 0.5 || box.scrollWidth > box.clientWidth + 0.5;
  let guard = 0;
  // 先逐档压缩行高，仍然放不下再小幅缩字号，最后保留最小可读字号
  while (lineIndex < OVERLAY_LINE_HEIGHTS.length - 1 && overflow() && guard < 80) {
    lineIndex += 1;
    box.style.lineHeight = String(OVERLAY_LINE_HEIGHTS[lineIndex]);
    guard += 1;
  }
  while (overflow() && size > OVERLAY_MIN_READABLE_FONT && guard < 160) {
    size = Math.max(OVERLAY_MIN_READABLE_FONT, size - 0.5);
    box.style.fontSize = `${size}px`;
    guard += 1;
  }
  const limit = Math.max(heightPx, Number.isFinite(maxHeightPx) ? maxHeightPx : heightPx);
  // 最小字号下仍放不下时，优先利用与下一段之间的空白向下扩展，避免最后一行被裁成半截
  const expand = () => {
    if (!overflow()) return;
    const needed = Math.min(limit, Math.ceil(box.scrollHeight) + 1);
    if (needed > heightPx + 0.5) box.style.height = `${needed}px`;
  };
  expand();
  // 下方空间也被邻段占满时再小幅降到兜底字号，仍然不裁切文字
  while (overflow() && size > OVERLAY_ABSOLUTE_MIN_FONT && guard < 240) {
    size = Math.max(OVERLAY_ABSOLUTE_MIN_FONT, size - 0.5);
    box.style.fontSize = `${size}px`;
    guard += 1;
  }
  expand();
}

function clearOverlay(info = state.canvasInfo) {
  if (!info?.overlay) return;
  info.overlay.replaceChildren();
  info.overlay.hidden = true;
  info.overlayBoxes = new Map();
  info.overlayBaseFont = 0;
  info.overlaySpans = null;
}

/** 计算单个单元在页面上的归一化与像素范围；结果按页面几何缓存，避免逐框重复换算 */
function overlayUnitSpan(unit, info) {
  const boxes = unitNormalizedRects(unit, info);
  if (!boxes.length) return null;
  const left = Math.min(...boxes.map((box) => box.x0));
  const right = Math.max(...boxes.map((box) => box.x1));
  const top = Math.min(...boxes.map((box) => box.y0));
  const bottom = Math.max(...boxes.map((box) => box.y1));
  if (right <= left || bottom <= top) return null;
  return {
    left,
    right,
    top,
    bottom,
    widthPx: Math.max(1, (right - left) * info.cssWidth),
    heightPx: Math.max(1, (bottom - top) * info.cssHeight)
  };
}

function overlaySpanMap(entry, info) {
  if (info.overlaySpans && info.overlaySpans.entry === entry && info.overlaySpans.width === info.cssWidth) {
    return info.overlaySpans.map;
  }
  const map = new Map();
  entry.units.forEach((unit, index) => {
    const span = overlayUnitSpan(unit, info);
    if (span) map.set(index, span);
  });
  info.overlaySpans = { entry, width: info.cssWidth, map };
  return map;
}

/** 当前段落向下可扩展到哪：本段下方最近且有横向重叠的单元顶部，避免盖住下一段 */
function overlayExpandLimit(entry, index, info, spans, span) {
  let limit = Math.max(span.heightPx, info.cssHeight - span.top * info.cssHeight);
  for (const [otherIndex, other] of spans) {
    if (otherIndex === index) continue;
    if (other.right <= span.left || other.left >= span.right) continue;
    if (other.top >= span.bottom - 0.002) {
      const gap = (other.top - span.top) * info.cssHeight - 1;
      if (gap > 0) limit = Math.min(limit, Math.max(span.heightPx, gap));
    } else if (other.bottom > span.top + 0.002) {
      // 与当前段在版面上重叠的其他单元（跨栏、图注等）：不允许扩展，避免相互穿模
      limit = Math.min(limit, span.heightPx);
    }
  }
  // 最多向下多占约两行空间，避免为了塞文字把段落间的插图也盖住
  return Math.min(limit, span.heightPx + 24);
}

/** 以当前已翻译段落重新计算整页基准字号；只取中位数，避免被个别长段落拉得很小 */
function computeOverlayBaseFont(info, entry, spans) {
  const entries = [];
  for (const [index] of info.overlayBoxes || []) {
    const text = overlayUnitTranslation(entry, index);
    const span = spans.get(index);
    if (!text || !span) continue;
    entries.push({ text, width: span.widthPx, height: span.heightPx });
  }
  return resolveOverlayBaseFont(entries);
}

/** 译文更新时只同步对应那一个段落框，避免整页重排 */
function syncOverlayUnit(entry, index) {
  const info = state.canvasInfo;
  if (!info?.overlay || !state.overlay) return;
  if (info.pageNo !== entry.pageNo || state.pages.get(entry.pageNo) !== entry) return;
  if (!info.overlayBoxes) info.overlayBoxes = new Map();
  const existing = info.overlayBoxes.get(index);
  const text = overlayUnitTranslation(entry, index);
  if (!text) {
    if (existing) {
      existing.remove();
      info.overlayBoxes.delete(index);
      if (!info.overlayBoxes.size) info.overlay.hidden = true;
    }
    return;
  }
  const spans = overlaySpanMap(entry, info);
  const span = spans.get(index);
  if (!span) return;
  const limit = overlayExpandLimit(entry, index, info, spans, span);
  if (existing) {
    if (existing.title !== text) {
      existing.title = text;
      fitOverlayBox(existing, text, span.widthPx, span.heightPx, info.overlayBaseFont || 0, limit);
    }
    return;
  }
  const box = document.createElement('div');
  box.className = 'rb-reader-overlay-box';
  box.dataset.unit = String(index);
  box.style.left = `${span.left * 100}%`;
  box.style.top = `${span.top * 100}%`;
  box.style.width = `${(span.right - span.left) * 100}%`;
  box.style.height = `${(span.bottom - span.top) * 100}%`;
  box.title = text;
  info.overlay.appendChild(box);
  info.overlayBoxes.set(index, box);
  info.overlay.hidden = false;

  // 译文是逐段到达的：基准字号随新译文更新，变化时统一重新拟合，避免第一段偏小把整页字号锁死
  const baseFont = computeOverlayBaseFont(info, entry, spans);
  const baseChanged = !Number.isFinite(info.overlayBaseFont) || Math.abs(baseFont - info.overlayBaseFont) > 0.05;
  info.overlayBaseFont = baseFont;
  if (baseChanged) {
    for (const [boxIndex, node] of info.overlayBoxes) {
      const otherText = overlayUnitTranslation(entry, boxIndex);
      const otherSpan = spans.get(boxIndex);
      if (!otherText || !otherSpan) continue;
      const otherLimit = overlayExpandLimit(entry, boxIndex, info, spans, otherSpan);
      fitOverlayBox(node, otherText, otherSpan.widthPx, otherSpan.heightPx, baseFont, otherLimit);
    }
  } else {
    fitOverlayBox(box, text, span.widthPx, span.heightPx, baseFont, limit);
  }
}

function rebuildOverlay(entry) {
  const info = state.canvasInfo;
  if (!info?.overlay) return;
  clearOverlay(info);
  if (!state.overlay || !entry || info.pageNo !== entry.pageNo) return;
  entry.units.forEach((_, index) => {
    if (overlayUnitTranslation(entry, index)) syncOverlayUnit(entry, index);
  });
  info.overlay.hidden = info.overlayBoxes.size === 0;
}

function toggleOverlay() {
  applyOverlayUi(!state.overlay);
  if (state.overlay && isNarrow() && document.body.dataset.view !== 'src') setView('src');
  schedulePrefsSave();
  if (state.overlay) {
    const entry = state.pages.get(state.pageNo);
    const ready = entry ? entry.units.some((_, index) => Boolean(overlayUnitTranslation(entry, index))) : false;
    if (entry && !ready && !entry.translating) showToast('翻译完成后，译文会覆盖到原页对应位置');
  }
}

function setView(view) {
  document.body.dataset.view = view;
  el.viewSrc.classList.toggle('is-active', view === 'src');
  el.viewDst.classList.toggle('is-active', view === 'dst');
  el.viewSrc.setAttribute('aria-pressed', String(view === 'src'));
  el.viewDst.setAttribute('aria-pressed', String(view === 'dst'));
  if (view === 'src' && state.doc) {
    const hostWidth = el.canvasHost.clientWidth;
    if (!state.canvasInfo || Math.abs(hostWidth - state.canvasWidth) >= 1 || !el.canvasHost.firstElementChild) {
      void renderCanvas(state.pageNo).catch(() => {});
    } else {
      updateCanvasHighlight();
    }
  }
}

function setZoom(value) {
  const next = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)) * 10) / 10;
  if (next === state.zoom) return;
  state.zoom = next;
  applyZoomButtons();
  schedulePrefsSave();
  if (state.doc) void renderCanvas(state.pageNo).catch(() => {});
}

function pdfRectToNormalized(rect, info) {
  if (!rect || !info?.cssViewport) return null;
  try {
    const [x1, y1, x2, y2] = info.cssViewport.convertToViewportRectangle([
      rect.x0,
      rect.bottom,
      rect.x1,
      rect.top
    ]);
    const left = Math.max(0, Math.min(1, Math.min(x1, x2) / info.cssWidth));
    const right = Math.max(0, Math.min(1, Math.max(x1, x2) / info.cssWidth));
    const top = Math.max(0, Math.min(1, Math.min(y1, y2) / info.cssHeight));
    const bottom = Math.max(0, Math.min(1, Math.max(y1, y2) / info.cssHeight));
    if (right <= left || bottom <= top) return null;
    return { x0: left, x1: right, y0: top, y1: bottom };
  } catch {
    return null;
  }
}

function unitNormalizedRects(unit, info) {
  const out = [];
  if (!unit) return out;
  if (Array.isArray(unit.ocrRects) && unit.ocrRects.length) {
    for (const rect of unit.ocrRects) {
      if (!rect || ![rect.x0, rect.y0, rect.x1, rect.y1].every(Number.isFinite)) continue;
      const x0 = Math.max(0, Math.min(1, Math.min(rect.x0, rect.x1)));
      const x1 = Math.max(0, Math.min(1, Math.max(rect.x0, rect.x1)));
      const y0 = Math.max(0, Math.min(1, Math.min(rect.y0, rect.y1)));
      const y1 = Math.max(0, Math.min(1, Math.max(rect.y0, rect.y1)));
      if (x1 > x0 && y1 > y0) out.push({ x0, x1, y0, y1 });
    }
    if (out.length) return out;
  }
  const rects = Array.isArray(unit.rects) && unit.rects.length ? unit.rects : (unit.rect ? [unit.rect] : []);
  for (const rect of rects) {
    const normalized = pdfRectToNormalized(rect, info);
    if (normalized) out.push(normalized);
  }
  return out;
}

/** 在覆盖层里按归一化坐标摆一组色块；层本身铺满整页，不参与命中 */
function placeBoxes(layer, boxes, className, { flash = false } = {}) {
  if (!layer) return;
  layer.replaceChildren();
  if (!boxes.length) {
    layer.hidden = true;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const box of boxes) {
    const div = document.createElement('div');
    div.className = className;
    const left = Math.max(0, Math.min(100, box.x0 * 100));
    const top = Math.max(0, Math.min(100, box.y0 * 100));
    div.style.left = `${left}%`;
    div.style.top = `${top}%`;
    div.style.width = `${Math.max(0.4, Math.min(100 - left, (box.x1 - box.x0) * 100))}%`;
    div.style.height = `${Math.max(0.4, Math.min(100 - top, (box.y1 - box.y0) * 100))}%`;
    frag.appendChild(div);
  }
  layer.appendChild(frag);
  layer.hidden = false;
  if (flash) {
    layer.classList.remove('is-flashing');
    void layer.offsetWidth;
    layer.classList.add('is-flashing');
  }
}

function hideCanvasHighlight() {
  const info = state.canvasInfo;
  if (!info?.highlight) return;
  info.highlight.replaceChildren();
  info.highlight.hidden = true;
  info.highlight.classList.remove('is-flashing');
  state.pendingHighlightScroll = false;
}

function hideWordHighlight() {
  const info = state.canvasInfo;
  if (!info?.words) return;
  info.words.replaceChildren();
  info.words.hidden = true;
}

function updateCanvasHighlight({ flash = true } = {}) {
  const info = state.canvasInfo;
  const active = state.activeUnit;
  if (!info?.highlight) return;
  if (!active || active.pageNo !== state.pageNo) {
    hideCanvasHighlight();
    return;
  }
  const entry = state.pages.get(state.pageNo);
  if (!entry || entry !== active.entry) {
    hideCanvasHighlight();
    return;
  }
  const unit = entry.units[active.index];
  const boxes = unitNormalizedRects(unit, info);
  placeBoxes(info.highlight, boxes, 'rb-reader-highlight-box', { flash });
}

/** 把原页滚到某组色块的位置（取最上面一块作为锚点） */
function centerOnBoxes(boxes) {
  const info = state.canvasInfo;
  if (!info?.highlight || !boxes.length || !el.paneSrc) return;
  const pane = el.paneSrc;
  const top = Math.min(...boxes.map((box) => box.y0));
  const bottom = Math.max(...boxes.map((box) => box.y1));
  const wrapRect = info.wrap.getBoundingClientRect();
  const paneRect = pane.getBoundingClientRect();
  const targetTop = wrapRect.top - paneRect.top + pane.scrollTop + top * wrapRect.height;
  const targetHeight = Math.max(8, (bottom - top) * wrapRect.height);
  const offset = targetTop - (pane.clientHeight - targetHeight) / 2;
  pane.scrollTo({ top: Math.max(0, offset), behavior: 'smooth' });
}

function scrollHighlightIntoView() {
  const info = state.canvasInfo;
  if (!info?.highlight || info.highlight.hidden) return;
  const boxes = [];
  info.highlight.querySelectorAll('.rb-reader-highlight-box').forEach((box) => {
    boxes.push({
      y0: box.offsetTop / Math.max(1, info.wrap.clientHeight),
      y1: (box.offsetTop + box.offsetHeight) / Math.max(1, info.wrap.clientHeight)
    });
  });
  if (boxes.length) centerOnBoxes(boxes);
}

/**
 * 读出当前划选在译文里的字符区间。
 * 只在译文 / 原文 / 表格单元格里生效，选正文以外的地方不影响原页高亮。
 */
function currentSelectionInfo() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!el.paragraphs.contains(range.commonAncestorContainer)) return null;
  const startEl = range.startContainer.nodeType === 1
    ? range.startContainer
    : range.startContainer.parentElement;
  const endEl = range.endContainer.nodeType === 1
    ? range.endContainer
    : range.endContainer.parentElement;
  const selector = '.rb-para-dst, .rb-para-src, .rb-cell';
  const host = startEl?.closest?.(selector);
  if (!host || host !== endEl?.closest?.(selector)) return null;
  const article = host.closest('[data-unit]');
  if (!article) return null;
  const index = Number(article.dataset.unit);
  if (!Number.isInteger(index)) return null;
  const pre = document.createRange();
  let start = 0;
  let end = 0;
  try {
    pre.selectNodeContents(host);
    pre.setEnd(range.startContainer, range.startOffset);
    start = pre.toString().length;
    pre.selectNodeContents(host);
    pre.setEnd(range.endContainer, range.endOffset);
    end = pre.toString().length;
  } catch {
    return null;
  }
  if (end <= start) return null;
  return { index, host, start, end };
}

/** 回译缓存上限与参与回译校正的片段最大长度：长选区句内基准已够用，短词最需要词级校正 */
const BACK_CACHE_MAX = 400;
const BACK_FRAGMENT_MAX = 28;
const BACK_STATUS_TTL = 20000;

/**
 * 检查本地翻译器的反向语言对（译文 → 原文）是否可用。
 * 只接受 available：downloadable 需要用户手势下载模型，不应在拖拽划选时静默触发。
 */
async function reverseLocalTranslatorReady() {
  const last = state.backStatus;
  if (last.status && Date.now() - last.checkedAt < BACK_STATUS_TTL) return last.status === 'available';
  let status = 'unsupported';
  try {
    if (hasLocalTranslator()) status = await localAvailability({ source: 'zh', target: 'en' });
  } catch {
    status = 'failed';
  }
  state.backStatus = { status, checkedAt: Date.now() };
  return status === 'available';
}

/** 把选中的中文短片段回译成英文；同一片段命中缓存，翻译器异常时按不可用处理 */
async function translateBackFragment(fragment) {
  if (state.backCache.has(fragment)) return state.backCache.get(fragment);
  if (!(await reverseLocalTranslatorReady())) return '';
  let result = '';
  try {
    const translator = await prewarmLocalTranslator({ source: 'zh', target: 'en' });
    if (translator?.translate) result = String(await translator.translate(fragment)).trim();
  } catch {
    state.backStatus = { status: 'failed', checkedAt: Date.now() };
    result = '';
  }
  if (state.backCache.size >= BACK_CACHE_MAX) {
    state.backCache.delete(state.backCache.keys().next().value);
  }
  state.backCache.set(fragment, result);
  return result;
}

/** 画出一组词框并同步显示原文页；返回是否成功画上 */
function renderWordBoxes(unit, info, range, { center = true } = {}) {
  const boxes = [];
  // 映射区间落在词间空格或标点上时就近吸附到最近的一个词，
  // 绝不能退回到整段高亮：一个字的选区被框成整段会让人完全看不懂对应关系
  for (const word of pickWordsForRange(unit.words, range.start, range.end)) {
    const box = pdfRectToNormalized(word.rect, info);
    if (box) boxes.push(box);
  }
  if (!boxes.length) return false;
  placeBoxes(info.words, boxes, 'rb-reader-words-box');
  if (isNarrow()) setView('src');
  if (center) centerOnBoxes(boxes);
  return true;
}

/**
 * 异步用「片段回译 → 原文反查」校正词框：
 * 中英词序不同（模型性能 ↔ model performance）时，句内比例只能给出大概位置，
 * 回译成英文后再到原句做带位置先验的单调词对齐，能落到真正对应的单词上。
 * 回译结果不可信、选区已经变化、或原页已翻页时直接放弃，保留基准高亮。
 */
function scheduleBackRefinement(token, { entry, index, unit, selection, translated, range }) {
  if (!translated || !hasLocalTranslator()) return;
  if (!state.direction?.source?.startsWith('en') || !state.direction?.target?.startsWith('zh')) return;
  const fragment = translated.slice(selection.start, selection.end).trim();
  if (!fragment || fragment.length > BACK_FRAGMENT_MAX) return;
  if (!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(fragment)) return;
  const pageNo = state.pageNo;
  void (async () => {
    const back = await translateBackFragment(fragment);
    if (!back || state.highlightSeq !== token || state.pageNo !== pageNo) return;
    const current = currentSelectionInfo();
    if (!current || current.index !== index || current.start !== selection.start || current.end !== selection.end) return;
    const refined = refineSelectionByBackTranslation(unit.text, back, range.start, range.end);
    if (!refined) return;
    if (refined.start === range.start && refined.end === range.end) return;
    const info = state.canvasInfo;
    if (!info?.words || state.pages.get(pageNo) !== entry) return;
    if (!renderWordBoxes(unit, info, refined, { center: false })) return;
    if (state.selection && state.selection.index === index) {
      state.selection.sourceText = unit.text.slice(refined.start, refined.end);
    }
  })();
}

/**
 * 划选译文 → 在原页上框出对应的原文。
 * 译文与原文没有词级对齐数据，这里先按句子配对、句内按字符比例反推原文区间，
 * 再取与该区间重叠的单词框，做到“划哪个词、原页亮哪个词”的近似定位；
 * 随后在后台用本地翻译器回译选中的短片段，按单词匹配把词框校正到更精确的位置。
 */
function applySelectionHighlight({ center = true } = {}) {
  const token = ++state.highlightSeq;
  const entry = state.pages.get(state.pageNo);
  const info = state.canvasInfo;
  if (!entry || !info?.words) {
    hideWordHighlight();
    return;
  }
  const selection = currentSelectionInfo();
  if (!selection) {
    hideWordHighlight();
    // 选区清掉后把段落级定位框补回来（不闪烁）
    if (state.activeUnit && state.activeUnit.pageNo === state.pageNo) updateCanvasHighlight({ flash: false });
    return;
  }
  // 划选期间只保留词框：段落级高亮会把整段染绿，让人误以为定位到了整段
  hideCanvasHighlight();
  const unit = entry.units[selection.index];
  if (!unit || unit.kind === 'figure') {
    hideWordHighlight();
    return;
  }
  const selectedSource = selection.host.classList.contains('rb-para-src');
  const translated = selectedSource ? '' : (hasTranslation(entry, selection.index) ? entry.translations[selection.index] : '');
  const range = translated
    ? mapSelectionToSource(unit.text, translated, selection.start, selection.end)
    : { start: selection.start, end: selection.end };
  if (!range) {
    hideWordHighlight();
    return;
  }
  if (!renderWordBoxes(unit, info, range, { center })) {
    // 只有整段完全没有词框（例如极少见的一整块无法切词的文本）才退回整段定位
    const fallback = unitNormalizedRects(unit, info);
    placeBoxes(info.words, fallback, 'rb-reader-words-box');
    if (fallback.length) {
      if (isNarrow()) setView('src');
      if (center) centerOnBoxes(fallback);
    }
    return;
  }
  if (translated) {
    scheduleBackRefinement(token, { entry, index: selection.index, unit, selection, translated, range });
  }
}

/* ---------------- 划选浮条：问 AI / 存入笔记 / 复制 ---------------- */

function hideSelectionBar() {
  state.selection = null;
  if (el.selectionBar) el.selectionBar.hidden = true;
}

function readSelectionPayload(info, entry) {
  const selection = window.getSelection();
  const text = String(selection?.toString() || '').trim();
  if (!text || !entry || !info) return null;
  const unit = entry.units[info.index];
  if (!unit || unit.kind === 'figure') return null;
  const isSource = info.host.classList.contains('rb-para-src');
  const translated = hasTranslation(entry, info.index) ? entry.translations[info.index] : '';
  let sourceText = '';
  if (isSource) {
    sourceText = text;
  } else if (translated) {
    const range = mapSelectionToSource(unit.text, translated, info.start, info.end);
    if (range) sourceText = unit.text.slice(range.start, range.end);
  }
  return { entry, index: info.index, text, isSource, unitText: unit.text, translated, sourceText };
}

function showSelectionBar(payload) {
  const selection = window.getSelection();
  if (!el.selectionBar || !selection || !selection.rangeCount) return;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) return;
  el.selectionBar.hidden = false;
  const width = el.selectionBar.offsetWidth || 190;
  const height = el.selectionBar.offsetHeight || 34;
  let left = rect.left + rect.width / 2 - width / 2;
  let top = rect.bottom + 8;
  if (top + height > window.innerHeight - 8) top = rect.top - height - 8;
  left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
  top = Math.max(8, Math.min(window.innerHeight - height - 8, top));
  el.selectionBar.style.left = `${Math.round(left)}px`;
  el.selectionBar.style.top = `${Math.round(top)}px`;
}

function refreshSelectionUi() {
  // 标注模式下原页只保留批注层，划词浮条与词框会让画面打架
  if (state.annot.active) {
    hideSelectionBar();
    hideWordHighlight();
    return;
  }
  applySelectionHighlight();
  // 弹窗打开时选区仍然留在正文里，但浮条不能盖在弹窗背后继续显示
  if (!el.dialog.hidden) {
    hideSelectionBar();
    return;
  }
  const entry = state.pages.get(state.pageNo);
  const info = currentSelectionInfo();
  if (!entry || !info) {
    hideSelectionBar();
    return;
  }
  const payload = readSelectionPayload(info, entry);
  if (!payload) {
    hideSelectionBar();
    return;
  }
  state.selection = payload;
  showSelectionBar(payload);
}

function saveSelectionToNotebook(payload = state.selection) {
  if (!payload) return;
  const built = buildSelectionNote({
    docTitle: state.docTitle,
    page: state.pageNo,
    selected: payload.text,
    source: payload.isSource ? '' : payload.sourceText,
    readerLink: currentReaderLink(state.pageNo)
  });
  return saveNoteToNotebook(makeNote(built.title, built.html));
}

function openAskAi(payload = state.selection) {
  if (!payload) return;
  const quote = document.createElement('blockquote');
  quote.className = 'rb-reader-ai-quote';
  quote.textContent = truncate(payload.text, 1200);

  const status = document.createElement('div');
  status.className = 'rb-reader-ai-status';

  const answer = document.createElement('div');
  answer.className = 'rb-reader-ai-answer';

  const actions = document.createElement('div');
  actions.className = 'rb-reader-ai-actions';

  const openSettings = document.createElement('button');
  openSettings.type = 'button';
  openSettings.className = 'rb-btn rb-btn--sm';
  openSettings.textContent = '去设置';
  openSettings.addEventListener('click', () => {
    closeDialog();
    openOptions();
  });

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'rb-btn rb-btn--sm';
  copyButton.textContent = '复制回答';
  copyButton.disabled = true;

  const saveButton = document.createElement('button');
  saveButton.type = 'button';
  saveButton.className = 'rb-btn rb-btn--sm';
  saveButton.textContent = '存入笔记';
  saveButton.disabled = true;

  const stopButton = document.createElement('button');
  stopButton.type = 'button';
  stopButton.className = 'rb-btn rb-btn--sm rb-btn--danger';
  stopButton.textContent = '停止';

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'rb-btn rb-btn--sm rb-btn--ghost';
  closeButton.textContent = '关闭';
  closeButton.addEventListener('click', closeDialog);

  actions.append(copyButton, saveButton, stopButton, closeButton);
  openDialog('问 AI', [quote, status, answer, actions]);

  let answerText = '';
  let running = false;
  const syncActions = () => {
    const usable = Boolean(answerText.trim());
    copyButton.disabled = !usable;
    saveButton.disabled = !usable;
    stopButton.hidden = !running;
  };
  copyButton.addEventListener('click', async () => {
    if (!answerText.trim()) return;
    const ok = await copyText(`${answerText}\n${buildCitation(state.docTitle, state.pageNo)}`);
    showToast(ok ? '已复制回答与页码出处' : '复制失败，请手动选择复制', ok ? '' : 'danger');
  });
  saveButton.addEventListener('click', () => {
    if (!answerText.trim()) return;
    const built = buildSelectionNote({
      docTitle: `${state.docTitle} · 问 AI`,
      page: state.pageNo,
      selected: answerText,
      source: payload.text,
      readerLink: currentReaderLink(state.pageNo)
    });
    void saveNoteToNotebook(makeNote(built.title, built.html));
  });
  stopButton.addEventListener('click', () => {
    stopAskAi();
    if (running) status.textContent = '已停止';
    running = false;
    syncActions();
  });

  syncActions();
  if (!aiReady()) {
    status.textContent = '还没有可用的 AI：请到设置页开启「AI 功能」，并填写接口地址、模型与 API Key。';
    if (!actions.contains(openSettings)) actions.prepend(openSettings);
    return;
  }

  const controller = new AbortController();
  state.aiController = controller;
  running = true;
  status.textContent = '正在请求 AI 解析选中的内容…';
  syncActions();
  const question = buildAskAiQuestion({
    docTitle: state.docTitle,
    page: state.pageNo,
    selected: payload.text,
    source: payload.unitText,
    translation: payload.translated
  });
  void requestAI({
    settings: state.settings,
    systemPrompt: ASK_AI_SYSTEM_PROMPT,
    question,
    signal: controller.signal,
    onDelta: (delta) => {
      if (controller.signal.aborted || !delta) return;
      const body = el.dialogBody;
      const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 80;
      answerText += delta;
      answer.textContent = answerText;
      if (nearBottom) body.scrollTop = body.scrollHeight;
    }
  }).then((full) => {
    if (controller.signal.aborted) return;
    const text = String(full || answerText || '').trim();
    if (text) {
      answerText = text;
      answer.textContent = answerText;
    }
    status.textContent = answerText ? '回答完成，可复制或存入笔记。' : '模型没有返回内容，请重试。';
  }).catch((error) => {
    if (controller.signal.aborted || error?.name === 'AbortError') {
      status.textContent = answerText ? '已停止生成，保留已返回的部分。' : '已停止。';
      return;
    }
    status.textContent = `请求失败：${describeError(error)}`;
    const code = String(error?.code || '');
    if (code === 'disabled' || code === 'config' || code === 'permission' || error?.status === 401 || error?.status === 403) {
      if (!actions.contains(openSettings)) actions.prepend(openSettings);
    }
  }).finally(() => {
    if (state.aiController === controller) state.aiController = null;
    running = false;
    syncActions();
  });
}

function clearActiveUnit() {
  const active = state.activeUnit;
  if (active?.entry) {
    const node = active.entry.nodes[active.index];
    if (node?.article) node.article.classList.remove('is-active');
  }
  el.paragraphs.querySelectorAll('[data-unit].is-active').forEach((node) => node.classList.remove('is-active'));
  state.activeUnit = null;
  state.pendingHighlightScroll = false;
  hideCanvasHighlight();
  hideWordHighlight();
}

function activateUnit(entry, index, { from = 'paragraph' } = {}) {
  if (!entry || !entry.units[index]) return;
  clearActiveUnit();
  state.activeUnit = { entry, pageNo: state.pageNo, index };
  const node = entry.nodes[index];
  if (node?.article) node.article.classList.add('is-active');
  showDock(entry, index);
  updateCanvasHighlight();

  if (from === 'paragraph') {
    if (isNarrow()) setView('src');
    state.pendingHighlightScroll = true;
    requestAnimationFrame(() => {
      if (!state.activeUnit) return;
      updateCanvasHighlight();
      if (state.pendingHighlightScroll) {
        state.pendingHighlightScroll = false;
        scrollHighlightIntoView();
      }
    });
  } else if (from === 'canvas') {
    if (isNarrow()) setView('dst');
    if (node?.article) node.article.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

async function renderCanvas(pageNo) {
  if (!state.doc) return;
  const doc = state.doc;
  const token = ++state.renderToken;
  const page = await doc.getPage(pageNo);
  if (token !== state.renderToken || state.doc !== doc) return;

  const base = page.getViewport({ scale: 1 });
  const hostWidth = el.canvasHost.clientWidth || 720;
  state.canvasWidth = hostWidth;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const fitScale = Math.min(2, Math.max(0.3, hostWidth / base.width));
  const displayScale = fitScale * state.zoom;
  const cssViewport = page.getViewport({ scale: displayScale });
  const renderViewport = page.getViewport({ scale: displayScale * dpr });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(renderViewport.width));
  canvas.height = Math.max(1, Math.floor(renderViewport.height));
  canvas.style.width = `${Math.floor(cssViewport.width)}px`;
  canvas.style.height = `${Math.floor(cssViewport.height)}px`;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: renderViewport }).promise;
  if (token !== state.renderToken || state.doc !== doc) return;

  // 缩放/自适应重绘会整块替换画布节点：正在编辑的文字批注先提交落库，
  // 否则输入框会随旧节点一起被丢掉，state.annot.editor 也会悬空
  if (state.annot.editor) removeAnnotEditor({ commit: true });

  const wrap = document.createElement('div');
  wrap.className = 'rb-reader-canvas-wrap';
  wrap.style.width = `${Math.floor(cssViewport.width)}px`;
  wrap.style.height = `${Math.floor(cssViewport.height)}px`;
  const highlight = document.createElement('div');
  highlight.className = 'rb-reader-highlight';
  highlight.hidden = true;
  const words = document.createElement('div');
  words.className = 'rb-reader-words';
  words.hidden = true;
  // 原页覆盖译文层：按段落矩形盖在画布上，放在高亮层之前，定位框仍画在它上面
  const overlay = document.createElement('div');
  overlay.className = 'rb-reader-overlay';
  overlay.hidden = true;
  // 批注覆盖层与主画布同分辨率同尺寸，缩放/重绘后仍按归一化坐标落在原处
  const annot = document.createElement('canvas');
  annot.className = 'rb-reader-annot-canvas';
  annot.width = canvas.width;
  annot.height = canvas.height;
  annot.style.width = `${Math.floor(cssViewport.width)}px`;
  annot.style.height = `${Math.floor(cssViewport.height)}px`;
  wrap.append(canvas, overlay, highlight, words, annot);
  el.canvasHost.replaceChildren(wrap);
  state.canvasInfo = {
    pageNo,
    page,
    displayScale,
    cssWidth: cssViewport.width,
    cssHeight: cssViewport.height,
    cssViewport,
    renderViewport,
    canvas,
    wrap,
    highlight,
    words,
    overlay,
    overlayBoxes: new Map(),
    annot
  };
  if (state.annot.active) el.canvasHost.dataset.annotTool = state.annot.tool;
  else delete el.canvasHost.dataset.annotTool;
  const annotKey = `${state.fingerprint}:${pageNo}`;
  if (state.annot.loadedKey !== annotKey) void loadPageAnnotations(pageNo);
  else drawAnnotationsOverlay();

  // 原页画完就能裁图块：即使文字还在解析，插图也不会一直空着
  const entry = state.pages.get(pageNo);
  if (entry) {
    rebuildOverlay(entry);
    fillFigureImages(entry, canvas, renderViewport);
  }

  // 翻页、缩放、改窗口都会重画原页，覆盖层是新建的：
  // 把仍然有效的划选高亮补回来，否则用户选中的词框会在重绘后凭空消失。
  // 这里不重新滚动定位，避免重绘把用户的阅读位置拽走。
  // 标注模式下不叠加词框与段落框，避免绿色高亮盖住刚画的批注。
  if (!state.annot.active) {
    applySelectionHighlight({ center: false });
  }

  if (!state.annot.active && state.activeUnit && state.activeUnit.pageNo === pageNo && !currentSelectionInfo()) {
    updateCanvasHighlight();
    if (state.pendingHighlightScroll) {
      state.pendingHighlightScroll = false;
      requestAnimationFrame(() => scrollHighlightIntoView());
    }
  }
  applyZoomButtons();
  el.srcEmpty.hidden = true;
}

function handleCanvasClick(event) {
  const info = state.canvasInfo;
  const entry = state.pages.get(state.pageNo);
  if (!info || !entry) return;
  // 标注模式下点击留给画笔/文字/橡皮，不触发段落定位
  if (state.annot.active) return;
  // 刚刚是拖拽平移，不是点击定位
  if (Date.now() - state.lastPanAt < 250) return;
  if (event.target?.tagName !== 'CANVAS') return;
  const rect = info.wrap.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  const tolerance = 0.004;
  let bestIndex = -1;
  let bestArea = Infinity;
  entry.units.forEach((unit, index) => {
    const boxes = unitNormalizedRects(unit, info);
    for (const box of boxes) {
      if (x < box.x0 - tolerance || x > box.x1 + tolerance || y < box.y0 - tolerance || y > box.y1 + tolerance) {
        continue;
      }
      const area = Math.max(0, box.x1 - box.x0) * Math.max(0, box.y1 - box.y0);
      if (area < bestArea) {
        bestArea = area;
        bestIndex = index;
      }
    }
  });
  if (bestIndex >= 0) activateUnit(entry, bestIndex, { from: 'canvas' });
}

/* ------------------------------------------------------------------ */
/* 当前页翻译                                                          */
/* ------------------------------------------------------------------ */

function pendingIndexes(entry, engine, { all = false } = {}) {
  const out = [];
  entry.units.forEach((unit, index) => {
    if (!unit.translatable || !String(unit.text || '').trim()) return;
    if (all) {
      out.push(index);
      return;
    }
    if (!hasTranslation(entry, index) || entry.sources[index] !== engine) out.push(index);
  });
  return out;
}

function stopPageJob() {
  state.job += 1;
  if (state.controller) {
    try {
      state.controller.abort();
    } catch {
      // 忽略中止异常
    }
    state.controller = null;
  }
  el.stop.hidden = true;
}

function taskStopped(task) {
  if (!task || task.signal.aborted) return true;
  if (task.type === 'page') {
    return task.id !== state.job ||
      task.entry?.pageNo !== state.pageNo ||
      state.pages.get(task.entry.pageNo) !== task.entry;
  }
  if (task.type === 'doc') {
    const job = state.docJob;
    return !job || task.job !== job || job.stopped || job.finished || job.controller.signal.aborted;
  }
  return false;
}

function waitJobPause(job) {
  if (!job || job.stopped || job.finished || !job.paused) return Promise.resolve();
  return new Promise((resolve) => {
    job.wakeResolve = resolve;
  });
}

function wakeJob(job) {
  if (!job) return;
  const resolve = job.wakeResolve;
  job.wakeResolve = null;
  if (resolve) resolve();
}

/** 探测内置模型的可用状态：只影响默认引擎的选择，不阻塞打开文档 */
async function detectLocalStatus() {
  if (!hasLocalTranslator()) {
    state.localStatus = 'unsupported';
    return;
  }
  const availability = await withTimeout(
    localAvailability({ source: 'en', target: 'zh' }),
    1500,
    'unknown'
  );
  if (availability === 'available' || availability === 'readily') {
    state.localStatus = 'ready';
    state.localReady = true;
    return;
  }
  state.localStatus = availability === 'unknown' ? 'unknown' : 'downloadable';
}

async function ensureEngineReady() {
  const engine = activeEngine();
  const online = getOnlineProvider(engine);
  if (online) {
    const ready = checkProviderReady(engine, state.settings);
    if (ready.ready) {
      if (!state.onlineNoticeShown) {
        state.onlineNoticeShown = true;
        showToast(`${online.name} 会把段落文字发送到第三方翻译服务，文档本身不会上传`);
      }
      return 'ready';
    }
    showNotice(`${online.name} 尚未配置：${ready.message}`, {
      label: '去设置',
      onClick: () => openOptions('translate')
    });
    return 'blocked';
  }
  if (engine === 'ai') {
    if (aiReady()) {
      if (!state.aiNoticeShown) {
        state.aiNoticeShown = true;
        showToast('AI 精翻会把段落文字发到你配置的接口，PDF 文件本身不会上传');
      }
      return 'ready';
    }
    showNotice('AI 精翻还没配好，去设置页填写接口地址与模型即可使用。', {
      label: '去设置',
      onClick: () => openOptions('ai')
    });
    return 'blocked';
  }

  if (!hasLocalTranslator()) {
    if (aiReady()) {
      // 老版本 Chrome 没有内置模型，自动切到用户配好的 AI，避免直接卡住
      state.engine = 'ai';
      el.engine.value = 'ai';
      schedulePrefsSave();
      showNotice('当前浏览器没有内置翻译模型（需要 Chrome 138+），已改用 AI 精翻。');
      return 'ready';
    }
    showNotice('当前浏览器没有内置翻译模型（需要 Chrome 138+），可以升级浏览器或配置 AI 精翻。', {
      label: '去设置',
      onClick: () => openOptions('ai')
    });
    return 'blocked';
  }

  // 本次会话已经下载成功过，就不再依赖 availability（部分版本下载完仍报 downloadable）
  if (state.localReady) {
    state.localStatus = 'ready';
    return 'ready';
  }

  const availability = await localAvailability(state.direction);
  if (availability === 'available' || availability === 'readily') {
    state.localReady = true;
    state.localStatus = 'ready';
    return 'ready';
  }
  if (availability === 'downloadable' || availability === 'downloading' || availability === 'after-download') {
    state.localStatus = 'downloadable';
    promptLocalDownload();
    return 'pending';
  }
  showNotice(`本机缺少「${state.direction?.label || '当前方向'}」的翻译模型，可能被系统策略禁用了。`, {
    label: '去设置',
    onClick: openOptions
  });
  return 'blocked';
}

/**
 * 反向语言对（译文→英文）用于划选回译校正。
 * 正常翻译前只在反向模型已经可用时复用；用户明确点击下载离线模型时允许一并准备，
 * 避免拖拽划选文字时静默下载模型。
 */
function warmReverseTranslator({ allowDownload = false } = {}) {
  const dir = state.direction || {};
  if (!dir.source?.startsWith('en') || !dir.target?.startsWith('zh')) return;
  if (!hasLocalTranslator()) return;
  void (async () => {
    try {
      const status = await localAvailability({ source: 'zh', target: 'en' });
      if (status === 'available' || status === 'readily') {
        await prewarmLocalTranslator({ source: 'zh', target: 'en' });
        state.backStatus = { status: 'available', checkedAt: Date.now() };
        return;
      }
      if (!allowDownload) return;
      if (status !== 'downloadable' && status !== 'downloading' && status !== 'after-download') return;
      await prewarmLocalTranslator({ source: 'zh', target: 'en' });
      state.backStatus = { status: 'available', checkedAt: Date.now() };
    } catch {
      // 反向模型准备失败不影响主翻译，划选时自动退回基准映射
    }
  })();
}

/** 内置模型的下载按钮：必须在这个点击回调里创建翻译器，否则浏览器拒绝下载 */
function startLocalDownload() {
  if (state.downloading) return;
  state.downloading = true;
  showNotice('正在下载内置翻译模型…');
  warmReverseTranslator({ allowDownload: true });
  prewarmLocalTranslator(state.direction, {
    onProgress: (loaded) => {
      const percent = Math.round(Math.min(1, Math.max(0, Number(loaded) || 0)) * 100);
      showNotice(`正在下载内置翻译模型… ${percent}%`);
    }
  })
    .then(() => {
      state.downloading = false;
      state.localReady = true;
      hideNotice();
      el.retry.click();
    })
    .catch((error) => {
      state.downloading = false;
      const message = error?.name === 'NotAllowedError'
        ? '浏览器要求下载模型时必须由点击触发，请再点一次按钮。'
        : describeError(error);
      showNotice(message, { label: '重新下载', onClick: startLocalDownload });
    });
}

function promptLocalDownload() {
  showNotice('内置翻译模型还没下载到本机，首次使用需要下载一次，之后离线可用。', {
    label: '下载并开始',
    onClick: startLocalDownload
  });
}

function applyEngineChoice(name) {
  state.engine = name;
  el.engine.value = name;
  schedulePrefsSave();
}

function switchToAiEngine() {
  applyEngineChoice('ai');
  hideNotice();
  el.retry.click();
}

function switchToLocalEngine() {
  applyEngineChoice('local');
  hideNotice();
  el.retry.click();
}

/** 整篇翻译中断后切换引擎并从当前页继续，避免用户重新点整篇翻译 */
function resumeDocWithEngine(name) {
  applyEngineChoice(name);
  hideNotice();
  const job = state.docJob;
  if (job && !job.finished) {
    job.engine = name;
    job.glossary = state.glossary.slice();
    resumeDocJob();
  } else {
    el.retry.click();
  }
}

/** 按当前引擎与错误类型给出可实际执行的下一步：切换本地 / 切换 AI / 检查设置 / 重试 */
function fallbackActionFor(code, engine, retryLabel = '重新翻译') {
  const online = getOnlineProvider(engine);
  const retry = { label: retryLabel, onClick: () => el.retry.click() };
  const switchable = ['quota', 'rate', 'auth', 'network', 'timeout', 'empty', 'parse', 'server', 'http'].includes(code);
  if (switchable && engine !== 'local' && hasLocalTranslator()) {
    return { label: '改用内置翻译', onClick: switchToLocalEngine };
  }
  if (switchable && engine !== 'ai' && aiReady()) {
    return { label: '改用 AI 精翻', onClick: switchToAiEngine };
  }
  if (online) return { label: '检查翻译设置', onClick: () => openOptions('translate') };
  if (engine === 'ai' && ['auth', 'empty', 'parse', 'server', 'http'].includes(code)) {
    return { label: '检查 AI 设置', onClick: () => openOptions('ai') };
  }
  return retry;
}

function handleTranslationError(error) {
  const code = String(error?.code || '');
  const message = describeError(error);
  if (error?.name === 'NotAllowedError') {
    promptLocalDownload();
    setStatus('等待下载离线翻译模型', 'loading');
    return;
  }
  if (error?.name === 'QuotaExceededError') {
    setStatus(message, 'danger');
    showNotice(message, {
      label: aiReady() ? '改用 AI 精翻' : '去设置',
      onClick: aiReady() ? switchToAiEngine : openOptions
    });
    return;
  }
  if (code === 'local-limit') {
    setStatus(message, 'danger');
    showNotice(`${message}也可以把引擎切回「内置翻译」继续读。`, {
      label: '去设置调整',
      onClick: openOptions
    });
    return;
  }
  const engine = activeEngine();
  const online = getOnlineProvider(engine);
  if (code === 'config' || code === 'permission') {
    setStatus(message, 'danger');
    showNotice(message, { label: '去设置', onClick: () => openOptions(online ? 'translate' : 'ai') });
    return;
  }
  setStatus(message, 'danger');
  const noticeMessage = `翻译中断：${message}`;
  if (online && ['auth', 'quota', 'rate'].includes(code)) {
    // 在线引擎的凭据/额度/限流问题没法原地重试，优先切到可用的本地或 AI 引擎
    if (hasLocalTranslator()) {
      showNotice(noticeMessage, { label: '改用内置翻译', onClick: switchToLocalEngine });
    } else if (aiReady()) {
      showNotice(noticeMessage, { label: '改用 AI 精翻', onClick: switchToAiEngine });
    } else {
      showNotice(noticeMessage, { label: '检查翻译设置', onClick: () => openOptions('translate') });
    }
    return;
  }
  showNotice(noticeMessage, fallbackActionFor(code, engine));
}

/** 撞上本地“最小请求间隔”时等一会儿重试一次，翻页快时不会直接报错停翻 */
async function withThrottleRetry(run, signal) {
  try {
    return await run();
  } catch (error) {
    if (String(error?.code) !== 'local-limit' || signal?.aborted) throw error;
    const matched = String(error?.message || '').match(/(\d+)\s*秒/);
    const waitMs = Math.min(10, Math.max(1, Number(matched?.[1]) || 2)) * 1000;
    await sleep(waitMs);
    if (signal?.aborted) throw error;
    return run();
  }
}

async function runLocal(entry, pending, task) {
  const signal = task.signal;
  const engine = 'local';
  const docJob = task.type === 'doc' ? task.job : null;
  const glossarySource = Array.isArray(task.glossary) ? task.glossary : state.glossary;
  const glossary = glossarySource.length ? glossarySource.slice() : null;
  let failed = 0;
  let quotaError = null;
  let successCount = 0;

  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    if (taskStopped(task)) return { failed, aborted: true };
    if (docJob) {
      await waitJobPause(docJob);
      if (taskStopped(task)) return { failed, aborted: true };
    }
    const index = pending[cursor];
    const prefix = docJob ? `整篇翻译：第 ${docJob.pageNo || entry.pageNo}/${docJob.total} 页 · ` : '';
    setStatus(`${prefix}正在翻译 ${cursor + 1}/${pending.length} 段`, 'loading');
    try {
      const result = await withThrottleRetry(
        () => translateLocal(entry.units[index].text, {
          signal,
          academic: true,
          ...(glossary ? { glossary } : {})
        }),
        signal
      );
      if (taskStopped(task)) return { failed, aborted: true };
      const text = String(result?.text || '').trim();
      if (!text) throw new Error('译文为空');
      state.localReady = true;
      successCount += 1;
      entry.translations[index] = text;
      entry.sources[index] = engine;
      entry.failed.delete(index);
      paintUnit(entry, index);
      schedulePersist(entry, engine);
      scheduleSearchRefresh();
    } catch (error) {
      if (error?.name === 'AbortError' || taskStopped(task)) return { failed, aborted: true };
      if (error?.name === 'NotAllowedError') throw error;
      if (error?.name === 'QuotaExceededError') {
        if (!quotaError) quotaError = error;
        if (!hasTranslation(entry, index)) {
          failed += 1;
          entry.failed.add(index);
          paintUnit(entry, index);
        }
        continue;
      }
      failed += 1;
      if (!hasTranslation(entry, index)) {
        entry.failed.add(index);
        paintUnit(entry, index);
      }
    }
  }

  if (quotaError && successCount === 0) throw quotaError;
  if (quotaError) {
    showNotice(describeError(quotaError), {
      label: aiReady() ? '改用 AI 精翻' : '去设置',
      onClick: aiReady() ? switchToAiEngine : openOptions
    });
  }
  return { failed, aborted: false };
}

async function runAi(entry, pending, task) {
  const signal = task.signal;
  const engine = 'ai';
  const docJob = task.type === 'doc' ? task.job : null;
  const glossarySource = Array.isArray(task.glossary) ? task.glossary : state.glossary;
  const glossary = glossarySource.length ? glossarySource.slice() : null;
  const texts = pending.map((index) => entry.units[index].text);
  const batches = planTextBatches(texts);
  const prefix = docJob ? `整篇翻译：第 ${docJob.pageNo || entry.pageNo}/${docJob.total} 页 · ` : '';
  let failed = 0;

  for (let b = 0; b < batches.length; b += 1) {
    if (taskStopped(task)) return { failed, aborted: true };
    if (docJob) {
      await waitJobPause(docJob);
      if (taskStopped(task)) return { failed, aborted: true };
    }
    const batch = batches[b];
    setStatus(`${prefix}正在翻译第 ${b + 1}/${batches.length} 批（共 ${pending.length} 段）`, 'loading');

    let translated;
    try {
      translated = await withThrottleRetry(() => translateAIBatch({
        settings: state.settings,
        texts: batch.map((item) => texts[item]),
        direction: entry.direction,
        signal,
        academic: true,
        ...(glossary ? { glossary } : {})
      }), signal);
      if (taskStopped(task)) return { failed, aborted: true };
      if (!Array.isArray(translated) || translated.length !== batch.length) {
        const error = new Error('批量译文段数不匹配');
        error.name = 'BatchFormatError';
        throw error;
      }
    } catch (error) {
      if (error?.name === 'AbortError' || taskStopped(task)) return { failed, aborted: true };
      if (error?.name !== 'BatchFormatError') throw error;
      // 批量结果格式不对时逐段重试，避免整页卡死
      translated = [];
      let firstError = null;
      for (const textIndex of batch) {
        if (taskStopped(task)) return { failed, aborted: true };
        if (docJob) {
          await waitJobPause(docJob);
          if (taskStopped(task)) return { failed, aborted: true };
        }
        try {
          const single = await translateAI({
            settings: state.settings,
            text: texts[textIndex],
            direction: entry.direction,
            signal,
            academic: true,
            ...(glossary ? { glossary } : {})
          });
          if (taskStopped(task)) return { failed, aborted: true };
          translated.push(String(single || '').trim());
        } catch (singleError) {
          if (singleError?.name === 'AbortError' || taskStopped(task)) return { failed, aborted: true };
          if (!firstError) firstError = singleError;
          translated.push('');
        }
      }
      if (firstError && translated.every((value) => !value)) throw firstError;
    }

    batch.forEach((textIndex, offset) => {
      const unitIndex = pending[textIndex];
      const text = String(translated[offset] || '').trim();
      if (!text) {
        failed += 1;
        if (!hasTranslation(entry, unitIndex)) {
          entry.failed.add(unitIndex);
          paintUnit(entry, unitIndex);
        }
        return;
      }
      entry.translations[unitIndex] = text;
      entry.sources[unitIndex] = engine;
      entry.failed.delete(unitIndex);
      paintUnit(entry, unitIndex);
      schedulePersist(entry, engine);
    });
    scheduleSearchRefresh();
  }

  return { failed, aborted: false };
}

async function runOnline(entry, pending, task) {
  const signal = task.signal;
  const engine = getOnlineProvider(task.engine) ? task.engine : activeEngine();
  const provider = getOnlineProvider(engine);
  const docJob = task.type === 'doc' ? task.job : null;
  const glossarySource = Array.isArray(task.glossary) ? task.glossary : state.glossary;
  const glossary = glossarySource.length ? glossarySource.slice() : null;
  let failed = 0;

  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    if (taskStopped(task)) return { failed, aborted: true };
    if (docJob) {
      await waitJobPause(docJob);
      if (taskStopped(task)) return { failed, aborted: true };
    }
    const index = pending[cursor];
    const prefix = docJob ? `整篇翻译：第 ${docJob.pageNo || entry.pageNo}/${docJob.total} 页 · ` : '';
    setStatus(`${prefix}${provider?.shortName || '在线引擎'}正在翻译 ${cursor + 1}/${pending.length} 段`, 'loading');
    try {
      const result = await translateOnline(engine, entry.units[index].text, {
        settings: state.settings,
        direction: entry.direction,
        signal,
        academic: true,
        ...(glossary ? { glossary } : {})
      });
      if (taskStopped(task)) return { failed, aborted: true };
      const text = String(result?.text || '').trim();
      if (!text) throw new Error('译文为空');
      entry.translations[index] = text;
      entry.sources[index] = engine;
      entry.failed.delete(index);
      paintUnit(entry, index);
      schedulePersist(entry, engine);
      scheduleSearchRefresh();
    } catch (error) {
      if (error?.name === 'AbortError' || taskStopped(task)) return { failed, aborted: true };
      // 凭据、额度、网络类错误直接中断，避免整页反复请求失败
      if (['config', 'auth', 'quota', 'rate', 'network', 'timeout'].includes(error?.code)) throw error;
      failed += 1;
      if (!hasTranslation(entry, index)) {
        entry.failed.add(index);
        paintUnit(entry, index);
      }
    }
  }

  return { failed, aborted: false };
}

async function runTranslation(entry, pending, task) {
  try {
    const result = task.engine === 'ai'
      ? await runAi(entry, pending, task)
      : getOnlineProvider(task.engine)
        ? await runOnline(entry, pending, task)
        : await runLocal(entry, pending, task);
    return { ...result, pendingCount: pending.length };
  } finally {
    await flushPersist(entry);
  }
}

function beginPageTranslation(entry, { force = false } = {}) {
  if (!entry) return;
  stopPageJob();
  const controller = new AbortController();
  const task = {
    type: 'page',
    id: state.job,
    engine: activeEngine(),
    signal: controller.signal,
    entry,
    glossary: state.glossary.slice()
  };
  state.controller = controller;
  state.direction = entry.direction;
  warmReverseTranslator();

  let pending = pendingIndexes(entry, task.engine, { all: force });
  entry.missingLabel = '';
  refreshAllUnits(entry);

  if (!pending.length) {
    el.stop.hidden = true;
    if (!hasActiveDocJob()) setStatus('');
    if (entry.currentTask === task || entry.translating) {
      entry.currentTask = null;
      entry.translating = false;
      entry.translatePromise = null;
    }
    if (state.controller === controller) state.controller = null;
    return;
  }
  el.stop.hidden = false;

  const promise = (async () => {
    try {
      const readiness = await ensureEngineReady();
      if (taskStopped(task)) return;
      if (readiness === 'blocked') {
        entry.missingLabel = '未开始翻译，请按底部提示处理后点「重新翻译」。';
        refreshAllUnits(entry);
        if (!taskStopped(task)) setStatus('还没有可用的翻译引擎', 'danger');
        return;
      }
      if (readiness === 'pending') {
        entry.missingLabel = '等待下载离线翻译模型，下载完成后会自动继续。';
        refreshAllUnits(entry);
        if (!taskStopped(task)) setStatus('等待下载离线翻译模型', 'loading');
        return;
      }
      task.engine = activeEngine();
      pending = pendingIndexes(entry, task.engine, { all: force });
      if (!pending.length) {
        entry.missingLabel = '';
        refreshAllUnits(entry);
        if (!taskStopped(task)) setStatus('');
        return;
      }
      const result = await runTranslation(entry, pending, task);
      if (taskStopped(task)) return;
      entry.missingLabel = '';
      refreshAllUnits(entry);
      if (result.failed > 0) {
        setStatus(`本页 ${result.failed} 段翻译失败，可点「重新翻译」再试`, 'danger');
      } else {
        setStatus(`本页 ${result.pendingCount || pending.length} 段已翻译`);
      }
    } catch (error) {
      if (taskStopped(task) || error?.name === 'AbortError') return;
      entry.missingLabel = '翻译已中断，可点「重新翻译」再试。';
      handleTranslationError(error);
      refreshAllUnits(entry);
    } finally {
      if (entry.currentTask === task) {
        entry.translating = false;
        entry.translatePromise = null;
        entry.currentTask = null;
      }
      if (state.job === task.id && state.controller === controller) {
        state.controller = null;
        el.stop.hidden = true;
      }
    }
  })();

  entry.currentTask = task;
  entry.translating = true;
  entry.translatePromise = promise;
}

function stopCurrentPageTranslation() {
  const entry = state.pages.get(state.pageNo);
  stopPageJob();
  if (entry) {
    entry.missingLabel = '翻译已停止，可点「重新翻译」继续。';
    refreshAllUnits(entry);
    setStatus('已停止本页翻译');
  }
}

function retryCurrentPage() {
  const entry = state.pages.get(state.pageNo);
  if (!entry) return;
  if (state.docJob && !state.docJob.finished) stopDocJobAndClear();
  hideNotice();
  beginPageTranslation(entry, { force: true });
}

async function retrySingleUnit(entry, index) {
  const unit = entry.units[index];
  if (!unit || !unit.translatable) return;
  if (entry.translating) {
    showToast('这一页正在翻译，请稍候再试。');
    return;
  }
  if (hasActiveDocJob()) {
    showToast('整篇翻译进行中，请先暂停或停止。');
    return;
  }
  if (state.unitBusy) return;
  state.unitBusy = true;
  try {
    const readiness = await ensureEngineReady();
    if (readiness === 'pending') {
      showToast('等待下载离线翻译模型后再重试。');
      return;
    }
    if (readiness === 'blocked') {
      showToast('还没有可用的翻译引擎。', 'danger');
      return;
    }
    const useEngine = activeEngine();
    const glossary = state.glossary.length ? state.glossary.slice() : null;
    let translated = '';
    if (useEngine === 'ai') {
      translated = await translateAI({
        settings: state.settings,
        text: unit.text,
        direction: entry.direction,
        academic: true,
        ...(state.glossary.length ? { glossary: state.glossary.slice() } : {})
      });
    } else if (getOnlineProvider(useEngine)) {
      const result = await translateOnline(useEngine, unit.text, {
        settings: state.settings,
        direction: entry.direction,
        academic: true,
        ...(glossary ? { glossary } : {})
      });
      translated = String(result?.text || '');
    } else {
      const result = await translateLocal(unit.text, {
        academic: true,
        ...(glossary ? { glossary } : {})
      });
      translated = String(result?.text || '');
    }
    translated = String(translated || '').trim();
    if (!translated) throw new Error('译文为空');
    if (state.pages.get(entry.pageNo) !== entry) return;
    entry.translations[index] = translated;
    entry.sources[index] = useEngine;
    entry.failed.delete(index);
    paintUnit(entry, index);
    schedulePersist(entry, useEngine);
    scheduleSearchRefresh();
    setStatus('这一段已重新翻译');
  } catch (error) {
    if (error?.name === 'NotAllowedError') {
      promptLocalDownload();
      return;
    }
    if (state.pages.get(entry.pageNo) === entry && !hasTranslation(entry, index)) {
      entry.failed.add(index);
      paintUnit(entry, index);
    }
    showToast(describeError(error), 'danger');
  } finally {
    state.unitBusy = false;
  }
}

/* ------------------------------------------------------------------ */
/* 整篇翻译任务                                                        */
/* ------------------------------------------------------------------ */

function hasActiveDocJob() {
  const job = state.docJob;
  return Boolean(job && !job.finished && !job.stopped);
}

function renderDocProgressUi(phase) {
  if (!phase) {
    el.docProgress.hidden = true;
    el.docPause.hidden = true;
    el.docStop.hidden = true;
    el.docSave.hidden = true;
    el.docClose.hidden = true;
    return;
  }
  el.docProgress.hidden = false;
  if (phase === 'running') {
    el.docPause.hidden = false;
    el.docPause.textContent = '暂停';
    el.docStop.hidden = false;
    el.docSave.hidden = true;
    el.docClose.hidden = true;
  } else if (phase === 'paused') {
    el.docPause.hidden = false;
    el.docPause.textContent = '继续';
    el.docStop.hidden = false;
    el.docSave.hidden = true;
    el.docClose.hidden = true;
  } else if (phase === 'stopped') {
    el.docPause.hidden = false;
    el.docPause.textContent = '继续';
    el.docStop.hidden = true;
    el.docSave.hidden = true;
    el.docClose.hidden = false;
  } else if (phase === 'done') {
    el.docPause.hidden = true;
    el.docStop.hidden = true;
    el.docSave.hidden = false;
    el.docClose.hidden = false;
  }
}

function updateDocProgress(text) {
  el.docProgressText.textContent = text || '';
}

function markDocStopped(job) {
  job.stopped = true;
  job.running = false;
  job.paused = false;
  job.phase = 'stopped';
  job.pageNo = null;
  renderDocProgressUi('stopped');
  updateDocProgress(`已停止在第 ${Math.min(job.cursor, job.total)}/${job.total} 页，已完成 ${job.donePages} 页，可点「继续」续跑。`);
  setStatus('整篇翻译已停止');
}

async function startDocJob() {
  if (!state.doc) return;
  const existing = state.docJob;
  if (existing && !existing.finished) {
    if (existing.running && !existing.stopped) {
      if (existing.paused) toggleDocPause();
      return;
    }
    resumeDocJob();
    return;
  }
  const seq = state.docsSeq;
  warmReverseTranslator();
  stopPageJob();
  hideNotice();
  const readiness = await ensureEngineReady();
  if (seq !== state.docsSeq || !state.doc) return;
  if (state.docJob && !state.docJob.finished) return;
  if (readiness === 'blocked') {
    setStatus('还没有可用的翻译引擎', 'danger');
    return;
  }
  if (readiness === 'pending') {
    setStatus('等待下载离线翻译模型', 'loading');
    return;
  }

  const job = {
    controller: new AbortController(),
    paused: false,
    stopped: false,
    finished: false,
    running: true,
    phase: 'running',
    wakeResolve: null,
    loopPromise: null,
    total: state.numPages,
    cursor: 1,
    donePages: 0,
    failedPages: 0,
    pageNo: null,
    engine: activeEngine(),
    glossary: state.glossary.slice()
  };
  state.docJob = job;
  renderDocProgressUi('running');
  updateDocProgress(`正在处理第 1/${job.total} 页…`);
  job.loopPromise = runDocJob(job);
}

function toggleDocPause() {
  const job = state.docJob;
  if (!job || job.finished) return;
  if (job.stopped || !job.running) {
    resumeDocJob();
    return;
  }
  if (job.paused) {
    job.paused = false;
    job.phase = 'running';
    wakeJob(job);
    renderDocProgressUi('running');
    updateDocProgress(`正在处理第 ${job.pageNo || job.cursor}/${job.total} 页…`);
    setStatus(`整篇翻译：正在处理第 ${job.pageNo || job.cursor}/${job.total} 页`, 'loading');
  } else {
    job.paused = true;
    job.phase = 'paused';
    renderDocProgressUi('paused');
    updateDocProgress(`已暂停在第 ${job.pageNo || job.cursor}/${job.total} 页，点「继续」可接着翻译。`);
    setStatus('整篇翻译已暂停');
  }
}

function stopDocJob() {
  const job = state.docJob;
  if (!job || job.finished) return;
  job.stopped = true;
  job.paused = false;
  job.phase = 'stopped';
  job.running = false;
  wakeJob(job);
  try {
    job.controller.abort();
  } catch {
    // 忽略中止异常
  }
  job.pageNo = null;
  renderDocProgressUi('stopped');
  updateDocProgress(`已停止在第 ${Math.min(job.cursor, job.total)}/${job.total} 页，已完成 ${job.donePages} 页，可点「继续」续跑。`);
  setStatus('整篇翻译已停止');
}

function stopDocJobAndClear() {
  const job = state.docJob;
  if (!job) return;
  job.stopped = true;
  job.paused = false;
  wakeJob(job);
  try {
    job.controller.abort();
  } catch {
    // 忽略中止异常
  }
  state.docJob = null;
  renderDocProgressUi('');
  updateDocProgress('');
}

function resumeDocJob() {
  const job = state.docJob;
  if (!job || job.finished) return;
  if (job.running && !job.stopped) {
    if (job.paused) toggleDocPause();
    return;
  }
  const start = async () => {
    if (job.loopPromise) {
      try {
        await job.loopPromise;
      } catch {
        // 旧循环的异常由它自己处理
      }
    }
    if (state.docJob !== job || job.finished || job.running) return;
    job.stopped = false;
    job.paused = false;
    job.phase = 'running';
    if (!job.controller || job.controller.signal.aborted) {
      job.controller = new AbortController();
    }
    job.running = true;
    job.wakeResolve = null;
    hideNotice();
    renderDocProgressUi('running');
    updateDocProgress(`正在处理第 ${job.cursor}/${job.total} 页…`);
    setStatus(`整篇翻译：正在处理第 ${job.cursor}/${job.total} 页`, 'loading');
    job.loopPromise = runDocJob(job);
  };
  void start();
}

function closeDocProgress() {
  const job = state.docJob;
  if (job && job.running) return;
  state.docJob = null;
  renderDocProgressUi('');
  updateDocProgress('');
}

function handleDocErrorNotice(error) {
  const code = String(error?.code || '');
  const message = describeError(error);
  if (error?.name === 'NotAllowedError') {
    promptLocalDownload();
    updateDocProgress('等待下载离线翻译模型，下载完成后点「继续」。');
    return;
  }
  if (error?.name === 'QuotaExceededError') {
    showNotice(message, { label: '去设置', onClick: openOptions });
    return;
  }
  if (code === 'local-limit') {
    showNotice(`${message}也可以把引擎切回「内置翻译」后点「继续」。`, {
      label: '去设置调整',
      onClick: openOptions
    });
    return;
  }
  const engine = activeEngine();
  const online = getOnlineProvider(engine);
  if (code === 'config' || code === 'permission') {
    showNotice(message, { label: '去设置', onClick: () => openOptions(online ? 'translate' : 'ai') });
    return;
  }
  const noticeMessage = `翻译中断：${message}`;
  const switchable = ['quota', 'rate', 'auth', 'network', 'timeout', 'empty', 'parse', 'server', 'http'].includes(code);
  const canSwitchLocal = switchable && engine !== 'local' && hasLocalTranslator();
  const canSwitchAi = switchable && engine !== 'ai' && aiReady();
  if (online && ['auth', 'quota', 'rate'].includes(code) && !canSwitchLocal && !canSwitchAi) {
    showNotice(noticeMessage, { label: '检查翻译设置', onClick: () => openOptions('translate') });
    return;
  }
  if (canSwitchLocal) {
    showNotice(noticeMessage, {
      label: '改用内置翻译',
      onClick: () => resumeDocWithEngine('local')
    });
    return;
  }
  if (canSwitchAi) {
    showNotice(noticeMessage, {
      label: '改用 AI 精翻',
      onClick: () => resumeDocWithEngine('ai')
    });
    return;
  }
  if (engine === 'ai' && ['auth', 'empty', 'parse', 'server', 'http'].includes(code)) {
    showNotice(noticeMessage, { label: '检查 AI 设置', onClick: () => openOptions('ai') });
    return;
  }
  showNotice(noticeMessage, {
    label: '继续翻译',
    onClick: resumeDocJob
  });
}

async function runDocJob(job) {
  try {
    for (let pageNo = job.cursor; pageNo <= job.total; pageNo += 1) {
      if (state.docJob !== job || job.stopped || job.controller.signal.aborted) break;
      await waitJobPause(job);
      if (state.docJob !== job || job.stopped || job.finished || job.controller.signal.aborted) break;

      const seq = state.docsSeq;
      job.pageNo = pageNo;
      updateDocProgress(`正在处理第 ${pageNo}/${job.total} 页…`);
      setStatus(`整篇翻译：正在处理第 ${pageNo}/${job.total} 页`, 'loading');

      let entry = null;
      try {
        entry = await loadPage(pageNo);
      } catch {
        if (seq !== state.docsSeq || state.docJob !== job) break;
        job.failedPages += 1;
        job.donePages = pageNo;
        job.cursor = pageNo + 1;
        continue;
      }
      if (state.docJob !== job || job.stopped || job.finished || seq !== state.docsSeq) break;

      if (state.pageNo !== pageNo) {
        await showPage(pageNo, { autoTranslate: false, fromDoc: true });
        if (state.docJob !== job || seq !== state.docsSeq) break;
      }
      await restoreCache(entry, job.engine);
      if (state.docJob !== job || job.stopped || job.finished || seq !== state.docsSeq) break;
      await waitJobPause(job);
      if (state.docJob !== job || job.stopped || job.finished || job.controller.signal.aborted) break;

      // 等当前页可能正在跑的翻译任务收尾，避免两套任务同时写同一段
      if (entry.translating && entry.translatePromise) {
        try {
          await entry.translatePromise;
        } catch {
          // 页面任务自身已处理错误
        }
      }
      if (state.docJob !== job || job.stopped || job.finished || seq !== state.docsSeq) break;

      const pending = pendingIndexes(entry, job.engine, { all: false });
      if (pending.length) {
        const task = {
          type: 'doc',
          job,
          engine: job.engine,
          signal: job.controller.signal,
          entry,
          glossary: job.glossary.slice()
        };
        entry.currentTask = task;
        entry.translating = true;
        entry.missingLabel = '';
        refreshAllUnits(entry);
        scheduleSearchRefresh();
        const promise = runTranslation(entry, pending, task)
          .then((result) => {
            if (result?.failed) job.failedPages += 1;
            return result;
          })
          .finally(() => {
            if (entry.currentTask === task) {
              entry.translating = false;
              entry.translatePromise = null;
              entry.currentTask = null;
            }
          });
        entry.translatePromise = promise;
        await promise;
        if (state.docJob !== job || job.stopped || job.finished || job.controller.signal.aborted || seq !== state.docsSeq) break;
      } else {
        await flushPersist(entry);
        refreshAllUnits(entry);
      }

      job.donePages = pageNo;
      job.cursor = pageNo + 1;
      job.pageNo = null;
      updateDocProgress(`已完成第 ${pageNo}/${job.total} 页`);
      scheduleSearchRefresh();
    }

    if (state.docJob !== job) return;
    if (job.stopped || job.controller.signal.aborted) {
      markDocStopped(job);
      return;
    }
    job.finished = true;
    job.running = false;
    job.paused = false;
    job.phase = 'done';
    job.donePages = job.total;
    job.pageNo = null;
    renderDocProgressUi('done');
    updateDocProgress(`整篇翻译完成，共 ${job.total} 页${job.failedPages ? `，其中 ${job.failedPages} 页有失败段落` : ''}。`);
    setStatus('整篇翻译完成');
    const current = state.pages.get(state.pageNo);
    if (current) refreshAllUnits(current);
    scheduleSearchRefresh();
  } catch (error) {
    if (state.docJob !== job) return;
    job.running = false;
    job.pageNo = null;
    if (job.stopped || job.controller.signal.aborted || error?.name === 'AbortError') {
      markDocStopped(job);
      return;
    }
    const message = describeError(error);
    job.stopped = true;
    job.paused = false;
    job.phase = 'stopped';
    renderDocProgressUi('stopped');
    updateDocProgress(`整篇翻译中断：${message}`);
    setStatus(message, 'danger');
    handleDocErrorNotice(error);
  }
}

/* ------------------------------------------------------------------ */
/* 页面导航                                                            */
/* ------------------------------------------------------------------ */

function updateNav() {
  el.pageInput.value = String(state.pageNo);
  el.pageTotal.textContent = `/ ${state.numPages}`;
  el.pageInput.max = String(state.numPages);
  el.prev.disabled = state.pageNo <= 1;
  el.next.disabled = state.pageNo >= state.numPages;
}

function gotoPage(value, { fromInput = false } = {}) {
  if (!state.doc) return;
  const page = clampPage(value, state.numPages);
  if (fromInput) el.pageInput.value = String(page);
  if (page !== state.pageNo) void showPage(page);
}

async function showPage(pageNo, { autoTranslate = true, fromDoc = false } = {}) {
  if (!state.doc) return;
  const target = clampPage(pageNo, state.numPages);
  if (!fromDoc && state.docJob && !state.docJob.finished) stopDocJobAndClear();
  removeAnnotEditor({ commit: true });
  flushPersistCurrent();
  flushAnnotationsSave();
  state.annot.drawing = null;
  state.annot.drawPointerId = null;
  state.annot.beforeErase = null;
  state.pageNo = target;
  stopPageJob();
  const token = ++state.pageToken;
  updateNav();
  syncUrl();
  schedulePrefsSave();
  updateOutlineCurrent();
  clearActiveUnit();
  showHint('');
  hideNotice();
  el.paragraphs.replaceChildren();
  el.canvasHost.replaceChildren();
  state.canvasInfo = null;
  clearSearchHighlights();
  state.search.matches = [];
  state.search.index = 0;
  updateSearchUi();
  if (el.paneSrc) el.paneSrc.scrollTop = 0;
  if (el.paneDst) el.paneDst.scrollTop = 0;
  el.srcEmpty.hidden = true;
  setStatus('正在渲染原页…', 'loading');

  // 原页与文字同时开工：原页先画好就先看到图，不必等文字解析完
  const canvasTask = renderCanvas(target).catch((error) => {
    if (error?.name === 'AbortError') return;
    if (token !== state.pageToken) return;
    const message = describeError(error);
    setStatus(message, 'danger');
    el.srcEmpty.textContent = message;
    el.srcEmpty.hidden = false;
  });

  try {
    const entry = await loadPage(target);
    if (token !== state.pageToken || !state.doc) return;
    state.direction = entry.direction;
    renderUnits(entry);
    updatePageNotice(entry);
    // 原页已经画好时补裁插图（文字比原页晚到的情况）
    if (state.canvasInfo?.pageNo === target) {
      fillFigureImages(entry, state.canvasInfo.canvas, state.canvasInfo.renderViewport);
    }
    if (!entry.units.length) {
      showHint('这一页没有可提取的文字，可能是扫描页或纯图片页。');
      el.srcEmpty.textContent = '这一页没有可提取的文字，可能是扫描页或纯图片页。';
      el.srcEmpty.hidden = false;
      setStatus('');
      return;
    }
    el.srcEmpty.hidden = true;
    // 缓存可能命中，先尝试恢复；超时或没有缓存就交给翻译，绝不让本地库把翻页卡住
    const restored = await withTimeout(restoreCache(entry, activeEngine()), 1200, false);
    if (token !== state.pageToken || !state.doc) return;
    if (restored) refreshAllUnits(entry);
    if (autoTranslate) beginPageTranslation(entry, { force: false });
    else if (!fromDoc && !hasActiveDocJob()) setStatus('');
  } catch (error) {
    if (token !== state.pageToken || !state.doc) return;
    if (error?.name === 'AbortError') return;
    const message = describeError(error);
    setStatus(message, 'danger');
    showHint('渲染这一页时出错，可以试试重新渲染或换一页。');
    el.srcEmpty.textContent = message;
    el.srcEmpty.hidden = false;
    showNotice(`这一页没能渲染出来：${message}`, {
      label: '重新渲染',
      onClick: () => void showPage(target, { autoTranslate, fromDoc })
    });
  } finally {
    void canvasTask;
  }
}

function updatePageNotice(entry) {
  if (!entry) return;
  if (entry.ocr) {
    showNotice('本页文字来自 OCR 识别，可能有少量错字或断行，可对照左侧原页核对。', null, 'scan');
    return;
  }
  const hasText = entry.units.some((unit) => unit.kind !== 'formula' && String(unit.text || '').trim());
  const hasTranslatable = entry.units.some((unit) => unit.translatable);
  if (!hasText || !hasTranslatable) {
    showNotice('这一页看起来是扫描页或没有可翻译的文字。', {
      label: '识别文字（OCR）',
      onClick: () => void recognizePage()
    }, 'scan');
    return;
  }
  hideNotice('scan');
}

function toggleBilingual() {
  applyBilingualUi(!state.bilingual);
  schedulePrefsSave();
  scheduleSearchRefresh();
}

function toggleTextOnly() {
  applyTextOnlyUi(!state.textOnly);
  schedulePrefsSave();
}

/* ------------------------------------------------------------------ */
/* 目录                                                                */
/* ------------------------------------------------------------------ */

function closeOutline() {
  setOutlineOpen(false);
}

function setOutlineOpen(open) {
  el.outlinePanel.hidden = !open;
  el.outlineBtn.setAttribute('aria-pressed', String(Boolean(open)));
  el.outlineBtn.classList.toggle('is-active', Boolean(open));
  if (open) {
    if (!state.outline.loaded && !state.outline.loading && state.doc) {
      void loadOutline(state.docsSeq);
    } else {
      renderOutline();
    }
  }
}

async function resolveOutlineDest(doc, dest) {
  let target = dest;
  if (typeof target === 'string') {
    try {
      target = await doc.getDestination(target);
    } catch {
      return 0;
    }
  }
  if (!Array.isArray(target) || !target.length) return 0;
  const first = target[0];
  if (typeof first === 'number') return Math.floor(first) + 1;
  if (first && typeof first === 'object') {
    try {
      if (typeof first.num === 'number') return (await doc.getPageIndex(first)) + 1;
      if (typeof first.pageNumber === 'number') return Math.floor(first.pageNumber);
    } catch {
      return 0;
    }
  }
  return 0;
}

async function collectOutline(doc, items, level, out, seen) {
  if (!Array.isArray(items) || level > 3 || out.length >= 200) return;
  for (const item of items) {
    if (!item || out.length >= 200) continue;
    const title = truncate(String(item.title || '').replace(/\s+/g, ' ').trim(), 120);
    const page = await resolveOutlineDest(doc, item.dest);
    if (title && page >= 1 && page <= state.numPages) {
      const key = title.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ title, page, level });
      }
    }
    if (item.items?.length) await collectOutline(doc, item.items, level + 1, out, seen);
  }
}

async function inferOutline(doc, seq) {
  const maxScan = Math.min(state.numPages, OUTLINE_SCAN_PAGES);
  const items = [];
  const seen = new Set();
  for (let pageNo = 1; pageNo <= maxScan && items.length < OUTLINE_MAX_ITEMS; pageNo += 1) {
    let page;
    try {
      page = await doc.getPage(pageNo);
    } catch {
      continue;
    }
    if (seq !== state.docsSeq || state.doc !== doc) return [];
    let content;
    try {
      content = await page.getTextContent();
    } catch {
      continue;
    }
    if (seq !== state.docsSeq || state.doc !== doc) return [];
    const headings = extractHeadings(content.items || []);
    for (const heading of headings) {
      const title = truncate(String(heading?.text || '').replace(/\s+/g, ' ').trim(), 120);
      if (!title) continue;
      const key = title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ title, page: pageNo, level: 1 });
      if (items.length >= OUTLINE_MAX_ITEMS) break;
    }
  }
  return items;
}

async function loadOutline(seq = state.docsSeq) {
  if (!state.doc || state.outline.loading) return;
  const doc = state.doc;
  state.outline = { loaded: false, loading: true, items: [], inferred: false };
  renderOutline();
  try {
    let raw = null;
    try {
      raw = await doc.getOutline();
    } catch {
      raw = null;
    }
    if (seq !== state.docsSeq || state.doc !== doc) return;

    let items = [];
    let inferred = false;
    if (Array.isArray(raw) && raw.length) {
      const out = [];
      await collectOutline(doc, raw, 1, out, new Set());
      if (seq !== state.docsSeq || state.doc !== doc) return;
      items = out;
    }
    if (!items.length) {
      items = await inferOutline(doc, seq);
      if (seq !== state.docsSeq || state.doc !== doc) return;
      inferred = items.length > 0;
    }
    state.outline = { loaded: true, loading: false, items, inferred };
    renderOutline();
    updateOutlineCurrent();
  } catch {
    if (seq !== state.docsSeq || state.doc !== doc) return;
    state.outline = { loaded: true, loading: false, items: [], inferred: false };
    renderOutline();
  }
}

function renderOutline() {
  el.outlineList.replaceChildren();
  if (state.outline.loading) {
    const note = document.createElement('div');
    note.className = 'rb-reader-outline-note';
    note.textContent = '正在读取目录…';
    el.outlineList.appendChild(note);
    return;
  }
  if (!state.outline.loaded) return;
  if (!state.outline.items.length) {
    const note = document.createElement('div');
    note.className = 'rb-reader-outline-note';
    note.textContent = '这篇文档没有可用的目录。';
    el.outlineList.appendChild(note);
    return;
  }
  if (state.outline.inferred) {
    const note = document.createElement('div');
    note.className = 'rb-reader-outline-note';
    note.textContent = '文档没有内置书签，以下目录按标题字号推断，仅供参考。';
    el.outlineList.appendChild(note);
  }
  const frag = document.createDocumentFragment();
  state.outline.items.forEach((item) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rb-reader-outline-item';
    button.style.paddingLeft = `${8 + (item.level - 1) * 12}px`;
    button.dataset.page = String(item.page);
    button.textContent = `${item.title} · ${item.page}`;
    button.title = `${item.title}（第 ${item.page} 页）`;
    button.addEventListener('click', () => {
      if (isNarrow()) closeOutline();
      if (item.page !== state.pageNo) void showPage(item.page);
    });
    frag.appendChild(button);
  });
  el.outlineList.appendChild(frag);
  updateOutlineCurrent();
}

function updateOutlineCurrent() {
  const buttons = el.outlineList.querySelectorAll('.rb-reader-outline-item');
  let current = null;
  buttons.forEach((button) => {
    button.classList.remove('is-current');
    const page = Number(button.dataset.page);
    if (Number.isFinite(page) && page <= state.pageNo) current = button;
  });
  if (current) current.classList.add('is-current');
}

/* ------------------------------------------------------------------ */
/* 本页搜索                                                            */
/* ------------------------------------------------------------------ */

function hasCssHighlights() {
  return typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';
}

function clearSearchHighlights() {
  if (hasCssHighlights()) {
    CSS.highlights.delete('rb-search');
    CSS.highlights.delete('rb-search-current');
  }
  el.paragraphs.querySelectorAll('.is-search-hit, .is-search-current').forEach((node) => {
    node.classList.remove('is-search-hit', 'is-search-current');
  });
}

function collectSearchTargets(entry) {
  const targets = [];
  entry.units.forEach((unit, index) => {
    const node = entry.nodes[index];
    if (!node || !node.dst) return;
    if (unit.kind === 'formula') {
      targets.push({ node: node.dst, key: `f${index}`, source: false, unitIndex: index, text: unit.text });
      return;
    }
    if (unit.kind === 'cell') {
      const text = unit.translatable && hasTranslation(entry, index) ? entry.translations[index] : unit.text;
      targets.push({ node: node.dst, key: `c${index}`, source: false, unitIndex: index, text });
      return;
    }
    if (unit.kind !== 'paragraph') return;
    if (!unit.translatable) {
      targets.push({ node: node.dst, key: `u${index}`, source: false, unitIndex: index, text: unit.text });
      return;
    }
    if (hasTranslation(entry, index)) {
      targets.push({ node: node.dst, key: `t${index}`, source: false, unitIndex: index, text: entry.translations[index] });
    }
    if (node.src) {
      targets.push({ node: node.src, key: `s${index}`, source: true, unitIndex: index, text: unit.text });
    }
  });
  return targets;
}

function createTextRange(root, start, end) {
  if (!root) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let pos = 0;
  let startNode = null;
  let startOffset = 0;
  let endNode = null;
  let endOffset = 0;
  let node = walker.nextNode();
  while (node) {
    const len = node.nodeValue.length;
    if (!startNode && start >= pos && start <= pos + len) {
      startNode = node;
      startOffset = start - pos;
    }
    if (!endNode && end >= pos && end <= pos + len) {
      endNode = node;
      endOffset = end - pos;
      break;
    }
    pos += len;
    node = walker.nextNode();
  }
  if (!startNode || !endNode) return null;
  try {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  } catch {
    return null;
  }
}

function applySearchHighlights() {
  const matches = state.search.matches;
  const current = matches[state.search.index];
  if (hasCssHighlights()) {
    const all = new Highlight();
    for (const match of matches) all.add(match.range);
    CSS.highlights.set('rb-search', all);
    if (current) {
      const one = new Highlight();
      one.add(current.range);
      CSS.highlights.set('rb-search-current', one);
    } else {
      CSS.highlights.delete('rb-search-current');
    }
  }
  el.paragraphs.querySelectorAll('.is-search-current').forEach((node) => node.classList.remove('is-search-current'));
  if (!hasCssHighlights() && current?.element) current.element.classList.add('is-search-current');
}

function updateSearchUi() {
  const total = state.search.matches.length;
  if (!state.search.query) el.searchCount.textContent = '0 / 0';
  else if (!total) el.searchCount.textContent = '无匹配';
  else el.searchCount.textContent = `${state.search.index + 1} / ${total}`;
  el.searchPrev.disabled = !total;
  el.searchNext.disabled = !total;
}

function refreshSearch({ keepIndex = true } = {}) {
  const hadIndex = state.search.index;
  clearSearchHighlights();
  const query = el.searchInput.value.trim();
  state.search.query = query;
  if (!query) {
    state.search.matches = [];
    state.search.index = 0;
    applySearchHighlights();
    updateSearchUi();
    return;
  }
  const entry = state.pages.get(state.pageNo);
  if (!entry) {
    state.search.matches = [];
    state.search.index = 0;
    applySearchHighlights();
    updateSearchUi();
    return;
  }

  const targets = collectSearchTargets(entry);
  const matches = [];
  let hitSrc = false;
  for (const target of targets) {
    const ranges = findMatchRanges(target.text, query, { limit: 300 });
    if (!ranges.length) continue;
    if (target.source) hitSrc = true;
    const unitEl = target.node.closest?.('[data-unit]') || target.node;
    if (unitEl?.classList) unitEl.classList.add('is-search-hit');
    for (const range of ranges) {
      const domRange = createTextRange(target.node, range.start, range.end);
      if (!domRange) continue;
      matches.push({
        range: domRange,
        unitIndex: target.unitIndex,
        element: unitEl,
        source: target.source,
        start: range.start,
        end: range.end
      });
    }
  }

  if (hitSrc && !state.bilingual) {
    applyBilingualUi(true);
    schedulePrefsSave();
  }
  state.search.matches = matches;
  if (keepIndex) {
    state.search.index = matches.length ? Math.min(matches.length - 1, Math.max(0, hadIndex)) : 0;
  } else {
    state.search.index = 0;
  }
  applySearchHighlights();
  updateSearchUi();
}

function scrollToCurrentMatch() {
  const match = state.search.matches[state.search.index];
  if (!match) return;
  const details = match.element.closest?.('details');
  if (details) details.open = true;
  if (isNarrow()) setView('dst');
  if (match.element.scrollIntoView) {
    match.element.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function stepSearch(delta) {
  if (!state.search.open) return;
  let refreshed = false;
  if (state.search.timer) {
    clearTimeout(state.search.timer);
    state.search.timer = 0;
    refreshed = true;
  }
  if (refreshed || el.searchInput.value.trim() !== state.search.query) {
    refreshSearch({ keepIndex: false });
    if (!state.search.matches.length) return;
    state.search.index = delta < 0 ? state.search.matches.length - 1 : 0;
  } else {
    const total = state.search.matches.length;
    if (!total) return;
    state.search.index = (state.search.index + delta + total) % total;
  }
  applySearchHighlights();
  updateSearchUi();
  scrollToCurrentMatch();
}

function openSearch() {
  state.search.open = true;
  el.searchBar.hidden = false;
  el.searchBtn.setAttribute('aria-pressed', 'true');
  el.searchBtn.classList.add('is-active');
  el.searchInput.focus();
  el.searchInput.select();
  if (el.searchInput.value.trim()) refreshSearch({ keepIndex: false });
}

function closeSearch() {
  state.search.open = false;
  if (state.search.timer) {
    clearTimeout(state.search.timer);
    state.search.timer = 0;
  }
  if (state.search.refreshTimer) {
    clearTimeout(state.search.refreshTimer);
    state.search.refreshTimer = 0;
  }
  el.searchBar.hidden = true;
  el.searchBtn.setAttribute('aria-pressed', 'false');
  el.searchBtn.classList.remove('is-active');
  el.searchInput.value = '';
  state.search.query = '';
  state.search.matches = [];
  state.search.index = 0;
  clearSearchHighlights();
  el.searchCount.textContent = '0 / 0';
  el.searchPrev.disabled = true;
  el.searchNext.disabled = true;
}

function scheduleSearchRefresh() {
  if (!state.search.open || !state.search.query) return;
  if (state.search.refreshTimer) clearTimeout(state.search.refreshTimer);
  state.search.refreshTimer = setTimeout(() => {
    state.search.refreshTimer = 0;
    if (!state.search.open || !el.searchInput.value.trim()) return;
    refreshSearch({ keepIndex: true });
  }, 250);
}

/* ------------------------------------------------------------------ */
/* OCR                                                                 */
/* ------------------------------------------------------------------ */

const OCR_BULLET_RE = /^\s*(?:[•·●○▪◦–—\-*]|\d+[.)、]|[a-zA-Z][.)])\s+/;

function joinOcrText(lines) {
  let out = '';
  for (const raw of lines || []) {
    const line = String(raw || '').trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(line)) {
      out = out.slice(0, -1) + line;
      continue;
    }
    const lastChar = out[out.length - 1];
    const firstChar = line[0];
    const cjkLast = /[\u3400-\u9fff]/.test(lastChar);
    const cjkFirst = /[\u3400-\u9fff]/.test(firstChar);
    out += cjkLast || cjkFirst ? line : ` ${line}`;
  }
  return out;
}

function shouldMergeOcrLine(group, line) {
  const last = group.lines[group.lines.length - 1];
  if (!last) return false;
  const prevHeight = Math.max(0.001, last.height, line.height);
  const gap = line.y0 - last.y1;
  if (gap > prevHeight * 0.75 || gap < -prevHeight * 0.6) return false;
  const overlap = Math.min(group.x1, line.x1) - Math.max(group.x0, line.x0);
  const narrower = Math.max(0.0001, Math.min(group.x1 - group.x0, line.x1 - line.x0));
  if (overlap / narrower < 0.25) return false;
  if (line.x0 - group.x0 > prevHeight * 1.2) return false;
  if (OCR_BULLET_RE.test(line.text)) return false;
  return true;
}

function groupOcrLines(lines) {
  const items = [];
  for (const raw of lines || []) {
    if (!raw) continue;
    const words = Array.isArray(raw.words) ? raw.words : [];
    const text = String(raw.text || words.map((word) => word?.text || '').join(' ')).trim();
    if (!text) continue;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const word of words) {
      const wx = Number(word?.x);
      const wy = Number(word?.y);
      const ww = Number(word?.w);
      const wh = Number(word?.h);
      if (![wx, wy, ww, wh].every(Number.isFinite)) continue;
      x0 = Math.min(x0, wx);
      y0 = Math.min(y0, wy);
      x1 = Math.max(x1, wx + ww);
      y1 = Math.max(y1, wy + wh);
    }
    if (!Number.isFinite(x0)) {
      const top = Number(raw.top);
      y0 = Number.isFinite(top) ? Math.max(0, Math.min(1, top)) : 0;
      x0 = 0.05;
      x1 = 0.95;
      y1 = Math.min(1, y0 + 0.04);
    }
    const clampedX0 = Math.max(0, Math.min(1, x0));
    const clampedY0 = Math.max(0, Math.min(1, y0));
    const clampedX1 = Math.max(0, Math.min(1, x1));
    const clampedY1 = Math.max(0, Math.min(1, y1));
    const height = Math.max(0.001, clampedY1 - clampedY0);
    items.push({ text, x0: clampedX0, y0: clampedY0, x1: clampedX1, y1: clampedY1, height });
  }
  items.sort((a, b) => (Math.abs(a.y0 - b.y0) <= 0.01 ? a.x0 - b.x0 : a.y0 - b.y0));

  const groups = [];
  for (const line of items) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && shouldMergeOcrLine(lastGroup, line)) {
      lastGroup.x0 = Math.min(lastGroup.x0, line.x0);
      lastGroup.y0 = Math.min(lastGroup.y0, line.y0);
      lastGroup.x1 = Math.max(lastGroup.x1, line.x1);
      lastGroup.y1 = Math.max(lastGroup.y1, line.y1);
      lastGroup.lines.push(line);
    } else {
      groups.push({ x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1, lines: [line] });
    }
  }

  const units = [];
  for (const group of groups) {
    const text = joinOcrText(group.lines.map((line) => line.text));
    if (!text) continue;
    units.push({
      kind: 'paragraph',
      text,
      translatable: isTranslatable(text),
      heavy: mathDensity(text) >= 0.18,
      rect: null,
      ocrRects: group.lines.map((line) => ({ x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1 }))
    });
  }
  return units;
}

async function recognizePage() {
  if (state.ocrBusy || !state.doc) return;
  state.ocrBusy = true;
  const doc = state.doc;
  const pageNo = state.pageNo;
  const seq = state.docsSeq;
  const entryOld = state.pages.get(pageNo);
  try {
    hideNotice();
    setStatus('正在进行 OCR 识别…', 'loading');
    const page = await doc.getPage(pageNo);
    if (seq !== state.docsSeq || state.doc !== doc || state.pageNo !== pageNo) return;
    const base = page.getViewport({ scale: 1 });
    const scale = Math.max(0.5, Math.min(2, 1800 / base.width, 2400 / base.height));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    if (seq !== state.docsSeq || state.doc !== doc || state.pageNo !== pageNo) return;
    const source = canvas.toDataURL('image/png');
    const response = await chrome.runtime.sendMessage({ type: 'rb:ocr-image', source });
    if (seq !== state.docsSeq || state.doc !== doc || state.pageNo !== pageNo) return;
    if (!response?.ok) throw new Error(response?.error || 'OCR 识别失败');
    const lines = Array.isArray(response.lines) ? response.lines : [];

    stopPageJob();
    hideNotice();
    clearActiveUnit();
    const units = groupOcrLines(lines);
    const direction = detectDirection(units.map((unit) => unit.text).join('\n').slice(0, 4000));
    const entry = createEntry({ pageNo, page, units, direction });
    entry.ocr = true;
    entry.page = entryOld?.page || page;
    state.pages.set(pageNo, entry);
    state.direction = direction;
    renderUnits(entry);
    updatePageNotice(entry);
    scheduleSearchRefresh();
    if (!units.length) {
      setStatus('没有识别到可用文字，可以靠近拍摄或换更清晰的页面重试。', 'danger');
      showNotice('没有识别到可用文字。', {
        label: '重新识别',
        onClick: () => void recognizePage()
      }, 'scan');
      return;
    }
    setStatus(`OCR 已识别 ${units.length} 段`, 'loading');
    beginPageTranslation(entry, { force: false });
  } catch (error) {
    if (seq !== state.docsSeq || state.doc !== doc || state.pageNo !== pageNo) return;
    const message = describeError(error);
    setStatus('OCR 识别失败，可以再试一次', 'danger');
    showNotice(`OCR 识别失败：${message}`, {
      label: '再试一次',
      onClick: () => void recognizePage()
    }, 'scan');
  } finally {
    state.ocrBusy = false;
  }
}

/* ------------------------------------------------------------------ */
/* 笔记、复制、导出                                                    */
/* ------------------------------------------------------------------ */

function getDisplayTranslation(entry, index) {
  return hasTranslation(entry, index) ? entry.translations[index] : entry.units[index]?.text || '';
}

async function copyUnitText(entry, index) {
  if (!entry?.units[index]) return;
  const text = getDisplayTranslation(entry, index);
  const ok = await copyText(`${text}\n${buildCitation(state.docTitle, state.pageNo)}`);
  if (ok) showToast('已复制译文与页码出处');
  else showToast('复制失败，请手动选择文字复制', 'danger');
}

function makeNote(title, rawHtml) {
  const html = sanitizeNoteHtml(rawHtml);
  const text = htmlToPlainText(html, { codeIndent: '    ', quoteMark: true, keepLinks: true });
  const now = Date.now();
  return {
    id: uid('note'),
    title: truncate(title || 'PDF 译文', 80),
    html,
    text,
    createdAt: now,
    updatedAt: now
  };
}

async function saveNoteToNotebook(note) {
  // 打开侧边栏必须在用户点击的同步调用栈里触发，Chrome 才认可手势，所以放在写入之前
  if (canOpenNotebookSidePanel(state.settings)) {
    void openNotebookPanel({ settings: state.settings, fallbackTab: false });
  }
  try {
    await putNote(note);
    void announceNotebookSaved(note.id);
    showToast(`已存入笔记：${note.title}`);
  } catch (error) {
    showToast(`存入笔记失败：${describeError(error)}`, 'danger');
  }
}

async function saveParagraphToNotebook(entry, index) {
  const unit = entry?.units[index];
  if (!unit) return;
  const display = getDisplayTranslation(entry, index);
  const built = buildParagraphNote({
    docTitle: state.docTitle,
    page: state.pageNo,
    original: unit.text,
    translation: display,
    readerLink: currentReaderLink(state.pageNo)
  });
  await saveNoteToNotebook(makeNote(built.title, built.html));
}

async function savePageToNotebook() {
  const entry = state.pages.get(state.pageNo);
  if (!entry || !entry.units.length) {
    showToast('当前页没有可保存的内容', 'danger');
    return;
  }
  const built = buildPageNote({
    docTitle: state.docTitle,
    page: state.pageNo,
    items: unitsToNoteItems(entry.units, entry.translations),
    readerLink: currentReaderLink(state.pageNo),
    includeOriginal: state.bilingual
  });
  if (!built.html) {
    showToast('当前页没有可保存的内容', 'danger');
    return;
  }
  await saveNoteToNotebook(makeNote(built.title, built.html));
}

function collectTranslatedPages() {
  const pages = [];
  for (const [pageNo, entry] of state.pages.entries()) {
    const hasAny = entry.units.some((unit, index) => unit.kind !== 'formula' && hasTranslation(entry, index));
    if (!hasAny) continue;
    pages.push({ page: pageNo, items: unitsToNoteItems(entry.units, entry.translations) });
  }
  pages.sort((a, b) => a.page - b.page);
  return pages;
}

async function saveDocToNotebook() {
  if (!state.doc) {
    showToast('还没有打开文档', 'danger');
    return;
  }
  const pages = collectTranslatedPages();
  if (!pages.length) {
    showToast('还没有可保存的译文，先翻译几页再试', 'danger');
    return;
  }
  const built = buildDocumentNote({
    docTitle: state.docTitle,
    pages,
    linkForPage: (page) => currentReaderLink(page),
    includeOriginal: state.bilingual
  });
  await saveNoteToNotebook(makeNote(built.title, built.html));
}

function buildExportNote(scope, withLinks) {
  if (!state.doc) return null;
  if (scope === 'page') {
    const entry = state.pages.get(state.pageNo);
    if (!entry || !entry.units.length) return null;
    const built = buildPageNote({
      docTitle: state.docTitle,
      page: state.pageNo,
      items: unitsToNoteItems(entry.units, entry.translations),
      readerLink: withLinks ? currentReaderLink(state.pageNo) : '',
      includeOriginal: state.bilingual
    });
    return makeNote(built.title, built.html);
  }
  const pages = collectTranslatedPages();
  if (!pages.length) return null;
  const built = buildDocumentNote({
    docTitle: state.docTitle,
    pages,
    linkForPage: withLinks ? (page) => currentReaderLink(page) : () => '',
    includeOriginal: state.bilingual
  });
  return makeNote(built.title, built.html);
}

async function handleExport(scope, format) {
  const note = buildExportNote(scope, false);
  if (!note) {
    showToast('还没有可导出的内容', 'danger');
    return;
  }
  try {
    let result;
    if (format === 'txt') result = await exportNoteAsTxt(note);
    else if (format === 'docx') result = await exportNoteAsDocx(note);
    else result = await exportNoteAsPdf(note);
    const status = result?.status;
    if (status === 'saved-picker' || status === 'saved-download') {
      showToast('已导出译文');
      closeDialog();
    } else if (status === 'print') {
      showToast('已打开打印页，选择「另存为 PDF」即可保存');
      closeDialog();
    } else if (status === 'cancelled') {
      showToast('已取消导出');
    }
  } catch (error) {
    showToast(`导出失败：${describeError(error)}`, 'danger');
  }
}

function exportButtons(scope) {
  const wrap = document.createElement('div');
  const formats = [['txt', 'TXT'], ['docx', 'Word'], ['pdf', 'PDF']];
  for (const [format, label] of formats) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rb-btn rb-btn--sm';
    button.dataset.scope = scope;
    button.dataset.format = format;
    button.textContent = label;
    button.addEventListener('click', () => void handleExport(scope, format));
    wrap.appendChild(button);
  }
  return wrap;
}

function openExportDialog() {
  if (!state.doc) {
    showToast('还没有打开文档', 'danger');
    return;
  }
  const tip = document.createElement('p');
  tip.textContent = '导出当前页或已翻译页面的译文；整篇导出只包含已经翻译过的页面。';
  const pageRow = document.createElement('div');
  pageRow.className = 'rb-reader-export-row';
  const pageLabel = document.createElement('span');
  pageLabel.className = 'rb-reader-export-label';
  pageLabel.textContent = '本页';
  pageRow.append(pageLabel, exportButtons('page'));
  // 导出按钮组在行内并排
  pageLabel.style.flex = '0 0 auto';
  const docRow = document.createElement('div');
  docRow.className = 'rb-reader-export-row';
  const docLabel = document.createElement('span');
  docLabel.className = 'rb-reader-export-label';
  docLabel.textContent = '整篇';
  docLabel.style.flex = '0 0 auto';
  docRow.append(docLabel, exportButtons('doc'));
  openDialog('导出译文', [tip, pageRow, docRow]);
}

function openGlossaryDialog() {
  if (!state.doc) {
    showToast('还没有打开文档', 'danger');
    return;
  }
  const tip = document.createElement('p');
  tip.textContent = '每行一条，格式为「英文术语 = 中文译名」，也支持 -> 或冒号分隔；# 开头为注释。仅 AI 精翻生效，最多 60 条，保存在本机并跨文档复用。';
  const textarea = document.createElement('textarea');
  textarea.className = 'rb-reader-textarea';
  textarea.placeholder = '例如：\nattention = 注意力机制';
  textarea.value = formatGlossaryText(state.glossary);
  textarea.spellcheck = false;
  const actions = document.createElement('div');
  actions.className = 'rb-reader-dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'rb-btn rb-btn--sm';
  cancel.textContent = '取消';
  cancel.addEventListener('click', closeDialog);
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'rb-btn rb-btn--sm rb-btn--primary';
  save.textContent = '保存术语表';
  save.addEventListener('click', () => {
    const list = parseGlossary(textarea.value, 60);
    state.glossary = list;
    saveSharedGlossary(list);
    schedulePrefsSave();
    closeDialog();
    showToast(list.length ? `术语表已保存 ${list.length} 条（跨文档复用）` : '术语表已清空');
  });
  actions.append(cancel, save);
  openDialog('术语表', [tip, textarea, actions]);
}

/** 使用说明：把不好发现的入口集中写在一处，避免用户不知道段落上还有按钮 */
function openHelpDialog() {
  const rows = [
    ['定位', '点右侧任意段落，左侧原页会框出对应位置；点左侧原页，右侧会跳到对应段落。'],
    ['划词定位', '在译文里划选中文，左侧原页会框出同一句、同一分句里对应的英文；编号与英文术语会优先对齐。'],
    ['划词操作', '选中译文或原文后，选区旁出现「问 AI / 存入笔记 / 复制」：问 AI 会把选中内容和所在段落发给设置里配置的 AI，回答可复制或存笔记。'],
    ['段落操作', '鼠标移到段落上（手机上直接点段落），译文栏底部出现当前段落的「复制译文 / 存入笔记 / 重译」，不会挡住正文。'],
    ['原页图片', '左侧原页上方可以「复制原图」「原页存笔记」，或点「框选区域」在原页上拖出一块区域，存笔记、复制或送进查看器标注；译文里的插图下方也有「存笔记 / 查看 / 标注」。'],
    ['原页标注', '点「标注」打开工具条，可选画笔、荧光笔、文字（点一下输入，回车确认；再点已有文字可继续修改，清空内容确认即删除）与橡皮，支持换色、撤销、重做、清空；批注每次落笔即按页保存，翻页或重新打开文档后仍在，复制原图、原页存笔记与框选都会带上标注。'],
    ['图片标注', '「查看 / 标注」打开图片查看器，可以缩放、圈画、加文字、识别并翻译文字，标注结果点「插入到笔记」即可存进笔记本。'],
    ['整篇翻译', '点顶部「整篇翻译」开始，进度条上可以暂停、停止；停下来后再点「继续」会接着翻。'],
    ['整篇存笔记', '整篇翻译完成后，进度条右侧出现「存入笔记」；也可以在本页用「工具 → 存入笔记」。'],
    ['导出', '「工具 → 导出译文…」可把本页或整篇导出为 TXT / Word / PDF。'],
    ['快捷键', '← → 或 PageUp / PageDown 翻页，+ / - 缩放，0 回到适配宽度，Ctrl+F 搜索本页；标注模式下 Ctrl+Z 撤销、Ctrl+Shift+Z 或 Ctrl+Y 重做、Esc 退出标注。'],
    ['放大平移', '放大后原页超出面板，按住图片拖动即可平移；点击原页仍然会定位到对应段落。'],
    ['术语表', '「工具 → 术语表」里维护译名，保存在本机并对之后打开的文档继续生效。']
  ];
  const list = document.createElement('div');
  rows.forEach(([label, text]) => {
    const row = document.createElement('p');
    const strong = document.createElement('strong');
    strong.textContent = `${label}：`;
    row.append(strong, document.createTextNode(text));
    list.appendChild(row);
  });
  openDialog('使用说明', [list]);
}

function saveBlobAsFile(filename, blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = sanitizeFilename(filename, 'pdf-page.png');
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 按给定最大宽高把某一页原样渲染到离屏 canvas，供复制、存笔记与框选裁切复用 */
async function renderPageCanvas(pageNo, { maxWidth = 1600, maxHeight = 2200 } = {}) {
  if (!state.doc) throw new Error('还没有打开文档');
  const doc = state.doc;
  const page = await doc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.max(0.5, Math.min(2, maxWidth / base.width, maxHeight / base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  if (state.doc !== doc) throw new Error('aborted');
  // 把该页批注一起画进导出图：复制原图、原页存笔记、框选裁切都会带上标注
  const fingerprint = state.fingerprint;
  let annotations = [];
  if (fingerprint && state.annot.loadedKey === `${fingerprint}:${pageNo}` && !state.annot.loading) {
    annotations = state.annot.annotations;
  } else if (fingerprint) {
    annotations = await getPageAnnotations(fingerprint, pageNo);
  }
  if (state.doc !== doc) throw new Error('aborted');
  if (annotations.length) drawAnnotations(ctx, annotations, canvas.width, canvas.height);
  return canvas;
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob((value) => resolve(value), 'image/png'));
}

async function copyPngBlob(blob) {
  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return true;
    }
  } catch {
    // 浏览器拒绝写入剪贴板时由调用方改为下载
  }
  return false;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}

/** 把 data URL 形式的图片存成一条笔记，带出处与回到阅读页的链接 */
async function saveImageToNotebook(dataUrl, { page = state.pageNo, caption = '' } = {}) {
  if (!dataUrl) {
    showToast('图片还没有准备好', 'danger');
    return;
  }
  const built = buildImageNote({
    docTitle: state.docTitle,
    page,
    imageSrc: dataUrl,
    caption,
    readerLink: currentReaderLink(page)
  });
  await saveNoteToNotebook(makeNote(built.title, built.html));
}

async function savePageImageToNotebook() {
  if (!state.doc) {
    showToast('还没有打开文档', 'danger');
    return;
  }
  const pageNo = state.pageNo;
  try {
    const canvas = await renderPageCanvas(pageNo, { maxWidth: 1400, maxHeight: 2000 });
    if (state.pageNo !== pageNo) return;
    const cap = state.annot.annotations.length ? `第 ${pageNo} 页原页图片（含标注）` : `第 ${pageNo} 页原页图片`;
    await saveImageToNotebook(canvas.toDataURL('image/png'), { page: pageNo, caption: cap });
  } catch (error) {
    showToast(`保存原页失败：${describeError(error)}`, 'danger');
  }
}

/** 打开图片查看器：支持缩放、标注、抠图、识别文字，结果可再存回笔记 */
function openPdfImageViewer(src, { page = state.pageNo, label = 'PDF 图片' } = {}) {
  if (!src) {
    showToast('图片还没有准备好，稍后再试', 'danger');
    return;
  }
  openImageViewer({
    items: [{ src, label }],
    index: 0,
    onInsert: (value) => {
      const built = buildSelectionNote({
        docTitle: state.docTitle,
        page,
        selected: value,
        source: '',
        readerLink: currentReaderLink(page)
      });
      void saveNoteToNotebook(makeNote(built.title, built.html));
    },
    onInsertImage: async (blob) => {
      const dataUrl = await blobToDataUrl(blob);
      await saveImageToNotebook(dataUrl, { page, caption: `第 ${page} 页图片（标注）` });
    }
  });
}

function saveFigureToNotebook(entry, index) {
  const unit = entry?.units?.[index];
  if (!unit?.src) {
    showToast('插图还在准备，稍后再试', 'danger');
    return;
  }
  void saveImageToNotebook(unit.src, { page: state.pageNo, caption: `第 ${state.pageNo} 页原页插图` });
}

function openFigureViewer(entry, index) {
  const unit = entry?.units?.[index];
  if (!unit?.src) {
    showToast('插图还在准备，稍后再试', 'danger');
    return;
  }
  openPdfImageViewer(unit.src, { page: state.pageNo, label: `${state.docTitle} 第 ${state.pageNo} 页插图` });
}

async function copyPageImage() {
  if (!state.doc) {
    showToast('还没有打开文档', 'danger');
    return;
  }
  const pageNo = state.pageNo;
  try {
    const canvas = await renderPageCanvas(pageNo, { maxWidth: 2000, maxHeight: 2800 });
    if (state.pageNo !== pageNo) return;
    const blob = await canvasToBlob(canvas);
    if (!blob) throw new Error('生成图片失败');
    const copied = await copyPngBlob(blob);
    const suffix = state.annot.annotations.length ? '（含标注）' : '';
    if (copied) {
      showToast(`已复制本页原图${suffix}`);
    } else {
      saveBlobAsFile(`${state.docTitle} 第 ${pageNo} 页${suffix}.png`, blob);
      showToast('浏览器不允许直接复制图片，已改为下载到本机');
    }
  } catch (error) {
    showToast(`复制原图失败：${describeError(error)}`, 'danger');
  }
}

/* ---------------- 原页框选区域 ---------------- */

function clearRegionMarquee() {
  if (state.region.marquee) {
    state.region.marquee.remove();
    state.region.marquee = null;
  }
  state.region.drag = null;
}

function setRegionMode(on) {
  const next = Boolean(on) && Boolean(state.doc);
  // 框选与自由标注互斥，避免同一块画布上两套指针逻辑打架
  if (next && state.annot.active) setAnnotationMode(false);
  state.region.active = next;
  if (el.btnRegion) {
    el.btnRegion.classList.toggle('is-active', next);
    el.btnRegion.setAttribute('aria-pressed', String(next));
  }
  if (el.regionHint) el.regionHint.hidden = !next;
  if (el.canvasHost) el.canvasHost.classList.toggle('is-region-mode', next);
  if (!next) clearRegionMarquee();
}

function normalizeRegionBox(drag) {
  return {
    x0: Math.max(0, Math.min(1, Math.min(drag.x0, drag.x1))),
    x1: Math.max(0, Math.min(1, Math.max(drag.x0, drag.x1))),
    y0: Math.max(0, Math.min(1, Math.min(drag.y0, drag.y1))),
    y1: Math.max(0, Math.min(1, Math.max(drag.y0, drag.y1)))
  };
}

function updateRegionMarquee(drag) {
  const box = normalizeRegionBox(drag);
  drag.marquee.style.left = `${box.x0 * 100}%`;
  drag.marquee.style.top = `${box.y0 * 100}%`;
  drag.marquee.style.width = `${(box.x1 - box.x0) * 100}%`;
  drag.marquee.style.height = `${(box.y1 - box.y0) * 100}%`;
}

function startRegionDrag(event) {
  if (!state.region.active || !state.canvasInfo) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const info = state.canvasInfo;
  const rect = info.wrap.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return;
  event.preventDefault();
  clearRegionMarquee();
  const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  const marquee = document.createElement('div');
  marquee.className = 'rb-region-marquee';
  info.wrap.appendChild(marquee);
  const drag = { id: event.pointerId, pageNo: state.pageNo, x0: x, y0: y, x1: x, y1: y, marquee };
  state.region.drag = drag;
  updateRegionMarquee(drag);
}

function moveRegionDrag(event) {
  const drag = state.region.drag;
  if (!drag || event.pointerId !== drag.id || !state.canvasInfo) return;
  const rect = state.canvasInfo.wrap.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  event.preventDefault();
  drag.x1 = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  drag.y1 = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  updateRegionMarquee(drag);
}

function cropCanvasRegion(source, box) {
  const sx = Math.max(0, Math.min(source.width - 1, Math.round(box.x0 * source.width)));
  const sy = Math.max(0, Math.min(source.height - 1, Math.round(box.y0 * source.height)));
  const sw = Math.max(1, Math.min(source.width - sx, Math.round((box.x1 - box.x0) * source.width)));
  const sh = Math.max(1, Math.min(source.height - sy, Math.round((box.y1 - box.y0) * source.height)));
  const piece = document.createElement('canvas');
  piece.width = sw;
  piece.height = sh;
  const ctx = piece.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  return piece;
}

function cancelRegionDrag(event) {
  const drag = state.region.drag;
  if (!drag) return;
  if (Number.isFinite(event?.pointerId) && event.pointerId !== drag.id) return;
  clearRegionMarquee();
}

async function finishRegionDrag(event) {
  const drag = state.region.drag;
  if (!drag || (Number.isFinite(event?.pointerId) && event.pointerId !== drag.id)) return;
  const box = normalizeRegionBox(drag);
  const pageNo = drag.pageNo;
  clearRegionMarquee();
  setRegionMode(false);
  if (box.x1 - box.x0 < 0.012 || box.y1 - box.y0 < 0.012) {
    showToast('框选范围太小，请重新拖动框选。');
    return;
  }
  try {
    const pageCanvas = await renderPageCanvas(pageNo, { maxWidth: 1800, maxHeight: 2600 });
    if (state.pageNo !== pageNo) return;
    const cropped = cropCanvasRegion(pageCanvas, box);
    openRegionDialog(cropped, pageNo);
  } catch (error) {
    showToast(`框选失败：${describeError(error)}`, 'danger');
  }
}

function openRegionDialog(cropped, pageNo) {
  const dataUrl = cropped.toDataURL('image/png');
  const preview = document.createElement('img');
  preview.className = 'rb-reader-region-preview';
  preview.src = dataUrl;
  preview.alt = `第 ${pageNo} 页框选区域预览`;
  const tip = document.createElement('p');
  tip.textContent = `已框选第 ${pageNo} 页的一块区域（${cropped.width} × ${cropped.height} 像素），可以直接存进笔记，或打开查看器做标注、写字后再存。`;
  const actions = document.createElement('div');
  actions.className = 'rb-reader-dialog-actions';

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'rb-btn rb-btn--sm';
  copy.textContent = '复制图片';
  copy.addEventListener('click', async () => {
    const blob = await canvasToBlob(cropped);
    if (!blob) return;
    const copied = await copyPngBlob(blob);
    if (copied) {
      showToast('已复制框选图片');
    } else {
      saveBlobAsFile(`${state.docTitle} 第 ${pageNo} 页选区.png`, blob);
      showToast('浏览器不允许直接复制图片，已改为下载到本机');
    }
  });

  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'rb-btn rb-btn--sm rb-btn--primary';
  save.textContent = '存入笔记';
  save.addEventListener('click', async () => {
    await saveImageToNotebook(dataUrl, { page: pageNo, caption: `第 ${pageNo} 页框选区域` });
    closeDialog();
  });

  const annotate = document.createElement('button');
  annotate.type = 'button';
  annotate.className = 'rb-btn rb-btn--sm';
  annotate.textContent = '查看 / 标注';
  annotate.addEventListener('click', () => {
    closeDialog();
    openPdfImageViewer(dataUrl, { page: pageNo, label: `${state.docTitle} 第 ${pageNo} 页选区` });
  });

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'rb-btn rb-btn--sm rb-btn--ghost';
  cancel.textContent = '关闭';
  cancel.addEventListener('click', closeDialog);

  actions.append(copy, annotate, save, cancel);
  openDialog('框选区域', [preview, tip, actions]);
}

/* ------------------------------------------------------------------ */
/* 原页自由批注：画笔 / 荧光笔 / 文字 / 橡皮，按页持久化               */
/* ------------------------------------------------------------------ */

const ANNOT_TOOLS = ['pen', 'highlighter', 'text', 'eraser'];
const ANNOT_ERASER_RADIUS = 0.012;
const ANNOT_MAX_HISTORY = 50;

function createAnnotState() {
  return {
    active: false,
    tool: 'pen',
    color: '#d93025',
    pageNo: 0,
    loadedKey: '',
    loading: false,
    loadSeq: 0,
    annotations: [],
    undo: [],
    redo: [],
    drawing: null,
    drawPointerId: null,
    beforeErase: null,
    editor: null,
    cache: null
  };
}

function annotKey(fingerprint, pageNo) {
  return `${fingerprint}:${pageNo}`;
}

function persistAnnotationsNow() {
  const a = state.annot;
  if (!state.fingerprint || !a.pageNo || a.loading) return;
  if (a.loadedKey !== annotKey(state.fingerprint, a.pageNo)) return;
  void putPageAnnotations(state.fingerprint, a.pageNo, cloneAnnotations(a.annotations));
}

function invalidateAnnotCache() {
  state.annot.cache = null;
}

function flushAnnotationsSave() {
  invalidateAnnotCache();
  persistAnnotationsNow();
}

function drawAnnotationsOverlay() {
  const info = state.canvasInfo;
  const canvas = info?.annot;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const a = state.annot;
  const editingId = a.editor?.editingId || '';
  const list = editingId ? a.annotations.filter((item) => item.id !== editingId) : a.annotations;
  const drawing = a.drawing && (a.drawing.type === 'pen' || a.drawing.type === 'highlighter') ? a.drawing : null;
  if (drawing) {
    // 绘制过程中把已提交的批注缓存成位图，每次移动只重绘当前笔画
    const key = `${canvas.width}x${canvas.height}`;
    let cache = a.cache;
    if (!cache || cache.key !== key) {
      const off = document.createElement('canvas');
      off.width = canvas.width;
      off.height = canvas.height;
      if (list.length) drawAnnotations(off.getContext('2d'), list, off.width, off.height);
      cache = { key, canvas: off };
      a.cache = cache;
    }
    if (list.length) ctx.drawImage(cache.canvas, 0, 0);
    drawAnnotations(ctx, [drawing], canvas.width, canvas.height);
    return;
  }
  if (list.length) drawAnnotations(ctx, list, canvas.width, canvas.height);
}

async function loadPageAnnotations(pageNo) {
  const a = state.annot;
  // 切页/重建批注状态前把未提交的文字批注收尾，避免输入内容丢失
  if (a.editor) removeAnnotEditor({ commit: true });
  const fingerprint = state.fingerprint;
  const key = annotKey(fingerprint, pageNo);
  const seq = a.loadSeq + 1;
  a.loadSeq = seq;
  a.loadedKey = key;
  a.pageNo = pageNo;
  a.annotations = [];
  a.undo = [];
  a.redo = [];
  a.loading = true;
  a.drawing = null;
  a.drawPointerId = null;
  a.beforeErase = null;
  invalidateAnnotCache();
  updateAnnotUi();
  drawAnnotationsOverlay();
  if (!fingerprint) {
    a.loading = false;
    return;
  }
  const stored = await getPageAnnotations(fingerprint, pageNo);
  if (state.annot !== a || seq !== a.loadSeq || a.loadedKey !== key || state.fingerprint !== fingerprint || state.pageNo !== pageNo) return;
  a.loading = false;
  a.annotations = sanitizeAnnotations(stored);
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  updateAnnotUi();
}

function updateAnnotUi() {
  const a = state.annot;
  if (el.annotBar) {
    el.annotBar.querySelectorAll('[data-annot-tool]').forEach((btn) => {
      const active = btn.dataset.annotTool === a.tool;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    el.annotBar.querySelectorAll('[data-annot-color]').forEach((btn) => {
      btn.classList.toggle('is-active', String(btn.dataset.annotColor || '').toLowerCase() === a.color);
    });
  }
  if (el.annotUndo) el.annotUndo.disabled = !a.undo.length;
  if (el.annotRedo) el.annotRedo.disabled = !a.redo.length;
  if (el.annotClear) el.annotClear.disabled = !a.annotations.length;
}

function setAnnotationColor(color) {
  state.annot.color = sanitizeColor(color);
  updateAnnotUi();
}

function setAnnotationTool(tool) {
  if (!ANNOT_TOOLS.includes(tool)) return;
  state.annot.tool = tool;
  if (state.annot.active && el.canvasHost) el.canvasHost.dataset.annotTool = tool;
  updateAnnotUi();
}

function setAnnotationMode(on) {
  const next = Boolean(on) && Boolean(state.doc);
  if (next && state.region.active) setRegionMode(false);
  const a = state.annot;
  if (next) {
    // 进入标注前清掉框选残留、划词浮条、词框、段落框与原生选区，
    // 否则原页上会留下旧的高亮/虚线框，和批注层叠在一起
    clearRegionMarquee();
    hideSelectionBar();
    hideWordHighlight();
    hideCanvasHighlight();
    window.getSelection()?.removeAllRanges?.();
    state.selection = null;
  }
  a.active = next;
  if (!next) {
    removeAnnotEditor({ commit: true });
    if (state.activeUnit && state.activeUnit.pageNo === state.pageNo && !currentSelectionInfo()) {
      updateCanvasHighlight({ flash: false });
    }
    if (a.drawing) {
      // 中途退出时丢弃未完成的笔画与未提交的擦除
      if (a.drawing.type === 'eraser' && a.beforeErase) a.annotations = a.beforeErase;
      a.drawing = null;
      a.drawPointerId = null;
      a.beforeErase = null;
      invalidateAnnotCache();
      drawAnnotationsOverlay();
    }
  }
  if (el.btnAnnotate) {
    el.btnAnnotate.classList.toggle('is-active', next);
    el.btnAnnotate.setAttribute('aria-pressed', String(next));
  }
  if (el.annotBar) el.annotBar.hidden = !next;
  if (el.canvasHost) {
    el.canvasHost.classList.toggle('is-annot-mode', next);
    if (next) el.canvasHost.dataset.annotTool = a.tool;
    else delete el.canvasHost.dataset.annotTool;
  }
  updateAnnotUi();
}

function pushAnnotUndo(snapshot) {
  const a = state.annot;
  a.undo.push(snapshot || cloneAnnotations(a.annotations));
  if (a.undo.length > ANNOT_MAX_HISTORY) a.undo.shift();
  a.redo = [];
}

function undoAnnot() {
  const a = state.annot;
  if (!a.undo.length) return;
  removeAnnotEditor({ commit: true });
  a.redo.push(cloneAnnotations(a.annotations));
  a.annotations = a.undo.pop();
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  flushAnnotationsSave();
  updateAnnotUi();
}

function redoAnnot() {
  const a = state.annot;
  if (!a.redo.length) return;
  removeAnnotEditor({ commit: true });
  a.undo.push(cloneAnnotations(a.annotations));
  if (a.undo.length > ANNOT_MAX_HISTORY) a.undo.shift();
  a.annotations = a.redo.pop();
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  flushAnnotationsSave();
  updateAnnotUi();
}

function clearAnnotations() {
  const a = state.annot;
  if (!a.annotations.length) return;
  removeAnnotEditor({ commit: true });
  pushAnnotUndo();
  a.annotations = [];
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  flushAnnotationsSave();
  updateAnnotUi();
}

function autoGrowAnnotEditor(input) {
  input.style.height = 'auto';
  input.style.height = `${Math.max(input.scrollHeight, 24)}px`;
}

function removeAnnotEditor({ commit = false } = {}) {
  const editor = state.annot.editor;
  if (!editor) return;
  state.annot.editor = null;
  const input = editor.input;
  const text = input.value;
  input.remove();
  invalidateAnnotCache();
  if (!commit) {
    drawAnnotationsOverlay();
    return;
  }
  if (state.pageNo !== editor.pageNo) {
    drawAnnotationsOverlay();
    updateAnnotUi();
    return;
  }
  const trimmed = text.trim();
  if (editor.editingId) {
    const original = state.annot.annotations.find((item) => item.id === editor.editingId);
    if (original) {
      // 只点开又原样确认时不产生无意义的撤销记录
      if (!trimmed) {
        pushAnnotUndo();
        state.annot.annotations = state.annot.annotations.filter((item) => item.id !== editor.editingId);
        flushAnnotationsSave();
      } else if (trimmed !== original.text) {
        pushAnnotUndo();
        const next = state.annot.annotations.map((item) => {
          if (item.id !== editor.editingId) return item;
          const updated = createTextAnnotation({
            color: item.color,
            x: item.x,
            y: item.y,
            fontSize: item.fontSize,
            text: trimmed
          });
          // 保留原批注 id，后续编辑、撤销与缓存键都沿用同一条记录
          return updated ? { ...updated, id: item.id } : item;
        });
        state.annot.annotations = sanitizeAnnotations(next);
        flushAnnotationsSave();
      }
    }
    drawAnnotationsOverlay();
    updateAnnotUi();
    return;
  }
  if (trimmed) {
    const item = createTextAnnotation({
      color: editor.color,
      x: editor.x,
      y: editor.y,
      fontSize: editor.fontSize,
      text: trimmed
    });
    if (item) {
      pushAnnotUndo();
      state.annot.annotations = sanitizeAnnotations([...state.annot.annotations, item]);
      flushAnnotationsSave();
    }
  }
  drawAnnotationsOverlay();
  updateAnnotUi();
}

function openAnnotEditor(point, { editing = null } = {}) {
  removeAnnotEditor({ commit: true });
  const info = state.canvasInfo;
  if (!info) return;
  const a = state.annot;
  const isEditing = Boolean(editing && editing.type === 'text');
  // 输入框至少保留可读宽度，同时不超出原页右边界
  const minWidthCss = Math.min(isEditing ? 160 : 140, info.cssWidth * 0.45);
  const maxX = Math.max(0, 1 - minWidthCss / info.cssWidth);
  // 存储坐标保持原样，只有输入框的显示位置做边界收拢，避免编辑靠边文字时把它整体挪走
  const storedX = isEditing ? editing.x : Math.max(0, Math.min(point.x, maxX));
  const storedY = Math.max(0, Math.min(isEditing ? editing.y : point.y, 0.94));
  const visualX = Math.min(storedX, maxX);
  const visualY = Math.min(storedY, 0.94);
  const fontSize = isEditing ? editing.fontSize : 0.018;
  const color = isEditing ? editing.color : a.color;
  const sizePx = Math.max(12, Math.round(fontSize * info.cssWidth));
  const input = document.createElement('textarea');
  input.className = 'rb-annot-text-input';
  input.rows = 1;
  input.placeholder = isEditing ? '修改笔记，清空后确认删除' : '输入笔记，回车确认';
  input.style.fontSize = `${sizePx}px`;
  input.style.lineHeight = '1.32';
  input.style.left = `${visualX * 100}%`;
  input.style.top = `${visualY * 100}%`;
  input.style.color = color;
  // 输入框宽度取「可用宽度」与「半页宽」的较小值，窄屏时也不会顶出原页右边界
  const availableWidth = info.cssWidth * (1 - visualX) - 10;
  input.style.width = `${Math.max(56, Math.min(info.cssWidth * 0.45, availableWidth))}px`;
  if (isEditing) input.value = editing.text;
  info.wrap.appendChild(input);
  const editor = {
    input,
    pageNo: state.pageNo,
    x: storedX,
    y: storedY,
    color,
    fontSize,
    editingId: isEditing ? editing.id : ''
  };
  a.editor = editor;
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  input.addEventListener('keydown', (event) => {
    // 中文输入法候选期间的回车只是上屏，不能当成确认提交
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      removeAnnotEditor({ commit: false });
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      removeAnnotEditor({ commit: true });
    }
  });
  input.addEventListener('input', () => autoGrowAnnotEditor(input));
  input.addEventListener('blur', () => {
    if (state.annot.editor === editor) removeAnnotEditor({ commit: true });
  });
  requestAnimationFrame(() => {
    input.focus();
    if (isEditing) input.setSelectionRange(input.value.length, input.value.length);
    autoGrowAnnotEditor(input);
  });
}

function annotationPoint(event, info) {
  const rect = info.wrap.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
  };
}

function annotAspect(info) {
  return info.cssHeight / info.cssWidth || 1;
}

function eraseAnnotationsAt(point, info) {
  const a = state.annot;
  const next = eraseAt(a.annotations, point, { radius: ANNOT_ERASER_RADIUS, aspect: annotAspect(info) });
  if (next.length === a.annotations.length) return false;
  a.annotations = next;
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  updateAnnotUi();
  return true;
}

function startAnnotationPointer(event) {
  const a = state.annot;
  if (!a.active || !state.doc) return;
  const info = state.canvasInfo;
  if (!info?.annot || event.target !== info.annot) return;
  if (a.loading) {
    showToast('批注还在加载，请稍候');
    return;
  }
  // 已有笔画或擦除在进行时忽略第二根手指，避免两套指针互相覆盖
  if (a.drawing) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  // 文字编辑框还开着就直接落笔时先提交文字，避免编辑态与笔画叠加
  if (a.editor) removeAnnotEditor({ commit: true });
  const point = annotationPoint(event, info);
  if (!point) return;
  if (a.tool === 'text') {
    // 点击已有文字批注时继续编辑，避免同一位置叠出多条文字
    const aspect = annotAspect(info);
    const existing = [...a.annotations].reverse().find((item) => (
      item.type === 'text' && hitTestAnnotation(item, point, { radius: 0.004, aspect })
    ));
    if (existing) openAnnotEditor({ x: existing.x, y: existing.y }, { editing: existing });
    else openAnnotEditor(point);
    return;
  }
  try {
    info.annot.setPointerCapture(event.pointerId);
  } catch {
    // 某些浏览器不支持捕获，仍可通过 window 事件收到后续移动
  }
  a.drawPointerId = event.pointerId;
  if (a.tool === 'eraser') {
    a.beforeErase = cloneAnnotations(a.annotations);
    a.drawing = { id: 'eraser', type: 'eraser' };
    eraseAnnotationsAt(point, info);
    return;
  }
  const stroke = createStroke({ type: a.tool, color: a.color, points: [[point.x, point.y]] });
  if (!stroke) return;
  a.drawing = {
    id: stroke.id,
    type: stroke.type,
    color: stroke.color,
    width: stroke.width,
    points: stroke.points
  };
  drawAnnotationsOverlay();
}

function moveAnnotationPointer(event) {
  const a = state.annot;
  const drawing = a.drawing;
  if (!drawing || a.drawPointerId !== event.pointerId) return;
  const info = state.canvasInfo;
  if (!info) return;
  const point = annotationPoint(event, info);
  if (!point) return;
  event.preventDefault();
  if (drawing.type === 'eraser') {
    eraseAnnotationsAt(point, info);
    return;
  }
  const points = drawing.points;
  if (!Array.isArray(points) || !points.length) return;
  const last = points[points.length - 1];
  if (Math.hypot(point.x - last[0], (point.y - last[1]) * annotAspect(info)) < 0.002) return;
  if (points.length >= 4000) return;
  points.push([point.x, point.y]);
  drawAnnotationsOverlay();
}

/** 指针被系统打断（来电、手势冲突、切窗口）时丢弃当前笔画，不提交半截内容 */
function cancelAnnotationPointer(event) {
  const a = state.annot;
  if (!a.drawing) return;
  if (Number.isFinite(event?.pointerId) && event.pointerId !== a.drawPointerId) return;
  const info = state.canvasInfo;
  const pointerId = a.drawPointerId;
  const drawing = a.drawing;
  a.drawing = null;
  a.drawPointerId = null;
  if (info?.annot && Number.isFinite(pointerId)) {
    try {
      info.annot.releasePointerCapture(pointerId);
    } catch {
      // 忽略未捕获的指针
    }
  }
  if (drawing.type === 'eraser' && a.beforeErase) a.annotations = a.beforeErase;
  a.beforeErase = null;
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  updateAnnotUi();
}

function endAnnotationPointer(event) {
  const a = state.annot;
  if (!a.drawing) return;
  if (Number.isFinite(event?.pointerId) && event.pointerId !== a.drawPointerId) return;
  const info = state.canvasInfo;
  const drawing = a.drawing;
  const pointerId = a.drawPointerId;
  a.drawing = null;
  a.drawPointerId = null;
  if (info?.annot && Number.isFinite(pointerId)) {
    try {
      info.annot.releasePointerCapture(pointerId);
    } catch {
      // 忽略未捕获的指针
    }
  }
  if (drawing.type === 'eraser') {
    if (a.beforeErase && a.beforeErase.length !== a.annotations.length) {
      pushAnnotUndo(a.beforeErase);
      flushAnnotationsSave();
    }
    a.beforeErase = null;
    drawAnnotationsOverlay();
    updateAnnotUi();
    return;
  }
  const stroke = createStroke({
    type: drawing.type,
    color: drawing.color,
    width: drawing.width,
    points: drawing.points
  });
  if (!stroke) {
    invalidateAnnotCache();
    drawAnnotationsOverlay();
    return;
  }
  pushAnnotUndo();
  a.annotations = sanitizeAnnotations([...a.annotations, stroke]);
  invalidateAnnotCache();
  drawAnnotationsOverlay();
  flushAnnotationsSave();
  updateAnnotUi();
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */

function handleEngineChange() {
  const value = el.engine.value;
  const next = value === 'ai' || ONLINE_PROVIDER_IDS.includes(value) ? value : 'local';
  const entry = state.pages.get(state.pageNo);
  if (entry) void flushPersist(entry);
  if (state.docJob && !state.docJob.finished) stopDocJobAndClear();
  state.engine = next;
  state.onlineNoticeShown = false;
  schedulePrefsSave();
  hideNotice();
  if (!entry) return;
  stopPageJob();
  entry.missingLabel = '';
  // 保留旧译文直到新引擎译文到达；先恢复新引擎的缓存，其余段落再交给新引擎
  void (async () => {
    await restoreCache(entry, next);
    if (state.pages.get(state.pageNo) !== entry) return;
    refreshAllUnits(entry);
    scheduleSearchRefresh();
    beginPageTranslation(entry, { force: false });
  })();
}

function bindEvents() {
  el.back.addEventListener('click', async () => {
    try {
      const tab = await chrome.tabs.getCurrent();
      if (tab?.id) {
        await chrome.tabs.remove(tab.id);
        return;
      }
    } catch {
      // 拿不到标签页信息时退回关闭窗口
    }
    window.close();
  });

  el.prev.addEventListener('click', () => gotoPage(state.pageNo - 1));
  el.next.addEventListener('click', () => gotoPage(state.pageNo + 1));

  const jumpToPage = () => {
    const value = Number(el.pageInput.value);
    if (!Number.isFinite(value) || !el.pageInput.value.trim()) {
      el.pageInput.value = String(state.pageNo);
      return;
    }
    gotoPage(value, { fromInput: true });
  };
  el.pageInput.addEventListener('change', jumpToPage);
  el.pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpToPage();
      el.pageInput.blur();
    }
  });

  el.engine.addEventListener('change', handleEngineChange);
  el.retry.addEventListener('click', retryCurrentPage);
  el.stop.addEventListener('click', stopCurrentPageTranslation);
  el.translateAll.addEventListener('click', () => void startDocJob());

  el.bilingual.addEventListener('click', toggleBilingual);
  el.textOnly.addEventListener('click', toggleTextOnly);
  if (el.overlay) el.overlay.addEventListener('click', toggleOverlay);
  el.outlineBtn.addEventListener('click', () => setOutlineOpen(el.outlinePanel.hidden));
  el.outlineClose.addEventListener('click', closeOutline);

  el.searchBtn.addEventListener('click', () => {
    if (state.search.open) closeSearch();
    else openSearch();
  });
  el.searchClose.addEventListener('click', closeSearch);
  el.searchPrev.addEventListener('click', () => stepSearch(-1));
  el.searchNext.addEventListener('click', () => stepSearch(1));
  el.searchInput.addEventListener('input', () => {
    if (state.search.timer) clearTimeout(state.search.timer);
    state.search.timer = setTimeout(() => {
      state.search.timer = 0;
      refreshSearch({ keepIndex: false });
    }, 150);
  });
  el.searchInput.addEventListener('keydown', (event) => {
    // 中文输入法候选期间的回车 / Esc 交给输入法处理，避免误触发搜索或关闭
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      stepSearch(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeSearch();
    }
  });

  el.docPause.addEventListener('click', toggleDocPause);
  el.docStop.addEventListener('click', stopDocJob);
  el.docSave.addEventListener('click', () => void saveDocToNotebook());
  el.docClose.addEventListener('click', closeDocProgress);

  el.toolsBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    setToolsMenuOpen(el.toolsMenu.hidden);
  });
  el.toolsMenu.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tool]');
    if (!button) return;
    handleTool(button.dataset.tool);
  });
  document.addEventListener('click', (event) => {
    if (el.toolsMenu.hidden) return;
    if (el.toolsMenu.contains(event.target) || el.toolsBtn.contains(event.target)) return;
    setToolsMenuOpen(false);
  });
  if (el.notebookBtn) {
    el.notebookBtn.addEventListener('click', () => void openReaderNotebook());
  }

  el.dialogClose.addEventListener('click', closeDialog);
  el.dialog.addEventListener('click', (event) => {
    if (event.target === el.dialog) closeDialog();
  });

  el.localFile.addEventListener('change', () => {
    const file = el.localFile.files?.[0];
    el.localFile.value = '';
    if (file) void readLocalFile(file);
  });

  el.viewSrc.addEventListener('click', () => setView('src'));
  el.viewDst.addEventListener('click', () => setView('dst'));
  el.zoomIn.addEventListener('click', () => setZoom(state.zoom + ZOOM_STEP));
  el.zoomOut.addEventListener('click', () => setZoom(state.zoom - ZOOM_STEP));
  el.zoomFit.addEventListener('click', () => setZoom(1));

  el.paragraphs.addEventListener('click', (event) => {
    const entry = state.pages.get(state.pageNo);
    const figureBtn = event.target.closest('[data-figure-action]');
    if (figureBtn && el.paragraphs.contains(figureBtn)) {
      event.stopPropagation();
      const article = figureBtn.closest('[data-unit]');
      const index = Number(article?.dataset.unit);
      if (!entry || !Number.isInteger(index)) return;
      const action = figureBtn.dataset.figureAction;
      if (action === 'save') void saveFigureToNotebook(entry, index);
      else if (action === 'annotate') openFigureViewer(entry, index);
      return;
    }
    const target = event.target.closest('[data-unit]');
    if (!target) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim()) return;
    const index = Number(target.dataset.unit);
    if (entry && Number.isInteger(index)) activateUnit(entry, index, { from: 'paragraph' });
  });

  // 鼠标悬停到哪一段，底部操作条就指向哪一段；不遮正文也不改变段落高度
  el.paragraphs.addEventListener('mouseover', (event) => {
    const article = event.target instanceof Element
      ? event.target.closest('article.rb-para.is-translatable')
      : null;
    if (!article || !el.paragraphs.contains(article)) return;
    const entry = state.pages.get(state.pageNo);
    const index = Number(article.dataset.unit);
    if (entry && Number.isInteger(index)) showDock(entry, index);
  });

  el.paraDock.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-dock]') : null;
    if (!button) return;
    const target = state.dock;
    if (!target || state.pages.get(state.pageNo) !== target.entry) return;
    const action = button.dataset.dock;
    if (action === 'copy') void copyUnitText(target.entry, target.index);
    else if (action === 'save') void saveParagraphToNotebook(target.entry, target.index);
    else if (action === 'retry') void retrySingleUnit(target.entry, target.index);
  });

  // 划选浮条：问 AI / 存入笔记 / 复制
  el.selectionBar.addEventListener('mousedown', (event) => event.preventDefault());
  el.selectionBar.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-sel]') : null;
    if (!button) return;
    // 以点击这一刻的真实选区为准：防抖刷新可能还没跑完，
    // 只信快照会拿上一次的选中内容去问 AI 或存笔记
    const entry = state.pages.get(state.pageNo);
    const info = currentSelectionInfo();
    const live = entry && info ? readSelectionPayload(info, entry) : null;
    const payload = live || state.selection;
    if (!payload) return;
    state.selection = payload;
    const action = button.dataset.sel;
    if (action === 'ask') {
      openAskAi(payload);
      return;
    }
    hideSelectionBar();
    if (action === 'copy') {
      void copyText(`${payload.text}\n${buildCitation(state.docTitle, state.pageNo)}`).then((ok) => {
        showToast(ok ? '已复制选中文字与页码出处' : '复制失败，请手动选择复制', ok ? '' : 'danger');
      });
    } else if (action === 'save') {
      void saveSelectionToNotebook(payload);
    }
  });
  el.paragraphs.addEventListener('scroll', hideSelectionBar, { passive: true });

  // 原页工具：框选区域、复制原图、原页存笔记
  el.btnRegion.addEventListener('click', () => {
    if (!state.doc) {
      showToast('还没有打开文档', 'danger');
      return;
    }
    setRegionMode(!state.region.active);
  });
  el.btnCopyPageImage.addEventListener('click', () => void copyPageImage());
  el.btnSavePageImage.addEventListener('click', () => void savePageImageToNotebook());

  // 原页自由批注：进入 / 退出标注模式、切换工具与颜色、撤销重做清空
  el.btnAnnotate.addEventListener('click', () => {
    if (!state.doc) {
      showToast('还没有打开文档', 'danger');
      return;
    }
    setAnnotationMode(!state.annot.active);
  });
  if (el.annotBar) {
    el.annotBar.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const toolBtn = target.closest('[data-annot-tool]');
      if (toolBtn) {
        setAnnotationTool(toolBtn.dataset.annotTool);
        return;
      }
      const colorBtn = target.closest('[data-annot-color]');
      if (colorBtn) setAnnotationColor(colorBtn.dataset.annotColor);
    });
  }
  if (el.annotUndo) el.annotUndo.addEventListener('click', undoAnnot);
  if (el.annotRedo) el.annotRedo.addEventListener('click', redoAnnot);
  if (el.annotClear) el.annotClear.addEventListener('click', clearAnnotations);

  el.paragraphs.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('button')) return;
    const unitEl = target.closest('[data-unit]');
    if (!unitEl || unitEl !== target) return;
    const entry = state.pages.get(state.pageNo);
    const index = Number(unitEl.dataset.unit);
    if (!entry || !Number.isInteger(index)) return;
    event.preventDefault();
    activateUnit(entry, index, { from: 'paragraph' });
  });

  el.canvasHost.addEventListener('click', handleCanvasClick);

  // 放大后原页会超出面板：按住拖动平移（只对鼠标生效，触屏保留系统滚动）
  let pan = null;
  el.canvasHost.addEventListener('pointerdown', (event) => {
    if (state.region.active || state.annot.active) return;
    if (event.pointerType !== 'mouse' || event.button !== 0 || !state.canvasInfo) return;
    const pane = el.paneSrc;
    if (!pane) return;
    if (pane.scrollWidth <= pane.clientWidth + 4 && pane.scrollHeight <= pane.clientHeight + 4) return;
    pan = { id: event.pointerId, x: event.clientX, y: event.clientY, left: pane.scrollLeft, top: pane.scrollTop, moved: false };
    el.canvasHost.classList.add('is-panning');
  });
  el.canvasHost.addEventListener('pointermove', (event) => {
    if (!pan || event.pointerId !== pan.id) return;
    const dx = event.clientX - pan.x;
    const dy = event.clientY - pan.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) {
      pan.moved = true;
      event.preventDefault();
    }
    el.paneSrc.scrollLeft = pan.left - dx;
    el.paneSrc.scrollTop = pan.top - dy;
  });
  const endPan = (event) => {
    if (!pan || (Number.isFinite(event?.pointerId) && event.pointerId !== pan.id)) return;
    if (pan.moved) state.lastPanAt = Date.now();
    pan = null;
    el.canvasHost.classList.remove('is-panning');
  };
  el.canvasHost.addEventListener('pointerup', endPan);
  el.canvasHost.addEventListener('pointercancel', endPan);

  // 原页框选区域：按下开始画选框，移动更新，松开后裁剪并弹出保存 / 标注入口
  el.canvasHost.addEventListener('pointerdown', startRegionDrag);
  window.addEventListener('pointermove', moveRegionDrag);
  window.addEventListener('pointerup', (event) => void finishRegionDrag(event));
  window.addEventListener('pointercancel', cancelRegionDrag);

  // 标注覆盖层走指针事件，支持鼠标、触屏与手写笔
  el.canvasHost.addEventListener('pointerdown', startAnnotationPointer);
  window.addEventListener('pointermove', moveAnnotationPointer);
  window.addEventListener('pointerup', endAnnotationPointer);
  window.addEventListener('pointercancel', cancelAnnotationPointer);

  // 划选译文时在原页上框出对应原文，并弹出问 AI / 存入笔记 / 复制浮条；
  // 防抖是为了拖选过程中不反复重排
  let selectionTimer = 0;
  document.addEventListener('selectionchange', () => {
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = window.setTimeout(() => {
      selectionTimer = 0;
      refreshSelectionUi();
    }, 150);
  });

  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      if (!state.doc) return;
      const width = el.canvasHost.clientWidth;
      if (!width) return;
      if (Math.abs(width - state.canvasWidth) < 24) return;
      window.clearTimeout(state.resizeTimer);
      state.resizeTimer = window.setTimeout(() => {
        if (!state.doc) return;
        if (isNarrow() && document.body.dataset.view !== 'src') return;
        void renderCanvas(state.pageNo).catch(() => {});
      }, 200);
    });
    observer.observe(el.canvasHost);
  }

  let dragDepth = 0;
  const hasFileDrag = (event) => {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    if (typeof types.includes === 'function') return types.includes('Files');
    return Array.from(types).includes('Files');
  };
  document.addEventListener('dragenter', (event) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    dragDepth += 1;
    el.dropOverlay.hidden = false;
  });
  document.addEventListener('dragover', (event) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', (event) => {
    if (!hasFileDrag(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropOverlay.hidden = true;
  });
  document.addEventListener('drop', (event) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    el.dropOverlay.hidden = true;
    const file = event.dataTransfer?.files?.[0];
    if (file) void readLocalFile(file);
  });

  document.addEventListener('keydown', (event) => {
    // 输入法组合期间的按键（例如回车确认候选、Esc 取消候选）不能当快捷键处理
    if (event.isComposing || event.keyCode === 229) return;
    const dialogOpen = !el.dialog.hidden;
    const mod = event.ctrlKey || event.metaKey;
    const target = event.target;
    const tag = target?.tagName;
    const editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable);
    if (mod && event.key.toLowerCase() === 'f' && !dialogOpen && !editable) {
      event.preventDefault();
      openSearch();
      return;
    }
    if (event.key === 'Escape') {
      if (state.annot.editor) {
        event.preventDefault();
        removeAnnotEditor({ commit: false });
        return;
      }
      if (dialogOpen) {
        event.preventDefault();
        closeDialog();
        return;
      }
      if (!el.toolsMenu.hidden) {
        event.preventDefault();
        setToolsMenuOpen(false);
        return;
      }
      if (state.search.open) {
        event.preventDefault();
        closeSearch();
        return;
      }
      if (!el.outlinePanel.hidden) {
        event.preventDefault();
        closeOutline();
        return;
      }
      if (state.annot.active) {
        event.preventDefault();
        setAnnotationMode(false);
        return;
      }
      if (!el.dropOverlay.hidden) {
        event.preventDefault();
        dragDepth = 0;
        el.dropOverlay.hidden = true;
      }
      return;
    }
    if (dialogOpen) return;
    if (editable) return;
    if (mod && state.annot.active) {
      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redoAnnot();
        else undoAnnot();
        return;
      }
      if (key === 'y') {
        event.preventDefault();
        redoAnnot();
        return;
      }
    }
    if (mod || event.altKey) return;

    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      if (!state.doc) return;
      event.preventDefault();
      gotoPage(state.pageNo - 1);
      return;
    }
    if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      if (!state.doc) return;
      event.preventDefault();
      gotoPage(state.pageNo + 1);
      return;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setZoom(state.zoom + ZOOM_STEP);
      return;
    }
    if (event.key === '-') {
      event.preventDefault();
      setZoom(state.zoom - ZOOM_STEP);
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      setZoom(1);
    }
  });

  const persistBeforeLeave = () => {
    removeAnnotEditor({ commit: true });
    flushPrefs();
    flushPersistCurrent();
    flushAnnotationsSave();
  };
  window.addEventListener('beforeunload', persistBeforeLeave);
  window.addEventListener('pagehide', persistBeforeLeave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    removeAnnotEditor({ commit: true });
    flushPrefs();
    flushAnnotationsSave();
  });

  // 从设置页配置完 AI 回来时刷新设置，不用重新打开阅读页才能用上 AI 精翻
  window.addEventListener('focus', () => {
    void (async () => {
      try {
        const next = await getSettings();
        state.settings = next;
        applyTheme(next?.theme || 'auto');
      } catch {
        // 读取失败保留当前设置
      }
    })();
  });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  void primeNotebookWindow();
  bindEvents();
  applyBilingualUi(false);
  applyTextOnlyUi(false);
  applyZoomButtons();
  updateAnnotUi();
  setView('dst');

  try {
    state.settings = await getSettings();
  } catch {
    state.settings = null;
  }
  applyTheme(state.settings?.theme || 'auto');
  await loadSharedGlossary();
  await detectLocalStatus();
  state.engine = defaultEngine();
  el.engine.value = state.engine;

  const { src, title, page } = readQuery();
  if (src) {
    await openRemote(src, { title, page });
    return;
  }
  el.title.textContent = 'PDF 对照阅读';
  el.title.title = '';
  el.meta.textContent = '打开本地 PDF 或从页面跳转开始阅读';
  state.numPages = 0;
  el.pageTotal.textContent = '/ -';
  el.prev.disabled = true;
  el.next.disabled = true;
  showHint('还没有打开文档，可以把本地 PDF 拖到窗口，或点下方「选择 PDF」开始阅读。');
  showNotice('把本地 PDF 拖到窗口，或者选择文件开始阅读（只解析与本机翻译，文档不会上传）。', {
    label: '选择 PDF',
    onClick: openLocalPicker
  });
}

void init();
