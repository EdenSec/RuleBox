/**
 * 存储层
 * 优先使用 chrome.storage.local；在普通网页预览时回退到 localStorage，便于本地调试。
 * 注意：密钥只保存在本地，不参与导出。
 */

import { STORAGE_KEYS, DEFAULT_SETTINGS, DEFAULT_CUSTOM, DEFAULT_USAGE, mergeSettings } from './defaults.js';
import { SEARCH_PAGE_SIZES } from './search-providers.js';
import { cleanDigests } from './local-match.js';
import { localDateKey } from './utils.js';

const hasChromeStorage = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

function localGet(keys) {
  const result = {};
  for (const key of keys) {
    const raw = window.localStorage.getItem(key);
    if (raw !== null) {
      try {
        result[key] = JSON.parse(raw);
      } catch {
        result[key] = raw;
      }
    }
  }
  return result;
}

function localSet(items) {
  for (const [key, value] of Object.entries(items)) {
    window.localStorage.setItem(key, JSON.stringify(value));
  }
}

/** 读取若干键 */
export async function getItems(keys) {
  const list = [].concat(keys);
  if (hasChromeStorage) {
    return chrome.storage.local.get(list);
  }
  return localGet(list);
}

/** 写入若干键 */
export async function setItems(items) {
  if (hasChromeStorage) {
    await chrome.storage.local.set(items);
    return;
  }
  localSet(items);
}

/** 删除若干键 */
export async function removeItems(keys) {
  const list = [].concat(keys);
  if (hasChromeStorage && chrome.storage.local.remove) {
    await chrome.storage.local.remove(list);
    return;
  }
  for (const key of list) window.localStorage.removeItem(key);
}

/** 读取设置（带默认值合并） */
export async function getSettings() {
  const data = await getItems(STORAGE_KEYS.settings);
  return mergeSettings(data[STORAGE_KEYS.settings]);
}

/**
 * 设置写入锁。
 * chrome.storage 没有事务，设置页、面板、后台各自“读取-修改-写回”时，
 * 两个上下文会互相覆盖：后写入的一方带着旧数据，会把刚填好的 API Key 抹掉。
 * 这里用同一把 Web Locks 锁把跨页面的写入串行化；环境不支持时退化为单页队列。
 */
const SETTINGS_LOCK_NAME = 'rb.settings.write';

function withSettingsLock(task) {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
  if (locks && typeof locks.request === 'function') {
    return locks.request(SETTINGS_LOCK_NAME, task);
  }
  return task();
}

/** 真正落盘：合并默认值后整体写入 */
async function writeSettingsObject(settings) {
  // 拒绝非对象写入：避免上游误传 undefined / 字符串时被 mergeSettings 当成
  // “全新配置”整体重置，把本机保存的 API Key 等设置清空
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('设置数据无效');
  const merged = mergeSettings(settings);
  await setItems({ [STORAGE_KEYS.settings]: merged });
  return merged;
}

// 同一页面的全量写入、局部更新、导入和重置按调用顺序执行，跨页面仍使用同一把锁。
let settingsWriteQueue = Promise.resolve();

function queueSettingsWrite(task) {
  const run = () => withSettingsLock(task);
  const result = settingsWriteQueue.then(run, run);
  // 队列不因单次失败而中断
  settingsWriteQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/** 保存设置（自动补全默认字段） */
export function saveSettings(settings) {
  return queueSettingsWrite(() => writeSettingsObject(settings));
}

export function patchSettings(updater) {
  return queueSettingsWrite(async () => {
    const current = await getSettings();
    if (typeof updater !== 'function') return writeSettingsObject({ ...current, ...updater });

    // updater 支持两种写法：直接改 draft 后不返回，或返回一份新对象。
    // 只认返回值时，一旦忘记 return 就会把 undefined 交给写入逻辑，
    // mergeSettings 会当成“没有配置”整体回退默认值，把本地 API Key 全部清空，
    // 因此必须回退到被修改过的 draft。
    const draft = structuredClone(current);
    const result = updater(draft);
    return writeSettingsObject(result && typeof result === 'object' ? result : draft);
  });
}

/** 收藏既有字符串键，也有旧版本的 { key } 记录。 */
function isFavorite(entry) {
  const key = typeof entry === 'string' ? entry : entry?.key;
  return typeof key === 'string' && Boolean(key.trim());
}

export async function getFavorites() {
  const data = await getItems(STORAGE_KEYS.favorites);
  const list = data[STORAGE_KEYS.favorites];
  return Array.isArray(list) ? list.filter(isFavorite) : [];
}

export async function setFavorites(list) {
  const value = Array.isArray(list) ? list : [];
  await setItems({ [STORAGE_KEYS.favorites]: value });
  return value;
}

/**
 * 最近使用记录规范化。
 * 旧版本只存条目 key 字符串，这里统一升级为 { key, count, lastUsed }：
 * - count 记录复制次数，用于“常用优先”的排序；
 * - lastUsed 记录最近一次使用时间，次数相同时按时间倒序。
 * 读取时容错旧格式，避免升级后历史记录全部失效。
 */
export function normalizeRecents(list) {
  if (!Array.isArray(list)) return [];
  const map = new Map();
  for (const entry of list) {
    const key = typeof entry === 'string' ? entry : String(entry?.key || '');
    if (!key) continue;
    const count = typeof entry === 'object' && entry
      ? Math.max(1, Math.round(Number(entry.count) || 1))
      : 1;
    const lastUsed = typeof entry === 'object' && entry ? Number(entry.lastUsed) || 0 : 0;
    const prev = map.get(key);
    if (prev) {
      map.set(key, {
        key,
        count: prev.count + count,
        lastUsed: Math.max(prev.lastUsed, lastUsed)
      });
    } else {
      map.set(key, { key, count, lastUsed });
    }
  }
  return Array.from(map.values()).sort(compareRecents);
}

/** 排序规则：复制次数优先，次数相同按最近使用时间倒序 */
export function compareRecents(a, b) {
  return b.count - a.count || b.lastUsed - a.lastUsed;
}

/** 最近使用 */
export async function getRecents() {
  const data = await getItems(STORAGE_KEYS.recents);
  return normalizeRecents(data[STORAGE_KEYS.recents]);
}

export async function setRecents(list) {
  const value = normalizeRecents(list);
  await setItems({ [STORAGE_KEYS.recents]: value });
  return value;
}

/* ------------------------------------------------------------------ */
/* 聚合查询会话快照                                                     */
/* ------------------------------------------------------------------ */

const CYBER_SESSION_MAX_QUERY = 2000;
const CYBER_SESSION_MAX_GROUPS = 7;
const CYBER_SESSION_MAX_ITEMS = 50;

/** 快照只保留有长度限制的展示字段和本地比对所需的定长摘要 */
function normalizeCyberItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value, limit = 300) => (typeof value === 'string' ? value.slice(0, limit) : '');
  const url = text(raw.url, 2000);
  const item = {
    title: text(raw.title, 300),
    url: /^https?:\/\//i.test(url) ? url : '',
    domain: text(raw.domain, 300),
    ip: text(raw.ip, 64),
    port: Number.isFinite(Number(raw.port)) && Number(raw.port) > 0 ? Number(raw.port) : '',
    protocol: text(raw.protocol, 32),
    status: Number.isFinite(Number(raw.status)) && Number(raw.status) > 0 ? Number(raw.status) : '',
    server: text(raw.server, 200),
    location: text(raw.location, 200),
    updatedAt: text(raw.updatedAt, 40)
  };
  const rawDigests = raw.digests && typeof raw.digests === 'object' ? raw.digests : {};
  const digests = cleanDigests({
    ...rawDigests,
    ...(raw.iconHash !== undefined ? { iconHash: raw.iconHash } : {}),
    ...(raw.icon_hash !== undefined ? { icon_hash: raw.icon_hash } : {})
  });
  if (digests) item.digests = digests;
  return item.title || item.url || item.ip || item.domain ? item : null;
}

function normalizeCyberSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const query = typeof raw.query === 'string' ? raw.query.trim().slice(0, CYBER_SESSION_MAX_QUERY) : '';
  const providers = Array.isArray(raw.providers)
    ? [...new Set(raw.providers.filter((id) => typeof id === 'string' && id))].slice(0, CYBER_SESSION_MAX_GROUPS)
    : [];
  if (!query || !providers.length) return null;

  const results = Array.isArray(raw.results)
    ? raw.results.slice(0, CYBER_SESSION_MAX_GROUPS).map((group) => {
      if (!group || typeof group !== 'object') return null;
      const provider = typeof group.provider === 'string' ? group.provider : '';
      if (!provider) return null;
      const items = Array.isArray(group.items)
        ? group.items.slice(0, CYBER_SESSION_MAX_ITEMS).map(normalizeCyberItem).filter(Boolean)
        : [];
      return {
        provider,
        ok: group.ok === true,
        total: Number(group.total) > 0 ? Math.floor(Number(group.total)) : 0,
        page: Number(group.page) > 0 ? Math.floor(Number(group.page)) : 1,
        error: typeof group.error === 'string' ? group.error.slice(0, 300) : '',
        items
      };
    }).filter(Boolean)
    : [];

  const size = Number(raw.pageSize);
  return {
    query,
    providers,
    page: Number(raw.page) > 0 ? Math.floor(Number(raw.page)) : 1,
    pageSize: SEARCH_PAGE_SIZES.includes(size) ? size : SEARCH_PAGE_SIZES[1],
    results,
    savedAt: Number(raw.savedAt) > 0 ? Number(raw.savedAt) : Date.now()
  };
}

/** 读取上次聚合查询的快照（无记录或格式非法时返回 null） */
export async function getCyberSession() {
  const data = await getItems(STORAGE_KEYS.cyberSession);
  return normalizeCyberSession(data[STORAGE_KEYS.cyberSession]);
}

/** 保存聚合查询快照；传入空值时删除该键 */
export async function setCyberSession(session) {
  const value = normalizeCyberSession(session);
  if (!value) {
    await removeItems(STORAGE_KEYS.cyberSession);
    return null;
  }
  await setItems({ [STORAGE_KEYS.cyberSession]: value });
  return value;
}

/** 变量记忆 */
export async function getVariables() {
  const data = await getItems(STORAGE_KEYS.variables);
  const value = data[STORAGE_KEYS.variables];
  return value && typeof value === 'object' ? value : {};
}

export async function setVariables(vars) {
  const value = vars && typeof vars === 'object' ? vars : {};
  await setItems({ [STORAGE_KEYS.variables]: value });
  return value;
}

/** 自定义数据 */
export async function getCustom() {
  const data = await getItems(STORAGE_KEYS.custom);
  const value = data[STORAGE_KEYS.custom];
  if (!value || typeof value !== 'object') return structuredClone(DEFAULT_CUSTOM);
  return {
    platforms: Array.isArray(value.platforms) ? value.platforms : [],
    items: Array.isArray(value.items) ? value.items : []
  };
}

export async function setCustom(custom) {
  const value = {
    platforms: Array.isArray(custom?.platforms) ? custom.platforms : [],
    items: Array.isArray(custom?.items) ? custom.items : []
  };
  await setItems({ [STORAGE_KEYS.custom]: value });
  return value;
}

/**
 * 内置条目隐藏名单。
 * 只是“不在面板展示”，内置 JSON 与自定义数据都不受影响，随时可恢复。
 * 统一存 kind:id，与收藏、最近使用的键格式保持一致。
 */
export async function getHidden() {
  const data = await getItems(STORAGE_KEYS.hidden);
  const value = data[STORAGE_KEYS.hidden];
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map((key) => String(key || '')).filter(Boolean)));
}

export async function setHidden(list) {
  const value = Array.from(new Set((Array.isArray(list) ? list : []).map((key) => String(key || '')).filter(Boolean)));
  await setItems({ [STORAGE_KEYS.hidden]: value });
  return value;
}

/** AI 历史 */
const AI_HISTORY_MAX_ITEMS = 200;
const AI_HISTORY_MAX_BYTES = 1024 * 1024;

/**
 * 历史只保留最近若干条：条数与序列化体积双上限，从最早的消息开始丢弃。
 * 单条就超过体积上限时保留该条本身，否则会连刚发送的内容一起被裁掉。
 */
function trimAiHistory(list) {
  const items = list.slice(-AI_HISTORY_MAX_ITEMS);
  let size = 0;
  const kept = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    size += JSON.stringify(items[i] ?? '').length;
    if (size > AI_HISTORY_MAX_BYTES && kept.length) break;
    kept.push(items[i]);
  }
  return kept.reverse();
}

export async function getAiHistory() {
  const data = await getItems(STORAGE_KEYS.aiHistory);
  return Array.isArray(data[STORAGE_KEYS.aiHistory]) ? data[STORAGE_KEYS.aiHistory] : [];
}

export async function setAiHistory(list) {
  const value = trimAiHistory(Array.isArray(list) ? list : []);
  await setItems({ [STORAGE_KEYS.aiHistory]: value });
  return value;
}

/** 每日用量统计 */
export async function getUsage() {
  const data = await getItems(STORAGE_KEYS.usage);
  const value = data[STORAGE_KEYS.usage];
  if (!value || typeof value !== 'object') return structuredClone(DEFAULT_USAGE);
  return { date: value.date || '', count: Number(value.count) || 0 };
}

/**
 * 每日用量 +1。
 * 面板、阅读页与后台可能同时发请求，读-改-写并发会少记次数（两边都读到 9，各写 10）；
 * 本页内用串行队列保证不丢，跨页面（阅读页 + 面板）靠 Web Locks 串行化。
 */
const USAGE_LOCK_NAME = 'rb.usage.write';

function withUsageLock(task) {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
  if (locks && typeof locks.request === 'function') {
    return locks.request(USAGE_LOCK_NAME, task);
  }
  return task();
}

let usageWriteQueue = Promise.resolve();

export function bumpUsage() {
  const run = () => withUsageLock(async () => {
    const today = localDateKey();
    const current = await getUsage();
    const next = current.date === today ? { date: today, count: current.count + 1 } : { date: today, count: 1 };
    await setItems({ [STORAGE_KEYS.usage]: next });
    return next;
  });
  const result = usageWriteQueue.then(run, run);
  usageWriteQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/** 监听设置变化（同一浏览器内多页面同步） */
export function onStorageChanged(callback) {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return () => {};
  const handler = (changes, area) => {
    if (area !== 'local') return;
    callback(changes);
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}

// 配置仍可迁移普通变量、档案和自定义内容，明确标为凭据的字段不跨设备传递。
function isCredentialName(name) {
  const normalized = name.replace(/[-_.\s]/g, '').toLowerCase();
  return /^(?:(?:x|deepl|libre|virustotal)?apikey|(?:access|refresh|auth|id|csrf|session|bearer)?token|clientsecret|secret|secretkey|password|passwd|authorization|cookie|setcookie|sessionid|sessionkey|jwt|privatekey)$/.test(normalized);
}

function transferEndpoint(value) {
  if (!value || typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    let changed = Boolean(url.username || url.password || url.hash);
    url.username = '';
    url.password = '';
    url.hash = '';
    for (const name of [...url.searchParams.keys()]) {
      if (isCredentialName(name) || /^(key|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token)$/i.test(name)) {
        url.searchParams.delete(name);
        changed = true;
      }
    }
    return changed ? url.href : value;
  } catch {
    return '';
  }
}

function transferSettings(settings) {
  // JSON 中的额外请求参数是二次序列化的数据，必须单独处理嵌套字段。
  const clearCredential = (name, value) => isCredentialName(name) ? '' : value;
  const safe = JSON.parse(JSON.stringify(settings, clearCredential));
  safe.translate.libreUrl = transferEndpoint(safe.translate.libreUrl);
  for (const profile of safe.ai.profiles) {
    profile.baseUrl = transferEndpoint(profile.baseUrl);
    // 端点确认属于本机用户当场同意，导入到另一台设备后必须重新确认
    profile.endpointConfirmed = '';
    if (profile.extraBody) {
      const extra = JSON.parse(profile.extraBody, (name, value) =>
        isCredentialName(name) || name.toLowerCase() === 'key' ? undefined : value);
      profile.extraBody = JSON.stringify(extra);
    }
  }
  return safe;
}

function transferVariables(variables) {
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return {};
  return Object.fromEntries(Object.entries(variables).filter(([name]) => !isCredentialName(name)));
}

/** 导出配置。自定义文本和未标识为凭据的变量仍需用户检查后再分享。 */
export async function exportConfig() {
  const [settings, favorites, variables, custom] = await Promise.all([
    getSettings(), getFavorites(), getVariables(), getCustom()
  ]);
  return {
    app: 'RuleBox',
    type: 'config',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: transferSettings(settings),
    favorites,
    variables: transferVariables(variables),
    custom
  };
}

/** 校验并导入配置 */
export function validateConfig(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, message: '文件内容不是有效的 JSON 对象' };
  }
  if (payload.app !== 'RuleBox' || payload.type !== 'config') {
    return { ok: false, message: '不是 RuleBox 配置文件' };
  }
  if (!payload.settings || typeof payload.settings !== 'object' || Array.isArray(payload.settings)) {
    return { ok: false, message: '缺少 settings 字段' };
  }
  if (payload.version !== undefined && payload.version !== 1) {
    return { ok: false, message: '暂不支持该配置文件版本' };
  }
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  for (const key of ['ui', 'features', 'ai', 'limits', 'search', 'tools', 'translate', 'security']) {
    if (payload.settings[key] !== undefined && !isObject(payload.settings[key])) {
      return { ok: false, message: `设置分组 ${key} 格式无效` };
    }
  }
  const profiles = payload.settings.ai?.profiles;
  if (profiles !== undefined && (!Array.isArray(profiles) || !profiles.every(isObject))) {
    return { ok: false, message: 'AI 档案列表格式无效' };
  }
  const favorites = payload.favorites;
  if (favorites !== undefined && (!Array.isArray(favorites) || !favorites.every(isFavorite))) {
    return { ok: false, message: '收藏列表格式无效' };
  }
  if (payload.variables !== undefined && !isObject(payload.variables)) {
    return { ok: false, message: '变量记忆格式无效' };
  }
  if (payload.custom !== undefined && !isObject(payload.custom)) {
    return { ok: false, message: '自定义数据格式无效' };
  }
  const limit = DEFAULT_SETTINGS.limits.maxCustomItems;
  for (const [key, label] of [['platforms', '自定义平台'], ['items', '自定义条目']]) {
    const list = payload.custom?.[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every(isObject)) return { ok: false, message: `${label}格式无效` };
    if (list.length > limit) return { ok: false, message: `${label}超出上限（${limit} 条）` };
  }
  return { ok: true };
}

/** 应用导入配置 */
export async function applyConfig(payload) {
  const check = validateConfig(payload);
  if (!check.ok) throw new Error(check.message);
  const settings = transferSettings(mergeSettings(payload.settings));
  // 配置文件不能自行调大导入限额或绕过下一次校验。
  settings.limits = structuredClone(DEFAULT_SETTINGS.limits);

  await queueSettingsWrite(() => setItems({
    [STORAGE_KEYS.settings]: settings,
    [STORAGE_KEYS.favorites]: Array.isArray(payload.favorites) ? payload.favorites : [],
    [STORAGE_KEYS.variables]: transferVariables(payload.variables),
    [STORAGE_KEYS.custom]: {
      platforms: payload.custom?.platforms ?? [],
      items: payload.custom?.items ?? []
    }
  }));

  return settings;
}

/** 仅重置面板存储，保留独立的笔记与阅读数据库。 */
export async function resetAll() {
  await queueSettingsWrite(() => removeItems(Object.values(STORAGE_KEYS)));
}
