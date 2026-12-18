/** 只比对已有记录。文件、输入清单和比对结果均不写入查询语法。 */
import { bytesToHex, utf8Encode } from './codec.js';
import { md5Hex } from './md5.js';
import { faviconHash } from './mmh3.js';

const MAX_BYTES = 4 * 1024 * 1024;
const HEX_DIGESTS = {
  icon: '图标', screenshot: '截图',
  robots: 'robots.txt', security: 'security.txt', file: '文件'
};
const FIELDS = {
  ...HEX_DIGESTS, iconMd5: '图标 (MD5)', iconMmh3: '图标 (MMH3)'
};

export function normalizeIconHash(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(clean) ? clean : '';
}

/** 图标 MurmurHash3 指纹统一为有符号 32 位整数，兼容无符号输入 */
export function normalizeIconMmh3(value) {
  const raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^-?\d{1,10}$/.test(raw)) return '';
  const num = Number(raw);
  if (!Number.isInteger(num) || num < -2147483648 || num > 4294967295) return '';
  return String(num > 2147483647 ? num - 4294967296 : num);
}

/** 图标 MD5 可能是单值或列表（如 0.zone 返回多个 icon），统一去重后保存 */
function normalizeIconHashField(value) {
  if (!Array.isArray(value)) return normalizeIconHash(value);
  const unique = [...new Set(value.map(normalizeIconHash).filter(Boolean))];
  if (!unique.length) return '';
  return unique.length === 1 ? unique[0] : unique;
}

export function cleanDigests(raw) {
  const result = {};
  for (const key of Object.keys(HEX_DIGESTS)) {
    const value = raw?.[key];
    if (typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/i.test(value)) {
      result[key] = value.toLowerCase();
    }
  }
  const legacy = raw?.iconHash ?? raw?.icon_hash;
  const iconMd5 = normalizeIconHashField(raw?.iconMd5) || normalizeIconHash(legacy);
  if (iconMd5) result.iconMd5 = iconMd5;
  const iconMmh3 = normalizeIconMmh3(raw?.iconMmh3) || normalizeIconMmh3(legacy);
  if (iconMmh3) result.iconMmh3 = iconMmh3;
  return Object.keys(result).length ? result : null;
}

async function sha256(bytes) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** 计算图片字节的图标指纹，供本地图片与本地补算的站点图标共用 */
export async function imageDigests(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BYTES) return null;
  return {
    icon: await sha256(bytes),
    iconMd5: md5Hex(bytes),
    iconMmh3: faviconHash(bytes)
  };
}

// 与 parseShodan 保持同一行序。只处理原响应已有的内容，不跟随 URL，不保留原文。
export async function indexShodanSamples(items, rows) {
  for (let i = 0; i < Math.min(items.length, 50); i++) {
    const row = rows[i];
    const http = row?.http;
    const hashes = {};
    for (const [key, value] of [
      ['icon', http?.favicon?.data], ['screenshot', row?.opts?.screenshot?.data ?? row?.screenshot?.data],
      ['robots', http?.robots], ['security', http?.securitytxt]
    ]) {
      if (typeof value !== 'string' || !value || value.length > MAX_BYTES * 1.5) continue;
      try {
        let bytes;
        if (key === 'icon' || key === 'screenshot') {
          const binary = atob(value);
          bytes = new Uint8Array(binary.length);
          for (let j = 0; j < bytes.length; j++) bytes[j] = binary.charCodeAt(j);
        } else bytes = utf8Encode(value);
        if (bytes.length && bytes.length <= MAX_BYTES) hashes[key] = await sha256(bytes);
      } catch { /* 单个附件异常不影响其他字段和原查询 */ }
    }
    if (Object.keys(hashes).length) {
      items[i].digests = cleanDigests({ ...(items[i].digests || {}), ...hashes });
    }
  }
}

/**
 * Quake 的 service.http.favicon.data 是图标内容的 base64，
 * 解码后补齐 SHA-256 / MD5 / MMH3 三种摘要，便于本地图片精确比对。
 */
export async function indexQuakeSamples(items, rows) {
  for (let i = 0; i < Math.min(items.length, 50); i++) {
    const value = rows[i]?.service?.http?.favicon?.data;
    if (typeof value !== 'string' || !value || value.length > MAX_BYTES * 1.5) continue;
    try {
      const payload = value.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let j = 0; j < bytes.length; j++) bytes[j] = binary.charCodeAt(j);
      const digests = await imageDigests(bytes);
      if (digests) items[i].digests = cleanDigests({ ...(items[i].digests || {}), ...digests });
    } catch { /* 单个图标异常不影响其他字段和原查询 */ }
  }
}

export async function readLocalFile(file, mode) {
  if (!file?.size) throw new Error('文件为空，请重新选择');
  if (file.size > MAX_BYTES) throw new Error('文件不能超过 4 MiB');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (mode === 'list' || mode === 'json') {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('请使用 UTF-8 文本文件'); }
    if (text.includes('\0')) throw new Error('请使用 UTF-8 文本文件');
    if (mode === 'json') {
      let data;
      try { data = JSON.parse(text); }
      catch { throw new Error('请选择 RuleBox 导出的 JSON 或本地资产数组'); }
      return inventoryRows(data);
    }
    parseList(text);
    return text;
  }
  if (mode === 'image') {
    const starts = (...prefix) => prefix.every((value, i) => bytes[i] === value);
    const supported = starts(0, 0, 1, 0) || starts(255, 216, 255) ||
      starts(137, 80, 78, 71, 13, 10, 26, 10) ||
      (starts(82, 73, 70, 70) && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP');
    if (!supported) throw new Error('请使用 ICO、PNG、JPG 或 WebP 图片');
  }
  const digests = mode === 'image' ? await imageDigests(bytes) : null;
  return {
    sha256: digests?.icon || await sha256(bytes),
    md5: digests?.iconMd5 || '',
    mmh3: digests?.iconMmh3 || ''
  };
}

/** 导入只投影可显示的文本字段和定长摘要，绝不将 JSON 写回查询会话。 */
export function inventoryRows(data, { keepSource = false } = {}) {
  const groups = Array.isArray(data) ? [{ items: data, ok: true }] : data?.results;
  if (!Array.isArray(groups)) throw new Error('请选择 RuleBox 导出的 JSON 或本地资产数组');
  const rows = [];
  for (const group of groups) {
    if (!group?.ok || !Array.isArray(group.items)) continue;
    for (const item of group.items) {
      const row = {};
      for (const key of ['url', 'ip', 'domain', 'title', 'server', 'location', 'protocol', 'updatedAt']) {
        row[key] = typeof item?.[key] === 'string' ? item[key].slice(0, 2000) : '';
      }
      if (!row.url && !row.ip && !row.domain && !row.title) continue;
      if (rows.length >= 5000) throw new Error('单次导入最多支持 5000 条记录');
      for (const key of ['port', 'status']) {
        const value = item[key];
        row[key] = ['number', 'string'].includes(typeof value) && /^[1-9]\d{0,4}$/.test(value) ? String(value) : '';
      }
      const provider = group.provider ?? item.provider;
      row.provider = typeof provider === 'string' ? provider.slice(0, 30) : '';
      const rawDigests = item?.digests && typeof item.digests === 'object' ? item.digests : {};
      row.digests = cleanDigests({
        ...rawDigests,
        ...(item?.iconHash !== undefined ? { iconHash: item.iconHash } : {}),
        ...(item?.icon_hash !== undefined ? { icon_hash: item.icon_hash } : {})
      });
      if (keepSource) row.source = item;
      rows.push(row);
    }
  }
  return rows;
}

export function parseList(text) {
  if (text.length > 256 * 1024) throw new Error('清单不能超过 262144 个字符');
  const terms = new Set(text.split(/\r\n?|\n/).map(line => line.trim().toLowerCase()).filter(Boolean));
  if (terms.size > 1000) throw new Error('去重后最多支持 1000 条');
  return [...terms];
}

export function matchList(rows, terms) {
  const exact = new Set(terms);
  const keywords = terms.filter(term => !/[.:/]/.test(term));
  return rows.filter(row => {
    const fields = [row.url, row.ip, row.domain, row.title, row.server].map(s => s.toLowerCase());
    if (row.url) {
      try { fields.push(new URL(row.url).hostname.toLowerCase()); } catch { /* 仍可匹配原文 */ }
    }
    if (fields.some(field => exact.has(field))) return true;
    const content = fields.join('\n');
    return keywords.some(term => content.includes(term));
  });
}

/** 预览与应用共用同一批记录。排除时保留缺少比对信息的记录。 */
export function retainedRows(rows, matches, action) {
  if (action !== 'exclude') return matches;
  const identity = row => row.source ?? row;
  const excluded = new Set(matches.map(identity));
  return rows.filter(row => !excluded.has(identity(row)));
}

export function matchSample(rows, mode, sample, exclude = false) {
  const keys = mode === 'image' ? ['icon', 'iconMd5', 'iconMmh3', 'screenshot'] : ['robots', 'security', 'file'];
  let available = 0;
  const matches = [];
  for (const row of rows) {
    const hashes = row.digests;
    if (!keys.some(key => hashes?.[key])) continue;
    available++;
    const expected = key => (key === 'iconMd5' ? sample?.md5 : key === 'iconMmh3' ? sample?.mmh3 : sample?.sha256);
    const key = keys.find(k => {
      const value = hashes[k];
      const target = expected(k);
      if (!value || !target) return false;
      return Array.isArray(value) ? value.includes(target) : value === target;
    });
    if (key) matches.push({ ...row, source: row.source ?? row, reason: FIELDS[key] });
  }
  return { available, matches: exclude && sample ? retainedRows(rows, matches, 'exclude') : matches };
}

// 按当前响应生成选项。缺失值不算命中，排除时只移除明确命中的记录。
export const FILTER_FIELDS = {
  title: '标题', provider: '来源平台', domain: '域名', url: '网址', ip: 'IP',
  port: '端口', protocol: '协议', status: 'HTTP 状态码', server: '服务器',
  location: '地区', updatedAt: '更新时间', icon: '图标信息', screenshot: '截图信息', file: '文件信息'
};

function fieldValue(row, key) {
  if (key === 'icon') {
    const value = row.digests?.icon || row.digests?.iconMd5 || row.digests?.iconMmh3;
    return Array.isArray(value) ? value.join(', ') : value;
  }
  if (key === 'screenshot') return row.digests?.screenshot;
  if (key === 'file') return row.digests?.robots || row.digests?.security || row.digests?.file;
  return row[key];
}

/** 端口、状态码在原始记录里可能是数字，筛选与统计统一按文本处理 */
function fieldText(row, key) {
  const value = fieldValue(row, key);
  return value === null || value === undefined ? '' : String(value);
}

export function availableFields(rows) {
  const fields = [];
  for (const [key, label] of Object.entries(FILTER_FIELDS)) {
    const presence = ['icon', 'screenshot', 'file'].includes(key);
    const choices = ['provider', 'protocol', 'port', 'status'].includes(key) ? new Map() : null;
    let count = 0;
    for (const row of rows) {
      const value = fieldText(row, key);
      if (!value) continue;
      count++;
      if (choices) choices.set(value, (choices.get(value) || 0) + 1);
    }
    if (count) fields.push({ key, label, count, presence, choices });
  }
  return fields;
}

export function filterRows(rows, rules) {
  return rules.reduce((items, { field, op, value = '' }) => {
    const needle = String(value ?? '').trim().toLowerCase();
    return items.filter(row => {
      const text = fieldText(row, field).toLowerCase();
      switch (op) {
        case 'present': return !!text;
        case 'missing': return !text;
        case 'equals': return !!text && text === needle;
        case 'differs': return !!text && text !== needle;
        case 'contains': return !!text && text.includes(needle);
        case 'excludes': return !!text && !text.includes(needle);
        default: return false;
      }
    });
  }, rows);
}
