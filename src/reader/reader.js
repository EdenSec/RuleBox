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
 */

import * as pdfjsLib from '../../vendor/pdfjs/pdf.min.mjs';
import { getSettings } from '../core/storage.js';
import { applyTheme } from '../ui/theme.js';
import { groupPageText } from '../core/pdf-text.js';
import { translateLocal, translateAI, detectDirection, localAvailability, hasLocalTranslator } from '../core/translate.js';
import { getActiveProfile } from '../core/ai-client.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

const state = {
  src: '',
  doc: null,
  numPages: 0,
  pageNo: 1,
  engine: 'local',
  settings: null,
  direction: { source: 'en', target: 'zh' },
  /** 页码 → { paragraphs, translations, nodes } */
  pages: new Map(),
  /** 每次翻页自增，用来丢弃上一页迟到的渲染与翻译结果 */
  job: 0,
  controller: null,
  renderToken: 0,
  canvasWidth: 0,
  resizeTimer: 0
};

const el = {
  title: document.getElementById('doc-title'),
  meta: document.getElementById('doc-meta'),
  back: document.getElementById('btn-back'),
  prev: document.getElementById('btn-prev'),
  next: document.getElementById('btn-next'),
  indicator: document.getElementById('page-indicator'),
  status: document.getElementById('reader-status'),
  engine: document.getElementById('reader-engine'),
  bilingual: document.getElementById('btn-bilingual'),
  retry: document.getElementById('btn-retry'),
  stop: document.getElementById('btn-stop'),
  canvasHost: document.getElementById('canvas-host'),
  paragraphs: document.getElementById('paragraphs'),
  hint: document.getElementById('reader-hint'),
  notice: document.getElementById('reader-notice'),
  noticeText: document.getElementById('reader-notice-text'),
  noticeAction: document.getElementById('reader-notice-action'),
  viewSrc: document.getElementById('view-src'),
  viewDst: document.getElementById('view-dst')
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
  const stamp = params.get('title') || '';
  let valid = false;
  try {
    const parsed = new URL(src);
    valid = parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    valid = false;
  }
  if (!valid) return null;
  return { src, title: stamp.slice(0, 200) };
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
  el.indicator.textContent = `1 / ${state.numPages}`;
  setStatus('');
}

/** 按容器宽度渲染当前页；缩放上限 2 倍，避免超长页面把内存吃满 */
async function renderCanvas(pageNo) {
  const token = ++state.renderToken;
  const page = await state.doc.getPage(pageNo);
  if (token !== state.renderToken) return;

  const base = page.getViewport({ scale: 1 });
  const hostWidth = el.canvasHost.clientWidth || 720;
  state.canvasWidth = hostWidth;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const fit = Math.min(2, Math.max(0.3, hostWidth / base.width));
  const viewport = page.getViewport({ scale: fit * dpr });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
  canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  if (token !== state.renderToken) return;
  el.canvasHost.replaceChildren(canvas);
}

/** 提取一页的段落；结果按页缓存，来回翻页不重复解析 */
async function loadParagraphs(pageNo) {
  const cached = state.pages.get(pageNo);
  if (cached) return cached;

  const page = await state.doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const paragraphs = groupPageText(content.items, {
    width: viewport.width,
    // 页面被旋转过时不做分栏推断，坐标轴已经不是水平方向了
    rotated: Math.abs(viewport.rotation % 180) === 90
  });
  const entry = { paragraphs, translations: [], nodes: [] };
  state.pages.set(pageNo, entry);
  return entry;
}

function paintParagraph(entry, index) {
  const paragraph = entry.paragraphs[index];
  const node = entry.nodes[index];
  if (!node) return;
  const translated = entry.translations[index];
  if (!paragraph.translatable) {
    node.article.className = 'rb-para rb-para--raw';
    node.dst.textContent = paragraph.text;
    return;
  }
  if (translated) {
    node.article.className = 'rb-para';
    node.dst.textContent = translated;
  }
}

function renderParagraphs(entry) {
  el.paragraphs.textContent = '';
  entry.nodes = [];

  const fragment = document.createDocumentFragment();
  entry.paragraphs.forEach((paragraph, index) => {
    const article = document.createElement('article');
    const dst = document.createElement('p');
    dst.className = 'rb-para-dst';
    const src = document.createElement('p');
    src.className = 'rb-para-src';

    if (paragraph.translatable) {
      article.className = 'rb-para rb-para--pending';
      article.append(dst, src);
      src.textContent = paragraph.text;
      dst.textContent = entry.translations[index] || '正在翻译…';
    } else {
      // 公式、表格碎片、图注坐标保留原文，用等宽字形提示这不是漏翻
      article.className = 'rb-para rb-para--raw';
      dst.textContent = paragraph.text;
      article.append(dst);
    }

    entry.nodes.push({ article, dst });
    fragment.append(article);
  });

  el.paragraphs.append(fragment);
}

/** 按段落顺序逐个翻译：内置模型串行调用很快，AI 也避免瞬时打满频率限制 */
async function runTranslation(entry, job) {
  const pending = [];
  entry.paragraphs.forEach((paragraph, index) => {
    if (paragraph.translatable && !entry.translations[index]) pending.push(index);
  });
  if (!pending.length) {
    setStatus('');
    return;
  }

  const controller = new AbortController();
  state.controller = controller;
  el.stop.hidden = false;

  try {
    for (let cursor = 0; cursor < pending.length; cursor += 1) {
      if (job !== state.job || controller.signal.aborted) return;
      const index = pending[cursor];
      setStatus(`正在翻译 ${cursor + 1}/${pending.length} 段`, 'loading');

      const text = entry.paragraphs[index].text;
      const translated = state.engine === 'ai'
        ? await translateAI({
          settings: state.settings,
          text,
          direction: state.direction,
          signal: controller.signal
        })
        : (await translateLocal(text, { signal: controller.signal })).text;

      if (job !== state.job) return;
      entry.translations[index] = String(translated || '').trim();
      paintParagraph(entry, index);
    }
    if (job === state.job) setStatus(`本页 ${pending.length} 段已翻译`);
  } catch (error) {
    if (error?.name === 'AbortError' || job !== state.job) {
      setStatus('已停止');
      return;
    }
    // 一次失败通常意味着后面的段落也会失败（额度、网络、权限），直接停下并给出原因
    setStatus(describeError(error), 'danger');
  } finally {
    if (job === state.job) {
      el.stop.hidden = true;
      state.controller = null;
    }
  }
}

/** 翻译前确认当前引擎可用，不可用时给出可操作的提示而不是静默失败 */
async function resolveEngine() {
  const aiProfile = state.settings?.ai?.enabled ? getActiveProfile(state.settings) : null;
  const aiReady = Boolean(aiProfile?.baseUrl && aiProfile?.model);

  if (state.engine === 'ai') {
    if (aiReady) return true;
    showNotice('AI 精翻还没配好，去设置页填写接口地址与模型即可使用。', {
      label: '去设置',
      onClick: openOptions
    });
    return false;
  }

  if (!hasLocalTranslator()) {
    if (aiReady) {
      // 老版本 Chrome 没有内置模型，自动切到用户配好的 AI，避免直接卡住
      state.engine = 'ai';
      el.engine.value = 'ai';
      showNotice('当前浏览器没有内置翻译模型（需要 Chrome 138+），已改用 AI 精翻。');
      return true;
    }
    showNotice('当前浏览器没有内置翻译模型（需要 Chrome 138+），可以升级浏览器或配置 AI 精翻。', {
      label: '去设置',
      onClick: openOptions
    });
    return false;
  }

  const availability = await localAvailability(state.direction);
  if (availability === 'unavailable') {
    showNotice('本机缺少「英文 → 中文」的翻译模型，可能被系统策略禁用了。', {
      label: '去设置',
      onClick: openOptions
    });
    return false;
  }
  return true;
}

/** 打开某一页：画原页、渲染段落、按需翻译 */
async function showPage(pageNo) {
  if (!state.doc) return;
  const target = Math.min(Math.max(1, pageNo), state.numPages);
  state.pageNo = target;
  state.job += 1;
  state.controller?.abort();
  el.stop.hidden = true;
  el.indicator.textContent = `${target} / ${state.numPages}`;
  el.prev.disabled = target <= 1;
  el.next.disabled = target >= state.numPages;
  showHint('');
  el.paragraphs.textContent = '';
  el.canvasHost.textContent = '';
  setStatus('正在渲染…', 'loading');

  const job = state.job;
  try {
    await renderCanvas(target);
    const entry = await loadParagraphs(target);
    if (job !== state.job) return;

    // 中文 PDF 也支持反向翻译，方向按整页文字的字符占比判断
    state.direction = detectDirection(entry.paragraphs.map((paragraph) => paragraph.text).join('\n'));

    if (!entry.paragraphs.length) {
      setStatus('');
      showHint('这一页没有可提取的文字，可能是扫描件或纯图片页，请对照左侧原页阅读。');
      return;
    }

    renderParagraphs(entry);
    setStatus('');
    if (!(await resolveEngine())) return;
    if (job !== state.job) return;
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

function setView(view) {
  document.body.dataset.view = view;
  el.viewSrc.classList.toggle('is-active', view === 'src');
  el.viewDst.classList.toggle('is-active', view === 'dst');
  // 原文面板在窄屏默认隐藏，宽度是 0，切过来之后必须按真实宽度重画
  if (view === 'src' && state.doc) void renderCanvas(state.pageNo).catch(() => {});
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

  el.engine.addEventListener('change', () => {
    state.engine = el.engine.value === 'ai' ? 'ai' : 'local';
    showNotice('');
    // 换引擎后当前页的重译才有意义，否则会命中已有译文
    el.retry.click();
  });

  el.retry.addEventListener('click', () => {
    const entry = state.pages.get(state.pageNo);
    if (!entry) return;
    state.job += 1;
    state.controller?.abort();
    entry.translations = [];
    renderParagraphs(entry);
    el.stop.hidden = true;
    void (async () => {
      const job = state.job;
      if (!(await resolveEngine())) return;
      if (job !== state.job) return;
      await runTranslation(entry, job);
    })();
  });

  el.stop.addEventListener('click', () => {
    state.controller?.abort();
    el.stop.hidden = true;
  });

  el.bilingual.addEventListener('click', toggleBilingual);
  el.viewSrc.addEventListener('click', () => setView('src'));
  el.viewDst.addEventListener('click', () => setView('dst'));

  document.addEventListener('keydown', (event) => {
    const tag = String(event.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault();
      void showPage(state.pageNo - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault();
      void showPage(state.pageNo + 1);
    }
  });

  // 窗口尺寸变化后画布要按新宽度重画，否则会被拉伸或模糊
  const observer = new ResizeObserver(() => {
    if (!state.doc) return;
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
    el.hint.textContent = '这个页面需要从 RuleBox 面板翻译页的「对照阅读」进入。';
    el.hint.hidden = false;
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
