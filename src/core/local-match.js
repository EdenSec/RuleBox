/**
 * 聚合查询结果的本地筛选
 *
 * 纯逻辑模块：不依赖 DOM、不依赖 chrome、不发起任何网络请求。
 *
 * 边界：
 * - 只处理调用方已经拿到的结果条目，以及用户从本地导入的 JSON；
 * - 图片筛选只把本地文件的字节算成 MD5，与平台返回的图标 MD5 比对，
 *   不会读取、上传或请求任何平台的图片 / 文件接口；
 * - 字段全部按「实际存在」处理：这批结果里没有值的字段不会出现在筛选项里，
 *   也永远不会被当成匹配条件，避免给出看似有结果的假结果。
 */

/**
 * 可参与筛选的字段。
 * match = exact 的字段按值相等比较（端口、状态码），其余按不区分大小写的包含匹配。
 */
export const FILTER_FIELDS = [
  { key: 'title', label: '标题', match: 'contains' },
  { key: 'domain', label: '域名', match: 'contains' },
  { key: 'ip', label: 'IP', match: 'contains' },
  { key: 'port', label: '端口', match: 'exact' },
  { key: 'status', label: '状态码', match: 'exact' },
  { key: 'protocol', label: '协议', match: 'contains' },
  { key: 'server', label: '服务器', match: 'contains' },
  { key: 'location', label: '归属地', match: 'contains' },
  { key: 'updatedAt', label: '更新时间', match: 'contains' }
];

const ICON_HASH_PATTERN = /[0-9a-f]{32}/;

/**
 * 统一图标哈希。
 * 只接受 32 位十六进制（MD5）。Shodan 之类的整数哈希（mmh3）与文件 MD5
 * 不是同一种算法，拿来比较只会得到错误结论，因此直接丢弃。
 */
export function normalizeIconHash(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return '';
  if (typeof value === 'object') {
    return normalizeIconHash(
      value.md5 ?? value.md5_hash ?? value.hash_md5 ?? value.hash ?? value.icon_hash ?? value.value
    );
  }
  const raw = String(value).trim().toLowerCase();
  if (!raw) return '';
  const matched = raw.match(ICON_HASH_PATTERN);
  return matched ? matched[0] : '';
}

function toText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return '';
  return String(value).trim();
}

function toNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/** 读取条目里的原始字段值（兼容导入 JSON 的常见别名） */
function rawValue(item, key) {
  if (!item || typeof item !== 'object') return '';
  if (key === 'status') return item.status ?? item.status_code ?? '';
  return item[key] ?? '';
}

/** 字段值的展示 / 比较文本 */
export function fieldText(item, key) {
  // 端口 / 状态码在条目里统一归一化为数字，缺省时是 0；0 不是有效取值，按缺失处理
  if (key === 'port' || key === 'status') {
    const value = rawValue(item, key);
    if (!Number(value)) return '';
    return toText(value);
  }
  return toText(rawValue(item, key));
}

/** 条目里的图标哈希（已归一化，拿不到时为空串） */
export function itemIconHash(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.iconHash) return normalizeIconHash(item.iconHash);
  return normalizeIconHash(item.icon_hash ?? item.favicon ?? item.icon);
}

/**
 * 按当前数据生成可用筛选项。
 * 只有在这批结果里至少出现一次的字段才会返回；每个字段附带出现次数最多的候选值，
 * 供界面做下拉提示。顺序与 FILTER_FIELDS 一致。
 */
export function collectFacets(items) {
  const list = Array.isArray(items) ? items : [];
  const facets = [];
  for (const field of FILTER_FIELDS) {
    const counts = new Map();
    let coverage = 0;
    for (const item of list) {
      const value = fieldText(item, field.key);
      if (!value) continue;
      coverage += 1;
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    if (!counts.size) continue;

    const values = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'zh-CN'))
      .slice(0, 20)
      .map(([value, count]) => ({ value, count }));

    facets.push({
      key: field.key,
      label: field.label,
      match: field.match,
      // 有值的条目数 / 不同取值数，界面用于提示该字段的覆盖情况
      coverage,
      distinct: counts.size,
      values
    });
  }
  return facets;
}

/** 把输入框 / 数组里的条件值拆成去重后的列表 */
export function parseConditionValues(input) {
  const source = Array.isArray(input) ? input : String(input ?? '').split(/[\n,，、;；]+/);
  const seen = new Set();
  const values = [];
  for (const entry of source) {
    const value = toText(entry);
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(value);
  }
  return values;
}

/**
 * 批量条件文本：每行一条，忽略空行与 # 注释行，按归一化后的地址去重。
 * 保留用户原始写法（第一处出现的写法），方便界面回显。
 */
export function parseBatchText(text) {
  const seen = new Set();
  const values = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith('#')) continue;
    const key = normalizeAddress(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    values.push(value);
  }
  return values;
}

/** 地址归一化：去协议、去路径、去尾点，统一小写 */
function normalizeAddress(value) {
  let text = toText(value).toLowerCase();
  if (!text) return '';
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  text = text.replace(/[/?#].*$/, '');
  text = text.replace(/\.$/, '');
  return text;
}

function splitPort(value) {
  const match = String(value || '').match(/^(.+):(\d{1,5})$/);
  if (!match) return { host: value, port: '' };
  return { host: match[1], port: match[2] };
}

function urlHostPort(url) {
  const raw = toText(url);
  if (!raw) return { host: '', port: '' };
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { host: '', port: '' };
    return { host: parsed.hostname.toLowerCase(), port: parsed.port || '' };
  } catch {
    return { host: '', port: '' };
  }
}

/** 条目可比对的地址集合：域名 / IP / URL 主机，以及带端口的组合 */
function itemAddressKeys(item) {
  const keys = new Set();
  const hosts = new Set();
  const domain = toText(item?.domain).toLowerCase();
  if (domain) hosts.add(domain);
  const ip = toText(item?.ip).toLowerCase();
  if (ip) hosts.add(ip);
  const fromUrl = urlHostPort(item?.url);
  if (fromUrl.host) hosts.add(fromUrl.host);

  const port = toText(item?.port);
  for (const host of hosts) {
    keys.add(host);
    if (port) keys.add(`${host}:${port}`);
  }
  if (fromUrl.host && fromUrl.port) keys.add(`${fromUrl.host}:${fromUrl.port}`);
  return keys;
}

/**
 * 批量条件匹配：命中域名 / IP / 主机名及其子域，或 "主机:端口"。
 * 只做后缀匹配（a.example.com 命中 example.com），避免 example.com 误命中 notexample.com。
 */
export function matchAddress(item, value) {
  const target = normalizeAddress(value);
  if (!target) return false;
  const keys = itemAddressKeys(item);
  if (!keys.size) return false;

  const { host, port } = splitPort(target);
  if (port) return keys.has(`${host}:${port}`);
  for (const key of keys) {
    if (key === target) return true;
    if (key.endsWith(`.${target}`)) return true;
  }
  return false;
}

/** 单字段匹配 */
function matchField(item, field, value) {
  const actual = fieldText(item, field.key);
  if (!actual) return false;
  const needle = toText(value);
  if (!needle) return false;
  if (field.match === 'exact') {
    return actual.toLowerCase() === needle.toLowerCase();
  }
  return actual.toLowerCase().includes(needle.toLowerCase());
}

/** 条件归一化：丢弃字段未知或没有值的条件（空条件不影响结果） */
function normalizeConditions(input) {
  if (!Array.isArray(input)) return [];
  const conditions = [];
  for (const entry of input) {
    const field = FILTER_FIELDS.find((item) => item.key === entry?.field);
    if (!field) continue;
    const values = parseConditionValues(entry?.values ?? entry?.value);
    if (!values.length) continue;
    conditions.push({ field: field.key, mode: entry?.mode === 'exclude' ? 'exclude' : 'keep', values });
  }
  return conditions;
}

function normalizeBatch(batch) {
  if (!batch) return { active: false, mode: 'keep', values: [] };
  // 批量条件按行解析：忽略空行与 # 注释，并自动去重
  const raw = batch.values ?? batch.text;
  const values = parseBatchText(Array.isArray(raw) ? raw.join('\n') : raw);
  return {
    active: values.length > 0,
    mode: batch.mode === 'exclude' ? 'exclude' : 'keep',
    values
  };
}

/**
 * 执行筛选。
 *
 * @param {Array} items 结果条目（来自平台响应或本地导入）
 * @param {object} [criteria]
 * @param {Array<{field: string, mode: 'keep'|'exclude', values: string|string[]}>} [criteria.conditions]
 * @param {{mode?: 'keep'|'exclude', values?: string|string[]}} [criteria.batch]
 * @param {string[]} [criteria.imageHashes] 本地图片的 MD5，任一命中即视为匹配
 * @param {'keep'|'exclude'} [criteria.imageMode]
 * @returns {{items: Array, total: number, matched: number, removed: number, applied: boolean,
 *   conditionCount: number, image: {requested: boolean, comparable: boolean, applied: boolean}}}
 */
export function filterItems(items, criteria = {}) {
  const list = Array.isArray(items) ? items : [];
  const conditions = normalizeConditions(criteria.conditions);
  const batch = normalizeBatch(criteria.batch);
  const hashes = (Array.isArray(criteria.imageHashes) ? criteria.imageHashes : [])
    .map(normalizeIconHash)
    .filter(Boolean);
  const imageMode = criteria.imageMode === 'exclude' ? 'exclude' : 'keep';
  const imageRequested = hashes.length > 0;
  // 只要有一条结果带图标哈希，这批数据就有可比对信息；否则不能给“已筛选”的假结果
  const imageComparable = list.some((item) => Boolean(itemIconHash(item)));
  const imageApplied = imageRequested && imageComparable;
  const hashSet = new Set(hashes);

  const kept = [];
  for (const item of list) {
    let hit = true;

    if (imageApplied) {
      const matched = hashSet.has(itemIconHash(item));
      if (imageMode === 'exclude' ? matched : !matched) continue;
    }

    for (const condition of conditions) {
      const field = FILTER_FIELDS.find((entry) => entry.key === condition.field);
      if (!field) continue;
      const matched = condition.values.some((value) => matchField(item, field, value));
      if (condition.mode === 'exclude' ? matched : !matched) {
        hit = false;
        break;
      }
    }
    if (!hit) continue;

    if (batch.active) {
      const matched = batch.values.some((value) => matchAddress(item, value));
      if (batch.mode === 'exclude' ? matched : !matched) continue;
    }

    kept.push(item);
  }

  const conditionCount = conditions.length + (batch.active ? 1 : 0) + (imageApplied ? 1 : 0);
  return {
    items: kept,
    total: list.length,
    matched: kept.length,
    removed: list.length - kept.length,
    applied: conditionCount > 0,
    conditionCount,
    image: { requested: imageRequested, comparable: imageComparable, applied: imageApplied }
  };
}

/**
 * 把本地导入的 JSON 解成统一条目。
 * 兼容三种形态：条目数组、{ items: [...] }、以及本扩展导出的 { results: [{ items }] }。
 * 结构无法识别时抛错，由界面提示用户，不静默给空结果。
 */
export function importLocalItems(json) {
  const rows = extractRows(json);
  if (!rows) throw new Error('JSON 结构无法识别，需要条目数组或本扩展导出的结果 JSON');

  const items = [];
  for (const row of rows) {
    const item = normalizeImportedItem(row);
    if (item) items.push(item);
  }
  if (!items.length) throw new Error('JSON 里没有可识别的结果条目');
  return items;
}

function extractRows(json) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return null;
  if (Array.isArray(json.items)) return json.items;
  if (Array.isArray(json.results)) {
    const rows = [];
    for (const group of json.results) {
      if (!group || typeof group !== 'object') continue;
      if (!Array.isArray(group.items)) continue;
      const provider = toText(group.providerName || group.provider);
      for (const item of group.items) {
        if (!item || typeof item !== 'object') continue;
        rows.push(provider ? { ...item, provider: item.provider || provider } : item);
      }
    }
    return rows;
  }
  return null;
}

function normalizeImportedItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const item = {
    title: toText(raw.title),
    url: toText(raw.url) || toText(raw.link) || toText(raw.address),
    ip: toText(raw.ip),
    port: toNumber(raw.port),
    protocol: toText(raw.protocol) || toText(raw.service),
    domain: toText(raw.domain) || toText(raw.hostname) || toText(raw.host),
    server: toText(raw.server),
    location: toText(raw.location),
    updatedAt: toText(raw.updatedAt) || toText(raw.updated_at) || toText(raw.timestamp),
    status: toNumber(raw.status ?? raw.status_code),
    iconHash: normalizeIconHash(raw.iconHash ?? raw.icon_hash ?? raw.favicon ?? raw.icon),
    provider: toText(raw.provider)
  };
  if (!item.title && !item.url && !item.ip && !item.domain) return null;
  return item;
}
