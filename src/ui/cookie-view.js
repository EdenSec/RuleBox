/**
 * Cookie 工具：读取当前标签页站点的 Cookie，
 * 并展示后台捕获到的最近一次接口请求 Authorization 请求头。
 * 不读写 localStorage / sessionStorage，不落盘，不联网；
 * Authorization 只存浏览器会话内存，切页或超时后自动清除。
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
  let authorization = '';
  let authUrl = '';
  let authCapturedAt = 0;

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
  const authNote = el('div', { className: 'rb-cookie-auth-note' });
  authNote.hidden = true;
  const headerPreviewBox = el('div', { className: 'rb-cookie-header-preview' }, [
    el('div', {
      className: 'rb-cookie-header-label',
      text: '请求头预览（和浏览器实际发送的一致）'
    }),
    headerPreview,
    authNote
  ]);
  headerPreviewBox.hidden = true;

  const copyHeaderBtn = actionButton('复制为请求头', '复制 Cookie 与 Authorization 两行，可直接粘贴到接口调试工具');
  const copyJsonBtn = actionButton('复制为 JSON', '复制完整 Cookie 字段（名称、值、域名、过期时间等），适合导入脚本');
  const copyLinesBtn = actionButton('复制为逐行', '每行一个 name=value，适合导入文本或表格');
  const copyCurlBtn = actionButton('复制为 curl', '生成终端可执行的 curl 命令，直接重放请求');
  const refreshBtn = actionButton('刷新', '重新读取当前标签页的 Cookie 与 Authorization');

  function actionButton(text, title) {
    return el('button', { className: 'rb-btn rb-btn--sm', attrs: { type: 'button', title }, text });
  }

  // 给不熟悉抓包工具的用户一句人话说明，避免只看到 JSON / curl 这类术语
  const formatNote = el('div', {
    className: 'rb-cookie-format-note',
    text: '请求头可直接粘贴到接口调试工具；curl 可在终端重放请求；JSON 和逐行用于导入其他工具。勾选隐藏值后，截图分享不会泄露登录态。'
  });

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
      el('label', {
        className: 'rb-tool-check',
        attrs: { title: '把 Cookie 与 Authorization 的值换成圆点，方便截图或演示' }
      }, [hideCheck, '隐藏值'])
    ]),
    formatNote,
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
    if (!cookies.length && !authorization) return;
    const hasAuth = Boolean(authorization);
    const hasCookies = cookies.length > 0;
    const label = hasAuth && hasCookies
      ? '已复制 Authorization 与 Cookie 请求头'
      : `已复制 ${hasAuth ? 'Authorization' : 'Cookie'} 请求头`;
    void copyAndReport(buildHeaderPreview(), hideValues ? `${label}（值已隐藏）` : label);
  });
  copyJsonBtn.addEventListener('click', () => copyWith(formatCookieJson, '已复制 Cookie JSON'));
  copyLinesBtn.addEventListener('click', () => copyWith(formatCookieLines, '已复制逐行 Cookie'));
  copyCurlBtn.addEventListener('click', () => {
    if (!cookies.length && !authorization) return;
    const list = exportCookies();
    const extraHeaders = authorization
      ? [{ name: 'Authorization', value: hideValues ? maskCookieValue() : authorization }]
      : [];
    // 有捕获到的接口地址时优先用它，方便直接重放接口请求；否则退回当前页面地址
    const targetUrl = authUrl || pageUrl;
    void copyAndReport(
      formatCookieCurl(list, targetUrl, extraHeaders),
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
    const hasAuth = Boolean(authorization);
    // 请求头与 curl 只要有一种数据即可复制；JSON / 逐行只针对 Cookie
    copyHeaderBtn.disabled = !hasCookies && !hasAuth;
    copyCurlBtn.disabled = !hasCookies && !hasAuth;
    copyJsonBtn.disabled = !hasCookies;
    copyLinesBtn.disabled = !hasCookies;
  }

  function renderList() {
    listNode.textContent = '';
    const items = visibleCookies();
    const hasCookies = cookies.length > 0;

    updateCopyState();

    // 请求头预览展示当前站点全部 Cookie 与最近一次接口的 Authorization，
    // 与浏览器实际发送的请求头一致；勾选“隐藏值”时统一用固定掩码。
    renderHeaderPreview();

    if (!hasCookies) {
      if (authorization) {
        setHint('当前站点没有可读取的 Cookie，已捕获 Authorization 请求头', '');
      } else if (!loading) {
        setHint(lastStatus || '当前站点没有可读取的 Cookie', lastStatus ? 'error' : '');
      }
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

  /** Authorization 行：隐藏值时同样使用固定掩码 */
  function authHeaderLine() {
    if (!authorization) return '';
    return `Authorization: ${hideValues ? maskCookieValue() : authorization}`;
  }

  /** 组合请求头预览：Authorization 在前，Cookie 在后，空行自动省略 */
  function buildHeaderPreview() {
    const lines = [];
    const auth = authHeaderLine();
    if (auth) lines.push(auth);
    if (cookies.length) lines.push(buildHeaderLine());
    return lines.join('\n');
  }

  function renderHeaderPreview() {
    const hasAuth = Boolean(authorization);
    const hasCookies = cookies.length > 0;
    headerPreviewBox.hidden = !hasAuth && !hasCookies;
    headerPreview.textContent = headerPreviewBox.hidden ? '' : buildHeaderPreview();
    authNote.hidden = headerPreviewBox.hidden;
    if (headerPreviewBox.hidden) return;

    if (hasAuth) {
      const time = authCapturedAt ? new Date(authCapturedAt).toLocaleTimeString() : '';
      authNote.textContent = time
        ? `Authorization 取自最近一次接口请求（${time}），仅存本机内存，切页或 10 分钟后自动清除。`
        : 'Authorization 仅存本机内存，切页或 10 分钟后自动清除。';
      return;
    }
    authNote.textContent = '未捕获到 Authorization：在该站点触发一次接口请求（如刷新数据）后会自动出现；仅存本机内存，切页或 10 分钟后清除。';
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

  /**
   * 读取后台捕获的 Authorization 请求头。
   * 后台只返回当前标签页同域、未过期的记录，取不到时清空即可。
   */
  async function readAuthorization(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0 || !chrome.runtime?.sendMessage) {
      setAuthorization('', '', 0);
      return;
    }
    try {
      const response = await chrome.runtime.sendMessage({ type: 'rb:request-headers', tabId });
      if (response?.ok && response.found) {
        setAuthorization(response.authorization, response.url, response.capturedAt);
      } else {
        setAuthorization('', '', 0);
      }
    } catch {
      // 后台未唤醒、消息通道关闭等异常都不影响 Cookie 读取，直接视为未捕获
      setAuthorization('', '', 0);
    }
  }

  function setAuthorization(value, url, capturedAt) {
    authorization = String(value || '');
    authUrl = String(url || '');
    authCapturedAt = Number(capturedAt) || 0;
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
      await readAuthorization(tab?.id);
      renderList();
      if (!cookies.length && !authorization) setHint('当前站点没有可读取的 Cookie', '');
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

      // Authorization 由后台按标签页缓存，变化不一定同步反映在 Cookie 上，需单独拉取
      await readAuthorization(tab?.id);
      const list = sortCookies((await chrome.cookies.getAll({ url })) || []);
      const signature = signatureOf(list);
      if (signature === lastSignature) {
        updateCopyState();
        renderHeaderPreview();
        return;
      }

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
    authorization = '';
    authUrl = '';
    authCapturedAt = 0;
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
    authNote.hidden = true;
    authNote.textContent = '';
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
