/**
 * RuleBox 后台 Service Worker（MV3, type: module）
 * 职责：
 * 1. 安装 / 唤醒时把深合并后的设置落盘，保证存储字段完整；
 * 2. 维护右键菜单：选中网页文本 → 写入 rb.pendingSearch 并打开面板搜索；
 * 3. 维护侧边栏可用性（跟随设置里的 features.sidePanel 开关）；
 * 4. 响应设置页的 rb:sync 消息，保持菜单 / 侧边栏与设置一致；
 * 5. 定时读取发布仓库的 manifest.json，发现新版本时写入缓存，由面板顶部横幅提示。
 *
 * 约束：本文件不得引入任何依赖 document / window 的模块，
 * 避免 Service Worker 环境下报错；只允许 chrome.* API 与纯逻辑模块。
 */

import { STORAGE_KEYS } from '../core/defaults.js';
import { indexQuakeSamples, indexShodanSamples, imageDigests } from '../core/local-match.js';
import { extractHtmlIconUrls, looksLikeImageBytes } from '../core/favicon.js';
import { getSettings, patchSettings, getItems, setItems } from '../core/storage.js';
import { translateAIBatch } from '../core/translate.js';
import { looksLikePdf, isPdfContentType } from '../core/pdf-detect.js';
import { isPrivateUrl, isPrivateHostname } from '../core/net-guard.js';
import {
  UPDATE_ALARM_NAME,
  UPDATE_CHECK_INTERVAL_MINUTES,
  UPDATE_FETCH_TIMEOUT_MS,
  UPDATE_SOURCES,
  readManifestVersion,
  compareVersions,
  isNewerVersion
} from '../core/update-check.js';
import {
  isSearchProviderId,
  getSearchProvider,
  buildProviderRequest,
  buildProviderTestRequest,
  parseProviderResponse,
  readProviderError,
  describeHttpStatus,
  sanitizeSearchError,
  normalizeQuery,
  clampPage,
  normalizePageSize,
  providerPageSize,
  PROVIDER_PROBE_SIZE
} from '../core/search-providers.js';
import {
  getLookupProvider,
  normalizeLookupHashes,
  sortLookupResults
} from '../core/hash-lookup.js';

const MENU_ID = 'rb:search-selection';
const PENDING_SEARCH_MAX = 500; // 待搜索文本长度上限，防止超长内容撑坏界面
let syncing = false;
let syncPending = false;
// 侧边栏开关的同步副本：openPanel 需要在用户手势的同步阶段读取，不能等 await getSettings()
let sidePanelEnabled = true;

/**
 * 同步右键菜单与侧边栏配置（带并发保护，防止重复 removeAll/create 打架）
 * 并发期间收到的新请求不丢弃，只置脏标记，等本轮结束后补跑一次，
 * 否则用户连续切换两个开关时，最后一次状态可能落不进菜单 / 侧边栏
 */
async function syncFeatures() {
  if (syncing) {
    syncPending = true;
    return;
  }
  syncing = true;
  try {
    do {
      syncPending = false;
      const settings = await getSettings();

      // 右键菜单：先清空再按设置重建
      await new Promise((resolve) => chrome.contextMenus.removeAll(() => resolve()));
      if (settings.features.contextMenu) {
        chrome.contextMenus.create({
          id: MENU_ID,
          title: '在 RuleBox 中搜索“%s”',
          contexts: ['selection']
        });
      }

      // 侧边栏开关：关闭后浏览器工具栏不再显示“打开侧边栏”入口
      sidePanelEnabled = Boolean(settings.features.sidePanel);
      if (chrome.sidePanel?.setOptions) {
        try {
          await chrome.sidePanel.setOptions({ enabled: Boolean(settings.features.sidePanel) });
        } catch {
          /* 个别环境不支持动态设置，忽略 */
        }
      }
    } while (syncPending);
  } catch (error) {
    console.error('[RuleBox] 同步功能开关失败', error);
  } finally {
    syncing = false;
  }
}

/* ------------------------------------------------------------------ */
/* 更新提醒                                                             */
/* ------------------------------------------------------------------ */

/** 当前安装的扩展版本 */
function getCurrentVersion() {
  try {
    return chrome.runtime.getManifest().version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 读取缓存的更新检查结果 */
async function readUpdateInfo() {
  try {
    return (await getItems(STORAGE_KEYS.updateInfo))[STORAGE_KEYS.updateInfo] || null;
  } catch {
    return null;
  }
}

/** 拉取单个发布仓库的 manifest.json；网络失败或内容异常一律返回 null */
async function fetchRemoteVersion(source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${source.manifestUrl}?t=${Date.now()}`, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal
    });
    if (!response.ok) return null;
    const version = readManifestVersion(await response.json());
    return version ? { ...source, version } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 有新版本时在工具栏图标上显示角标。
 * 面板顶部横幅只在用户打开面板时可见，角标让“有更新”在不打开面板时也能被看到；
 * 忽略当前版本后角标随之清除。
 */
async function syncUpdateBadge(info) {
  if (!chrome.action?.setBadgeText) return;
  const show = Boolean(info?.hasUpdate && info.dismissedVersion !== info.latestVersion);
  try {
    await chrome.action.setBadgeText({ text: show ? '新' : '' });
    if (show) await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  } catch {
    /* 角标失败不影响功能 */
  }
}

/**
 * 检查远端版本并写入缓存。
 * - 自动检查遵守“自动检查更新”开关；手动检查由用户主动触发，不受开关限制。
 * - 多个来源并行请求，取版本号最高的一个；全部失败时保留旧缓存，不清空已提示的信息。
 */
async function checkForUpdate({ manual = false } = {}) {
  try {
    if (!manual) {
      const settings = await getSettings();
      if (settings.features.updateCheck === false) return { ok: true, skipped: true };
    }

    const currentVersion = getCurrentVersion();
    const results = (await Promise.all(UPDATE_SOURCES.map(fetchRemoteVersion))).filter(Boolean);
    if (!results.length) {
      return manual
        ? { ok: false, error: '检查失败，请确认网络可以访问 GitHub 或 Gitee 后重试' }
        : { ok: false, silent: true, error: '更新检查失败' };
    }

    const latest = results.sort((a, b) => compareVersions(b.version, a.version))[0];
    const previous = await readUpdateInfo();
    const info = {
      latestVersion: latest.version,
      sourceId: latest.id,
      sourceLabel: latest.label,
      pageUrl: latest.pageUrl,
      currentVersion,
      hasUpdate: isNewerVersion(latest.version, currentVersion),
      // 忽略只针对某个具体版本，出现更高版本时会重新提示
      dismissedVersion: previous?.dismissedVersion || '',
      checkedAt: Date.now()
    };
    await setItems({ [STORAGE_KEYS.updateInfo]: info });
    await syncUpdateBadge(info);
    return { ok: true, ...info };
  } catch (error) {
    console.error('[RuleBox] 检查更新失败', error);
    return { ok: false, error: '检查更新失败，请稍后重试' };
  }
}

/** 忽略某个版本：只记录该版本，不关闭后续更高版本的提醒 */
async function dismissUpdate(version) {
  const info = await readUpdateInfo();
  if (!info) return { ok: true };
  const target = String(version || info.latestVersion || '').trim();
  if (!target) return { ok: true };
  const next = { ...info, dismissedVersion: target };
  await setItems({ [STORAGE_KEYS.updateInfo]: next });
  await syncUpdateBadge(next);
  return { ok: true, dismissedVersion: target };
}

/** 定时检查任务：alarm 只创建一次，浏览器重启后仍然有效 */
function ensureUpdateAlarm() {
  if (!chrome.alarms) return;
  chrome.alarms.get(UPDATE_ALARM_NAME, (alarm) => {
    if (alarm) return;
    chrome.alarms.create(UPDATE_ALARM_NAME, {
      delayInMinutes: 2,
      periodInMinutes: UPDATE_CHECK_INTERVAL_MINUTES
    });
  });
}

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === UPDATE_ALARM_NAME) void checkForUpdate();
  });
}

/**
 * 打开面板：优先侧边栏（Chrome 116+），失败时尝试弹窗，最后新标签页兜底。
 * chrome.sidePanel.open 必须在用户手势的同步阶段调用：先 await 设置或存储会丢手势，
 * 浏览器会直接拒绝，最终退化成新标签页。因此这里只读同步副本 sidePanelEnabled，
 * 不再 await getSettings()；开关状态由 syncFeatures 实时维护。
 */
function openPanel(tabId) {
  if (sidePanelEnabled && chrome.sidePanel?.open) {
    // 故意不 await：保持在右键点击的同一任务里发起；失败再走兜底
    try {
      chrome.sidePanel.open({ tabId }).catch(() => { openPanelPopup(); });
      return;
    } catch {
      /* 同步抛错（API 未就绪）时继续走兜底 */
    }
  }
  openPanelPopup();
}

/** 弹窗同样要同步发起才有手势；失败再开新标签页 */
function openPanelPopup() {
  if (chrome.action?.openPopup) {
    try {
      chrome.action.openPopup().catch(() => { void openPanelTab(); });
      return;
    } catch {
      /* 同上 */
    }
  }
  void openPanelTab();
}

async function openPanelTab() {
  await chrome.tabs.create({ url: chrome.runtime.getURL('src/popup/popup.html') });
}

// 安装 / 更新：把深合并后的设置落盘，保证旧版本配置补全新字段
chrome.runtime.onInstalled.addListener(async () => {
  try {
    // 在写锁内读取并写回，避免覆盖用户刚填好的 API Key
    await patchSettings(() => {});
  } catch (error) {
    console.error('[RuleBox] 初始化设置失败', error);
  }
  await syncFeatures();
  ensureUpdateAlarm();
  await readUpdateInfo().then(syncUpdateBadge);
  await checkForUpdate();
});

// 浏览器启动：补建定时任务并立即检查一次，保证长期不重装也能收到提醒
chrome.runtime.onStartup.addListener(() => {
  ensureUpdateAlarm();
  void readUpdateInfo().then(syncUpdateBadge);
  void checkForUpdate();
});

// Service Worker 每次被唤醒都同步一次，保证菜单 / 侧边栏与存储设置一致
void syncFeatures();

const SEARCH_TIMEOUT_MS = 20000;
const SEARCH_MAX_PROVIDERS = 7;

/**
 * 单个平台的检索请求。
 * 统一在 Service Worker 内发起：扩展已在 manifest 里声明对应 host 权限，
 * 不受页面 CORS 限制，也避免把 API Key 暴露给页面侧脚本。
 */
async function searchOneProvider(providerId, { query, page, size }, apiKey) {
  const provider = getSearchProvider(providerId);
  if (!provider) throw new Error('不支持的查询平台');
  if (!apiKey) throw new Error(`${provider.name} 未配置 API Key`);

  const data = await fetchProviderJson(buildProviderRequest(providerId, { query, page, size, apiKey }));
  const result = parseProviderResponse(providerId, data);
  if (providerId === 'shodan') await indexShodanSamples(result.items, data.matches);
  if (providerId === 'quake') await indexQuakeSamples(result.items, Array.isArray(data.data) ? data.data : []);
  return result;
}

/** 发起平台请求并解析 JSON；统一处理超时、非 2xx 与错误信息 */
async function fetchProviderJson(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store'
    });

    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      throw new Error(`返回内容不是 JSON（HTTP ${response.status}）`);
    }

    if (!response.ok) {
      throw new Error(readProviderError(data) || describeHttpStatus(response.status));
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('请求超时，请稍后重试或减少每页数量');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 测试连接冷却：同一平台 3 秒内只允许测一次，避免误触反复消耗额度 */
const TEST_COOLDOWN_MS = 3000;
const lastTestAt = new Map();

/**
 * 测试平台连接：Key 只从本地设置读取，不接受消息体传入，
 * 防止任意页面伪造消息探测或校验他人的 Key。
 *
 * 额度策略（最小探测原则）：
 * - FOFA / Shodan 先走平台账号信息接口，只验证 Key，不发起检索、不扣查询额度；
 * - 其余平台没有稳定的账号接口，退化为一页最小检索，条数见 PROVIDER_PROBE_SIZE；
 * - 同一平台 3 秒冷却，避免误触反复消耗。
 */
async function handleCyberTest(message, sender) {
  // 任何异常都必须回一条响应，否则消息端口提前关闭，设置页只能看到“后台无响应”
  try {
    if (!sender || sender.id !== chrome.runtime.id) {
      return { ok: false, error: '请求来源校验失败' };
    }

    const providerId = String(message?.provider || '');
    if (!isSearchProviderId(providerId)) return { ok: false, error: '不支持的查询平台' };
    const provider = getSearchProvider(providerId);

    const now = Date.now();
    if (now - (lastTestAt.get(providerId) || 0) < TEST_COOLDOWN_MS) {
      return { ok: false, error: '操作过于频繁，请稍后再试' };
    }
    lastTestAt.set(providerId, now);

    const settings = await getSettings();
    const apiKey = String(settings.search?.providers?.[providerId]?.apiKey || '').trim();
    if (!apiKey) return { ok: false, error: `请先填写 ${provider.name} 的 API Key` };

    try {
      const accountRequest = buildProviderTestRequest(providerId, apiKey);
      if (accountRequest) {
        const data = await fetchProviderJson(accountRequest);
        const error = readProviderError(data);
        if (error) throw new Error(error);
        return { ok: true, mode: 'account' };
      }

      // 没有账号信息接口的平台：用一次最小检索验证端点与 Key。
      // 平台按条数或调用次数计额度，这里只取最小合法条数（见 PROVIDER_PROBE_SIZE），
      // 且已有 3 秒冷却，避免误触反复消耗。
      const probeSize = PROVIDER_PROBE_SIZE[providerId] || 1;
      const data = await fetchProviderJson(
        buildProviderRequest(providerId, { query: provider.placeholder, page: 1, size: probeSize, apiKey })
      );
      const parsed = parseProviderResponse(providerId, data);
      return { ok: true, mode: 'search', total: parsed.total, size: probeSize };
    } catch (error) {
      return { ok: false, error: sanitizeSearchError(error?.message, apiKey) };
    }
  } catch (error) {
    return { ok: false, error: sanitizeSearchError(error?.message) };
  }
}

/**
 * 聚合查询：同一语法并行请求用户勾选的多个平台。
 * 任何单个平台失败都不影响其他平台，结果里逐平台返回 ok / error。
 */
async function handleCyberSearch(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id) {
    return { ok: false, error: '请求来源校验失败' };
  }

  const query = normalizeQuery(message?.query);
  if (!query) return { ok: false, error: '请输入查询语法' };

  const requested = Array.isArray(message?.providers) ? message.providers : [];
  const providers = Array.from(new Set(requested.filter(isSearchProviderId))).slice(0, SEARCH_MAX_PROVIDERS);
  if (!providers.length) return { ok: false, error: '请至少选择一个查询平台' };

  const page = clampPage(message?.page);
  const size = normalizePageSize(message?.size);

  try {
    const settings = await getSettings();
    if (settings.search?.enabled === false) {
      return { ok: false, error: '聚合查询已在设置中关闭' };
    }

    const results = await Promise.all(providers.map(async (providerId) => {
      const apiKey = String(settings.search?.providers?.[providerId]?.apiKey || '').trim();
      // 固定条数的平台（Shodan）按真实每页条数回传，前端据此判断是否还有下一页
      const actualSize = providerPageSize(providerId, size);
      try {
        const data = await searchOneProvider(providerId, { query, page, size }, apiKey);
        return {
          provider: providerId,
          ok: true,
          total: data.total,
          items: data.items,
          quota: data.quota || '',
          page,
          size: actualSize
        };
      } catch (error) {
        return {
          provider: providerId,
          ok: false,
          error: sanitizeSearchError(error?.message, apiKey),
          page,
          size: actualSize
        };
      }
    }));

    return { ok: true, query, page, size, results, at: Date.now() };
  } catch (error) {
    return { ok: false, error: sanitizeSearchError(error?.message) };
  }
}

const LOOKUP_TIMEOUT_MS = 30000;
const LOOKUP_COOLDOWN_MS = 2000;
const LOOKUP_MAX = 20;
const LOOKUP_PER_HASH_DELAY_MS = 250;
let lastLookupAt = 0;

/** 错误信息脱敏：去掉可能被平台回显的 Key，并限制长度 */
function sanitizeLookupError(message, apiKey) {
  let text = String(message || '请求失败').trim().slice(0, 200);
  if (apiKey) text = text.split(apiKey).join('***');
  return text || '请求失败';
}

/** 发出一次反查请求，返回原始响应文本（超时与 HTTP 错误统一抛出） */
async function fetchLookupRaw(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store'
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(describeHttpStatus(response.status));
    return raw;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('请求超时，请稍后重试');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 按平台声明的响应类型解析：JSON 平台先解析成对象，HTML 平台直接交给适配器 */
function parseLookupPayload(provider, raw, hash) {
  if (provider.responseType === 'text') {
    return provider.parseResponse(raw, hash);
  }
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error('平台返回内容不是 JSON');
  }
  return provider.parseResponse(data);
}

/**
 * 哈希反查：Key 只从本地设置读取，不接受消息体传入。
 * 免费平台（如 gromweb）开箱即用；需要 Key 的平台必须先在设置中启用并配置 Key。
 */
async function handleHashLookup(message, sender) {
  try {
    if (!sender || sender.id !== chrome.runtime.id) {
      return { ok: false, error: '请求来源校验失败' };
    }

    const settings = await getSettings();
    const config = settings.tools?.lookup || {};
    const provider = getLookupProvider(String(message?.provider || config.provider || 'gromweb'));
    const needsKey = provider.requiresKey !== false;
    const apiKey = needsKey ? String(config.providers?.[provider.id]?.apiKey || '').trim() : '';

    if (needsKey) {
      if (config.enabled !== true) {
        return { ok: false, error: '哈希反查未启用，请先在设置中开启' };
      }
      if (!apiKey) return { ok: false, error: `请先填写 ${provider.name} 的 API Key` };
    }

    const normalized = normalizeLookupHashes(message?.hashes);
    if (!normalized.hashes.length) return { ok: false, error: '请输入至少一个合法的哈希' };

    const limit = Math.min(LOOKUP_MAX, provider.batchLimit || LOOKUP_MAX);
    const selected = normalized.hashes.slice(0, limit);

    const now = Date.now();
    if (now - lastLookupAt < LOOKUP_COOLDOWN_MS) {
      return { ok: false, error: '操作过于频繁，请稍后再试' };
    }

    const granted = await chrome.permissions.contains({ origins: [`${provider.origin}/*`] });
    if (!granted) {
      return {
        ok: false,
        error: '当前无法访问该平台域名，请重新加载扩展后重试',
        needPermission: true,
        provider: provider.id
      };
    }
    // 真正发起请求时才计入冷却，避免用户补授权后立刻重试被误拦
    lastLookupAt = now;

    let results = [];
    if (provider.perHash) {
      // 逐条查询：单条失败只标记该条，不影响其他哈希；
      // 免费站点对连续请求较敏感，条与条之间留一点间隔。
      for (const [index, hash] of selected.entries()) {
        if (index > 0) {
          await new Promise((resolve) => setTimeout(resolve, LOOKUP_PER_HASH_DELAY_MS));
        }
        if (typeof provider.supports === 'function' && !provider.supports(hash)) {
          results.push({
            hash,
            found: false,
            plaintext: '',
            algorithm: '',
            error: `${provider.name} 仅支持 32 位 MD5`
          });
          continue;
        }
        try {
          const raw = await fetchLookupRaw(provider.buildRequest([hash], apiKey));
          results.push(...parseLookupPayload(provider, raw, hash));
        } catch (error) {
          results.push({
            hash,
            found: false,
            plaintext: '',
            algorithm: '',
            error: sanitizeLookupError(error?.message, apiKey)
          });
        }
      }
    } else {
      try {
        const raw = await fetchLookupRaw(provider.buildRequest(selected, apiKey));
        results = parseLookupPayload(provider, raw);
      } catch (error) {
        return { ok: false, error: sanitizeLookupError(error?.message, apiKey) };
      }
    }

    return {
      ok: true,
      provider: provider.id,
      results: sortLookupResults(results, selected),
      submitted: selected.length,
      truncated: normalized.hashes.length > selected.length
    };
  } catch (error) {
    return { ok: false, error: sanitizeLookupError(error?.message) };
  }
}

/* ------------------------------------------------------------------ */
/* 请求头捕获（仅 Authorization）                                       */
/* ------------------------------------------------------------------ */

const AUTH_CAPTURE_TTL_MS = 10 * 60 * 1000;
const AUTH_VALUE_MAX = 8192;
const AUTH_STORAGE_PREFIX = 'rb:auth:';

function authStorageKey(tabId) {
  return `${AUTH_STORAGE_PREFIX}${tabId}`;
}

function isHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

/**
 * 标签页当前顶层页面的主机名。
 * 用来把 Authorization 捕获限制在“当前站点同主机”的请求内：之前是全站 XHR 全量落库，
 * 虽然读取时会按标签页域名再过滤，但存储里已经留下了其他站点的令牌，与隐私声明不符。
 */
const tabHosts = new Map();

function rememberTabHost(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    tabHosts.set(tabId, new URL(url).host);
  } catch {
    tabHosts.delete(tabId);
  }
}

if (chrome.webRequest?.onBeforeRequest) {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details?.type === 'main_frame') rememberTabHost(details.tabId, details.url);
    },
    { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] }
  );
}

/**
 * 只记录与当前标签页同主机、且带 Authorization 的 XHR / fetch 请求，按标签页覆盖保存最近一条。
 * 数据放在 storage.session（浏览器会话内存），不落盘、不联网、不上传；
 * 页面顶层导航或标签页关闭时删除，读取时再校验有效期与域名。
 */
if (chrome.webRequest?.onBeforeSendHeaders) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        if (!details || details.tabId < 0) return;
        if (details.type !== 'xmlhttprequest') return;
        if (!isHttpUrl(details.url)) return;
        const host = new URL(details.url).host;
        // 只认当前标签页所在主机的接口请求，跨站 / 第三方域名的令牌一律不落库
        if (!host || tabHosts.get(details.tabId) !== host) return;
        const headers = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
        const auth = headers.find((header) => String(header?.name || '').toLowerCase() === 'authorization');
        const value = String(auth?.value || '').trim();
        if (!value || value.length > AUTH_VALUE_MAX) return;
        const record = {
          authorization: value,
          url: details.url,
          host,
          at: Date.now()
        };
        // 单条请求写入失败不影响页面本身
        void chrome.storage.session.set({ [authStorageKey(details.tabId)]: record }).catch(() => {});
      } catch {
        /* 单条请求解析失败直接跳过 */
      }
    },
    { urls: ['http://*/*', 'https://*/*'], types: ['xmlhttprequest'] },
    ['requestHeaders', 'extraHeaders']
  );
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo?.url) rememberTabHost(tabId, changeInfo.url);
    // 顶层导航后旧令牌已失效，立即清理，避免面板展示上一个页面的 Authorization
    if (changeInfo?.status === 'loading') {
      void chrome.storage.session.remove(authStorageKey(tabId)).catch(() => {});
    }
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabHosts.delete(tabId);
    void chrome.storage.session.remove(authStorageKey(tabId)).catch(() => {});
  });
}

/** 读取指定标签页最近捕获的 Authorization，供 Cookie 工具展示与复制 */
async function handleRequestHeaders(message, sender) {
  try {
    if (!sender || sender.id !== chrome.runtime.id) {
      return { ok: false, error: '请求来源校验失败' };
    }
    const tabId = Number(message?.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, error: '无效的标签页' };

    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url || !isHttpUrl(tab.url)) {
      return { ok: false, error: '当前页面不支持读取请求头' };
    }

    const key = authStorageKey(tabId);
    const record = (await chrome.storage.session.get(key))[key];
    if (!record) return { ok: true, found: false };

    if (Date.now() - Number(record.at || 0) > AUTH_CAPTURE_TTL_MS) {
      await chrome.storage.session.remove(key);
      return { ok: true, found: false, expired: true };
    }
    // 只返回与当前页面同域的记录，避免把其他站点的令牌带到这个页面
    if (record.host !== new URL(tab.url).host) return { ok: true, found: false };

    return {
      ok: true,
      found: true,
      authorization: String(record.authorization || ''),
      url: String(record.url || ''),
      capturedAt: Number(record.at || 0)
    };
  } catch {
    return { ok: false, error: '读取请求头失败' };
  }
}

/* ---------------- 整页翻译（网页） ---------------- */

const PAGE_TRANSLATE_MAX_TEXTS = 20;
const PAGE_TRANSLATE_MAX_CHARS = 8000;

/**
 * 整页翻译的 AI 通道。
 * 内容脚本不能用扩展模块，也不该把 API Key 留在页面上下文里，
 * 所以请求统一回到后台发出；只接受本扩展内容脚本的消息。
 */
async function handlePageTranslate(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id) return { ok: false, error: '请求来源校验失败' };
  const texts = Array.isArray(message?.texts) ? message.texts.map((text) => String(text || '')) : [];
  if (!texts.length || texts.length > PAGE_TRANSLATE_MAX_TEXTS) return { ok: false, error: '文本数量不合法' };
  if (texts.some((text) => text.length > PAGE_TRANSLATE_MAX_CHARS)) return { ok: false, error: '单段文本过长' };

  const settings = await getSettings();
  if (!settings.ai.enabled) return { ok: false, error: 'AI 精翻未启用，可在设置页开启' };
  try {
    const result = await translateAIBatch({ settings, texts });
    return { ok: true, texts: result };
  } catch (error) {
    return { ok: false, error: String(error?.message || 'AI 翻译失败'), code: String(error?.code || '') };
  }
}

/* ---------------- 图片文字识别（离线 OCR） ---------------- */

const OCR_DOCUMENT_PATH = 'src/offscreen/ocr.html';
const OCR_TIMEOUT_MS = 90000;
const OCR_IDLE_ALARM = 'rb:ocr-idle';
const OCR_IDLE_MINUTES = 5;
/** 图片源长度上限：本地图片以 data URL 传入，超长直接拒绝，避免消息体过大 */
const OCR_SOURCE_MAX = 24 * 1024 * 1024;

let ocrDocumentPromise = null;
let ocrBusy = 0;

/** 识别页是否已经在运行（Chrome 116+ 提供 hasDocument） */
async function hasOcrDocument() {
  try {
    if (typeof chrome.offscreen?.hasDocument === 'function') return Boolean(await chrome.offscreen.hasDocument());
  } catch {
    /* 查不到就按未创建处理，创建时会再兜一次 */
  }
  return false;
}

/** 按需创建离屏识别页；并发调用共用同一次创建，避免“只允许一个离屏页”的报错 */
async function ensureOcrDocument() {
  if (!chrome.offscreen?.createDocument) throw new Error('当前浏览器版本不支持离线文字识别');
  if (await hasOcrDocument()) return;
  if (!ocrDocumentPromise) {
    ocrDocumentPromise = chrome.offscreen
      .createDocument({
        url: OCR_DOCUMENT_PATH,
        reasons: ['WORKERS'],
        justification: '在本机离线识别图片中的文字，图片不离开本机'
      })
      .catch(async (error) => {
        // 并发创建时第二次会报“已存在”，复查一次即可放行
        if (await hasOcrDocument()) return;
        throw error;
      })
      .finally(() => {
        ocrDocumentPromise = null;
      });
  }
  await ocrDocumentPromise;
}

/** 识别引擎占用内存较多，闲置一段时间后关闭识别页，下次用到再按需创建 */
function scheduleOcrIdleClose() {
  if (!chrome.alarms?.create) return;
  chrome.alarms.create(OCR_IDLE_ALARM, { when: Date.now() + OCR_IDLE_MINUTES * 60 * 1000 });
}

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name !== OCR_IDLE_ALARM) return;
    if (ocrBusy > 0) return;
    void (async () => {
      if (await hasOcrDocument()) await chrome.offscreen.closeDocument().catch(() => {});
    })();
  });
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** 消息来源标签页的主机名（扩展页面没有 tab.url，返回空串） */
function senderHost(sender) {
  try {
    return sender?.tab?.url ? new URL(sender.tab.url).host : '';
  } catch {
    return '';
  }
}

/**
 * 只允许网络图片与本地图片数据；其他协议一律拒绝，避免被用来探测本机资源。
 * 本机 / 内网图片额外要求与来源标签页同主机：离屏页是用扩展权限抓图的，
 * 不限制就等于给任意网页开了一个读取内网图片的通道。
 */
function normalizeOcrSource(value, allowedHost = '') {
  const text = String(value || '').trim();
  if (!text) return null;
  if (text.length > OCR_SOURCE_MAX) return null;
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(text)) return text;
  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      if (!parsed.host) return null;
      if (isPrivateHostname(parsed.hostname) && parsed.host !== allowedHost) return null;
      return text;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 把识别请求转给离屏页。
 * 刚创建离屏页时脚本可能还没注册好监听，消息会报“接收端不存在”，
 * 这里短暂重试几次，避免用户第一次点识别就失败。
 */
async function sendOcrRun(source) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const result = await chrome.runtime.sendMessage({ type: 'rb:ocr-run', source });
      if (result) return result;
    } catch (error) {
      lastError = error;
      if (!/Receiving end does not exist|Could not establish connection/i.test(String(error?.message || ''))) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (lastError) throw lastError;
  return null;
}

/**
 * 图片文字识别。
 * 真正的识别在离屏页里跑（页面 CSP 管不到、不怕面板关闭），
 * 这里只做校验、转发与超时兜底；图片与识别结果都不落盘。
 */
async function handleOcrImage(message, sender) {
  try {
    if (!sender || sender.id !== chrome.runtime.id) {
      return { ok: false, error: '请求来源校验失败' };
    }
    const source = normalizeOcrSource(message?.source, senderHost(sender));
    if (!source) {
      return {
        ok: false,
        error: isPrivateUrl(message?.source)
          ? '出于安全考虑，不识别本机或内网地址的图片'
          : '图片地址不合法，或图片体积过大'
      };
    }

    await ensureOcrDocument();
    ocrBusy += 1;
    scheduleOcrIdleClose();
    try {
      const result = await withTimeout(sendOcrRun(source), OCR_TIMEOUT_MS, '文字识别超时，请稍后重试');
      if (!result) return { ok: false, error: '识别没有返回结果，请稍后重试' };
      return result;
    } finally {
      ocrBusy -= 1;
    }
  } catch (error) {
    const text = String(error?.message || '');
    if (/Receiving end does not exist|Could not establish connection/i.test(text)) {
      return { ok: false, error: '识别服务未就绪，请重试' };
    }
    if (/超时/.test(text)) return { ok: false, error: text };
    return { ok: false, error: '文字识别失败，请稍后重试' };
  }
}

/* ------------------------------------------------------------------ */
/* 当前标签是不是 PDF                                                   */
/* ------------------------------------------------------------------ */

const PDF_DETECT_TTL_MS = 5 * 60 * 1000;
const PDF_DETECT_TIMEOUT_MS = 8000;
// 地址 → 判定结果，避免用户反复点按钮时重复探测
const pdfDetectCache = new Map();

/**
 * 探测地址实际返回的内容类型。
 * 只读到响应头与首块数据就取消下载，不会把整份 PDF 拉下来；
 * 超时或网络失败返回 ok:false，由调用方按普通网页继续处理。
 */
async function detectPdf(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return { ok: false };
  }
  if (!/^https?:$/.test(parsed.protocol)) return { ok: false };
  // 回环 / 内网地址不探测：这一步会用扩展身份发起 GET，
  // 不加限制就成了从任意网页探测本机与内网服务的跳板；跳过后期望落回“按普通网页注入”，
  // 注入失败时仍会进入阅读页，由阅读页做显式确认。
  if (isPrivateUrl(url)) return { ok: false, private: true };

  const cached = pdfDetectCache.get(url);
  if (cached && Date.now() - cached.at < PDF_DETECT_TTL_MS) {
    return { ok: true, isPdf: cached.isPdf };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PDF_DETECT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1023' },
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal
    });
    const contentType = response.headers.get('content-type') || '';
    let head = null;
    if (response.body) {
      if (isPdfContentType(contentType)) {
        // 类型已经明确，直接掐断，不下载正文
        try {
          await response.body.cancel();
        } catch {
          /* 已结束的流取消会抛错，忽略 */
        }
      } else {
        const reader = response.body.getReader();
        const chunk = await reader.read();
        head = chunk?.value || null;
        try {
          await reader.cancel();
        } catch {
          /* 同上 */
        }
      }
    }

    const isPdf = looksLikePdf({ contentType, head });
    pdfDetectCache.set(url, { isPdf, at: Date.now() });
    if (pdfDetectCache.size > 50) {
      const oldest = pdfDetectCache.keys().next().value;
      pdfDetectCache.delete(oldest);
    }
    return { ok: true, isPdf };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* 当前页站点图标摘要补算                                               */
/* ------------------------------------------------------------------ */

const FAVICON_MAX_URLS = 12;
const FAVICON_CONCURRENCY = 4;
const FAVICON_REDIRECT_LIMIT = 3;
const FAVICON_PAGE_TIMEOUT_MS = 4500;
const FAVICON_ICON_TIMEOUT_MS = 3500;
const FAVICON_PAGE_MAX_BYTES = 256 * 1024;
const FAVICON_ICON_MAX_BYTES = 512 * 1024;
const FAVICON_SUCCESS_TTL_MS = 30 * 60 * 1000;
const FAVICON_FAILURE_TTL_MS = 2 * 60 * 1000;
const FAVICON_CACHE_MAX = 300;
const faviconCache = new Map();

/** 仅允许可公开访问的 http(s) 地址，拒绝本机、内网与带凭证的地址 */
function normalizeFetchableUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 2048) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || parsed.username || parsed.password) return '';
    if (isPrivateUrl(parsed.href) || isPrivateHostname(parsed.hostname)) return '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return '';
  }
}

async function readGuardedResponse(response, maxBytes, finalUrl) {
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    try { await response.body?.cancel(); } catch { /* 忽略取消异常 */ }
    throw new Error('large');
  }
  const chunks = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略取消异常 */ }
        throw new Error('large');
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, contentType, finalUrl };
}

/**
 * 带重定向校验的受限 GET：优先手工逐跳检查地址，限制总超时与响应体积。
 * 浏览器对 manual 重定向只返回不透明响应（读不到 Location），此时回退为自动跟随，
 * 并在读取正文前按最终地址重新校验，确保不会处理内网或本机响应。
 * 返回最终地址，供相对路径图标按最终页面地址解析。
 */
async function fetchGuardedBytes(url, { timeoutMs, maxBytes, accept }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = normalizeFetchableUrl(url);
    if (!current) throw new Error('blocked');
    const baseInit = {
      method: 'GET',
      headers: accept ? { Accept: accept } : {},
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal
    };
    for (let hop = 0; hop <= FAVICON_REDIRECT_LIMIT; hop += 1) {
      const response = await fetch(current, { ...baseInit, redirect: 'manual' });
      if (response.type === 'opaqueredirect' || response.status === 0) {
        try { await response.body?.cancel(); } catch { /* 忽略取消异常 */ }
        const followed = await fetch(current, { ...baseInit, redirect: 'follow' });
        const finalUrl = normalizeFetchableUrl(followed.url);
        if (!finalUrl) {
          try { await followed.body?.cancel(); } catch { /* 忽略取消异常 */ }
          throw new Error('blocked');
        }
        if (!followed.ok) {
          try { await followed.body?.cancel(); } catch { /* 忽略取消异常 */ }
          throw new Error('status');
        }
        return await readGuardedResponse(followed, maxBytes, finalUrl);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        try { await response.body?.cancel(); } catch { /* 忽略取消异常 */ }
        if (!location || hop === FAVICON_REDIRECT_LIMIT) throw new Error('redirect');
        current = normalizeFetchableUrl(new URL(location, current).href);
        if (!current) throw new Error('blocked');
        continue;
      }
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* 忽略取消异常 */ }
        throw new Error('status');
      }
      return await readGuardedResponse(response, maxBytes, current);
    }
    throw new Error('redirect');
  } finally {
    clearTimeout(timer);
  }
}

/** 读取页面 HTML 的图标候选，下载首个有效图片并计算 SHA-256 / MD5 / MMH3 */
async function fetchSiteIconDigests(pageUrl) {
  const clean = normalizeFetchableUrl(pageUrl);
  if (!clean) return null;
  const cached = faviconCache.get(clean);
  if (cached) {
    const ttl = cached.digests ? FAVICON_SUCCESS_TTL_MS : FAVICON_FAILURE_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.digests;
  }

  let digests = null;
  try {
    const page = await fetchGuardedBytes(clean, {
      timeoutMs: FAVICON_PAGE_TIMEOUT_MS,
      maxBytes: FAVICON_PAGE_MAX_BYTES,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1'
    });
    const type = page.contentType;
    if (type && !/text\/html|application\/xhtml\+xml/i.test(type)) throw new Error('not-html');
    const html = new TextDecoder('utf-8', { fatal: false }).decode(page.bytes);
    for (const candidate of extractHtmlIconUrls(html, page.finalUrl)) {
      try {
        const icon = await fetchGuardedBytes(candidate, {
          timeoutMs: FAVICON_ICON_TIMEOUT_MS,
          maxBytes: FAVICON_ICON_MAX_BYTES,
          accept: 'image/*,*/*;q=0.8'
        });
        // 部分站点对任意路径返回 200 HTML，必须按类型与文件头拦截
        if (/^text\/|html/i.test(icon.contentType)) continue;
        if (!looksLikeImageBytes(icon.bytes)) continue;
        digests = await imageDigests(icon.bytes);
        if (digests) break;
      } catch {
        /* 单个候选失败继续下一个 */
      }
    }
  } catch {
    digests = null;
  }

  faviconCache.set(clean, { at: Date.now(), digests });
  if (faviconCache.size > FAVICON_CACHE_MAX) {
    const oldest = faviconCache.keys().next().value;
    if (oldest !== undefined) faviconCache.delete(oldest);
  }
  return digests;
}

/** 按批补算当前页站点图标摘要；单条失败静默忽略，不影响其他记录 */
async function handleFaviconDigests(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id) {
    return { ok: false, error: '请求来源校验失败' };
  }
  const raw = Array.isArray(message?.urls) ? message.urls : [];
  const targets = [];
  const seen = new Set();
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const key = value.trim().slice(0, 2048);
    const clean = normalizeFetchableUrl(key);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    targets.push({ key, clean });
    if (targets.length >= FAVICON_MAX_URLS) break;
  }
  if (!targets.length) return { ok: true, items: [], failed: 0 };

  const items = [];
  let failed = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const { key, clean } = targets[cursor++];
      const digests = await fetchSiteIconDigests(clean);
      if (digests) items.push({ url: key, digests });
      else failed += 1;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(FAVICON_CONCURRENCY, targets.length) }, () => worker())
  );
  return { ok: true, items, failed };
}

// 设置页修改开关后发来 rb:sync，同步菜单与侧边栏；面板发起测绘查询时走 rb:cyber-search
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'rb:sync') {
    void syncFeatures();
    return;
  }
  if (message?.type === 'rb:check-update') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '请求来源校验失败' });
      return;
    }
    void checkForUpdate({ manual: message?.manual === true }).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:dismiss-update') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '请求来源校验失败' });
      return;
    }
    void dismissUpdate(message?.version).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:cyber-search') {
    // 返回 true 保持消息通道，等待异步结果
    void handleCyberSearch(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:cyber-test') {
    void handleCyberTest(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:hash-lookup') {
    void handleHashLookup(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:request-headers') {
    void handleRequestHeaders(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:detect-pdf') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '请求来源校验失败' });
      return;
    }
    void detectPdf(message?.url).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:page-translate') {
    void handlePageTranslate(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:page-translate-cleanup') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || tabId < 0) return;
    // 整页翻译关闭时把注入的样式表一并移除，避免样式长期留在页面上
    void chrome.scripting
      .removeCSS({ target: { tabId }, files: ['src/content/page-translate.css'] })
      .catch(() => {});
    return;
  }
  if (message?.type === 'rb:ocr-image') {
    void handleOcrImage(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:favicon-digests') {
    void handleFaviconDigests(message, sender).then(sendResponse);
    return true;
  }
});

// 右键菜单：写入待搜索关键词，再打开面板（popup 初始化时读取，侧边栏已打开时由 storage 监听消费）
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab?.id) return;
  const text = String(info.selectionText || '').trim().slice(0, PENDING_SEARCH_MAX);
  if (!text) return;
  // 打开与写入同时发起：先 await 写入会丢掉用户手势，sidePanel.open 被拒后只能开新标签页。
  // 面板在初始化与 storage 变更两处消费 rb.pendingSearch，两种先后顺序都不会丢。
  void setItems({ [STORAGE_KEYS.pendingSearch]: text }).catch((error) => {
    console.error('[RuleBox] 写入待搜索关键词失败', error);
  });
  openPanel(tab.id);
});
