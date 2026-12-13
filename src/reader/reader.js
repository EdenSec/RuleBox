/**
 * PDF 对照阅读页
 *
 * 解决的问题：浏览器自带的 PDF 阅读器是内置扩展页，第三方扩展的 content script
 * 注入不进去，所以没法像网页那样整页对照翻译。这里改为在扩展自己的页面里
 * 用 PDF.js 解析当前文档：左边渲染原页图像，右边给出这一页的中文译文。
 *
 * 约定：
 * - PDF 只在本机解析，解析结果不写入存储，关闭页面即销毁；
 * - 版面还原交给 core/pdf-text.js（纯函数，有单元测试），本文件只负责渲染与调度；
 * - 翻译复用面板里的两条链路：内置本地模型（离线）与 AI 精翻（用户自己的 Key）。
 * - 内置模型首次使用需要下载，且浏览器要求下载必须由用户点击触发，
 *   因此遇到 downloadable 时停下来给一个「下载并开始」按钮，而不是静默失败。
 */

import * as pdfjsLib from '../../vendor/pdfjs/pdf.min.mjs';
import { getSettings } from '../core/storage.js';
import { applyTheme } from '../ui/theme.js';
import { groupPageBlocks } from '../core/pdf-text.js';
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
import { getActiveProfile } from '../core/ai-client.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

/** 缩放范围：原文页默认按栏宽适配，公式密集时可以放大到 3 倍 */
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.2;

const state = {
  src: '',
  doc: null,
  numPages: 0,
  pageNo: 1,
  engine: 'local',
  settings: null,
  direction: { source: 'en', target: 'zh' },
  /** 页码 → { units, translations, nodes } */
  pages: new Map(),
  /** 每次翻页自增，用来丢弃上一页迟到的渲染与翻译结果 */
  job: 0,
  controller: null,
  renderToken: 0,
  canvasWidth: 0,
  resizeTimer: 0,
  zoom: 1,
  /** 内置模型正在下载，避免重复点击创建多个下载任务 */
  downloading: false,
  /** 本次会话里已经成功拿到内置翻译器：availability 查询可能滞后，用它避免重复提示下载 */
  localReady: false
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
  bilingual: document.getElementById('btn-bilingual'),
  textOnly: document.getElementById('btn-text-only'),
  retry: document.getElementById('btn-retry'),
  stop: document.getElementById('btn-stop'),
  canvasHost: document.getElementById('canvas-host'),
  paragraphs: document.getElementById('paragraphs'),
  hint: document.getElementById('reader-hint'),
  notice: document.getElementById('reader-notice'),
  noticeText: document.getElementById('reader-notice-text'),
  noticeAction: document.getElementById('reader-notice-action'),
  viewSrc: document.getElementById('view-src'),
  viewDst: document.getElementById('view-dst'),
  zoomIn: document.getElementById('zoom-in'),
  zoomOut: document.getElementById('zoom-out'),
  zoomFit: document.getElementById('zoom-fit'),
  paneSrc: document.querySelector('.rb-reader-pane--src'),
  paneDst: document.querySelector('.rb-reader-pane--dst')
};

function setStatus(text, kind = '') {
  el.status.textContent = text || '';
  if (kind) el.status.dataset.state = kind;
  else delete el.status.dataset.state;
}

/** 底部提示条：需要用户去处理的事情放在这里，不打断阅读区 */
function showNotice(text, action) {
  el.noticeText.textContent = text || '';
  if (action) {
    el.noticeAction.hidden = false;
    el.noticeAction.textContent = action.label;
    el.noticeAction.onclick = action.onClick;
  } else {
    el.noticeAction.hidden = true;
    el.noticeAction.onclick = null;
  }
  el.notice.hidden = !text;
}

function showHint(text) {
  el.hint.textContent = text || '';
  el.hint.hidden = !text;
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

/** 读取并校验地址栏参数；只接受 http(s)，避免被塞进 javascript: 之类的地址 */
function readQuery() {
  const params = new URL(location.href).searchParams;
  const src = params.get('src') || '';
  const rawTitle = params.get('title') || '';
  let valid = false;
  try {
    const parsed = new URL(src);
    valid = parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    valid = false;
  }
  if (!valid) return null;
  return { src, title: rawTitle.slice(0, 200) };
}

/** 从地址里猜一个可读的文档名，只用于标题展示 */
function guessTitle(src, given) {
  if (given) return given;
  try {
    const parsed = new URL(src);
    const name = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    return name || parsed.hostname;
  } catch {
    return 'PDF 文档';
  }
}

function describeError(error) {
  const name = String(error?.name || '');
  if (name === 'PasswordException') return '这篇 PDF 有打开密码，暂不支持。';
  if (name === 'InvalidPDFException') return '文件不是有效的 PDF，或已损坏。';
  if (name === 'NotAllowedError') return '浏览器要求下载离线模型时必须由点击触发，请点「下载并开始」。';
  if (name === 'QuotaExceededError') return '单段文字超出内置模型的输入上限，已尝试拆分，仍失败可改用 AI 精翻。';
  const status = Number(error?.status) || 0;
  if (status === 401 || status === 403) return '这篇 PDF 需要登录或没有访问权限，请先在原标签页确认能正常打开。';
  if (status === 404) return '这篇 PDF 已经不存在（404）。';
  if (error?.code === 'config' || error?.code === 'permission') return error.message;
  return String(error?.message || '载入失败，请重试。');
}

async function loadDocument() {
  setStatus('正在读取 PDF…', 'loading');
  const response = await fetch(state.src, { credentials: 'include' });
  if (!response.ok) {
    const error = new Error('读取失败');
    error.status = response.status;
    throw error;
  }
  const buffer = await response.arrayBuffer();
  // isEvalSupported 关掉：扩展页禁止远程代码与 eval，PDF.js 会自动退回安全实现
  state.doc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false }).promise;
  state.numPages = state.doc.numPages;
  el.meta.textContent = `${state.numPages} 页 · 解析与翻译都在本机完成`;
  el.pageTotal.textContent = `/ ${state.numPages}`;
  el.pageInput.max = String(state.numPages);
  setStatus('');
}

/** 按栏宽与缩放比例渲染当前页；devicePixelRatio 上限 2，避免超长页面把内存吃满 */
async function renderCanvas(pageNo) {
  const token = ++state.renderToken;
  const page = await state.doc.getPage(pageNo);
  if (token !== state.renderToken) return;

  const base = page.getViewport({ scale: 1 });
  const hostWidth = el.canvasHost.clientWidth || 720;
  state.canvasWidth = hostWidth;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const fitScale = Math.min(2, Math.max(0.3, hostWidth / base.width));
  const scale = fitScale * state.zoom;
  const viewport = page.getViewport({ scale: scale * dpr });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
  canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  if (token !== state.renderToken) return;
  el.canvasHost.replaceChildren(canvas);
  applyZoomButtons();
}

function applyZoomButtons() {
  if (!el.zoomIn) return;
  el.zoomOut.disabled = state.zoom <= ZOOM_MIN + 0.001;
  el.zoomIn.disabled = state.zoom >= ZOOM_MAX - 0.001;
  el.zoomFit.disabled = Math.abs(state.zoom - 1) < 0.001;
  el.zoomFit.textContent = `${Math.round(state.zoom * 100)}%`;
}

function setZoom(next) {
  const value = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 10) / 10));
  if (Math.abs(value - state.zoom) < 0.001) return;
  state.zoom = value;
  applyZoomButtons();
  if (state.doc) void renderCanvas(state.pageNo).catch(() => {});
}

/**
 * 把版面块摊平成可翻译单元。
 * 表格单元格必须逐个进入同一个翻译队列，才能在原位置换译文；
 * 公式块不参与翻译，只作为原文展示。
 */
function buildUnits(blocks) {
  const units = [];
  let tableId = 0;
  for (const block of blocks) {
    if (block.type === 'table') {
      tableId += 1;
      block.rows.forEach((row, rowIndex) => {
        row.forEach((cell, colIndex) => {
          units.push({
            kind: 'cell',
            text: cell.text,
            translatable: cell.translatable,
            tableId,
            row: rowIndex,
            col: colIndex,
            columns: block.columns
          });
        });
      });
      continue;
    }
    if (block.type === 'formula') {
      units.push({ kind: 'formula', text: block.text, translatable: false });
      continue;
    }
    units.push({
      kind: 'paragraph',
      text: block.text,
      translatable: Boolean(block.translatable),
      // 公式占比高的段落，机翻只能作参考，界面上要说明
      heavy: mathDensity(block.text) >= 0.18
    });
  }
  return units;
}

/** 提取一页的版面块；结果按页缓存，来回翻页不重复解析 */
async function loadPage(pageNo) {
  const cached = state.pages.get(pageNo);
  if (cached) return cached;

  const page = await state.doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const blocks = groupPageBlocks(content.items, {
    width: viewport.width,
    // 页面被旋转过时不做分栏推断，坐标轴已经不是水平方向了
    rotated: Math.abs(viewport.rotation % 180) === 90
  });
  const entry = { units: buildUnits(blocks), translations: [], nodes: [] };
  state.pages.set(pageNo, entry);
  return entry;
}

function paintUnit(entry, index) {
  const unit = entry.units[index];
  const node = entry.nodes[index];
  if (!node || !unit) return;
  const translated = entry.translations[index];

  if (unit.kind === 'cell') {
    if (translated === undefined || translated === null || translated === '') return;
    node.dst.textContent = translated;
    node.article.classList.remove('is-pending');
    node.article.classList.add('is-translated');
    return;
  }

  if (unit.kind !== 'paragraph') return;
  if (!unit.translatable) {
    node.article.className = 'rb-para rb-para--raw';
    node.dst.textContent = unit.text;
    return;
  }
  if (translated === undefined || translated === null || translated === '') return;
  node.article.className = 'rb-para';
  node.dst.textContent = translated;
}

/** 表格容器：按行号补 <tr>，第一行用表头单元格 */
function createTable(columns) {
  const wrap = document.createElement('div');
  wrap.className = 'rb-table-wrap';
  const table = document.createElement('table');
  table.className = 'rb-table';
  wrap.append(table);
  return { wrap, table, columns, rows: [] };
}

function tableCell(table, unit) {
  let row = table.rows[unit.row];
  if (!row) {
    const tr = document.createElement('tr');
    table.table.append(tr);
    row = { tr, cells: [] };
    table.rows[unit.row] = row;
  }
  let cell = row.cells[unit.col];
  if (!cell) {
    cell = document.createElement(unit.row === 0 ? 'th' : 'td');
    cell.className = unit.row === 0 ? 'rb-cell rb-cell--head' : 'rb-cell';
    row.tr.append(cell);
    row.cells[unit.col] = cell;
  }
  return cell;
}

function createFormulaNode(unit) {
  const details = document.createElement('details');
  details.className = 'rb-block-formula';
  const lines = unit.text.split('\n');
  // 短公式直接展开；一屏放不下的一律折起来，避免整页被碎片填满
  details.open = lines.length <= 6;
  const summary = document.createElement('summary');
  summary.className = 'rb-block-formula-title';
  summary.textContent = lines.length > 1
    ? `公式 / 表格碎片 ${lines.length} 行（保留原文）`
    : '公式 / 表格碎片（保留原文）';
  const pre = document.createElement('pre');
  pre.className = 'rb-block-formula-body';
  pre.textContent = unit.text;
  details.append(summary, pre);
  return details;
}

function renderUnits(entry) {
  el.paragraphs.textContent = '';
  entry.nodes = new Array(entry.units.length).fill(null);

  const fragment = document.createDocumentFragment();
  let table = null;
  const flushTable = () => {
    if (!table) return;
    fragment.append(table.wrap);
    table = null;
  };

  entry.units.forEach((unit, index) => {
    if (unit.kind === 'cell') {
      if (!table || table.id !== unit.tableId) {
        flushTable();
        table = { ...createTable(unit.columns), id: unit.tableId };
      }
      const cell = tableCell(table, unit);
      cell.title = unit.text;
      if (unit.translatable) {
        cell.classList.add('is-pending');
        cell.textContent = entry.translations[index] || '正在翻译…';
      } else {
        cell.textContent = unit.text;
      }
      entry.nodes[index] = { article: cell, dst: cell };
      return;
    }

    flushTable();

    if (unit.kind === 'formula') {
      const node = createFormulaNode(unit);
      entry.nodes[index] = { article: node, dst: node };
      fragment.append(node);
      return;
    }

    const article = document.createElement('article');
    const dst = document.createElement('p');
    dst.className = 'rb-para-dst';
    const src = document.createElement('p');
    src.className = 'rb-para-src';

    if (unit.translatable) {
      article.className = 'rb-para rb-para--pending';
      article.append(dst, src);
      src.textContent = unit.text;
      dst.textContent = entry.translations[index] || '正在翻译…';
      if (unit.heavy) {
        const note = document.createElement('p');
        note.className = 'rb-para-note';
        note.textContent = '公式较多，机翻仅供对照，符号请以左侧原页为准。';
        article.append(note);
      }
    } else {
      article.className = 'rb-para rb-para--raw';
      dst.textContent = unit.text;
      article.append(dst);
    }

    entry.nodes[index] = { article, dst };
    fragment.append(article);
  });

  flushTable();
  el.paragraphs.append(fragment);
}

/** 引擎不可用或等待下载时，把还没翻的段落标成「未翻译」，别让它们一直停在「正在翻译…」 */
function markUntranslated(entry, label) {
  entry.units.forEach((unit, index) => {
    if (!unit.translatable) return;
    if (entry.translations[index] !== undefined && entry.translations[index] !== null) return;
    const node = entry.nodes[index];
    if (!node) return;
    node.dst.textContent = label;
  });
}

/** 本页还没翻译的可译单元下标 */
function pendingIndexes(entry) {
  const pending = [];
  entry.units.forEach((unit, index) => {
    if (unit.translatable && (entry.translations[index] === undefined || entry.translations[index] === null)) {
      pending.push(index);
    }
  });
  return pending;
}

/** 内置模型逐段翻译：离线、单次极快，逐段出结果对阅读更友好 */
async function runLocal(entry, pending, job, signal) {
  let failed = 0;
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    if (job !== state.job || signal.aborted) return { failed };
    const index = pending[cursor];
    setStatus(`正在翻译 ${cursor + 1}/${pending.length} 段`, 'loading');

    try {
      const result = await translateLocal(entry.units[index].text, { signal });
      state.localReady = true;
      if (job !== state.job) return { failed };
      entry.translations[index] = String(result.text || '').trim();
      paintUnit(entry, index);
    } catch (error) {
      // 没下载模型、取消、翻页这类问题要整体停下；单段失败则标记后继续，
      // 否则一个公式碎片就能让整页剩下几十段都翻不出来
      if (error?.name === 'NotAllowedError' || error?.name === 'QuotaExceededError' || signal.aborted || job !== state.job) {
        throw error;
      }
      failed += 1;
      const node = entry.nodes[index];
      if (node) {
        node.article.className = 'rb-para rb-para--error';
        node.dst.textContent = '这一段翻译失败，可点「重新翻译」再试。';
      }
    }
  }
  return { failed };
}

/**
 * AI 精翻按批翻译：面板里每次请求有最小间隔（默认 1.5 秒）与每日请求上限（默认 200 次），
 * 逐段请求会让一篇几十页的论文立刻超出上限，因此把段落合并成批次，
 * 每批控制在 AI_BATCH_CHARS 字符内。
 */
async function runAi(entry, pending, job, signal) {
  const texts = pending.map((index) => entry.units[index].text);
  const batches = planTextBatches(texts);

  for (let cursor = 0; cursor < batches.length; cursor += 1) {
    if (job !== state.job || signal.aborted) return;
    const batch = batches[cursor];
    setStatus(`正在翻译第 ${cursor + 1}/${batches.length} 批（共 ${pending.length} 段）`, 'loading');

    let translated;
    try {
      translated = await translateAIBatch({
        settings: state.settings,
        texts: batch.map((textIndex) => texts[textIndex]),
        direction: state.direction,
        signal
      });
    } catch (error) {
      // 段数对不上时逐段兜底：错位的译文比慢一点更糟
      if (error?.name !== 'BatchFormatError') throw error;
      translated = [];
      for (const textIndex of batch) {
        if (job !== state.job || signal.aborted) return;
        const single = await translateAI({
          settings: state.settings,
          text: texts[textIndex],
          direction: state.direction,
          signal
        });
        translated.push(String(single || '').trim());
      }
    }

    if (job !== state.job) return;
    batch.forEach((textIndex, offset) => {
      const paragraphIndex = pending[textIndex];
      entry.translations[paragraphIndex] = String(translated[offset] || '').trim();
      paintUnit(entry, paragraphIndex);
    });
  }
}

async function runTranslation(entry, job) {
  const pending = pendingIndexes(entry);
  if (!pending.length) {
    setStatus('');
    return;
  }

  const controller = new AbortController();
  state.controller = controller;
  el.stop.hidden = false;

  try {
    let failed = 0;
    if (state.engine === 'ai') await runAi(entry, pending, job, controller.signal);
    else failed = (await runLocal(entry, pending, job, controller.signal)).failed;
    if (job === state.job) {
      if (failed) setStatus(`本页 ${failed} 段翻译失败，可点「重新翻译」再试`, 'danger');
      else setStatus(`本页 ${pending.length} 段已翻译`);
    }
  } catch (error) {
    if (job !== state.job || error?.name === 'AbortError') {
      setStatus('已停止');
      return;
    }
    // 内置模型没下载时浏览器会拒绝，这不是错误而是需要用户点一下
    if (error?.name === 'NotAllowedError') {
      promptLocalDownload();
      setStatus('等待下载离线翻译模型', 'loading');
      return;
    }

    const message = describeError(error);
    const code = String(error?.code || '');
    // 本地上限是插件自己的限制，直接把用户送去设置页调整，别让人误以为是服务商封了额度
    if (code === 'local-limit') {
      setStatus(message, 'danger');
      showNotice(`${message}也可以在顶部把引擎切回「内置翻译」继续读。`, {
        label: '去设置调整',
        onClick: openOptions
      });
      return;
    }
    // 供应商额度、限流、鉴权这类问题换成本地模型就能继续读，直接给出切换入口
    const canFallback = hasLocalTranslator() && ['quota', 'rate', 'auth', 'network', 'timeout'].includes(code);
    setStatus(message, 'danger');
    showNotice(`翻译中断：${message}`, canFallback
      ? { label: '改用内置翻译', onClick: switchToLocalEngine }
      : { label: '重新翻译', onClick: () => el.retry.click() });
  } finally {
    if (job === state.job) {
      el.stop.hidden = true;
      state.controller = null;
    }
  }
}

/** 内置模型的下载按钮：必须在这个点击回调里创建翻译器，否则浏览器拒绝下载 */
function startLocalDownload() {
  if (state.downloading) return;
  state.downloading = true;
  showNotice('正在下载内置翻译模型…');

  prewarmLocalTranslator(state.direction, {
    onProgress: (loaded) => {
      const percent = Math.round(Math.min(1, Math.max(0, Number(loaded) || 0)) * 100);
      showNotice(`正在下载内置翻译模型… ${percent}%`);
    }
  })
    .then(() => {
      state.downloading = false;
      state.localReady = true;
      showNotice('');
      el.retry.click();
    })
    .catch((error) => {
      state.downloading = false;
      const message = error?.name === 'NotAllowedError'
        ? '浏览器要求下载模型时必须由点击触发，请再点一次按钮。'
        : `下载失败：${describeError(error)}`;
      showNotice(message, { label: '重试下载', onClick: startLocalDownload });
    });
}

/** 内置模型需要下载时的提示 */
function promptLocalDownload() {
  showNotice('内置翻译模型还没下载到本机，首次使用需要下载一次，之后离线可用。', {
    label: '下载并开始',
    onClick: startLocalDownload
  });
}

/** AI 因额度、限流或 Key 问题中断时，切回离线模型继续读 */
function switchToLocalEngine() {
  state.engine = 'local';
  el.engine.value = 'local';
  showNotice('');
  el.retry.click();
}

/**
 * 翻译前确认当前引擎可用。
 * 返回值：ready（可以翻译）/ pending（等用户下载）/ blocked（不可用，已给出提示）。
 */
async function ensureEngineReady() {
  const aiProfile = state.settings?.ai?.enabled ? getActiveProfile(state.settings) : null;
  const aiReady = Boolean(aiProfile?.baseUrl && aiProfile?.model);

  if (state.engine === 'ai') {
    if (aiReady) return 'ready';
    showNotice('AI 精翻还没配好，去设置页填写接口地址与模型即可使用。', {
      label: '去设置',
      onClick: openOptions
    });
    return 'blocked';
  }

  if (!hasLocalTranslator()) {
    if (aiReady) {
      // 老版本 Chrome 没有内置模型，自动切到用户配好的 AI，避免直接卡住
      state.engine = 'ai';
      el.engine.value = 'ai';
      showNotice('当前浏览器没有内置翻译模型（需要 Chrome 138+），已改用 AI 精翻。');
      return 'ready';
    }
    showNotice('当前浏览器没有内置翻译模型（需要 Chrome 138+），可以升级浏览器或配置 AI 精翻。', {
      label: '去设置',
      onClick: openOptions
    });
    return 'blocked';
  }

  // 本次会话已经下载成功过，就不再依赖 availability（部分版本下载完仍报 downloadable）
  if (state.localReady) return 'ready';

  const availability = await localAvailability(state.direction);
  if (availability === 'available' || availability === 'readily') return 'ready';
  if (availability === 'downloadable' || availability === 'downloading' || availability === 'after-download') {
    promptLocalDownload();
    return 'pending';
  }
  showNotice('本机缺少「英文 → 中文」的翻译模型，可能被系统策略禁用了。', {
    label: '去设置',
    onClick: openOptions
  });
  return 'blocked';
}

/** 打开某一页：画原页、渲染段落、按需翻译 */
async function showPage(pageNo) {
  if (!state.doc) return;
  const target = Math.min(Math.max(1, pageNo), state.numPages);
  state.pageNo = target;
  state.job += 1;
  state.controller?.abort();
  el.stop.hidden = true;
  el.pageInput.value = String(target);
  el.prev.disabled = target <= 1;
  el.next.disabled = target >= state.numPages;
  showHint('');
  showNotice('');
  el.paragraphs.textContent = '';
  el.canvasHost.textContent = '';
  if (el.paneSrc) el.paneSrc.scrollTop = 0;
  if (el.paneDst) el.paneDst.scrollTop = 0;
  setStatus('正在渲染…', 'loading');

  const job = state.job;
  try {
    await renderCanvas(target);
    const entry = await loadPage(target);
    if (job !== state.job) return;

    // 中文 PDF 也支持反向翻译，方向按整页文字的字符占比判断
    state.direction = detectDirection(entry.units.map((unit) => unit.text).join('\n'));

    if (!entry.units.length) {
      setStatus('');
      showHint('这一页没有可提取的文字，可能是扫描件或纯图片页，请对照左侧原页阅读。');
      return;
    }

    renderUnits(entry);
    setStatus('');
    const readiness = await ensureEngineReady();
    if (job !== state.job) return;
    if (readiness === 'blocked') {
      markUntranslated(entry, '未开始翻译，请按底部提示处理后点「重新翻译」。');
      setStatus('还没有可用的翻译引擎', 'danger');
      return;
    }
    if (readiness === 'pending') {
      markUntranslated(entry, '等待下载离线翻译模型，下载完成后会自动继续。');
      setStatus('等待下载离线翻译模型', 'loading');
      return;
    }
    await runTranslation(entry, job);
  } catch (error) {
    if (job !== state.job) return;
    setStatus(describeError(error), 'danger');
    showHint('渲染这一页时出错，可以试试重新翻译或翻到其他页。');
  }
}

function toggleBilingual() {
  const on = document.body.classList.toggle('is-bilingual');
  el.bilingual.setAttribute('aria-pressed', String(on));
  el.bilingual.textContent = on ? '隐藏原文' : '显示原文';
}

/** 只看正文：公式密集的论文里，公式块会占掉大半屏幕，一键收起后只留段落 */
function toggleTextOnly() {
  const on = document.body.classList.toggle('is-text-only');
  el.textOnly.setAttribute('aria-pressed', String(on));
  el.textOnly.textContent = on ? '显示公式' : '只看正文';
}

function setView(view) {
  document.body.dataset.view = view;
  el.viewSrc.classList.toggle('is-active', view === 'src');
  el.viewDst.classList.toggle('is-active', view === 'dst');
  // 原文面板在窄屏默认隐藏，宽度是 0，切过来之后必须按真实宽度重画
  if (view === 'src' && state.doc) void renderCanvas(state.pageNo).catch(() => {});
}

/** 重新翻译当前页：清掉本页译文与缓存，再走一遍确认与翻译 */
function retryCurrentPage() {
  const entry = state.pages.get(state.pageNo);
  if (!entry) return;
  state.job += 1;
  state.controller?.abort();
  entry.translations = [];
  renderUnits(entry);
  el.stop.hidden = true;
  showNotice('');
  void (async () => {
    const job = state.job;
    const readiness = await ensureEngineReady();
    if (job !== state.job) return;
    if (readiness === 'blocked') {
      markUntranslated(entry, '未开始翻译，请按底部提示处理后点「重新翻译」。');
      setStatus('还没有可用的翻译引擎', 'danger');
      return;
    }
    if (readiness === 'pending') {
      markUntranslated(entry, '等待下载离线翻译模型，下载完成后会自动继续。');
      setStatus('等待下载离线翻译模型', 'loading');
      return;
    }
    await runTranslation(entry, job);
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

  el.prev.addEventListener('click', () => void showPage(state.pageNo - 1));
  el.next.addEventListener('click', () => void showPage(state.pageNo + 1));

  // 页码输入：长文档不必点几十次下一页
  const jumpToPage = () => {
    const value = Number(el.pageInput.value);
    if (!Number.isFinite(value)) {
      el.pageInput.value = String(state.pageNo);
      return;
    }
    void showPage(value);
  };
  el.pageInput.addEventListener('change', jumpToPage);
  el.pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpToPage();
      el.pageInput.blur();
    }
  });

  el.engine.addEventListener('change', () => {
    state.engine = el.engine.value === 'ai' ? 'ai' : 'local';
    showNotice('');
    // 换引擎后当前页的重译才有意义，否则会命中已有译文
    retryCurrentPage();
  });

  el.retry.addEventListener('click', retryCurrentPage);

  el.stop.addEventListener('click', () => {
    state.controller?.abort();
    el.stop.hidden = true;
  });

  el.bilingual.addEventListener('click', toggleBilingual);
  el.textOnly.addEventListener('click', toggleTextOnly);
  el.viewSrc.addEventListener('click', () => setView('src'));
  el.viewDst.addEventListener('click', () => setView('dst'));

  el.zoomIn.addEventListener('click', () => setZoom(state.zoom + ZOOM_STEP));
  el.zoomOut.addEventListener('click', () => setZoom(state.zoom - ZOOM_STEP));
  el.zoomFit.addEventListener('click', () => setZoom(1));

  document.addEventListener('keydown', (event) => {
    const tag = String(event.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault();
      void showPage(state.pageNo - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault();
      void showPage(state.pageNo + 1);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setZoom(state.zoom + ZOOM_STEP);
    } else if (event.key === '-') {
      event.preventDefault();
      setZoom(state.zoom - ZOOM_STEP);
    }
  });

  // 窗口尺寸变化后画布要按新宽度重画，否则会被拉伸或模糊
  const observer = new ResizeObserver(() => {
    if (!state.doc) return;
    // 窄屏切到译文视图时原页栏是隐藏的，宽度为 0，此时不重画，切回来时 setView 会补画
    if (!el.canvasHost.clientWidth) return;
    if (Math.abs(el.canvasHost.clientWidth - state.canvasWidth) < 24) return;
    window.clearTimeout(state.resizeTimer);
    state.resizeTimer = window.setTimeout(() => {
      void renderCanvas(state.pageNo).catch(() => {});
    }, 200);
  });
  observer.observe(el.canvasHost);
}

async function init() {
  const query = readQuery();
  bindEvents();
  applyZoomButtons();

  try {
    state.settings = await getSettings();
  } catch {
    state.settings = null;
  }
  if (state.settings?.theme) applyTheme(state.settings.theme);

  if (!query) {
    el.title.textContent = 'PDF 对照阅读';
    el.meta.textContent = '地址参数不正确';
    setStatus('没有拿到 PDF 地址，请回到原标签页重新打开。', 'danger');
    showHint('这个页面需要从 RuleBox 面板翻译页的「对照阅读」进入。');
    return;
  }

  state.src = query.src;
  el.title.textContent = guessTitle(query.src, query.title);
  el.title.title = el.title.textContent;
  applyTheme(state.settings?.theme || 'auto');

  try {
    await loadDocument();
  } catch (error) {
    setStatus(describeError(error), 'danger');
    showNotice('读取这篇 PDF 失败，可以回到原标签页确认能正常打开后再试。', {
      label: '重新载入',
      onClick: () => location.reload()
    });
    return;
  }

  await showPage(1);
}

void init();
