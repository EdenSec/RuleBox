/**
 * Cookie 工具：只读取当前标签页站点的 Cookie。
 * 不读写 localStorage / sessionStorage，不落盘，不联网。
 */
import { el, copyText } from '../core/utils.js';
import {
  sortCookies,
  filterCookies,
  formatCookieHeader,
  formatCookieJson,
  formatCookieLines,
  formatCookieCurl,
  cookieFlags,
  maskCookieValue
} from '../core/cookie.js';

const RESTRICTED_PROTOCOLS = ['chrome:', 'edge:', 'about:', 'chrome-extension:', 'devtools:', 'view-source:'];

function isRestrictedUrl(url) {
  try {
    const parsed = new URL(url);
    if (RESTRICTED_PROTOCOLS.includes(parsed.protocol)) return true;
    const host = parsed.hostname.toLowerCase();
    return host === 'chromewebstore.google.com' || (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'));
  } catch {
    return true;
  }
}

export function createCookieView({ mount }) {
  let cookies = [];
  let pageUrl = '';
  let pageTitle = '';
  let keyword = '';
  let hideValues = false;
  let loading = false;
  let lastStatus = '';
  let lastSignature = '';

  // 侧边栏常驻时 Cookie 会被站点在后台刷新（如登录态轮换），定时对比一次，
  // 有变化才重绘，避免用户看到过期令牌；popup 单次打开也有兜底。
  const AUTO_REFRESH_MS = 5000;

  const originNode = el('span', { className: 'rb-cookie-origin', text: '未读取当前站点' });
  const titleNode = el('span', { text: '' });
  const hintNode = el('div', { className: 'rb-tool-hint' });
  const listNode = el('div', { className: 'rb-lookup-list' });
  const searchInput = el('input', {
    className: 'rb-input',
    attrs: { type: 'search', placeholder: '按名称、域名或路径筛选', 'aria-label': '筛选 Cookie' }
  });
  const hideCheck = el('input', { attrs: { type: 'checkbox' } });
  const headerPreview = el('pre', { className: 'rb-cookie-header-value' });
  const headerPreviewBox = el('div', { className: 'rb-cookie-header-preview' }, [
    el('div', {
      className: 'rb-cookie-header-label',
      text: '请求头预览（与 DevTools → Network → Cookie 行一致）'
    }),
    headerPreview
  ]);
  headerPreviewBox.hidden = true;

  const copyHeaderBtn = actionButton('复制请求头');
  const copyJsonBtn = actionButton('复制 JSON');
  const copyLinesBtn = actionButton('复制逐行');
  const copyCurlBtn = actionButton('复制 curl');
  const refreshBtn = actionButton('刷新');

  function actionButton(text) {
    return el('button', { className: 'rb-btn rb-btn--sm', attrs: { type: 'button' }, text });
  }

  const wrap = el('div', { className: 'rb-tool-section', dataset: { toolSection: 'cookie' } }, [
    el('div', { className: 'rb-cookie-meta' }, [originNode, titleNode]),
    el('div', { className: 'rb-tool-row' }, [
      el('div', { className: 'rb-field', style: { 'flex': '1 1 160px' } }, [searchInput])
    ]),
    el('div', { className: 'rb-tool-actions' }, [
      refreshBtn,
      copyHeaderBtn,
      copyJsonBtn,
      copyLinesBtn,
      copyCurlBtn,
      el('span', { className: 'rb-spacer' }),
      el('label', { className: 'rb-tool-check' }, [hideCheck, '隐藏值'])
    ]),
    hintNode,
    headerPreviewBox,
    listNode
  ]);

  mount.append(wrap);

  searchInput.addEventListener('input', () => {
    keyword = searchInput.value;
    renderList();
  });
  hideCheck.addEventListener('change', () => {
    hideValues = hideCheck.checked;
    renderList();
  });
  refreshBtn.addEventListener('click', () => {
    void readCookies();
  });
  copyHeaderBtn.addEventListener('click', () => {
    if (!cookies.length) return;
    const line = buildHeaderLine();
    void copyAndReport(
      hideValues ? line : formatCookieHeader(cookies),
      hideValues ? '已复制 Cookie 请求头（值已隐藏）' : '已复制 Cookie 请求头'
    );
  });
  copyJsonBtn.addEventListener('click', () => copyWith(formatCookieJson, '已复制 Cookie JSON'));
  copyLinesBtn.addEventListener('click', () => copyWith(formatCookieLines, '已复制逐行 Cookie'));
  copyCurlBtn.addEventListener('click', () => {
    if (!cookies.length) return;
    const list = exportCookies();
    void copyAndReport(
      formatCookieCurl(list, pageUrl),
      hideValues ? '已复制 curl 命令（值已隐藏）' : '已复制 curl 命令'
    );
  });

  function visibleCookies() {
    return filterCookies(cookies, keyword);
  }

  /** 隐藏值时所有复制出口都必须使用掩码数据，不能只在列表和请求头里隐藏 */
  function exportCookies() {
    if (!hideValues) return cookies;
    return cookies.map((cookie) => ({ ...cookie, value: maskCookieValue() }));
  }

  function copyWith(formatter, doneText) {
    if (!cookies.length) return;
    void copyAndReport(formatter(exportCookies()), hideValues ? `${doneText}（值已隐藏）` : doneText);
  }

  async function copyAndReport(text, doneText) {
    // copyText 通过返回值表示成功与否，失败时也要给出提示
    const ok = await copyText(text);
    setHint(ok ? doneText : '复制失败，请手动选择文本复制', ok ? 'ok' : 'error');
  }

  function setHint(text, state = '') {
    lastStatus = text;
    hintNode.textContent = text;
    hintNode.dataset.state = state;
  }

  function setBusy(busy) {
    loading = busy;
    refreshBtn.disabled = busy;
    refreshBtn.textContent = busy ? '读取中…' : '刷新';
  }

  /** 无数据时置灰复制按钮，避免点击后毫无反应 */
  function updateCopyState() {
    const hasCookies = cookies.length > 0;
    for (const btn of [copyHeaderBtn, copyJsonBtn, copyLinesBtn, copyCurlBtn]) {
      btn.disabled = !hasCookies;
    }
  }

  function renderList() {
    listNode.textContent = '';
    const items = visibleCookies();
    const hasCookies = cookies.length > 0;

    updateCopyState();

    // 请求头预览始终展示当前站点全部 Cookie，与浏览器实际发送的 Cookie 行一致；
    // 勾选“隐藏值”时用固定掩码，避免录屏或截图泄露登录态。
    headerPreviewBox.hidden = !hasCookies;
    headerPreview.textContent = hasCookies ? buildHeaderLine() : '';

    if (!hasCookies) {
      if (!loading) setHint(lastStatus || '当前站点没有可读取的 Cookie', lastStatus ? 'error' : '');
      return;
    }
    if (!items.length) {
      setHint(`没有匹配“${keyword}”的 Cookie`, '');
      return;
    }

    setHint(`共 ${cookies.length} 条，显示 ${items.length} 条`, '');
    listNode.append(el('div', { className: 'rb-cookie-table-head' }, [
      el('span', { text: '名称' }),
      el('span', { text: '值' })
    ]));
    for (const cookie of items) {
      listNode.append(renderCookie(cookie));
    }
  }

  /** 与 DevTools Network 请求头里的 Cookie 行保持一致：name=value; name2=value2 */
  function buildHeaderLine() {
    const list = cookies.map((cookie) => ({
      name: cookie.name,
      value: hideValues ? maskCookieValue() : cookie.value
    }));
    return `Cookie: ${formatCookieHeader(list)}`;
  }

  function renderCookie(cookie) {
    const flags = cookieFlags(cookie);
    const valueText = hideValues ? maskCookieValue() : (cookie.value || '(空)');
    const meta = `${cookie.domain || '-'}${cookie.path || '/'}`;
    const expire = cookie.session
      ? '会话结束时失效'
      : (cookie.expirationDate ? new Date(cookie.expirationDate * 1000).toLocaleString() : '未知');

    return el('div', { className: 'rb-cookie-row' }, [
      el('div', { className: 'rb-cookie-name-cell' }, [
        el('span', { className: 'rb-cookie-name', text: cookie.name }),
        el('span', { className: 'rb-cookie-sub', text: meta }),
        flags.length
          ? el('span', { className: 'rb-cookie-flags' }, flags.map((flag) => el('span', { className: 'rb-cookie-flag', text: flag })))
          : null
      ]),
      el('div', { className: 'rb-cookie-value-cell' }, [
        el('span', { className: 'rb-cookie-value', text: valueText }),
        el('span', { className: 'rb-cookie-sub', text: `过期：${expire}` })
      ])
    ]);
  }

  async function readCookies({ keepFilters = true } = {}) {
    if (loading) return;
    resetData(keepFilters);
    setBusy(true);
    setHint('正在读取当前站点 Cookie…');

    try {
      if (typeof chrome === 'undefined' || !chrome.cookies?.getAll) {
        // chrome.cookies 为空通常不是浏览器不支持，而是扩展还没重新加载、cookies 权限未生效
        setHint('Cookie 权限未生效：请打开 chrome://extensions 重新加载 RuleBox 后再试', 'error');
        return;
      }

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      pageUrl = tab?.url || '';
      pageTitle = tab?.title || '';
      titleNode.textContent = pageTitle && pageTitle !== pageUrl ? pageTitle : '';

      if (!pageUrl) {
        originNode.textContent = '未获取到页面地址';
        setHint('未获取到当前标签页地址：请点击工具栏的 RuleBox 图标打开面板后重试', 'error');
        return;
      }

      originNode.textContent = pageUrl;
      if (isRestrictedUrl(pageUrl) || !/^https?:/i.test(pageUrl)) {
        setHint('当前页面不允许读取 Cookie，请切换到普通网页后重试', 'error');
        return;
      }

      const list = await chrome.cookies.getAll({ url: pageUrl });
      cookies = sortCookies(list || []);
      lastSignature = signatureOf(cookies);
      renderList();
      if (!cookies.length) setHint('当前站点没有可读取的 Cookie', '');
    } catch (error) {
      const message = String(error?.message || '');
      if (/permission|host/i.test(message)) {
        setHint('浏览器拒绝读取当前站点 Cookie：请重新加载扩展后再试', 'error');
      } else {
        setHint(`读取失败：${message || '未知错误'}`, 'error');
      }
    } finally {
      setBusy(false);
    }
  }

  function signatureOf(list) {
    // 同时比对会话标记与安全属性，避免 Cookie 属性变化时静默刷新漏掉更新
    return list
      .map((cookie) => [
        cookie.name,
        cookie.value,
        cookie.expirationDate || 0,
        cookie.path || '',
        cookie.domain || '',
        cookie.session ? 1 : 0,
        cookie.secure ? 1 : 0,
        cookie.httpOnly ? 1 : 0,
        cookie.sameSite || ''
      ].join('\u0000'))
      .join('\u0001');
  }

  /**
   * 静默刷新：切回工具面板、页面可见或定时触发时，只在 Cookie 真正变化时重绘，
   * 不打断用户的筛选、隐藏值和滚动位置。
   */
  async function refreshQuietly() {
    if (loading) return;
    if (document.visibilityState !== 'visible' || !wrap.classList.contains('is-active')) return;
    const hostPanel = wrap.closest('.rb-panel');
    if (hostPanel && hostPanel.hidden) return;
    if (!chrome.cookies?.getAll || !chrome.tabs?.query) return;

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const url = tab?.url || '';
      if (!url || isRestrictedUrl(url) || !/^https?:/i.test(url)) return;

      const origin = new URL(url).origin;
      // 切换到了另一个站点：走完整读取流程
      if (!pageUrl || new URL(pageUrl).origin !== origin) {
        await readCookies();
        return;
      }

      const list = sortCookies((await chrome.cookies.getAll({ url })) || []);
      const signature = signatureOf(list);
      if (signature === lastSignature) return;

      lastSignature = signature;
      cookies = list;
      if (!cookies.length) lastStatus = '';
      pageTitle = tab?.title || '';
      titleNode.textContent = pageTitle && pageTitle !== pageUrl ? pageTitle : '';
      renderList();
    } catch {
      /* 自动刷新失败时保持现状，用户仍可点「刷新」手动读取 */
    }
  }

  /**
   * 清空数据。keepFilters 为 true 时保留筛选词和“隐藏值”，
   * 避免刷新或切回工具页后，用户刚设置的条件全部丢失。
   */
  function resetData(keepFilters = true) {
    cookies = [];
    lastStatus = '';
    lastSignature = '';
    if (!keepFilters) {
      keyword = '';
      hideValues = false;
      searchInput.value = '';
      hideCheck.checked = false;
    }
    listNode.textContent = '';
    headerPreviewBox.hidden = true;
    headerPreview.textContent = '';
    titleNode.textContent = '';
    originNode.textContent = '未读取当前站点';
    updateCopyState();
  }

  function clear() {
    resetData(false);
    setHint('');
  }

  // 初始化时先给一个空状态提示
  resetData(false);
  setHint('点击“刷新”读取当前站点 Cookie');

  window.setInterval(() => {
    void refreshQuietly();
  }, AUTO_REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshQuietly();
  });
  window.addEventListener('focus', () => {
    void refreshQuietly();
  });

  return {
    element: wrap,
    activate: readCookies,
    refresh: readCookies,
    clear,
    focusSearch: () => searchInput.focus()
  };
}
