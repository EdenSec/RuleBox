/**
 * 哈希反查平台适配器。
 * 这里只负责“怎么构造请求”和“怎么解析响应”，不发起网络请求；
 * 真正的 fetch 在 Service Worker 中完成，便于统一校验权限与超时。
 */

import { htmlEntityDecode } from './codec.js';

function normalizeResultRow(row, { found, plaintext, algorithm } = {}) {
  // 部分平台把“未找到”写成纯 hash 字符串数组，不能直接取 row.hash
  const hash = typeof row === 'string' ? row : String(row?.hash || '');
  return {
    hash,
    found: Boolean(found),
    plaintext: found ? String(plaintext || '') : '',
    algorithm: String(algorithm || ''),
    error: ''
  };
}

const MD5DECRYPT_ORIGIN = 'https://api.md5decrypt.net';
const HASHES_ORIGIN = 'https://hashes.com';
const GROMWEB_ORIGIN = 'https://md5.gromweb.com';

/** 解码 HTML 实体，避免把 &amp; 之类的字符当成明文（与编解码工具共用同一份实现） */
function decodeHtmlEntities(text) {
  return htmlEntityDecode(String(text || ''));
}

export const LOOKUP_PROVIDERS = [
  {
    id: 'gromweb',
    name: 'gromweb（免费）',
    origin: GROMWEB_ORIGIN,
    endpoint: `${GROMWEB_ORIGIN}/`,
    docsUrl: 'https://md5.gromweb.com/',
    batchLimit: 5,
    requiresKey: false,
    perHash: true,
    responseType: 'text',
    costNote: '公开库，仅支持 32 位 MD5',
    supports(hash) {
      return /^[a-f0-9]{32}$/i.test(hash);
    },
    buildRequest(hashes) {
      const hash = String(hashes[0] || '');
      return {
        url: `${GROMWEB_ORIGIN}/?md5=${encodeURIComponent(hash)}`,
        method: 'GET',
        headers: {},
        body: undefined
      };
    },
    parseResponse(text, hash) {
      const html = String(text || '');
      // 未命中页面同样可能带有示例链接，先用固定提示语判定
      if (/could not be reversed/i.test(html)) {
        return [normalizeResultRow({ hash }, { found: false })];
      }
      const phraseAt = html.search(/was successfully reversed into the string/i);
      if (phraseAt >= 0) {
        // 提示语与明文链接之间可能夹着 &nbsp;、换行或其他行内标签，
        // 因此不要求紧邻，而是在其后一小段窗口内取第一个链接文本。
        const windowHtml = html.slice(phraseAt, phraseAt + 800);
        const link = windowHtml.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
        if (link) {
          const plaintext = decodeHtmlEntities(link[1].replace(/<[^>]*>/g, '')).trim();
          if (plaintext) {
            return [normalizeResultRow({ hash }, { found: true, plaintext, algorithm: 'MD5' })];
          }
        }
      }
      // 既没有命中提示也没有未命中提示，通常是风控页或站点改版；
      // 当成“未找到”会让用户误判为库里没有这条记录
      throw new Error('平台返回内容无法识别，可能被风控拦截或页面结构已变化');
    }
  },
  {
    id: 'md5decrypt',
    name: 'md5decrypt.net',
    origin: MD5DECRYPT_ORIGIN,
    endpoint: `${MD5DECRYPT_ORIGIN}/`,
    docsUrl: 'https://md5decrypt.net/en/Api/',
    batchLimit: 10,
    requiresKey: true,
    perHash: false,
    responseType: 'json',
    costNote: '免费额度 100 次/月，单次最多 10 条；命中与否都会消耗额度',
    buildRequest(hashes, apiKey) {
      return {
        url: `${MD5DECRYPT_ORIGIN}/`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ action: 'lookup', hashes })
      };
    },
    parseResponse(data) {
      if (!data || data.success === false) throw new Error('md5decrypt.net 返回失败');
      // 结构不符时明确报错，否则会静默退化成“全部未找到”，用户无法判断是平台改版还是真的没收录
      if (!Array.isArray(data.results)) throw new Error('md5decrypt.net 返回结构异常（缺少 results 数组）');
      const rows = data.results;
      return rows.map((row) => {
        const item = normalizeResultRow(row, {
          found: row?.found === true,
          plaintext: row?.plaintext,
          algorithm: row?.type
        });
        // 平台单条失败会带 ok / success = false，要跟“库中未收录”区分开，否则会误报为未找到
        if (!item.found && (row?.ok === false || row?.success === false)) {
          item.error = typeof row.error === 'string' && row.error
            ? `查询失败：${row.error}`
            : '查询失败（可能是额度不足或 Key 无效）';
        }
        return item;
      });
    }
  },
  {
    id: 'hashes',
    name: 'hashes.com',
    origin: HASHES_ORIGIN,
    endpoint: `${HASHES_ORIGIN}/en/api/search`,
    docsUrl: 'https://hashes.com/en/api',
    batchLimit: 250,
    requiresKey: true,
    perHash: false,
    responseType: 'json',
    costNote: '每成功解出 1 条扣 1 积分，未命中不扣费',
    buildRequest(hashes, apiKey) {
      const form = new FormData();
      form.set('key', apiKey);
      for (const hash of hashes) form.append('hashes[]', hash);
      return {
        url: `${HASHES_ORIGIN}/en/api/search`,
        method: 'POST',
        headers: {},
        body: form
      };
    },
    parseResponse(data) {
      if (!data || data.success === false) throw new Error('hashes.com 返回失败');
      const map = new Map();

      const founds = Array.isArray(data.founds) ? data.founds : [];
      for (const row of founds) {
        const item = normalizeResultRow(row, {
          found: true,
          plaintext: row?.plaintext,
          algorithm: row?.algorithm
        });
        if (!item.hash) continue;
        map.set(item.hash.toLowerCase(), item);
      }

      // unfounds 实际返回的是纯 hash 字符串数组，不能按对象取字段
      const unfounds = Array.isArray(data.unfounds) ? data.unfounds : [];
      for (const row of unfounds) {
        const item = normalizeResultRow(row, { found: false });
        if (!item.hash) continue;
        if (!map.has(item.hash.toLowerCase())) {
          map.set(item.hash.toLowerCase(), item);
        }
      }

      return Array.from(map.values());
    }
  }
];

/** 按 id 取平台，未知 id 回退第一个 */
export function getLookupProvider(id) {
  return LOOKUP_PROVIDERS.find((provider) => provider.id === id) || LOOKUP_PROVIDERS[0];
}

/**
 * 归一化用户输入：
 * 支持换行、空格、逗号、分号分隔；只保留 8-128 位十六进制；
 * 自动去重并记录非法条目数量。
 */
export function normalizeLookupHashes(text) {
  const raw = String(text ?? '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  const seen = new Set();
  const hashes = [];
  const invalid = [];

  for (const item of raw) {
    const lower = item.toLowerCase();
    if (!/^[a-f0-9]{8,128}$/.test(lower)) {
      invalid.push(item);
      continue;
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    hashes.push(lower);
  }

  return {
    hashes,
    invalid,
    duplicates: raw.length - invalid.length - hashes.length
  };
}

/** 按输入顺序重排平台返回结果，缺失的条目补成“未找到” */
export function sortLookupResults(results, hashes) {
  const map = new Map(results.map((row) => [String(row.hash || '').toLowerCase(), row]));
  return hashes.map((hash) => map.get(hash.toLowerCase()) || {
    hash,
    found: false,
    plaintext: '',
    algorithm: '',
    error: ''
  });
}
