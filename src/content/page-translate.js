/**
 * 整页翻译（网页，非 PDF）
 *
 * 由面板「翻译整页」按钮按需注入，不在 manifest 里常驻，未使用时不影响任何页面。
 * 原文保留、译文以对照行插在每块下方，随时可隐藏或整页还原。
 *
 * 两个约束决定了这里的写法：
 * 1. 内容脚本不能用 ES Module，也不引入扩展里的模块，翻译逻辑就地实现；
 * 2. 页面可能有严格的 CSP，内联样式会被拦，所以样式统一走 page-translate.css，
 *    由面板通过 chrome.scripting.insertCSS 注入。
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

  const BLOCK_SELECTOR = [
    'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'dd', 'dt',
    'blockquote', 'figcaption', 'caption', 'summary', 'legend', 'label'
  ].join(',');

  /* ------------------------------ 界面 ------------------------------ */

  let ui = null;

  function createUi() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute(MARK, '1');
    host.innerHTML = `
      <div class="rb-pt-bar">
        <span class="rb-pt-title">RuleBox · 整页翻译</span>
        <span class="rb-pt-status" data-role="status">准备中…</span>
        <button class="rb-pt-btn" data-role="stop" type="button">停止</button>
        <button class="rb-pt-btn" data-role="toggle" type="button" hidden>隐藏译文</button>
        <button class="rb-pt-btn rb-pt-btn--ghost" data-role="restore" type="button" hidden>还原原文</button>
        <button class="rb-pt-btn rb-pt-btn--ghost" data-role="close" type="button" title="关闭工具条" aria-label="关闭">×</button>
      </div>
      <div class="rb-pt-notice" data-role="notice" hidden>
        <span data-role="notice-text"></span>
        <button class="rb-pt-btn" data-role="notice-action" type="button" hidden></button>
      </div>`;
    document.documentElement.append(host);

    const $ = (role) => host.querySelector(`[data-role="${role}"]`);
    ui = {
      host,
      status: $('status'),
      stop: $('stop'),
      toggle: $('toggle'),
      restore: $('restore'),
      close: $('close'),
      notice: $('notice'),
      noticeText: $('notice-text'),
      noticeAction: $('notice-action')
    };

    ui.stop.addEventListener('click', () => {
      state.stopped = true;
      setStatus('已停止');
      ui.stop.hidden = true;
    });
    ui.toggle.addEventListener('click', () => {
      state.hidden = !state.hidden;
      state.inserted.forEach((node) => {
        node.style.display = state.hidden ? 'none' : '';
      });
      ui.toggle.textContent = state.hidden ? '显示译文' : '隐藏译文';
    });
    ui.restore.addEventListener('click', () => {
      state.stopped = true;
      removeTranslations();
      setStatus('已还原原文');
      ui.toggle.hidden = true;
      ui.restore.hidden = true;
      ui.stop.hidden = true;
    });
    ui.close.addEventListener('click', () => {
      removeTranslations();
      host.remove();
      ui = null;
    });
  }

  function setStatus(text) {
    if (ui) ui.status.textContent = text;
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

  function closestBlock(element) {
    const block = element.closest(BLOCK_SELECTOR);
    if (block) return block;
    // 没有语义块时退回父元素，但只取「不含其它文字子元素」的叶子节点，避免整块重复翻译
    const parent = element.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement) return null;
    return parent;
  }

  function collectUnits() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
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
      const block = closestBlock(node.parentElement);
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
      // 一块文字太长时按文本节点拆开，避免一次请求过大、译文对不齐
      if (entry.text.length > MAX_UNIT_CHARS && entry.nodes.length > 1) {
        entry.nodes.forEach((textNode) => {
          const value = textNode.nodeValue.replace(/\s+/g, ' ').trim();
          if (value.length >= 2) units.push({ block: textNode.parentElement, nodes: [textNode], text: value });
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
        return true;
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

  function insertTranslation(unit, translated) {
    const node = document.createElement('div');
    node.className = 'rb-pt-translation';
    node.setAttribute(MARK, '1');
    node.textContent = translated;
    const block = unit.block;
    if (!block || !block.parentElement) return null;
    // 表格单元格里直接追加，插到单元格外面会破坏表格结构
    if (block.tagName === 'TD' || block.tagName === 'TH') {
      block.append(node);
    } else {
      block.parentElement.insertBefore(node, block.nextSibling);
    }
    state.inserted.push(node);
    return node;
  }

  function removeTranslations() {
    state.inserted.forEach((node) => node.remove());
    state.inserted = [];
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
    if (ui) ui.stop.hidden = false;
    const total = state.units.length;

    try {
      if (state.engine === 'local') {
        for (let index = 0; index < total; index += 1) {
          if (state.stopped) break;
          setStatus(`正在翻译 ${index + 1} / ${total}`);
          const unit = state.units[index];
          try {
            const translated = await translateByLocal(unit.text);
            if (translated) insertTranslation(unit, translated);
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
            if (translated) insertTranslation(state.units[unitIndex], translated);
            else state.failed += 1;
          });
        }
      }
    } finally {
      state.running = false;
      if (ui) {
        ui.stop.hidden = true;
        ui.toggle.hidden = state.inserted.length === 0;
        ui.restore.hidden = state.inserted.length === 0;
        setStatus(state.stopped
          ? `已停止，已翻译 ${state.inserted.length} 处`
          : `完成，共翻译 ${state.inserted.length} 处${state.failed ? `，${state.failed} 处失败` : ''}`);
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
    const samples = collected.slice(0, 12).map((unit) => unit.text).join(' ');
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
      if (ui) setStatus(state.running ? '正在翻译…' : ui.status.textContent);
    }
  };

  start();
})();
