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
  cookieFlags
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
  let pendingOrigin = '';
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

  const copyHeaderBtn = actionButton('复制请求头');
  const copyJsonBtn = actionButton('复制 JSON');
  const copyLinesBtn = actionButton('复制逐行');
  const copyCurlBtn = actionButton('复制 curl');
  const refreshBtn = actionButton('刷新');
  const authBtn = actionButton('授权本站');
  authBtn.hidden = true;
  authBtn.title = '向浏览器申请读取当前站点 Cookie 的权限';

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
      authBtn,
      copyHeaderBtn,
      copyJsonBtn,
      copyLinesBtn,
      copyCurlBtn,
      el('span', { className: 'rb-spacer' }),
      el('label', { className: 'rb-tool-check' }, [hideCheck, '隐藏值'])
    ]),
    hintNode,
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
  authBtn.addEventListener('click', () => {
    void authorizeAndRead();
  });
  copyHeaderBtn.addEventListener('click', () => copyWith(formatCookieHeader, '已复制 Cookie 请求头'));
  copyJsonBtn.addEventListener('click', () => copyWith(formatCookieJson, '已复制 Cookie JSON'));
  copyLinesBtn.addEventListener('click', () => copyWith(formatCookieLines, '已复制逐行 Cookie'));
  copyCurlBtn.addEventListener('click', () => {
    if (!cookies.length) return;
    void feedback(copyText(formatCookieCurl(cookies, pageUrl)).then(() => '已复制 curl 命令'));
  });

  function visibleCookies() {
    return filterCookies(cookies, keyword);
  }

  function copyWith(formatter, doneText) {
    if (!cookies.length) return;
    void feedback(copyText(formatter(cookies)).then(() => doneText));
  }

  async function feedback(promise) {
    try {
      const text = await promise;
      setHint(text, 'ok');
    } catch {
      setHint('复制失败，请手动选择文本复制', 'error');
    }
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

  function renderList() {
    listNode.textContent = '';
    const items = visibleCookies();
    const hasCookies = cookies.length > 0;

    for (const btn of [copyHeaderBtn, copyJsonBtn, copyLinesBtn, copyCurlBtn]) {
      btn.disabled = !hasCookies;
    }

    if (!hasCookies) {
      if (!loading) setHint(lastStatus || '当前站点没有可读取的 Cookie', lastStatus ? 'error' : '');
      return;
    }
    if (!items.length) {
      setHint(`没有匹配“${keyword}”的 Cookie`, '');
      return;
    }

    setHint(`共 ${cookies.length} 条，显示 ${items.length} 条`, '');
    for (const cookie of items) {
      listNode.append(renderCookie(cookie));
    }
  }

  function renderCookie(cookie) {
    const flags = cookieFlags(cookie);
    const valueText = hideValues ? '••••••••' : (cookie.value || '(空)');
    const meta = `${cookie.domain || '-'}${cookie.path || '/'}`;
    const expire = cookie.session
      ? '会话结束时失效'
      : (cookie.expirationDate ? new Date(cookie.expirationDate * 1000).toLocaleString() : '未知');

    return el('div', { className: 'rb-cookie-item' }, [
      el('div', { className: 'rb-cookie-head' }, [
        el('span', { className: 'rb-cookie-name', text: cookie.name }),
        el('span', { className: 'rb-cookie-flags' }, flags.map((flag) => el('span', { className: 'rb-cookie-flag', text: flag })))
      ]),
      el('div', { className: 'rb-cookie-value', text: valueText }),
      el('div', { className: 'rb-cookie-meta' }, [
        el('span', { text: meta }),
        el('span', { text: `过期：${expire}` })
      ])
    ]);
  }

  async function readCookies() {
    if (loading) return;
    reset();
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
        originNode.textContent = '当前站点未授权';
        setHint('当前站点未授权：请点击工具栏的 RuleBox 图标，或从图标重新打开侧边栏', 'error');
        return;
      }

      originNode.textContent = pageUrl;
      if (isRestrictedUrl(pageUrl) || !/^https?:/i.test(pageUrl)) {
        setHint('当前页面不允许读取 Cookie，请切换到普通网页后重试', 'error');
        return;
      }

      // chrome.cookies.getAll 只返回扩展拥有 host 权限的站点 Cookie；
      // 仅有 activeTab 时会静默返回空数组，因此需要按站点动态申请权限。
      const origin = new URL(pageUrl).origin;
      const granted = await hasOriginPermission(origin);
      if (!granted) {
        pendingOrigin = origin;
        authBtn.hidden = false;
        setHint('读取 Cookie 需要授权当前站点：点“授权本站”并在弹窗中允许；若面板关闭，重新打开会自动读取', 'error');
        return;
      }

      pendingOrigin = '';
      authBtn.hidden = true;
      const list = await chrome.cookies.getAll({ url: pageUrl });
      cookies = sortCookies(list || []);
      lastSignature = signatureOf(cookies);
      renderList();
      if (!cookies.length) setHint('当前站点没有可读取的 Cookie', '');
    } catch (error) {
      const message = String(error?.message || '');
      if (/permission|host/i.test(message)) {
        setHint('当前站点未授权：请点击工具栏的 RuleBox 图标重新授权后再试', 'error');
      } else {
        setHint(`读取失败：${message || '未知错误'}`, 'error');
      }
    } finally {
      setBusy(false);
    }
  }

  function signatureOf(list) {
    return list
      .map((cookie) => [cookie.name, cookie.value, cookie.expirationDate || 0, cookie.path || '', cookie.domain || ''].join('\u0000'))
      .join('\u0001');
  }

  async function hasOriginPermission(origin) {
    if (!chrome.permissions?.contains) return true;
    try {
      return await chrome.permissions.contains({ origins: [`${origin}/*`] });
    } catch {
      return true;
    }
  }

  async function authorizeAndRead() {
    if (!pendingOrigin) return;
    if (!chrome.permissions?.request) {
      setHint('当前浏览器不支持动态授权，请在扩展详情中手动授予本站访问权限', 'error');
      return;
    }
    authBtn.disabled = true;
    try {
      const granted = await chrome.permissions.request({ origins: [`${pendingOrigin}/*`] });
      if (!granted) {
        setHint('未授权，无法读取该站点 Cookie', 'error');
        return;
      }
      authBtn.hidden = true;
      pendingOrigin = '';
      await readCookies();
    } catch (error) {
      setHint(`授权失败：${error?.message || '未知错误'}`, 'error');
    } finally {
      authBtn.disabled = false;
    }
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
      // 切换到了另一个站点：走完整读取流程，必要时重新提示授权
      if (!pageUrl || new URL(pageUrl).origin !== origin) {
        await readCookies();
        return;
      }
      // 未授权时不要自动重试，等用户点「授权本站」
      if (!authBtn.hidden) return;
      if (!(await hasOriginPermission(origin))) return;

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

  function reset() {
    cookies = [];
    keyword = '';
    hideValues = false;
    lastStatus = '';
    pendingOrigin = '';
    lastSignature = '';
    authBtn.hidden = true;
    searchInput.value = '';
    hideCheck.checked = false;
    listNode.textContent = '';
    titleNode.textContent = '';
    originNode.textContent = '未读取当前站点';
  }

  function clear() {
    reset();
    setHint('');
  }

  // 初始化时先给一个空状态提示
  reset();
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
