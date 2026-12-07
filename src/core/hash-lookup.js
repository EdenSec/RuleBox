/**
 * 哈希反查平台适配器。
 * 这里只负责“怎么构造请求”和“怎么解析响应”，不发起网络请求；
 * 真正的 fetch 在 Service Worker 中完成，便于统一校验权限与超时。
 */

function normalizeResultRow(row, { found, plaintext, algorithm } = {}) {
  return {
    hash: String(row.hash || ''),
    found: Boolean(found),
    plaintext: found ? String(plaintext || '') : '',
    algorithm: String(algorithm || ''),
    error: ''
  };
}

const MD5DECRYPT_ORIGIN = 'https://api.md5decrypt.net';
const HASHES_ORIGIN = 'https://hashes.com';

export const LOOKUP_PROVIDERS = [
  {
    id: 'md5decrypt',
    name: 'md5decrypt.net',
    origin: MD5DECRYPT_ORIGIN,
    endpoint: `${MD5DECRYPT_ORIGIN}/`,
    docsUrl: 'https://md5decrypt.net/en/Api/',
    batchLimit: 10,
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
      const rows = Array.isArray(data.results) ? data.results : [];
      return rows.map((row) => normalizeResultRow(row, {
        found: row.found === true,
        plaintext: row.plaintext,
        algorithm: row.type
      }));
    }
  },
  {
    id: 'hashes',
    name: 'hashes.com',
    origin: HASHES_ORIGIN,
    endpoint: `${HASHES_ORIGIN}/en/api/search`,
    docsUrl: 'https://hashes.com/en/api',
    batchLimit: 250,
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
          plaintext: row.plaintext,
          algorithm: row.algorithm
        });
        map.set(item.hash.toLowerCase(), item);
      }

      const unfounds = Array.isArray(data.unfounds) ? data.unfounds : [];
      for (const row of unfounds) {
        const hash = String(row.hash || '');
        if (!map.has(hash.toLowerCase())) {
          map.set(hash.toLowerCase(), normalizeResultRow(row, { found: false }));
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
