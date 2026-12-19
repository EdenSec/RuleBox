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
import { analyzeUrl, analyzePageFeatures } from '../core/phish-detect.js';
import {
  normalizeTrustedHost,
  sanitizeTrustedHosts,
  matchTrustedHost,
  addTrustedHost,
  sanitizePageFeatures,
  buildGuardVerdict,
  shouldWarnVerdict,
  badgeForVerdict
} from '../core/tab-guard.js';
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
// 更新角标是否显示：自动页面检测需要按标签页覆盖角标，风险消失时回退到这个全局状态
let updateBadgeVisible = false;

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
  updateBadgeVisible = show;
  try {
    await chrome.action.setBadgeText({ text: show ? '新' : '' });
    if (show) await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  } catch {
    /* 角标失败不影响功能 */
  }
  await refreshAllTabBadges();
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
  await syncPhishGuard();
});

// 浏览器启动：补建定时任务并立即检查一次，保证长期不重装也能收到提醒
chrome.runtime.onStartup.addListener(() => {
  ensureUpdateAlarm();
  void readUpdateInfo().then(syncUpdateBadge);
  void checkForUpdate();
  void syncPhishGuard();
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
    if (changeInfo?.url) {
      rememberTabHost(tabId, changeInfo.url);
      clearPhishVerdict(tabId);
      scheduleAutoPhishScan(tabId);
    }
    // 顶层导航后旧令牌已失效，立即清理，避免面板展示上一个页面的 Authorization
    if (changeInfo?.status === 'loading') {
      void chrome.storage.session.remove(authStorageKey(tabId)).catch(() => {});
    }
    if (changeInfo?.status === 'complete') {
      scheduleAutoPhishScan(tabId, { force: true });
    }
  });
}

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    const tabId = Number(activeInfo?.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) return;
    scheduleAutoPhishScan(tabId, { delay: 0 });
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabHosts.delete(tabId);
    dropPhishTab(tabId);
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

/* ------------------------------------------------------------------ */
/* 安全检测：跳转展开、页面特征提取、VirusTotal 信誉查询                  */
/* ------------------------------------------------------------------ */

const EXPAND_TIMEOUT_MS = 12000;
const EXPAND_MAX_BYTES = 65536;
const VT_TIMEOUT_MS = 15000;
const VT_API_BASE = 'https://www.virustotal.com/api/v3';
const VT_ENGINE_LIMIT = 8;

/** 带 sender 校验的统一入口包装：任何异常都转成脱敏错误，不泄漏 Key */
function guardSender(sender) {
  return Boolean(sender && sender.id === chrome.runtime.id);
}

/** URL 安全的 Base64（无 padding），VirusTotal 的 URL / 文件 ID 规范要求 */
function toBase64Url(value) {
  const bytes = new TextEncoder().encode(String(value || ''));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 从 HTML 或脚本片段里提取可能的跳转目标（meta refresh / location 赋值），找不到返回空串 */
function extractHtmlRedirect(html, baseUrl) {
  const text = typeof html === 'string' ? html.slice(0, EXPAND_MAX_BYTES) : '';
  if (!text) return '';
  const patterns = [
    /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url\s*=\s*([^"';\s>]+)/i,
    /content\s*=\s*["'][^"']*url\s*=\s*([^"';\s>]+)["'][^>]*http-equiv\s*=\s*["']?refresh/i,
    /(?:window\.|document\.)?location\.(?:href\s*=|replace\s*\(\s*|assign\s*\(\s*)["']([^"']+)["']/i,
    /(?:window\.|document\.)?location\s*=\s*["']([^"']+)["']/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match || !match[1]) continue;
    const decoded = match[1].replace(/&amp;/gi, '&').trim();
    if (!decoded || /^javascript:/i.test(decoded)) continue;
    try {
      const resolved = normalizeFetchableUrl(new URL(decoded, baseUrl).href);
      if (resolved) return resolved;
    } catch {
      /* 继续尝试下一个规则 */
    }
  }
  return '';
}

/** 展开搜索跳转 / 短链：仅允许公网 http(s)，限制跳转与响应体积，不返回页面正文 */
async function handleExpandUrl(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const target = normalizeFetchableUrl(String(message?.url || '').trim().slice(0, 2048));
  if (!target) return { ok: false, error: '仅支持展开公网 http(s) 链接' };
  try {
    const response = await fetchGuardedBytes(target, {
      timeoutMs: EXPAND_TIMEOUT_MS,
      maxBytes: EXPAND_MAX_BYTES,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.2'
    });
    let finalUrl = response.finalUrl || target;
    if (/^text\/|html/i.test(response.contentType || '')) {
      const html = new TextDecoder('utf-8', { fatal: false }).decode(response.bytes);
      const redirect = extractHtmlRedirect(html, finalUrl);
      if (redirect && redirect !== finalUrl) finalUrl = redirect;
    }
    return { ok: true, finalUrl };
  } catch (error) {
    const reason = String(error?.message || '');
    if (reason === 'blocked') return { ok: false, error: '目标地址被拦截或指向内网，已停止展开' };
    if (reason === 'large') return { ok: false, error: '目标响应体积过大，已停止展开' };
    if (reason === 'redirect') return { ok: false, error: '跳转次数过多，已停止展开' };
    if (reason === 'status') return { ok: false, error: '目标站点返回错误状态，无法展开' };
    return { ok: false, error: '展开失败，目标站点无法访问或已超时' };
  }
}

/** 注入到页面上下文执行的采集函数：必须自包含，不能引用扩展作用域变量 */
function collectPageFeatures(mode) {
  const cleanText = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const isHttp = (href) => /^https?:\/\//i.test(String(href || ''));
  if (mode === 'search') {
    const selectors = [
      '#b_results li.b_algo h2 a',
      '#content_left h3 a',
      '#search a h3',
      '.result__a',
      'a[data-testid="result-title-a"]'
    ];
    const seen = new Set();
    const items = [];
    for (const selector of selectors) {
      for (const anchor of document.querySelectorAll(selector)) {
        const href = String(anchor.href || '');
        if (!isHttp(href) || seen.has(href)) continue;
        seen.add(href);
        items.push({
          title: cleanText(anchor.innerText || anchor.textContent || anchor.getAttribute('title'), 160),
          href: href.slice(0, 2048)
        });
        if (items.length >= 30) return items;
      }
    }
    return items;
  }
  const links = [];
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = String(anchor.href || '');
    if (!isHttp(href)) continue;
    links.push({
      href: href.slice(0, 2048),
      text: cleanText(anchor.innerText || anchor.textContent, 120)
    });
    if (links.length >= 120) break;
  }
  const scripts = [];
  for (const script of document.querySelectorAll('script[src]')) {
    const src = String(script.src || '');
    if (src) scripts.push(src.slice(0, 2048));
    if (scripts.length >= 60) break;
  }
  const metaRefresh = [];
  for (const meta of document.querySelectorAll('meta[http-equiv="refresh" i]')) {
    const content = String(meta.getAttribute('content') || '');
    const match = content.match(/url\s*=\s*['"]?([^'";\s]+)/i);
    if (match && match[1]) {
      try {
        const resolved = new URL(match[1], location.href).href;
        if (isHttp(resolved)) metaRefresh.push(resolved.slice(0, 2048));
      } catch {
        /* 忽略无法解析的刷新地址 */
      }
    }
  }
  let scriptText = '';
  for (const script of document.querySelectorAll('script:not([src])')) {
    scriptText += `${script.textContent || ''}\n`;
    if (scriptText.length >= 80000) break;
  }
  const bodyText = cleanText(document.body ? document.body.innerText : '', 20000);
  // 只采集凭据表单的结构信息（提交地址、方法、是否有密码框），不读取任何输入值
  const forms = [];
  for (const form of document.querySelectorAll('form')) {
    if (forms.length >= 20) break;
    if (!form.querySelector('input[type="password" i]')) continue;
    const rawAction = String(form.getAttribute('action') || '').trim();
    let action = '';
    if (rawAction) {
      try {
        action = new URL(rawAction, location.href).href;
      } catch {
        action = rawAction;
      }
    }
    forms.push({
      action: action.slice(0, 2048),
      method: String(form.getAttribute('method') || 'get').toLowerCase().slice(0, 10),
      hasPassword: true,
      hasUsername: Boolean(
        form.querySelector('input[type="text" i], input[type="email" i], input[type="tel" i], input:not([type])')
      )
    });
  }
  const passwordFieldCount = document.querySelectorAll('input[type="password" i]').length;
  const frames = [];
  for (const frame of document.querySelectorAll('iframe')) {
    if (frames.length >= 20) break;
    const rawSrc = String(frame.getAttribute('src') || '').trim();
    if (!rawSrc) continue;
    let resolved = '';
    try {
      resolved = new URL(rawSrc, location.href).href;
    } catch {
      continue;
    }
    if (!isHttp(resolved)) continue;
    let hidden = false;
    try {
      const style = getComputedStyle(frame);
      const rect = frame.getBoundingClientRect();
      hidden = style.display === 'none' || style.visibility === 'hidden'
        || Number(style.opacity) === 0 || rect.width <= 2 || rect.height <= 2;
    } catch {
      hidden = false;
    }
    let crossOrigin = true;
    try {
      crossOrigin = new URL(resolved).origin !== location.origin;
    } catch {
      crossOrigin = true;
    }
    frames.push({ src: resolved.slice(0, 2048), hidden, crossOrigin });
  }
  return {
    url: location.href.slice(0, 2048),
    title: cleanText(document.title, 300),
    text: bodyText,
    links,
    scripts,
    metaRefresh,
    scriptText: scriptText.slice(0, 80000),
    forms,
    passwordFieldCount,
    frames
  };
}

/** 读取当前标签页的特征摘要（仅结构化字段，不抓取整页 DOM 或截图） */
async function handlePhishPageScan(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const tabId = Number(message?.tabId);
  if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, error: '标签页参数无效' };
  const mode = message?.mode === 'search' ? 'search' : 'page';
  try {
    const tab = await chrome.tabs.get(tabId);
    const tabUrl = String(tab?.url || '');
    if (!/^https?:\/\//i.test(tabUrl) || isPrivateUrl(tabUrl)) {
      return { ok: false, error: '当前页面不是可扫描的公网 HTTP(S) 页面' };
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageFeatures,
      args: [mode]
    });
    const data = results?.[0]?.result;
    if (mode === 'search') {
      const items = Array.isArray(data) ? data.slice(0, 30) : [];
      return {
        ok: true,
        pageUrl: tabUrl.slice(0, 2048),
        items: items
          .filter((item) => item && typeof item.href === 'string')
          .map((item) => ({
            title: String(item.title || '').slice(0, 160),
            href: String(item.href || '').slice(0, 2048)
          }))
      };
    }
    if (!data || typeof data !== 'object') return { ok: false, error: '未能读取页面内容' };
    return {
      ok: true,
      features: sanitizePageFeatures(data, tabUrl)
    };
  } catch (error) {
    const reason = String(error?.message || '');
    if (/cannot access|cannot be scripted|permission/i.test(reason)) {
      return { ok: false, error: '无法访问当前页面，请确认页面已加载完成并重试' };
    }
    return { ok: false, error: '页面特征提取失败，请刷新页面后重试' };
  }
}

/* ------------------------------------------------------------------ */
/* 当前页面自动钓鱼检测                                                  */
/* 仅在内存里保存每个标签页的最近判定，不写入存储，不采集任何输入内容       */
/* ------------------------------------------------------------------ */

const PHISH_GUARD_DEBOUNCE_MS = 450;
const PHISH_VERDICT_TTL_MS = 10 * 60 * 1000;
const PHISH_VERDICT_MAX = 200;
const phishVerdicts = new Map(); // tabId -> { verdict, url, host, at }
const phishScanTimers = new Map(); // tabId -> { timer, force }
const phishScanSeq = new Map(); // tabId -> 最新扫描序号，防止过期结果覆盖新导航

/** 从 http(s) 链接中提取规范化主机名，失败返回空串 */
function hostFromUrl(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

function clearPhishScanTimer(tabId) {
  const pending = phishScanTimers.get(tabId);
  if (!pending) return;
  clearTimeout(pending.timer);
  phishScanTimers.delete(tabId);
}

function nextPhishSeq(tabId) {
  const seq = (phishScanSeq.get(tabId) || 0) + 1;
  phishScanSeq.set(tabId, seq);
  return seq;
}

/** 按标签页更新角标：风险页显示 !/?，无风险时回退到全局“新版本”角标 */
async function applyTabBadge(tabId, verdict) {
  if (!chrome.action?.setBadgeText) return;
  const badge = badgeForVerdict(verdict);
  try {
    if (badge.text) {
      await chrome.action.setBadgeText({ tabId, text: badge.text });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
      return;
    }
    await chrome.action.setBadgeText({ tabId, text: updateBadgeVisible ? '新' : '' });
    if (updateBadgeVisible) await chrome.action.setBadgeBackgroundColor({ tabId, color: '#d93025' });
  } catch {
    /* 标签页可能已关闭，忽略角标失败 */
  }
}

async function refreshAllTabBadges() {
  const ids = Array.from(phishVerdicts.keys());
  for (const tabId of ids) {
    const entry = phishVerdicts.get(tabId);
    await applyTabBadge(tabId, entry?.verdict || null);
  }
}

/** 清除某个标签页的判定、角标与页内警告条 */
function clearPhishVerdict(tabId) {
  clearPhishScanTimer(tabId);
  nextPhishSeq(tabId);
  const existing = phishVerdicts.get(tabId);
  if (!existing) return;
  phishVerdicts.delete(tabId);
  void applyTabBadge(tabId, null);
  if (shouldWarnVerdict(existing.verdict)) void syncTabWarning(tabId, null);
}

/** 标签页关闭时只清理内存记录，不再操作已失效的标签页 */
function dropPhishTab(tabId) {
  clearPhishScanTimer(tabId);
  phishScanSeq.delete(tabId);
  phishVerdicts.delete(tabId);
}

function prunePhishVerdicts() {
  const now = Date.now();
  for (const [tabId, entry] of Array.from(phishVerdicts.entries())) {
    if (now - entry.at > PHISH_VERDICT_TTL_MS) clearPhishVerdict(tabId);
  }
  while (phishVerdicts.size > PHISH_VERDICT_MAX) {
    const oldest = phishVerdicts.keys().next().value;
    if (oldest === undefined) break;
    clearPhishVerdict(oldest);
  }
}

/** 把判定结果对应的顶部警告条注入页面；非风险判定时传入 null 移除已有提示 */
async function syncTabWarning(tabId, verdict) {
  if (!chrome.scripting?.executeScript) return;
  const warn = shouldWarnVerdict(verdict);
  const officialSites = [];
  if (warn) {
    for (const brand of Array.isArray(verdict.brands) ? verdict.brands : []) {
      if (!brand || brand.official) continue;
      for (const site of Array.isArray(brand.officialSites) ? brand.officialSites : []) {
        const value = String(site || '').trim();
        if (value && !officialSites.includes(value)) officialSites.push(value);
      }
      if (officialSites.length >= 2) break;
    }
  }
  const payload = warn
    ? {
      level: verdict.level,
      levelLabel: verdict.levelLabel,
      score: verdict.score,
      host: verdict.host,
      officialSites: officialSites.slice(0, 2),
      hits: (Array.isArray(verdict.hits) ? verdict.hits : [])
        .slice(0, 3)
        .map((hit) => ({ title: String(hit?.title || ''), detail: String(hit?.detail || '') }))
    }
    : null;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: renderPhishWarning,
      args: [payload]
    });
  } catch {
    /* 受限页面无法注入警告条，角标仍然可见 */
  }
}

/** 注入到页面上下文执行的警告条渲染函数：必须自包含，不引用扩展作用域变量 */
function renderPhishWarning(payload) {
  const HOST_ID = 'rb-phish-guard-host';
  const existing = document.getElementById(HOST_ID);
  if (existing) existing.remove();
  if (!payload || !payload.level) return;
  const high = payload.level === 'high';
  const color = high ? '#b3261e' : '#8a5a00';
  const host = String(payload.host || '');
  const root = document.createElement('div');
  root.id = HOST_ID;
  root.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483647;pointer-events:none;';
  const shadow = root.attachShadow({ mode: 'open' });
  const css = [
    ':host { all: initial; }',
    '.bar { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;',
    '  position: relative; z-index: 2; pointer-events: auto; background: #ffffff; color: #1f2328; border-bottom: 2px solid ' + color + ';',
    '  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12); padding: 10px 14px; display: flex; flex-wrap: wrap;',
    '  align-items: center; gap: 8px 12px; font-size: 13px; line-height: 1.5; box-sizing: border-box; }',
    '.main { flex: 1 1 260px; min-width: 0; }',
    '.title { color: ' + color + '; font-weight: 600; overflow-wrap: anywhere; }',
    '.detail { color: #4b5563; font-size: 12px; margin-top: 2px; overflow-wrap: anywhere; }',
    '.actions { display: flex; gap: 8px; flex-shrink: 0; }',
    'button, a.btn { font: inherit; cursor: pointer; border-radius: 6px; padding: 5px 10px; display: inline-flex;',
    '  align-items: center; justify-content: center; text-decoration: none; box-sizing: border-box;',
    '  border: 1px solid #d0d7de; background: #ffffff; color: #1f2328; white-space: nowrap; }',
    'button.primary, a.btn.primary { border-color: ' + color + '; color: ' + color + '; }',
    'button:hover, a.btn:hover { background: #f3f4f6; }',
    'button.link { border-color: transparent; background: transparent; color: #57606a; padding-left: 4px; padding-right: 4px; }',
    '.overlay { pointer-events: auto; position: absolute; inset: 0; z-index: 1; display: flex; align-items: center; justify-content: center;',
    '  padding: 16px; box-sizing: border-box; background: rgba(15, 23, 42, 0.38);',
    '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }',
    '.dialog { width: 100%; max-width: 440px; max-height: calc(100vh - 32px); overflow-y: auto; box-sizing: border-box;',
    '  background: #ffffff; color: #1f2328; border-radius: 10px; border-top: 3px solid ' + color + ';',
    '  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.24); padding: 18px 20px; font-size: 13px; line-height: 1.6; }',
    '.dialog-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }',
    '.dialog-title { font-size: 16px; font-weight: 600; color: ' + color + '; overflow-wrap: anywhere; }',
    '.dialog-close { border: 1px solid transparent; background: transparent; color: #57606a; padding: 2px 8px; font-size: 13px; }',
    '.summary { margin-top: 10px; font-size: 13px; color: #1f2328; overflow-wrap: anywhere; }',
    '.summary strong { font-weight: 600; }',
    '.hit-list { margin: 10px 0 0; padding: 0; list-style: none; border-top: 1px solid #eaeef2; }',
    '.hit-list li { padding: 8px 0; border-bottom: 1px solid #eaeef2; overflow-wrap: anywhere; }',
    '.hit-title { font-weight: 500; color: #1f2328; }',
    '.hit-detail { color: #57606a; font-size: 12px; margin-top: 2px; overflow-wrap: anywhere; }',
    '.official { margin-top: 12px; padding: 10px 12px; border: 1px solid #d0d7de; border-radius: 8px; overflow-wrap: anywhere; }',
    '.official-label { color: #57606a; font-size: 12px; }',
    '.official-list { margin-top: 4px; display: flex; flex-wrap: wrap; gap: 6px 12px; }',
    '.official-list a { color: #0b57d0; text-decoration: underline; overflow-wrap: anywhere; }',
    '.dialog-actions { margin-top: 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
    '@media (max-width: 640px) { .bar { padding: 8px 10px; } .actions { width: 100%; }',
    '  .actions button { flex: 1 1 0; } .dialog { padding: 16px; } .dialog-actions > button, .dialog-actions > a.btn { flex: 1 1 100%; }',
    '  .dialog-actions > button.link { flex: 1 1 100%; } }'
  ].join('\n');
  let styleApplied = false;
  try {
    if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function') {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
      styleApplied = true;
    }
  } catch {
    styleApplied = false;
  }
  if (!styleApplied) {
    const style = document.createElement('style');
    style.textContent = css;
    shadow.appendChild(style);
  }
  const trustHost = () => {
    try {
      chrome.runtime.sendMessage({ type: 'rb:phish-trust-host', host }, () => {
        void chrome.runtime.lastError;
        root.remove();
      });
    } catch {
      root.remove();
    }
  };
  const scoreText = String(Number(payload.score) || 0);
  const levelLabel = String(payload.levelLabel || '');
  const hits = Array.isArray(payload.hits) ? payload.hits : [];
  const officialSites = (Array.isArray(payload.officialSites) ? payload.officialSites : [])
    .map((site) => String(site || '').trim())
    .filter((site) => /^[a-z0-9.-]+$/i.test(site))
    .slice(0, 2);

  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'alert');
  bar.setAttribute('aria-live', 'assertive');
  const main = document.createElement('div');
  main.className = 'main';
  const title = document.createElement('div');
  title.className = 'title';
  const prefix = high ? '疑似钓鱼或仿冒页面' : '网站存在可疑特征';
  title.textContent = prefix + (host ? '：' + host : '')
    + '（' + levelLabel + ' ' + scoreText + ' 分）';
  main.appendChild(title);
  if (hits.length) {
    const detail = document.createElement('div');
    detail.className = 'detail';
    detail.textContent = hits
      .map((hit) => String(hit && hit.title ? hit.title : ''))
      .filter(Boolean)
      .join('；');
    main.appendChild(detail);
  }
  const actions = document.createElement('div');
  actions.className = 'actions';
  const trustBtn = document.createElement('button');
  trustBtn.type = 'button';
  trustBtn.className = 'primary';
  trustBtn.textContent = '信任此站点并关闭';
  trustBtn.addEventListener('click', trustHost);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '关闭提示';
  closeBtn.addEventListener('click', () => root.remove());
  actions.append(trustBtn, closeBtn);
  bar.append(main, actions);
  shadow.appendChild(bar);

  // 高度可疑时再弹出居中对话框，给出评分、命中原因与推荐官方入口
  if (high) {
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    const dialog = document.createElement('div');
    dialog.className = 'dialog';
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', '安全风险警告');

    const head = document.createElement('div');
    head.className = 'dialog-head';
    const dialogTitle = document.createElement('div');
    dialogTitle.className = 'dialog-title';
    dialogTitle.textContent = '安全风险警告';
    const dialogClose = document.createElement('button');
    dialogClose.type = 'button';
    dialogClose.className = 'dialog-close';
    dialogClose.textContent = '关闭';
    dialogClose.addEventListener('click', () => root.remove());
    head.append(dialogTitle, dialogClose);

    const summary = document.createElement('div');
    summary.className = 'summary';
    const siteLine = document.createElement('div');
    siteLine.textContent = '当前网站：' + (host || '未知');
    const riskLine = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = '风险评分：' + scoreText + ' / 100';
    riskLine.append(strong, document.createTextNode('（' + levelLabel + '）· 检测时间：' + new Date().toLocaleString()));
    summary.append(siteLine, riskLine);

    dialog.append(head, summary);

    if (hits.length) {
      const list = document.createElement('ul');
      list.className = 'hit-list';
      for (const hit of hits) {
        const item = document.createElement('li');
        const hitTitle = document.createElement('div');
        hitTitle.className = 'hit-title';
        hitTitle.textContent = String(hit && hit.title ? hit.title : '');
        item.appendChild(hitTitle);
        const detailText = String(hit && hit.detail ? hit.detail : '');
        if (detailText) {
          const hitDetail = document.createElement('div');
          hitDetail.className = 'hit-detail';
          hitDetail.textContent = detailText;
          item.appendChild(hitDetail);
        }
        list.appendChild(item);
      }
      dialog.appendChild(list);
    }

    if (officialSites.length) {
      const official = document.createElement('div');
      official.className = 'official';
      const label = document.createElement('div');
      label.className = 'official-label';
      label.textContent = '推荐访问官方网站：';
      const list = document.createElement('div');
      list.className = 'official-list';
      for (const site of officialSites) {
        const link = document.createElement('a');
        link.href = 'https://' + site;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = site;
        list.appendChild(link);
      }
      official.append(label, list);
      dialog.appendChild(official);
    }

    const dialogActions = document.createElement('div');
    dialogActions.className = 'dialog-actions';
    if (officialSites.length) {
      const officialBtn = document.createElement('a');
      officialBtn.className = 'btn primary';
      officialBtn.href = 'https://' + officialSites[0];
      officialBtn.target = '_blank';
      officialBtn.rel = 'noopener noreferrer';
      officialBtn.textContent = '前往官方网站';
      dialogActions.appendChild(officialBtn);
    }
    const dialogTrust = document.createElement('button');
    dialogTrust.type = 'button';
    dialogTrust.className = 'link';
    dialogTrust.textContent = '信任此站点并关闭';
    dialogTrust.addEventListener('click', trustHost);
    const dialogCloseBtn = document.createElement('button');
    dialogCloseBtn.type = 'button';
    dialogCloseBtn.textContent = '关闭提示';
    dialogCloseBtn.addEventListener('click', () => root.remove());
    dialogActions.append(dialogTrust, dialogCloseBtn);
    dialog.appendChild(dialogActions);

    overlay.appendChild(dialog);
    shadow.appendChild(overlay);
  }

  document.documentElement.appendChild(root);
}

/** 合并短时间内的重复触发（导航、加载完成、切换标签） */
function scheduleAutoPhishScan(tabId, { delay = PHISH_GUARD_DEBOUNCE_MS, force = false } = {}) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  if (!chrome.tabs?.get || !chrome.scripting?.executeScript) return;
  const existing = phishScanTimers.get(tabId);
  const mergedForce = Boolean(existing?.force || force);
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    phishScanTimers.delete(tabId);
    void runAutoPhishScan(tabId, { force: mergedForce }).catch(() => {});
  }, Math.max(0, delay));
  phishScanTimers.set(tabId, { timer, force: mergedForce });
}

/** 对指定标签页执行一次本地钓鱼检测：先采页面特征，失败时退回纯网址分析 */
async function runAutoPhishScan(tabId, { force = false } = {}) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const settings = await getSettings();
  if (settings.features?.autoPhishGuard === false) {
    clearPhishVerdict(tabId);
    return null;
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const tabUrl = String(tab?.url || '');
  const host = hostFromUrl(tabUrl);
  if (!tab || tab.discarded || !host || !/^https?:\/\//i.test(tabUrl) || isPrivateUrl(tabUrl)) {
    clearPhishVerdict(tabId);
    return null;
  }
  const trustedList = sanitizeTrustedHosts(settings.security?.trustedHosts);
  if (matchTrustedHost(host, trustedList)) {
    clearPhishVerdict(tabId);
    return null;
  }
  const existing = phishVerdicts.get(tabId);
  if (!force && existing && existing.url === tabUrl && Date.now() - existing.at < PHISH_VERDICT_TTL_MS) {
    return existing.verdict;
  }
  const seq = nextPhishSeq(tabId);
  let verdict = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageFeatures,
      args: ['page']
    });
    if (phishScanSeq.get(tabId) !== seq) return phishVerdicts.get(tabId)?.verdict || null;
    const latest = await chrome.tabs.get(tabId).catch(() => null);
    if (!latest || String(latest.url || '') !== tabUrl) {
      return phishVerdicts.get(tabId)?.verdict || null;
    }
    const data = results?.[0]?.result;
    const features = data && typeof data === 'object' ? sanitizePageFeatures(data, tabUrl) : null;
    const analysis = features && features.url ? analyzePageFeatures(features) : analyzeUrl(tabUrl);
    verdict = buildGuardVerdict(analysis, { host, url: tabUrl });
  } catch {
    if (phishScanSeq.get(tabId) !== seq) return phishVerdicts.get(tabId)?.verdict || null;
    try {
      verdict = buildGuardVerdict(analyzeUrl(tabUrl), { host, url: tabUrl });
    } catch {
      verdict = null;
    }
  }
  if (phishScanSeq.get(tabId) !== seq) return phishVerdicts.get(tabId)?.verdict || null;
  if (!verdict) {
    clearPhishVerdict(tabId);
    return null;
  }
  phishVerdicts.set(tabId, { verdict, url: tabUrl, host, at: Date.now() });
  prunePhishVerdicts();
  await applyTabBadge(tabId, verdict);
  await syncTabWarning(tabId, verdict);
  return verdict;
}

/** 根据设置开关与可信白名单重新同步：关闭时清空判定，开启时扫描当前标签页 */
async function syncPhishGuard() {
  if (!chrome.tabs?.query) return;
  try {
    // Service Worker 可能被浏览器回收后重启，这里同步一下全局角标状态，避免回退错角标
    const info = await readUpdateInfo().catch(() => null);
    const nextUpdateVisible = Boolean(info?.hasUpdate && info.dismissedVersion !== info.latestVersion);
    if (nextUpdateVisible !== updateBadgeVisible) {
      updateBadgeVisible = nextUpdateVisible;
      await refreshAllTabBadges();
    }
    const settings = await getSettings();
    if (settings.features?.autoPhishGuard === false) {
      for (const tabId of Array.from(phishVerdicts.keys())) clearPhishVerdict(tabId);
      return;
    }
    const trustedList = sanitizeTrustedHosts(settings.security?.trustedHosts);
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    for (const tab of Array.isArray(allTabs) ? allTabs : []) {
      if (!Number.isInteger(tab?.id)) continue;
      const host = hostFromUrl(tab.url || '');
      if (host && matchTrustedHost(host, trustedList)) clearPhishVerdict(tab.id);
    }
    for (const [tabId, entry] of Array.from(phishVerdicts.entries())) {
      if (entry && matchTrustedHost(entry.host, trustedList)) clearPhishVerdict(tabId);
    }
    const activeTabs = await chrome.tabs
      .query({ active: true, lastFocusedWindow: true })
      .catch(() => []);
    const active = Array.isArray(activeTabs) ? activeTabs[0] : null;
    if (active && Number.isInteger(active.id) && active.id >= 0) {
      scheduleAutoPhishScan(active.id, { delay: 0 });
    }
  } catch (error) {
    console.error('[RuleBox] 同步自动页面检测失败', error);
  }
}

/** 面板查询当前标签页的自动检测状态 */
async function handlePhishGuardStatus(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  try {
    const settings = await getSettings();
    const enabled = settings.features?.autoPhishGuard !== false;
    let tabId = Number(sender?.tab?.id);
    if (!Number.isInteger(tabId) || tabId < 0) tabId = Number(message?.tabId);
    if ((!Number.isInteger(tabId) || tabId < 0) && chrome.tabs?.query) {
      const tabs = await chrome.tabs
        .query({ active: true, currentWindow: true })
        .catch(() => []);
      tabId = Number(Array.isArray(tabs) ? tabs[0]?.id : NaN);
    }
    if (!Number.isInteger(tabId) || tabId < 0) return { ok: true, enabled, verdict: null };
    if (!enabled) return { ok: true, enabled: false, verdict: null };
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const tabUrl = String(tab?.url || '');
    const host = hostFromUrl(tabUrl);
    if (!tab || !host || !/^https?:\/\//i.test(tabUrl) || isPrivateUrl(tabUrl)) {
      return { ok: true, enabled: true, verdict: null, skipped: true };
    }
    const trustedList = sanitizeTrustedHosts(settings.security?.trustedHosts);
    if (matchTrustedHost(host, trustedList)) {
      return { ok: true, enabled: true, verdict: null, trusted: true };
    }
    const existing = phishVerdicts.get(tabId);
    if (existing && existing.url === tabUrl && Date.now() - existing.at < PHISH_VERDICT_TTL_MS) {
      return { ok: true, enabled: true, verdict: existing.verdict };
    }
    const verdict = await runAutoPhishScan(tabId, { force: false }).catch(() => null);
    return { ok: true, enabled: true, verdict: verdict || null };
  } catch {
    return { ok: false, error: '读取自动检测状态失败' };
  }
}

/** 页内警告条上的“信任此站点并关闭”：只允许把消息来源标签页的当前主机加入白名单 */
async function handlePhishTrustHost(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const tabId = Number(sender?.tab?.id);
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, error: '只能在网页提示条中加入可信站点' };
  }
  const senderHost = hostFromUrl(sender?.tab?.url || '');
  const requested = normalizeTrustedHost(message?.host || '');
  if (!senderHost || !requested || senderHost !== requested) {
    return { ok: false, error: '域名校验失败，请刷新页面后重试' };
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || hostFromUrl(tab.url || '') !== senderHost) {
    return { ok: false, error: '页面已跳转，请重新确认当前站点' };
  }
  try {
    const saved = await patchSettings((draft) => {
      const current = sanitizeTrustedHosts(draft.security?.trustedHosts);
      draft.security = {
        ...(draft.security || {}),
        trustedHosts: addTrustedHost(current, senderHost)
      };
      return draft;
    });
    const trustedHosts = sanitizeTrustedHosts(saved?.security?.trustedHosts);
    if (!matchTrustedHost(senderHost, trustedHosts)) {
      return { ok: false, error: '可信站点已达上限或保存失败' };
    }
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    for (const item of Array.isArray(allTabs) ? allTabs : []) {
      if (!Number.isInteger(item?.id)) continue;
      const itemHost = hostFromUrl(item.url || '');
      if (itemHost && (itemHost === senderHost || itemHost.endsWith(`.${senderHost}`))) {
        clearPhishVerdict(item.id);
      }
    }
    for (const [id, entry] of Array.from(phishVerdicts.entries())) {
      if (entry && (entry.host === senderHost || entry.host.endsWith(`.${senderHost}`))) {
        clearPhishVerdict(id);
      }
    }
    return { ok: true, host: senderHost, trustedHosts };
  } catch {
    return { ok: false, error: '保存可信站点失败，请稍后重试' };
  }
}

/** 读取 VirusTotal API Key：只从本地设置读取，不接受消息体传入 */
async function readVtKey() {
  const settings = await getSettings();
  return String(settings?.security?.virustotalApiKey || '').trim().slice(0, 512);
}

/** 统一的 VirusTotal JSON 请求：限制超时，解析 429 冷却时间，不泄露 Key */
async function vtFetchJson(path, { method = 'GET', body = null } = {}) {
  const apiKey = await readVtKey();
  if (!apiKey) return { ok: false, error: '请先在设置页填写 VirusTotal API Key', needKey: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VT_TIMEOUT_MS);
  try {
    const headers = { 'x-apikey': apiKey, Accept: 'application/json' };
    if (body && typeof body === 'string') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const response = await fetch(`${VT_API_BASE}${path}`, {
      method,
      headers,
      body: body || undefined,
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal
    });
    let data = null;
    try {
      const raw = await response.text();
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = null;
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after') || 0);
      return {
        ok: false,
        rateLimited: true,
        retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60,
        error: 'VirusTotal 请求过于频繁，请稍后重试'
      };
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, invalidKey: true, error: 'VirusTotal API Key 无效或无权限，请检查设置' };
    }
    if (response.status === 404) return { ok: false, status: 404 };
    if (!response.ok) {
      const message = String(data?.error?.message || '').slice(0, 160);
      return { ok: false, error: `VirusTotal 返回错误（HTTP ${response.status}）${message ? `：${message}` : ''}` };
    }
    return { ok: true, data: data || {} };
  } catch (error) {
    if (error?.name === 'AbortError') return { ok: false, error: 'VirusTotal 请求超时，请稍后重试' };
    return { ok: false, error: '无法连接 VirusTotal，请检查网络后重试' };
  } finally {
    clearTimeout(timer);
  }
}

/** 汇总 VT 的引擎结果：只返回恶意/可疑引擎的简短名称与结论，控制体积 */
function summarizeVtEngines(results) {
  const malicious = [];
  const suspicious = [];
  if (!results || typeof results !== 'object') return { malicious, suspicious };
  for (const [engine, info] of Object.entries(results)) {
    if (!info || typeof info !== 'object') continue;
    const category = String(info.category || '');
    const entry = {
      engine: String(engine).slice(0, 60),
      result: String(info.result || '').slice(0, 120)
    };
    if (category === 'malicious' && malicious.length < VT_ENGINE_LIMIT) malicious.push(entry);
    if (category === 'suspicious' && suspicious.length < VT_ENGINE_LIMIT) suspicious.push(entry);
  }
  return { malicious, suspicious };
}

function vtStatsFromAttributes(attributes) {
  const stats = attributes?.last_analysis_stats || {};
  const pick = (key) => (Number.isFinite(Number(stats[key])) ? Number(stats[key]) : 0);
  return {
    malicious: pick('malicious'),
    suspicious: pick('suspicious'),
    undetected: pick('undetected'),
    harmless: pick('harmless'),
    timeout: pick('timeout'),
    failure: pick('failure')
  };
}

/** 查询 URL 信誉；submit 为 true 时提交公开 URL 分析（会消耗配额，需用户确认） */
async function handleVtUrl(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const rawUrl = String(message?.url || '').trim().slice(0, 2048);
  if (!/^https?:\/\//i.test(rawUrl)) return { ok: false, error: '仅支持查询 http(s) 网址' };
  try {
    const normalized = new URL(rawUrl);
    normalized.hash = '';
    const target = normalized.href;
    const id = toBase64Url(target);
    if (message?.submit === true) {
      const posted = await vtFetchJson('/urls', { method: 'POST', body: `url=${encodeURIComponent(target)}` });
      if (!posted.ok) return posted;
      const analysisId = String(posted.data?.data?.id || '');
      if (!analysisId) return { ok: false, error: 'VirusTotal 未返回分析任务 ID' };
      return { ok: true, submitted: true, analysisId, url: target, reportUrl: `https://www.virustotal.com/gui/url/${id}` };
    }
    const got = await vtFetchJson(`/urls/${id}`);
    if (!got.ok && got.status === 404) {
      return { ok: true, found: false, url: target, reportUrl: `https://www.virustotal.com/gui/url/${id}` };
    }
    if (!got.ok) return got;
    const attributes = got.data?.data?.attributes || {};
    const engines = summarizeVtEngines(attributes.last_analysis_results);
    return {
      ok: true,
      found: true,
      url: target,
      stats: vtStatsFromAttributes(attributes),
      maliciousEngines: engines.malicious,
      suspiciousEngines: engines.suspicious,
      reputation: Number.isFinite(Number(attributes.reputation)) ? Number(attributes.reputation) : null,
      categories: attributes.categories && typeof attributes.categories === 'object'
        ? Object.values(attributes.categories).slice(0, 8).map((item) => String(item).slice(0, 40))
        : [],
      lastAnalysisDate: Number(attributes.last_analysis_date) || 0,
      reportUrl: `https://www.virustotal.com/gui/url/${id}`
    };
  } catch {
    return { ok: false, error: '网址格式无效' };
  }
}

/** 按 SHA-256 查询文件多引擎信誉（只发送哈希，不上传文件） */
async function handleVtFileHash(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const hash = String(message?.hash || '').trim().toLowerCase();
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) {
    return { ok: false, error: '哈希格式无效' };
  }
  const got = await vtFetchJson(`/files/${hash}`);
  if (!got.ok && got.status === 404) return { ok: true, found: false, hash };
  if (!got.ok) return got;
  const attributes = got.data?.data?.attributes || {};
  const engines = summarizeVtEngines(attributes.last_analysis_results);
  const names = Array.isArray(attributes.names) ? attributes.names.slice(0, 8).map((item) => String(item).slice(0, 80)) : [];
  return {
    ok: true,
    found: true,
    hash,
    stats: vtStatsFromAttributes(attributes),
    maliciousEngines: engines.malicious,
    suspiciousEngines: engines.suspicious,
    names,
    typeDescription: String(attributes.type_description || '').slice(0, 80),
    meaning: String(attributes.meaningful_name || '').slice(0, 120),
    reputation: Number.isFinite(Number(attributes.reputation)) ? Number(attributes.reputation) : null,
    lastAnalysisDate: Number(attributes.last_analysis_date) || 0,
    reportUrl: `https://www.virustotal.com/gui/file/${hash}`
  };
}

/** 轮询 VirusTotal 分析任务（用于 URL 提交后的结果） */
async function handleVtAnalysis(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const analysisId = String(message?.analysisId || '').trim().slice(0, 128);
  if (!analysisId || !/^[A-Za-z0-9_-]+$/.test(analysisId)) return { ok: false, error: '分析任务 ID 无效' };
  const got = await vtFetchJson(`/analyses/${analysisId}`);
  if (!got.ok) return got;
  const attributes = got.data?.data?.attributes || {};
  const engines = summarizeVtEngines(attributes.results);
  return {
    ok: true,
    status: String(attributes.status || '').slice(0, 32),
    stats: vtStatsFromAttributes(attributes),
    maliciousEngines: engines.malicious,
    suspiciousEngines: engines.suspicious
  };
}

/** 检查 VirusTotal Key 是否可用：用固定公开域名发一次轻量请求，明确告知会消耗一次配额 */
async function handleVtCheckKey(message, sender) {
  if (!guardSender(sender)) return { ok: false, error: '请求来源校验失败' };
  const got = await vtFetchJson('/domains/example.com');
  if (!got.ok && got.status === 404) return { ok: true };
  if (!got.ok) return got;
  return { ok: true };
}

// 设置页修改开关后发来 rb:sync，同步菜单与侧边栏；面板发起测绘查询时走 rb:cyber-search
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'rb:sync') {
    void syncFeatures();
    void syncPhishGuard();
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
  if (message?.type === 'rb:expand-url') {
    void handleExpandUrl(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:phish-page-scan') {
    void handlePhishPageScan(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:phish-guard-status') {
    void handlePhishGuardStatus(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:phish-trust-host') {
    void handlePhishTrustHost(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:vt-url') {
    void handleVtUrl(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:vt-file-hash') {
    void handleVtFileHash(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:vt-analysis') {
    void handleVtAnalysis(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === 'rb:vt-check-key') {
    void handleVtCheckKey(message, sender).then(sendResponse);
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

// Service Worker 唤醒后补跑一次自动检测同步（常量与函数均已初始化）
void syncPhishGuard();
