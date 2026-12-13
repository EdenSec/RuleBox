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
    // bilingual = 原文下方插译文；replace = 直接把原文替换成译文（界面型页面更清爽）
    mode: 'bilingual',
    units: [],
    inserted: [],
    translator: null,
    hidden: false,
    done: 0,
    failed: 0
  };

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
      state.units = collectUnits();
      state.units.forEach((unit) => {
        unit.translated = '';
        unit.replaced = false;
        unit.original = undefined;
      });
      showRetry(false);
      void runTranslation();
    });
    ui.fold.addEventListener('click', () => {
      host.classList.toggle('is-folded');
      ui.fold.textContent = host.classList.contains('is-folded') ? '⌃' : '⌄';
    });
    ui.close.addEventListener('click', () => {
      removeTranslations();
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
  /** 是否在「文章型容器」内采集：决定默认用双语还是替换 */
  let contentScoped = false;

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
    const scoped = Boolean(best) && bestLength >= 400;
    // 显示方式另算：只要有文章型容器就用双语对照，短文章也不会只剩译文
    contentScoped = Boolean(best) && bestLength >= 200;
    return scoped ? best : document.body;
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

  function collectUnits() {
    const root = resolveRoot();
    const safeCache = new Map();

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

    const grouped = new Map();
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

    const units = [];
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

    // 去重与截断：同一段文字重复出现（导航、页脚）没有翻译价值
    const seen = new Set();
    return units
      .filter((unit) => {
        const key = unit.text.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        // 已经是中文的块不再翻，避免把中文注释再改一遍
        return !looksChinese(unit.text);
      })
      .slice(0, MAX_UNITS);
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

    if (state.mode === 'replace' && unit.nodes.length === 1 && unit.nodes[0].isConnected) {
      const node = unit.nodes[0];
      if (unit.original === undefined) unit.original = node.nodeValue;
      node.nodeValue = translated;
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
    // 替换模式改的是文本节点本身，必须按原文写回
    state.units.forEach((unit) => {
      if (!unit.replaced) return;
      const node = unit.nodes?.[0];
      if (node?.isConnected && unit.original !== undefined) node.nodeValue = unit.original;
      unit.replaced = false;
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
    if (!state.units.length) state.units = collectUnits();
    if (!state.units.length) {
      setStatus('没有找到可翻译的正文');
      return;
    }

    state.running = true;
    state.stopped = false;
    if (ui) {
      ui.stop.hidden = false;
      ui.retry.hidden = true;
    }
    const total = state.units.length;

    try {
      if (state.engine === 'local') {
        for (let index = 0; index < total; index += 1) {
          if (state.stopped) break;
          setStatus(`正在翻译 ${index + 1} / ${total}`);
          const unit = state.units[index];
          try {
            const translated = await translateByLocal(unit.text);
            if (translated) {
              unit.translated = translated;
              placeTranslation(unit);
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
        const batches = planBatches(state.units);
        for (let cursor = 0; cursor < batches.length; cursor += 1) {
          if (state.stopped) break;
          setStatus(`正在翻译第 ${cursor + 1} / ${batches.length} 批`);
          const batch = batches[cursor];
          const texts = batch.map((index) => state.units[index].text);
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
            const unit = state.units[unitIndex];
            if (translated) {
              unit.translated = translated;
              placeTranslation(unit);
            } else {
              state.failed += 1;
            }
          });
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

    const collected = collectUnits();
    // 文章型容器用双语对照；界面型页面直接替换原文，避免每行多出一条译文把版面拉高
    state.mode = contentScoped ? 'bilingual' : 'replace';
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
