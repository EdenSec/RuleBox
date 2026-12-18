/**
 * 整页翻译（网页，非 PDF）
 *
 * 由面板「翻译整页」按钮按需注入，不在 manifest 里常驻，未使用时不影响任何页面。
 * 原文保留、译文以对照行插在每块下方，随时可隐藏或整页还原。
 *
 * 三个约束决定了这里的写法：
 * 1. 内容脚本不能用 ES Module，也不引入扩展里的模块，翻译逻辑就地实现；
 * 2. 页面可能有严格的 CSP，内联样式会被拦，所以样式统一走 page-translate.css，
 *    由面板通过 chrome.scripting.insertCSS 注入；
 * 3. 只在「能安全承载一个块」的位置插译文：站点大量用 flex / grid 排版，
 *    往这类容器里塞 div 会把按钮、列表、表格挤成竖排碎片，宁可跳过也不破坏页面。
 *
 * 内置模型在 Web Worker 中不可用，但内容脚本是文档上下文，可以直接使用；
 * 首次下载模型需要用户点击，因此下载按钮必须放在页面内（点击才具备用户激活）。
 */

(() => {
  const HOST_ID = 'rb-pt-root';
  const MARK = 'data-rb-pt';
  const MAX_UNIT_CHARS = 1200;
  const MAX_UNITS = 400;
  const AI_BATCH_CHARS = 3000;
  // 与后台 PAGE_TRANSLATE_MAX_TEXTS 保持一致：超出会被后台整批拒绝，
  // 一旦拒绝就会退化成逐段请求，白白消耗每日次数
  const AI_BATCH_UNITS = 20;

  // 二次点击按钮时不再注入第二份，改为提示已有任务
  if (window.__rbPageTranslate) {
    window.__rbPageTranslate.show();
    return;
  }

  const state = {
    running: false,
    stopped: false,
    engine: 'local',
    // bilingual = 原文下方插译文；replace = 直接把原文替换成译文
    // 默认始终是双语对照：替换原文会直接改掉页面内容，误触后很难看出哪里被改过
    mode: 'bilingual',
    units: [],
    inserted: [],
    translator: null,
    hidden: false,
    done: 0,
    failed: 0,
    // SPA 继续插入内容时补翻用
    observer: null,
    rescanTimer: 0,
    rescanRoots: null
  };

  // 归一化文本 → 首个 unit。重复段落只翻译一次，译文复用到首次出现之外的所有位置；
  // 直接丢弃重复项会让页面上第二处及之后的相同段落永远没有译文。
  const textIndex = new Map();

  const SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'code', 'pre', 'textarea', 'input', 'select', 'option',
    'kbd', 'samp', 'svg', 'math', 'canvas', 'iframe', 'video', 'audio', 'time',
    '[contenteditable=""]', '[contenteditable="true"]', '[translate="no"]',
    `.${'rb-pt-translation'}`, `[${MARK}]`
  ].join(',');

  // 只认语义化的文字块：其余标签一律不插译文
  const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, dd, dt, blockquote, figcaption, caption, summary, td, th';
  // 这些块的译文放在块内部（放进父级会破坏列表 / 表格结构）
  const NESTED_BLOCKS = new Set(['LI', 'TD', 'TH', 'DD', 'DT', 'BLOCKQUOTE']);
  // 正文容器候选：只有这些「文章型」容器才默认双语对照，其余按界面处理，
  // 因为导航、列表、表格密集的页面逐行加译文会把版面拉高一倍。
  const ROOT_SELECTOR = 'article, .markdown-body, .article-content, .post-content, .entry-content, .content-body';
  // 这些区域里就算有 p / li 也不翻：菜单、按钮、表单都属于界面而不是内容
  const NO_INSERT_SELECTOR = [
    'a', 'button', 'label', 'select', 'option', 'nav', 'header', 'footer', 'aside', 'form',
    '[role="button"]', '[role="tab"]', '[role="menu"]', '[role="navigation"]', '[role="banner"]',
    '[role="contentinfo"]', '[role="search"]', '[role="toolbar"]', '[translate="no"]'
  ].join(',');

  /* ------------------------------ 界面 ------------------------------ */

  let ui = null;

  function createUi() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute(MARK, '1');
    host.innerHTML = `
      <div class="rb-pt-bar" data-role="bar">
        <span class="rb-pt-grip" data-role="grip" title="按住拖动工具条" aria-hidden="true">⠿</span>
        <span class="rb-pt-title">整页翻译</span>
        <span class="rb-pt-status" data-role="status">准备中…</span>
        <button class="rb-pt-btn" data-role="stop" type="button" hidden>停止</button>
        <button class="rb-pt-btn" data-role="mode" type="button" hidden title="切换双语对照与替换原文">对照</button>
        <button class="rb-pt-btn" data-role="toggle" type="button" hidden>隐藏译文</button>
        <button class="rb-pt-btn" data-role="restore" type="button" hidden>还原原文</button>
        <button class="rb-pt-btn" data-role="retry" type="button" hidden>重新翻译</button>
        <button class="rb-pt-btn rb-pt-btn--ghost" data-role="fold" type="button" title="收起 / 展开">⌄</button>
        <button class="rb-pt-btn rb-pt-btn--ghost" data-role="close" type="button" title="关闭工具条并还原原文" aria-label="关闭">×</button>
      </div>
      <div class="rb-pt-notice" data-role="notice" hidden>
        <span class="rb-pt-notice-text" data-role="notice-text"></span>
        <button class="rb-pt-btn" data-role="notice-action" type="button" hidden></button>
      </div>`;
    document.documentElement.append(host);

    const $ = (role) => host.querySelector(`[data-role="${role}"]`);
    ui = {
      host,
      bar: $('bar'),
      status: $('status'),
      stop: $('stop'),
      mode: $('mode'),
      toggle: $('toggle'),
      restore: $('restore'),
      retry: $('retry'),
      fold: $('fold'),
      close: $('close'),
      notice: $('notice'),
      noticeText: $('notice-text'),
      noticeAction: $('notice-action')
    };

    ui.stop.addEventListener('click', () => {
      state.stopped = true;
      setStatus('已停止');
      ui.stop.hidden = true;
      showRetry(true);
    });
    ui.toggle.addEventListener('click', () => {
      state.hidden = !state.hidden;
      // 样式表里 display 带 !important，内联 display:none 压不住，改用 class 控制
      state.inserted.forEach((node) => node.classList.toggle('is-hidden', state.hidden));
      ui.toggle.textContent = state.hidden ? '显示译文' : '隐藏译文';
    });
    ui.mode.addEventListener('click', () => {
      state.mode = state.mode === 'replace' ? 'bilingual' : 'replace';
      reapply();
      setStatus(state.mode === 'replace' ? '已切换为替换原文' : '已切换为双语对照');
    });
    ui.restore.addEventListener('click', () => {
      state.stopped = true;
      removeTranslations();
      setStatus('已还原原文');
      ui.stop.hidden = true;
      showRetry(true);
      updateToolbar();
    });
    ui.retry.addEventListener('click', () => {
      // 重跑先清掉上一轮译文，否则同一段会被追加第二份
      removeTranslations();
      state.stopped = false;
      state.failed = 0;
      // 重新建立文本索引：之前翻过的段落这次也要重新翻
      textIndex.clear();
      state.units = collectUnits().slice(0, MAX_UNITS);
      rebuildTextIndex(state.units);
      state.units.forEach((unit) => {
        unit.translated = '';
        unit.replaced = false;
        unit.originals = null;
      });
      showRetry(false);
      void runTranslation();
    });
    ui.fold.addEventListener('click', () => {
      host.classList.toggle('is-folded');
      ui.fold.textContent = host.classList.contains('is-folded') ? '⌃' : '⌄';
    });
    ui.close.addEventListener('click', () => {
      // 关掉工具条后不再继续翻译，否则后台还在往页面里插译文
      state.stopped = true;
      removeTranslations();
      // 停止观察新增节点，并把注入的样式表一并移除，避免样式长期留在页面上
      state.observer?.disconnect();
      state.observer = null;
      clearTimeout(state.rescanTimer);
      state.rescanRoots = null;
      try {
        void chrome.runtime.sendMessage({ type: 'rb:page-translate-cleanup' }).catch(() => {});
      } catch {
        /* 扩展被重新加载后无法发消息，忽略 */
      }
      host.remove();
      ui = null;
      // 允许再次点击「翻译整页」重新注入，否则关掉之后就再也打不开
      delete window.__rbPageTranslate;
    });

    enableDrag(host, ui.bar);
  }

  /** 工具条可拖动：页面底部常被内容或悬浮按钮占住，允许用户挪开 */
  function enableDrag(host, bar) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;

    const end = (event) => {
      if (!dragging) return;
      dragging = false;
      bar.classList.remove('is-dragging');
      try {
        if (event?.pointerId != null) bar.releasePointerCapture(event.pointerId);
      } catch {
        /* 指针已经释放，忽略 */
      }
    };

    bar.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest('button')) return;
      const rect = host.getBoundingClientRect();
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      host.style.left = `${rect.left}px`;
      host.style.top = `${rect.top}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      bar.classList.add('is-dragging');
      try {
        bar.setPointerCapture(event.pointerId);
      } catch {
        /* 某些页面会拦截指针捕获，退化为普通拖动 */
      }
      event.preventDefault();
    });

    bar.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      const rect = host.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
      const nextLeft = Math.min(Math.max(8, originLeft + event.clientX - startX), maxLeft);
      const nextTop = Math.min(Math.max(8, originTop + event.clientY - startY), maxTop);
      host.style.left = `${nextLeft}px`;
      host.style.top = `${nextTop}px`;
    });

    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  }

  function setStatus(text) {
    if (ui) ui.status.textContent = text;
  }

  function showRetry(visible) {
    if (ui) ui.retry.hidden = !visible;
  }

  function showNotice(text, action) {
    if (!ui) return;
    ui.noticeText.textContent = text || '';
    if (action) {
      ui.noticeAction.hidden = false;
      ui.noticeAction.textContent = action.label;
      ui.noticeAction.onclick = action.onClick;
    } else {
      ui.noticeAction.hidden = true;
      ui.noticeAction.onclick = null;
    }
    ui.notice.hidden = !text;
  }

  /* ------------------------------ 采集 ------------------------------ */

  function isVisible(element) {
    if (!element || !element.isConnected) return false;
    if (element.closest('[aria-hidden="true"]')) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return element.getClientRects().length > 0;
  }

  /**
   * 找正文容器：多个候选时取文字最多的那个，且至少要有 400 字，
   * 否则退回整页（整页模式下仍受下面的安全规则约束）。
   */
  function resolveRoot() {
    let best = null;
    let bestLength = 0;
    document.querySelectorAll(ROOT_SELECTOR).forEach((node) => {
      if (!isVisible(node)) return;
      const length = (node.innerText || '').length;
      if (length > bestLength) {
        best = node;
        bestLength = length;
      }
    });
    // 采集范围要求足够长，避免把列表页里的一张卡片当成整页正文
    return Boolean(best) && bestLength >= 400 ? best : document.body;
  }

  /**
   * 这个块能不能安全承载一条译文：
   * 自身不是 flex / grid、父级不是 flex / grid、不落在链接 / 按钮 / 导航 / 表单里。
   * 站点把按钮做成 flex 容器时，往里插 div 会把按钮文字挤成竖排，这里直接跳过。
   */
  function isSafeBlock(block, cache) {
    if (!block || !block.isConnected) return false;
    const cached = cache.get(block);
    if (cached !== undefined) return cached;

    let safe = true;
    if (block.closest(NO_INSERT_SELECTOR) || block.closest(SKIP_SELECTOR)) {
      safe = false;
    } else {
      const style = getComputedStyle(block);
      if (/flex|grid/.test(style.display) || style.display === 'inline' || style.display === 'contents') {
        safe = false;
      } else {
        const parentStyle = block.parentElement ? getComputedStyle(block.parentElement) : null;
        if (parentStyle && /flex|grid/.test(parentStyle.display)) safe = false;
      }
    }
    cache.set(block, safe);
    return safe;
  }

  /** 文本节点归属的文字块：优先语义块，其次「只有行内内容的 div」 */
  function resolveBlock(element, cache) {
    if (!element) return null;
    const block = element.closest(BLOCK_SELECTOR);
    if (block) return isSafeBlock(block, cache) ? block : null;

    const div = element.closest('div');
    if (!div || div.querySelector(BLOCK_SELECTOR)) return null;
    const text = (div.textContent || '').trim();
    if (text.length < 24) return null;
    return isSafeBlock(div, cache) ? div : null;
  }

  /**
   * 采集正文块。
   * roots 为空时扫描整页正文容器；SPA 补翻时只扫描新增节点，
   * 避免每次 DOM 变动都把整页重走一遍。
   */
  function collectUnits(roots = null) {
    const safeCache = new Map();
    const grouped = new Map();
    const scope = Array.isArray(roots) && roots.length ? roots.filter((root) => root?.isConnected) : [resolveRoot()];

    scope.forEach((root) => {
      if (!root) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const text = node.nodeValue;
          if (!text || text.trim().length < 2) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
          if (!isVisible(parent)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });

      let node = walker.nextNode();
      while (node) {
        const block = resolveBlock(node.parentElement, safeCache);
        if (block) {
          const entry = grouped.get(block) || { block, nodes: [], text: '' };
          const value = node.nodeValue.replace(/\s+/g, ' ').trim();
          entry.nodes.push(node);
          entry.text = entry.text ? `${entry.text} ${value}` : value;
          grouped.set(block, entry);
        }
        node = walker.nextNode();
      }
    });

    // 去重但不丢内容：同一段文字只翻一次，重复出现的块记录 aliasOf，
    // 译文生成后统一复制过去（见 applyAliases）
    const units = [];
    const seen = new Map();
    grouped.forEach((entry) => {
      if (!entry.text) return;
      // 一块文字太长时按文本节点拆开，避免一次请求过大、译文对不齐；
      // 落点仍然用整块而不是文本节点的父级，否则会把 div 塞进 p / em 里
      if (entry.text.length > MAX_UNIT_CHARS && entry.nodes.length > 1) {
        entry.nodes.forEach((textNode) => {
          const value = textNode.nodeValue.replace(/\s+/g, ' ').trim();
          if (value.length >= 2) units.push({ block: entry.block, nodes: [textNode], text: value });
        });
        return;
      }
      units.push(entry);
    });

    // 已经是中文的块不再翻，避免把中文注释再改一遍
    return units
      .filter((unit) => !looksChinese(unit.text))
      .map((unit) => {
        const key = unit.text.toLowerCase();
        const primary = seen.get(key) || textIndex.get(key);
        if (primary) {
          unit.aliasOf = primary;
          return unit;
        }
        seen.set(key, unit);
        textIndex.set(key, unit);
        return unit;
      });
  }

  /* ------------------------------ 翻译 ------------------------------ */

  function looksChinese(text) {
    const value = String(text || '');
    if (!value) return false;
    const cjk = (value.match(/[\u3400-\u9fff]/g) || []).length;
    return cjk / value.length > 0.2;
  }

  async function ensureTranslator() {
    if (state.translator) return state.translator;
    if (typeof Translator === 'undefined') {
      throw Object.assign(new Error('当前浏览器没有内置翻译模型'), { code: 'no-local' });
    }
    const availability = await Translator.availability({ sourceLanguage: 'en', targetLanguage: 'zh' });
    if (availability === 'downloadable' || availability === 'after-download') {
      throw Object.assign(new Error('需要先下载离线模型'), { code: 'need-download' });
    }
    if (availability === 'downloading') {
      throw Object.assign(new Error('离线模型正在下载'), { code: 'need-download' });
    }
    if (availability !== 'available' && availability !== 'readily') {
      throw Object.assign(new Error('内置翻译不可用'), { code: 'no-local' });
    }
    state.translator = await Translator.create({ sourceLanguage: 'en', targetLanguage: 'zh' });
    return state.translator;
  }

  /** 页面内的下载按钮：点击这一下才具备用户激活，浏览器才允许下载模型 */
  function promptDownload() {
    showNotice('内置翻译模型还没下载到本机，下载一次之后离线可用。', {
      label: '下载并开始',
      onClick: async () => {
        showNotice('正在下载离线翻译模型…');
        try {
          state.translator = await Translator.create({
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            monitor(monitor) {
              monitor.addEventListener('downloadprogress', (event) => {
                showNotice(`正在下载离线翻译模型… ${Math.round((event.loaded || 0) * 100)}%`);
              });
            }
          });
          showNotice('');
          void runTranslation();
        } catch (error) {
          showNotice(`下载失败：${error?.message || error}`, { label: '重试', onClick: promptDownload });
        }
      }
    });
  }

  async function translateByLocal(text) {
    const translator = await ensureTranslator();
    return String(await translator.translate(text) || '').trim();
  }

  async function translateByAi(texts) {
    const response = await chrome.runtime.sendMessage({ type: 'rb:page-translate', texts });
    if (!response?.ok) {
      throw Object.assign(new Error(response?.error || 'AI 翻译失败'), { code: response?.code || 'ai' });
    }
    return response.texts;
  }

  function planBatches(units) {
    const batches = [];
    let current = [];
    let size = 0;
    units.forEach((unit, index) => {
      const length = unit.text.length;
      if (current.length && (size + length > AI_BATCH_CHARS || current.length >= AI_BATCH_UNITS)) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(index);
      size += length;
    });
    if (current.length) batches.push(current);
    return batches;
  }

  /* ------------------------------ 应用 ------------------------------ */

  /** 按当前模式放置一条译文；替换模式只动文本节点，元素与样式保持不变 */
  function placeTranslation(unit) {
    const block = unit.block;
    const translated = unit.translated;
    if (!block || !block.isConnected || !translated) return null;

    if (state.mode === 'replace') {
      // 替换模式此前只处理“单文本节点”的块，多节点的块会退化成追加一条译文，
      // 与用户选择的模式不符。这里统一写回原节点：首个节点放译文，其余置空，
      // 原始文本按节点逐个记下来，还原时精确写回。
      const nodes = (unit.nodes || []).filter((node) => node?.isConnected);
      if (!nodes.length) return null;
      if (!unit.originals) unit.originals = (unit.nodes || []).map((node) => node?.nodeValue ?? '');
      unit.nodes.forEach((node, index) => {
        if (!node?.isConnected) return;
        node.nodeValue = index === 0 ? translated : '';
      });
      unit.replaced = true;
      return null;
    }

    const node = document.createElement('div');
    node.className = 'rb-pt-translation';
    node.setAttribute(MARK, '1');
    node.textContent = translated;
    // 列表项与表格单元格把译文放进块内，插到外面会多出一层、破坏结构
    if (NESTED_BLOCKS.has(block.tagName)) {
      block.append(node);
    } else {
      block.insertAdjacentElement('afterend', node);
    }
    state.inserted.push(node);
    return node;
  }

  /** 把已翻译主项的译文复制到同文本的重复段落 */
  function applyAliases() {
    state.units.forEach((unit) => {
      if (!unit.aliasOf || unit.translated) return;
      if (!unit.aliasOf.translated) return;
      unit.translated = unit.aliasOf.translated;
      placeTranslation(unit);
    });
  }

  /**
   * 按最终保留的 unit 重建文本索引。
   * MAX_UNITS 截断会把尾部 unit 丢掉，索引里若继续指向这些未被跟踪的 unit，
   * 后续 SPA 新增的相同文本会 aliasing 到一个永远不会被翻译的对象上。
   */
  function rebuildTextIndex(units) {
    textIndex.clear();
    units.forEach((unit) => {
      const key = unit.text.toLowerCase();
      if (!textIndex.has(key)) textIndex.set(key, unit.aliasOf || unit);
    });
  }

  /** 切换显示方式：先整体还原再重放，避免替换与追加两种结果混在一起 */
  function reapply() {
    removeTranslations();
    state.units.forEach((unit) => {
      if (unit.translated) placeTranslation(unit);
    });
    updateToolbar();
  }

  function updateToolbar() {
    if (!ui) return;
    const hasOutput = state.inserted.length > 0 || state.units.some((unit) => unit.replaced);
    ui.mode.hidden = !hasOutput;
    ui.mode.textContent = state.mode === 'replace' ? '替换' : '对照';
    // 替换模式下译文与原文占用同一处文本，隐藏没有意义，只保留还原
    ui.toggle.hidden = state.mode !== 'bilingual' || state.inserted.length === 0;
    ui.restore.hidden = !hasOutput;
  }

  function removeTranslations() {
    state.inserted.forEach((node) => node.remove());
    state.inserted = [];
    // 替换模式改的是文本节点本身，必须按原文逐个写回
    state.units.forEach((unit) => {
      if (!unit.replaced) return;
      (unit.nodes || []).forEach((node, index) => {
        if (!node?.isConnected) return;
        const original = Array.isArray(unit.originals) ? unit.originals[index] : undefined;
        if (original !== undefined) node.nodeValue = original;
      });
      unit.replaced = false;
      unit.originals = null;
    });
    state.hidden = false;
    if (ui) {
      ui.toggle.textContent = '隐藏译文';
      ui.toggle.hidden = true;
      ui.restore.hidden = true;
      ui.mode.hidden = true;
    }
  }

  async function runTranslation() {
    if (state.running) return;
    if (!state.units.length) {
      state.units = collectUnits().slice(0, MAX_UNITS);
      rebuildTextIndex(state.units);
    }
    if (!state.units.length) {
      setStatus('没有找到可翻译的正文');
      return;
    }

    // 已翻译的主项不再重复请求；重复段落直接复用对应主项的译文
    applyAliases();
    const pending = state.units.filter((unit) => !unit.aliasOf && !unit.translated);
    if (!pending.length) {
      updateToolbar();
      return;
    }

    state.running = true;
    state.stopped = false;
    if (ui) {
      ui.stop.hidden = false;
      ui.retry.hidden = true;
    }
    const total = pending.length;

    try {
      if (state.engine === 'local') {
        for (let index = 0; index < total; index += 1) {
          if (state.stopped) break;
          setStatus(`正在翻译 ${index + 1} / ${total}`);
          const unit = pending[index];
          try {
            const translated = await translateByLocal(unit.text);
            if (translated) {
              unit.translated = translated;
              placeTranslation(unit);
              applyAliases();
            }
          } catch (error) {
            if (error?.code === 'need-download') {
              state.running = false;
              if (ui) ui.stop.hidden = true;
              promptDownload();
              return;
            }
            state.failed += 1;
          }
        }
      } else {
        const batches = planBatches(pending);
        for (let cursor = 0; cursor < batches.length; cursor += 1) {
          if (state.stopped) break;
          setStatus(`正在翻译第 ${cursor + 1} / ${batches.length} 批`);
          const batch = batches[cursor];
          const texts = batch.map((index) => pending[index].text);
          let results = null;
          try {
            results = await translateByAi(texts);
          } catch (error) {
            // 额度、鉴权、网络这类错误逐段重试同样会失败，只会白白消耗每日次数，
            // 直接停下并说明原因，剩余部分保留原文
            if (error?.code) {
              state.stopped = true;
              showNotice(`${error.message || 'AI 翻译中断'}。整页翻译已暂停，未翻译的部分保留原文。`);
              break;
            }
            // 段数对不上时逐段重试，宁可慢也不要错位
            results = [];
            for (const text of texts) {
              try {
                const single = await translateByAi([text]);
                results.push(single?.[0] || '');
              } catch {
                results.push('');
              }
            }
          }
          batch.forEach((unitIndex, offset) => {
            const translated = String(results?.[offset] || '').trim();
            const unit = pending[unitIndex];
            if (translated) {
              unit.translated = translated;
              placeTranslation(unit);
            } else {
              state.failed += 1;
            }
          });
          applyAliases();
        }
      }
    } finally {
      state.running = false;
      if (ui) {
        ui.stop.hidden = true;
        ui.retry.hidden = !state.stopped;
        updateToolbar();
        const placed = state.units.filter((unit) => unit.translated).length;
        setStatus(state.stopped
          ? `已停止，已翻译 ${placed} 处`
          : `完成，共翻译 ${placed} 处${state.failed ? `，${state.failed} 处失败` : ''}`);
      }
    }
  }

  /* --------------------------- SPA 增量翻译 --------------------------- */

  /**
   * 观察后续插入的节点。
   * 只监听 childList + subtree，并忽略工具条与译文节点本身；
   * 防抖 800ms 合并连续插入，避免列表懒加载时逐条触发请求。
   */
  function startObserver() {
    if (state.observer || !document.body) return;
    state.observer = new MutationObserver((mutations) => {
      if (state.stopped) return;
      const roots = [];
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.id === HOST_ID || node.hasAttribute?.(MARK)) continue;
          if (node.closest?.(`#${HOST_ID}`)) continue;
          roots.push(node);
        }
      }
      if (!roots.length) return;
      clearTimeout(state.rescanTimer);
      // 记下本次新增的根节点，防抖后只扫描这些子树
      state.rescanRoots = roots;
      state.rescanTimer = setTimeout(() => {
        const pending = state.rescanRoots || [];
        state.rescanRoots = null;
        void translateNewContent(pending);
      }, 800);
    });
    state.observer.observe(document.body, { childList: true, subtree: true });
  }

  async function translateNewContent(roots = null) {
    if (state.running || state.stopped) return;
    if (!state.units.length) return;
    const known = new Set(state.units.map((unit) => unit.block));
    const fresh = collectUnits(roots).filter((unit) => !known.has(unit.block));
    if (!fresh.length) return;
    // 总量仍受 MAX_UNITS 约束，避免无限滚动页面把内存与请求量拖爆
    const used = state.units.filter((unit) => !unit.aliasOf).length;
    const remaining = Math.max(0, MAX_UNITS - used);
    if (!remaining) return;
    state.units.push(...fresh.slice(0, remaining));
    rebuildTextIndex(state.units);
    await runTranslation();
  }

  /* ------------------------------ 启动 ------------------------------ */

  async function start() {
    createUi();
    setStatus('正在读取设置…');

    let settings = null;
    try {
      const stored = await chrome.storage.local.get('rb.settings');
      settings = stored?.['rb.settings'] || null;
    } catch {
      settings = null;
    }

    const collected = collectUnits().slice(0, MAX_UNITS);
    rebuildTextIndex(collected);
    // 始终用双语对照：替换原文会直接改掉页面内容，用户很难发现哪里被改过；
    // 想用简洁视图时再手动点工具条上的「替换」
    state.mode = 'bilingual';
    const samples = collected.slice(0, 12).map((unit) => unit.text).join(' ');
    if (!collected.length) {
      // 整页都是中文时片段会被全部过滤掉，这里回看页面本身，避免误报「没有正文」
      const pageText = (document.body?.innerText || '').slice(0, 2000);
      setStatus(looksChinese(pageText) ? '这个页面看起来已经是中文' : '没有找到可翻译的正文');
      return;
    }
    if (looksChinese(samples)) {
      setStatus('这个页面看起来已经是中文');
      return;
    }

    // 有内置模型就离线翻，没有再用配置好的 AI；两者都没有时明确提示
    const hasLocal = typeof Translator !== 'undefined';
    const hasAi = Boolean(
      settings?.ai?.enabled
      && (settings.ai.profiles || []).some((profile) => profile.baseUrl && profile.model)
    );
    state.engine = hasLocal ? 'local' : hasAi ? 'ai' : 'local';

    if (state.engine === 'ai' && !hasAi) {
      setStatus('AI 精翻未配置，请到设置页填写接口与模型');
      return;
    }
    if (state.engine === 'local' && !hasLocal) {
      setStatus('当前浏览器不支持内置翻译（需要 Chrome 138+），可改用 AI 精翻');
      return;
    }

    state.units = collected;
    setStatus('正在扫描页面…');
    // SPA 会在首轮之后继续插入内容，先挂上观察器，新增块自动补翻
    startObserver();
    await runTranslation();
  }

  window.__rbPageTranslate = {
    show() {
      if (!ui) return;
      if (!state.running) setStatus(ui.status.textContent);
      ui.host.classList.remove('is-folded');
    }
  };

  void start();
})();
