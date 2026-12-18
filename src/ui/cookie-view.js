/**
 * Cookie 工具：读取当前标签页站点的 Cookie，
 * 并展示后台捕获到的最近一次接口请求 Authorization 请求头。
 * 不读写 localStorage / sessionStorage，不落盘，不联网；
 * Authorization 只存浏览器会话内存，切页或超时后自动清除。
 *
 * 布局：Authorization 与 Cookie 拆成两张独立卡片，各自在右上角提供复制按钮；
 * 其余导出格式（请求头 / JSON / 逐行 / curl）收进下方的次级操作行，避免顶部按钮堆成一排。
 */
import { el, copyText } from '../core/utils.js';
import { copyButton } from './components.js';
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

/** 取 Authorization 的认证方案（Bearer / Basic…），显示在卡片标题旁，避免用户把整串令牌当成 Cookie */
function authScheme(value) {
  const match = String(value || '').match(/^([A-Za-z][A-Za-z0-9-]*)\s+\S/);
  return match ? match[1] : '';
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
  /** 点击「清空当前工具」后暂停自动刷新，否则 5 秒后数据又被拉回来 */
  let autoRefreshPaused = false;
  /** 合并 cookies.onChanged 的连续事件 */
  let quietTimer = 0;

  // Cookie 变化本身有 chrome.cookies.onChanged 事件，改由事件驱动即可；
  // 只有 Authorization 由后台 webRequest 捕获、没有事件通知，才保留一个低频兜底轮询，
  // 且 refreshQuietly 内部仍会判断工具是否可见、是否在激活状态。
  const AUTO_REFRESH_MS = 10000;

  /* ------------------------------ 顶部信息与筛选 ----------------------------- */

  const originNode = el('span', { className: 'rb-cookie-origin', text: '未读取当前站点' });
  const titleNode = el('span', { className: 'rb-cookie-page-title' });
  const hintNode = el('div', { className: 'rb-tool-hint rb-cookie-hint' });
  const listNode = el('div', { className: 'rb-lookup-list' });
  const searchInput = el('input', {
    className: 'rb-input',
    attrs: { type: 'search', placeholder: '按名称、值、域名或路径筛选', 'aria-label': '筛选 Cookie' }
  });
  const hideCheck = el('input', { attrs: { type: 'checkbox' } });
  const refreshBtn = el('button', {
    className: 'rb-btn rb-btn--sm',
    attrs: { type: 'button', title: '重新读取当前标签页的 Cookie 与 Authorization' },
    text: '刷新'
  });

  /* -------------------------------- 凭据卡片 -------------------------------- */

  const authTag = el('span', { className: 'rb-cookie-card-tag' });
  const authValue = el('pre', { className: 'rb-cookie-cred-value', attrs: { tabindex: '0' } });
  const authNote = el('div', { className: 'rb-cookie-card-note' });
  const authCopyBtn = copyButton(() => copyAuthHeader(), {
    label: '复制',
    variant: 'default',
    title: '复制完整请求头（Authorization: …）'
  });
  const authCard = el('div', { className: 'rb-cookie-card', dataset: { kind: 'auth' } }, [
    el('div', { className: 'rb-cookie-card-head' }, [
      el('span', { className: 'rb-cookie-card-title', text: 'Authorization' }),
      authTag,
      authCopyBtn
    ]),
    authValue,
    authNote
  ]);

  const cookieCount = el('span', { className: 'rb-cookie-card-tag' });
  const cookieValue = el('pre', { className: 'rb-cookie-cred-value', attrs: { tabindex: '0' } });
  const cookieCopyBtn = copyButton(() => copyCookieHeader(), {
    label: '复制',
    variant: 'default',
    title: '复制完整请求头（Cookie: …）'
  });
  const cookieCard = el('div', { className: 'rb-cookie-card', dataset: { kind: 'cookie' } }, [
    el('div', { className: 'rb-cookie-card-head' }, [
      el('span', { className: 'rb-cookie-card-title', text: 'Cookie' }),
      cookieCount,
      cookieCopyBtn
    ]),
    cookieValue
  ]);

  // 没有捕获到 Authorization 时给一句说明，否则用户会以为是扩展坏了
  const authMissNote = el('div', {
    className: 'rb-cookie-card-note rb-cookie-card-note--block',
    text: '未捕获到 Authorization：在该站点触发一次接口请求（如刷新数据）后会自动出现；仅存本机内存，切页或 10 分钟后清除。'
  });
  authMissNote.hidden = true;

  const cardsBox = el('div', { className: 'rb-cookie-cards' }, [authCard, cookieCard, authMissNote]);

  /* -------------------------------- 导出操作 -------------------------------- */

  const copyBothBtn = copyButton(() => copyBothHeaders(), {
    label: '完整请求头',
    variant: 'default',
    title: '把捕获到的 Authorization 与 Cookie 各拼成一行，可直接粘贴到接口调试工具；没有捕获到 Authorization 时只输出 Cookie 行'
  });
  const copyJsonBtn = copyButton(() => copyWith(formatCookieJson, '已复制 Cookie JSON'), {
    label: 'JSON',
    variant: 'default',
    title: '复制完整 Cookie 字段（名称、值、域名、过期时间等），适合导入脚本'
  });
  const copyLinesBtn = copyButton(() => copyWith(formatCookieLines, '已复制每行一条格式'), {
    label: '每行一条',
    variant: 'default',
    title: '每条 Cookie 单独占一行（name=value），用换行分隔，适合粘贴到表格或脚本逐行读取'
  });
  const copyCurlBtn = copyButton(() => copyCurl(), {
    label: 'curl',
    variant: 'default',
    title: '生成终端可执行的 curl 命令，直接重放请求'
  });

  const exportLabel = el('span', { className: 'rb-cookie-export-label', text: '其他格式' });
  const exportRow = el('div', { className: 'rb-cookie-export' }, [
    exportLabel,
    copyBothBtn,
    copyJsonBtn,
    copyLinesBtn,
    copyCurlBtn
  ]);

  // 给不熟悉抓包工具的用户一句人话说明，避免只看到 JSON / curl 这类术语
  const formatNote = el('div', {
    className: 'rb-cookie-card-note',
    text: '完整请求头＝Authorization 与 Cookie 各一行，可直接粘贴到接口调试工具；每行一条＝每条 Cookie 单独一行（name=value），方便导入表格或脚本；JSON 含域名、过期时间等完整字段；curl 可在终端重放请求。'
  });

  const exportBox = el('div', { className: 'rb-cookie-export-box' }, [exportRow, formatNote]);
  exportBox.hidden = true;

  /* -------------------------------- 明细列表 -------------------------------- */

  const detailCount = el('span', { className: 'rb-cookie-detail-count' });
  const detailHead = el('div', { className: 'rb-cookie-detail-head' }, [
    el('span', { className: 'rb-cookie-detail-title', text: 'Cookie 明细' }),
    detailCount
  ]);
  detailHead.hidden = true;

  const wrap = el('div', { className: 'rb-tool-section', dataset: { toolSection: 'cookie' } }, [
    el('div', { className: 'rb-cookie-meta' }, [originNode, titleNode]),
    el('div', { className: 'rb-cookie-toolbar' }, [
      el('div', { className: 'rb-field' }, [searchInput]),
      el('label', {
        className: 'rb-tool-check',
        attrs: { title: '把 Cookie 与 Authorization 的值换成圆点，方便截图或演示' }
      }, [hideCheck, '隐藏值']),
      refreshBtn
    ]),
    hintNode,
    cardsBox,
    exportBox,
    detailHead,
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

  /* --------------------------------- 复制 ---------------------------------- */

  function visibleCookies() {
    return filterCookies(cookies, keyword);
  }

  /** 隐藏值时所有复制出口都必须使用掩码数据，不能只在列表和请求头里隐藏 */
  function exportCookies() {
    if (!hideValues) return cookies;
    return cookies.map((cookie) => ({ ...cookie, value: maskCookieValue() }));
  }

  /** 与 DevTools Network 请求头里的 Cookie 行保持一致：name=value; name2=value2 */
  function cookieHeaderValue() {
    return formatCookieHeader(exportCookies());
  }

  function buildCookieLine() {
    return `Cookie: ${cookieHeaderValue()}`;
  }

  /** Authorization 行：隐藏值时同样使用固定掩码 */
  function authHeaderLine() {
    if (!authorization) return '';
    return `Authorization: ${hideValues ? maskCookieValue() : authorization}`;
  }

  async function copyAndReport(text, doneText) {
    // copyText 通过返回值表示成功与否，失败时也要给出提示
    const ok = await copyText(text);
    setHint(ok ? doneText : '复制失败，请手动选择文本复制', ok ? 'ok' : 'error');
    return ok;
  }

  async function copyAuthHeader() {
    const line = authHeaderLine();
    if (!line) return false;
    return copyAndReport(line, hideValues ? '已复制 Authorization（值已隐藏）' : '已复制 Authorization 请求头');
  }

  async function copyCookieHeader() {
    if (!cookies.length) return false;
    return copyAndReport(buildCookieLine(), hideValues ? '已复制 Cookie 请求头（值已隐藏）' : '已复制 Cookie 请求头');
  }

  /** 两行一起复制：Authorization 在前，空行自动省略 */
  async function copyBothHeaders() {
    const lines = [];
    const auth = authHeaderLine();
    if (auth) lines.push(auth);
    if (cookies.length) lines.push(buildCookieLine());
    if (!lines.length) return false;
    return copyAndReport(lines.join('\n'), hideValues ? '已复制请求头（值已隐藏）' : '已复制 Authorization 与 Cookie 请求头');
  }

  function copyWith(formatter, doneText) {
    if (!cookies.length) return Promise.resolve(false);
    return copyAndReport(formatter(exportCookies()), hideValues ? `${doneText}（值已隐藏）` : doneText);
  }

  function copyCurl() {
    if (!cookies.length && !authorization) return Promise.resolve(false);
    const extraHeaders = authorization
      ? [{ name: 'Authorization', value: hideValues ? maskCookieValue() : authorization }]
      : [];
    // 有捕获到的接口地址时优先用它，方便直接重放接口请求；否则退回当前页面地址
    const targetUrl = authUrl || pageUrl;
    return copyAndReport(
      formatCookieCurl(exportCookies(), targetUrl, extraHeaders),
      hideValues ? '已复制 curl 命令（值已隐藏）' : '已复制 curl 命令'
    );
  }

  /* --------------------------------- 渲染 ---------------------------------- */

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

  /** 没有任何数据时置灰复制按钮，避免点击后毫无反应 */
  function updateCopyState() {
    const hasCookies = cookies.length > 0;
    const hasAuth = Boolean(authorization);
    copyBothBtn.disabled = !hasCookies && !hasAuth;
    copyCurlBtn.disabled = !hasCookies && !hasAuth;
    copyJsonBtn.disabled = !hasCookies;
    copyLinesBtn.disabled = !hasCookies;
    authCopyBtn.disabled = !hasAuth;
    cookieCopyBtn.disabled = !hasCookies;
  }

  /** 两张凭据卡片：分开显示 Authorization 与 Cookie，各自可单独复制 */
  function renderCredentials() {
    const hasAuth = Boolean(authorization);
    const hasCookies = cookies.length > 0;

    authCard.hidden = !hasAuth;
    cookieCard.hidden = !hasCookies;
    authMissNote.hidden = hasAuth || !hasCookies;
    exportBox.hidden = !hasAuth && !hasCookies;

    if (hasAuth) {
      const scheme = authScheme(authorization);
      authTag.hidden = !scheme;
      // 只有 Bearer 才是令牌，Basic / Digest 等直接显示方案名，避免出现“Basic Token”这种错误措辞
      authTag.textContent = scheme ? (/^bearer$/i.test(scheme) ? `${scheme} Token` : scheme) : '';
      // 认证方案已经在标签里显示，正文只留令牌本身，避免 “Bearer” 单独占一行
      const credential = scheme ? authorization.slice(scheme.length).trim() : authorization;
      authValue.textContent = hideValues ? maskCookieValue() : credential;
      const time = authCapturedAt ? new Date(authCapturedAt).toLocaleTimeString() : '';
      authNote.textContent = time
        ? `取自最近一次接口请求（${time}）· 仅存本机内存，切页或 10 分钟后自动清除`
        : '仅存本机内存，切页或 10 分钟后自动清除';
    }

    if (hasCookies) {
      cookieCount.textContent = `${cookies.length} 条`;
      cookieValue.textContent = cookieHeaderValue();
    }

    updateCopyState();
  }

  function renderList() {
    listNode.textContent = '';
    const items = visibleCookies();
    const hasCookies = cookies.length > 0;

    renderCredentials();

    detailHead.hidden = !hasCookies;
    detailCount.textContent = hasCookies
      ? (keyword ? `匹配 ${items.length} / 共 ${cookies.length} 条` : `共 ${cookies.length} 条`)
      : '';
    // 列表筛选只影响明细展示，导出始终是全部 Cookie；把范围写在按钮旁，避免“只导出了筛选项”的误解
    exportLabel.textContent = keyword && hasCookies ? `其他格式（全部 ${cookies.length} 条）` : '其他格式';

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

    setHint('');
    listNode.append(el('div', { className: 'rb-cookie-table-head' }, [
      el('span', { text: '名称' }),
      el('span', { text: '值' })
    ]));
    for (const cookie of items) {
      listNode.append(renderCookie(cookie));
    }
  }

  function renderCookie(cookie) {
    const flags = cookieFlags(cookie);
    const valueText = hideValues ? maskCookieValue() : (cookie.value || '(空)');
    const meta = `${cookie.domain || '-'} · ${cookie.path || '/'}`;
    const expire = cookie.session
      ? '会话结束时失效'
      : (cookie.expirationDate ? new Date(cookie.expirationDate * 1000).toLocaleString() : '未知');

    const copyValueBtn = copyButton(
      async () => {
        // 每行复制的是这条 Cookie 的值本身，方便单独取出一个 token；
        // 需要 name=value 的场景用上面的「每行一条」整段复制
        if (!cookie.value && !hideValues) {
          setHint(`${cookie.name} 没有值，无需复制`, '');
          return false;
        }
        return copyAndReport(
          hideValues ? maskCookieValue() : cookie.value,
          hideValues ? `已复制 ${cookie.name} 的值（已隐藏）` : `已复制 ${cookie.name} 的值`
        );
      },
      { label: '复制', showLabel: false, variant: 'default', title: `复制 ${cookie.name} 的值` }
    );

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
      ]),
      copyValueBtn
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
    // 手动刷新或重新进入工具时恢复自动刷新，「清空当前工具」只暂停，不永久关闭
    autoRefreshPaused = false;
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
      titleNode.title = titleNode.textContent;

      if (!pageUrl) {
        originNode.textContent = '未获取到页面地址';
        originNode.title = '';
        setHint('未获取到当前标签页地址：请点击工具栏的 RuleBox 图标打开面板后重试', 'error');
        return;
      }

      originNode.textContent = pageUrl;
      originNode.title = pageUrl;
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
    if (loading || autoRefreshPaused) return;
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
        renderCredentials();
        return;
      }

      lastSignature = signature;
      cookies = list;
      if (!cookies.length) lastStatus = '';
      pageTitle = tab?.title || '';
      titleNode.textContent = pageTitle && pageTitle !== pageUrl ? pageTitle : '';
      titleNode.title = titleNode.textContent;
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
    detailHead.hidden = true;
    detailCount.textContent = '';
    authCard.hidden = true;
    authValue.textContent = '';
    authNote.textContent = '';
    authTag.hidden = true;
    cookieCard.hidden = true;
    cookieValue.textContent = '';
    cookieCount.textContent = '';
    authMissNote.hidden = true;
    exportBox.hidden = true;
    titleNode.textContent = '';
    titleNode.title = '';
    originNode.textContent = '未读取当前站点';
    originNode.title = '';
    updateCopyState();
  }

  function clear() {
    // 暂停自动刷新：否则停在 Cookie 页时，5 秒后又会把刚清空的数据读回来
    autoRefreshPaused = true;
    resetData(false);
    setHint('已清空，点击“刷新”可重新读取当前站点 Cookie');
  }

  // 初始化时先给一个空状态提示
  resetData(false);
  setHint('点击“刷新”读取当前站点 Cookie');

  // Cookie 变动即时触发（合并 500ms 内的连续变化），不必等轮询
  if (typeof chrome !== 'undefined' && chrome.cookies?.onChanged) {
    chrome.cookies.onChanged.addListener(() => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        quietTimer = 0;
        void refreshQuietly();
      }, 500);
    });
  }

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
