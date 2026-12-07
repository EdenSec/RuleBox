# RuleBox 加解密工具箱实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 RuleBox 中新增第 6 个「工具」主标签与顶部 Cookie 快捷入口，提供编码/解码、哈希计算与识别、对称加解密、哈希反查、Cookie 提取五类能力。

**Architecture:** 纯函数核心模块放在 `src/core/`，全部可在 Node 中直接导入测试；界面拆到 `src/ui/tools-panel.js` 与 `src/ui/cookie-view.js`，`app.js` 只负责标签切换与状态持久化。网络请求统一走 Service Worker，API Key 只从本地设置读取。

**Tech Stack:** Chrome MV3、原生 ES Modules、Web Crypto（AES/PBKDF2/SHA/HMAC-SHA）、纯 JS MD5/RC4/XOR/Base32/Base58、`chrome.cookies`、`chrome.permissions`。

---

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `src/core/codec.js` | UTF-8/Hex/Base64 基础函数与全部编码方法、JWT 解析、时间戳、进制转换 |
| `src/core/md5.js` | 纯 JS MD5，输入 Uint8Array，输出 16 字节摘要 |
| `src/core/hash.js` | SHA-1/256/384/512、HMAC（含纯 JS HMAC-MD5）、批量计算、哈希格式识别 |
| `src/core/symmetric.js` | AES-CBC/CTR/GCM、PBKDF2 口令派生、OpenSSL/CryptoJS Salted、RC4、XOR、格式转换 |
| `src/core/hash-lookup.js` | md5decrypt.net 与 hashes.com 两个适配器（只构造请求、解析响应，不发请求） |
| `src/core/cookie.js` | Cookie 排序、筛选、请求头/JSON/逐行/curl 格式化 |
| `src/ui/tools-panel.js` | 工具主面板：子工具切换、编码/哈希/加密/反查界面与状态持久化 |
| `src/ui/cookie-view.js` | Cookie 读取、渲染、搜索、隐藏值、复制、未授权提示 |
| `src/core/defaults.js` | 新增 `tools.lookup` 默认值与归一，`TAB_IDS` 增加 `tools` |
| `src/core/storage.js` | 导出/导入配置时清空反查 Key |
| `src/background/service-worker.js` | 新增 `rb:hash-lookup`：权限校验、冷却、超时、错误映射 |
| `src/popup/popup.html` | 顶部 Cookie 按钮、第 6 个主标签、`panel-tools` 结构 |
| `src/popup/popup.css` | 6 列标签、工具面板与 Cookie 列表样式、三端响应式 |
| `src/ui/app.js` | 标签白名单、快捷键、switchTab、uiState、Cookie 按钮绑定 |
| `src/ui/icons.js` | 新增 Cookie 图标 |
| `src/options/options.html` | 新增「工具」设置分区 |
| `src/ui/options.js` | 工具设置读写、保存并授权 |
| `manifest.json` | 增加 `cookies` 权限，版本号 2.3.0 |
| `README.md` | 功能说明与权限变更 |

测试策略：项目没有测试框架与 `package.json`，所有核心模块测试用临时 Node ESM 脚本放在系统临时目录 `%TEMP%\rulebox-crypto-tests\`，不进入仓库；全部任务完成后删除该目录。浏览器相关行为在扩展加载后手动验证。

---

### Task 1: 编码基础与编码方法

**Files:**
- Create: `d:\RuleBox\src\core\codec.js`
- Test: `%TEMP%\rulebox-crypto-tests\codec.test.mjs`（临时文件，不提交）

- [ ] **Step 1: 写失败测试**

创建 `%TEMP%\rulebox-crypto-tests\codec.test.mjs`：

```js
import assert from 'node:assert/strict';
import {
  utf8Encode, utf8Decode, bytesToHex, hexToBytes,
  bytesToBase64, base64ToBytes, bytesToBase64Url, base64UrlToBytes,
  base32Encode, base32Decode, base58Encode, base58Decode,
  htmlEntityEncode, htmlEntityDecode, unicodeEscape, unicodeUnescape,
  rot13, caesarShift, caesarDecode, timestampToDate, dateToTimestamp,
  convertRadix, jsonEscape, jsonUnescape, decodeJwt, getCodecMethod
} from 'file:///D:/RuleBox/src/core/codec.js';

assert.equal(bytesToHex(utf8Encode('中')), 'e4b8ad');
assert.equal(utf8Decode(hexToBytes('e4b8ad')), '中');
assert.throws(() => hexToBytes('abc'), /偶数/);
assert.throws(() => hexToBytes('zz'), /非法/);

assert.equal(bytesToBase64(utf8Encode('hello')), 'aGVsbG8=');
assert.equal(utf8Decode(base64ToBytes('aGVsbG8=')), 'hello');
assert.equal(bytesToBase64(utf8Encode('中文')), '5Lit5paH');
assert.equal(utf8Decode(base64ToBytes('5Lit5paH')), '中文');
assert.throws(() => base64ToBytes('aGVsbG8$'), /Base64/);

const raw = new Uint8Array([0xfb, 0xff]);
assert.equal(bytesToBase64Url(raw), '-_8');
assert.deepEqual(Array.from(base64UrlToBytes('-_8')), [0xfb, 0xff]);

assert.equal(base32Encode('hello'), 'NBSWY3DP');
assert.equal(base32Decode('NBSWY3DP'), 'hello');
assert.equal(base58Encode('hello'), 'Cn8eVZg');
assert.equal(base58Decode('Cn8eVZg'), 'hello');
assert.throws(() => base58Decode('0OIl'), /Base58/);

assert.equal(htmlEntityEncode('<b>"中"&</b>'), '&lt;b&gt;&quot;&#x4e2d;&quot;&amp;&lt;/b&gt;');
assert.equal(htmlEntityDecode('&lt;b&gt;&quot;&#x4e2d;&quot;&amp;&lt;/b&gt;'), '<b>"中"&</b>');

assert.equal(unicodeEscape('A中'), '\\u0041\\u4e2d');
assert.equal(unicodeUnescape('\\u0041\\u4e2d'), 'A中');
assert.equal(unicodeUnescape('\\u{1f600}'), '😀');

assert.equal(rot13('Hello'), 'Uryyb');
assert.equal(rot13(rot13('Hello')), 'Hello');
assert.equal(caesarShift('abc', 3), 'def');
assert.equal(caesarDecode('def', 3), 'abc');

const ts = timestampToDate('1700000000');
assert.equal(ts.iso, '2023-11-14T22:13:20.000Z');
assert.equal(dateToTimestamp('2023-11-14T22:13:20Z', 'seconds'), '1700000000');
assert.equal(dateToTimestamp('2023-11-14T22:13:20Z', 'ms'), '1700000000000');

assert.equal(convertRadix('ff', 16, 10), '255');
assert.equal(convertRadix('255', 10, 16), 'ff');
assert.equal(convertRadix('1010', 2, 10), '10');
assert.throws(() => convertRadix('2', 2, 10), /不属于/);

assert.equal(jsonEscape('a"b\n'), 'a\\"b\\n');
assert.equal(jsonUnescape('a\\"b\\n'), 'a"b\n');

const jwt = decodeJwt([
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiIxMjMiLCJuYW1lIjoi5byg5LiJIn0',
  'sig'
].join('.'));
assert.match(jwt.header, /HS256/);
assert.match(jwt.payload, /123/);

assert.equal(getCodecMethod('base64').id, 'base64');
assert.equal(getCodecMethod('nope').id, 'base64');

console.log('codec: ok');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node "$env:TEMP\rulebox-crypto-tests\codec.test.mjs"`
Expected: `ERR_MODULE_NOT_FOUND`，提示找不到 `codec.js`。

- [ ] **Step 3: 实现 codec.js**

创建 `d:\RuleBox\src\core\codec.js`：

```js
/**
 * 编码 / 解码合集
 * 全部为纯函数，不依赖浏览器专有 API，便于在 Node 中直接测试。
 * 安全约定：这里只做文本与字节转换，不执行用户输入。
 */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const RADIX_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/** 字符串转 UTF-8 字节 */
export function utf8Encode(text) {
  return utf8Encoder.encode(String(text ?? ''));
}

/** UTF-8 字节转字符串（非法字节替换为 U+FFFD，不抛错） */
export function utf8Decode(bytes) {
  return utf8Decoder.decode(bytes);
}

/** 字节转小写十六进制 */
export function bytesToHex(bytes) {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** 十六进制转字节，允许空格、冒号、短横线分隔 */
export function hexToBytes(text) {
  const cleaned = String(text ?? '').replace(/[\s:-]/g, '');
  if (!cleaned) return new Uint8Array(0);
  if (cleaned.length % 2 !== 0) throw new Error('十六进制长度必须是偶数');
  if (!/^[0-9a-f]+$/i.test(cleaned)) throw new Error('包含非法的十六进制字符');
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** 字节转标准 Base64（带 = 填充） */
export function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 63] : '=';
  }
  return out;
}

/** Base64 转字节，兼容 URL-safe 字符与缺失填充 */
export function base64ToBytes(text) {
  const cleaned = String(text ?? '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned) return new Uint8Array(0);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) throw new Error('不是合法的 Base64');
  const body = cleaned.replace(/=+$/, '');
  if (body.length % 4 === 1) throw new Error('不是合法的 Base64');

  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of body) {
    const index = BASE64_ALPHABET.indexOf(ch);
    if (index === -1) throw new Error('不是合法的 Base64');
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(bytes);
}

/** 字节转 Base64URL（无填充） */
export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Base64URL 转字节 */
export function base64UrlToBytes(text) {
  return base64ToBytes(text);
}

/** 字符串转 RFC 4648 Base32（自动补 =） */
export function base32Encode(text) {
  const bytes = utf8Encode(text);
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >> bits) & 31];
      buffer &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  while (out.length % 8 !== 0) out += '=';
  return out;
}

/** Base32 解码，忽略大小写与空白 */
export function base32Decode(text) {
  const cleaned = String(text ?? '').toUpperCase().replace(/\s+/g, '').replace(/=+$/, '');
  if (!cleaned) return '';
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of cleaned) {
    const index = BASE32_ALPHABET.indexOf(ch);
    if (index === -1) throw new Error('不是合法的 Base32');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return utf8Decode(new Uint8Array(bytes));
}

/** 字符串转 Bitcoin Base58 */
export function base58Encode(text) {
  const bytes = utf8Encode(text);
  if (!bytes.length) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;

  const digits = [0];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }

  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) out += BASE58_ALPHABET[digits[i]];
  return out;
}

/** Base58 解码 */
export function base58Decode(text) {
  const cleaned = String(text ?? '').replace(/\s+/g, '');
  if (!cleaned) return '';
  let zeros = 0;
  while (zeros < cleaned.length && cleaned[zeros] === '1') zeros += 1;

  const bytes = [0];
  for (let i = zeros; i < cleaned.length; i += 1) {
    const value = BASE58_ALPHABET.indexOf(cleaned[i]);
    if (value === -1) throw new Error('不是合法的 Base58');
    let carry = value;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  while (bytes.length > 1 && bytes[bytes.length - 1] === 0) bytes.pop();

  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[out.length - 1 - i] = bytes[i];
  return utf8Decode(out);
}

const HTML_NAMED = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };

/** HTML 实体编码：五个特殊字符用命名实体，其余非 ASCII 用十六进制数字实体 */
export function htmlEntityEncode(text) {
  return Array.from(String(text ?? '')).map((ch) => {
    if (HTML_NAMED[ch]) return `&${HTML_NAMED[ch]};`;
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) return ch;
    return `&#x${code.toString(16)};`;
  }).join('');
}

/** HTML 实体解码，支持命名、十进制与十六进制 */
export function htmlEntityDecode(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, body) => {
    const lower = body.toLowerCase();
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    return named[lower] ?? match;
  });
}

/** Unicode 转义，星形字符转代理对 */
export function unicodeEscape(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      const high = Math.floor((code - 0x10000) / 0x400) + 0xd800;
      const low = ((code - 0x10000) % 0x400) + 0xdc00;
      out += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`;
    } else {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    }
  }
  return out;
}

/** Unicode 转义还原，支持 \uXXXX 与 \u{XXXXXX} */
export function unicodeUnescape(text) {
  return String(text ?? '').replace(/\\u\{([0-9a-f]{1,6})\}|\\u([0-9a-f]{4})/gi, (match, braced, plain) => {
    const code = parseInt(braced || plain, 16);
    if (!Number.isFinite(code) || code > 0x10ffff) throw new Error('Unicode 转义不合法');
    return String.fromCodePoint(code);
  });
}

function shiftLetters(text, shift) {
  const normalized = ((Number(shift) || 0) % 26 + 26) % 26;
  return String(text ?? '').replace(/[a-z]/gi, (ch) => {
    const base = ch >= 'a' && ch <= 'z' ? 97 : 65;
    return String.fromCharCode(((ch.charCodeAt(0) - base + normalized) % 26) + base);
  });
}

/** ROT13 */
export function rot13(text) {
  return shiftLetters(text, 13);
}

/** Caesar 正向位移 */
export function caesarShift(text, shift) {
  return shiftLetters(text, shift);
}

/** Caesar 反向位移 */
export function caesarDecode(text, shift) {
  return shiftLetters(text, -shift);
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatLocal(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} `
    + `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** 时间戳转日期；10 位按秒、13 位按毫秒 */
export function timestampToDate(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{9,14}$/.test(raw)) throw new Error('请输入 9-14 位数字时间戳');
  const num = Number(raw);
  const ms = raw.length >= 13 ? num : num * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) throw new Error('时间戳超出可解析范围');
  return { iso: date.toISOString(), local: formatLocal(date), ms };
}

/** 日期转时间戳；unit 为 seconds 或 ms */
export function dateToTimestamp(value, unit = 'seconds') {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('请输入日期时间');
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) throw new Error('时间格式无法解析');
  return unit === 'ms' ? String(date.getTime()) : String(Math.floor(date.getTime() / 1000));
}

/** 任意进制互转，基于 BigInt，不丢精度 */
export function convertRadix(value, fromBase, toBase) {
  const from = Number(fromBase);
  const to = Number(toBase);
  if (!Number.isInteger(from) || from < 2 || from > 36) throw new Error('源进制必须在 2-36 之间');
  if (!Number.isInteger(to) || to < 2 || to > 36) throw new Error('目标进制必须在 2-36 之间');
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) throw new Error('请输入要转换的数值');

  let result = 0n;
  for (const ch of text) {
    const digit = RADIX_DIGITS.indexOf(ch);
    if (digit === -1 || digit >= from) throw new Error(`字符 ${ch} 不属于 ${from} 进制`);
    result = result * BigInt(from) + BigInt(digit);
  }
  return result.toString(to);
}

/** JSON / JS 字符串转义（不含首尾引号） */
export function jsonEscape(text) {
  return JSON.stringify(String(text ?? '')).slice(1, -1);
}

/** JSON / JS 字符串转义还原 */
export function jsonUnescape(text) {
  try {
    return JSON.parse(`"${String(text ?? '')}"`);
  } catch {
    throw new Error('不是合法的 JSON 转义字符串');
  }
}

/** 解析 JWT，只解码不校验签名，返回格式化后的 header 与 payload */
export function decodeJwt(token) {
  const parts = String(token ?? '').trim().split('.');
  if (parts.length !== 3) throw new Error('JWT 必须由三段组成');
  const decodePart = (part, label) => {
    if (!part) throw new Error(`JWT ${label} 为空`);
    let parsed;
    try {
      parsed = JSON.parse(utf8Decode(base64UrlToBytes(part)));
    } catch {
      throw new Error(`JWT ${label} 不是合法的 Base64URL JSON`);
    }
    return JSON.stringify(parsed, null, 2);
  };
  return {
    header: decodePart(parts[0], 'Header'),
    payload: decodePart(parts[1], 'Payload'),
    signature: parts[2]
  };
}

/** 编码方法清单，UI 据此生成下拉与表单 */
export const CODEC_METHODS = [
  {
    id: 'base64',
    name: 'Base64',
    encode: (value) => bytesToBase64(utf8Encode(value)),
    decode: (value) => utf8Decode(base64ToBytes(value))
  },
  {
    id: 'base64url',
    name: 'Base64URL',
    encode: (value) => bytesToBase64Url(utf8Encode(value)),
    decode: (value) => utf8Decode(base64UrlToBytes(value))
  },
  {
    id: 'url',
    name: 'URL 编码',
    encode: (value) => encodeURIComponent(String(value ?? '')),
    decode: (value) => decodeURIComponent(String(value ?? ''))
  },
  {
    id: 'urlFull',
    name: 'URL 整段编码',
    encode: (value) => encodeURI(String(value ?? '')),
    decode: (value) => decodeURI(String(value ?? ''))
  },
  {
    id: 'hex',
    name: 'Hex',
    encode: (value) => bytesToHex(utf8Encode(value)),
    decode: (value) => utf8Decode(hexToBytes(value))
  },
  {
    id: 'html',
    name: 'HTML 实体',
    encode: htmlEntityEncode,
    decode: htmlEntityDecode
  },
  {
    id: 'unicode',
    name: 'Unicode 转义',
    encode: unicodeEscape,
    decode: unicodeUnescape
  },
  {
    id: 'jwt',
    name: 'JWT 解析',
    special: 'jwt'
  },
  {
    id: 'base32',
    name: 'Base32',
    encode: base32Encode,
    decode: base32Decode
  },
  {
    id: 'base58',
    name: 'Base58',
    encode: base58Encode,
    decode: base58Decode
  },
  {
    id: 'rot13',
    name: 'ROT13',
    encode: rot13,
    decode: rot13
  },
  {
    id: 'caesar',
    name: 'Caesar 位移',
    special: 'caesar'
  },
  {
    id: 'timestamp',
    name: '时间戳',
    special: 'timestamp'
  },
  {
    id: 'radix',
    name: '进制转换',
    special: 'radix'
  },
  {
    id: 'json',
    name: 'JSON / JS 转义',
    encode: jsonEscape,
    decode: jsonUnescape
  }
];

/** 按 id 取编码方法，未知 id 回退 Base64 */
export function getCodecMethod(id) {
  return CODEC_METHODS.find((method) => method.id === id) || CODEC_METHODS[0];
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node "$env:TEMP\rulebox-crypto-tests\codec.test.mjs"`
Expected: `codec: ok`

- [ ] **Step 5: 提交**

```powershell
git add src/core/codec.js
git commit -m "feat(tools): 新增编码解码核心模块"
```

---

### Task 2: 纯 JS MD5

**Files:**
- Create: `d:\RuleBox\src\core\md5.js`
- Test: `%TEMP%\rulebox-crypto-tests\md5.test.mjs`（临时文件，不提交）

- [ ] **Step 1: 写失败测试**

创建 `%TEMP%\rulebox-crypto-tests\md5.test.mjs`：

```js
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { md5Bytes, md5Hex } from 'file:///D:/RuleBox/src/core/md5.js';
import { bytesToHex, utf8Encode } from 'file:///D:/RuleBox/src/core/codec.js';

assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
assert.equal(md5Hex('The quick brown fox jumps over the lazy dog'), '9e107d9d372bb6826bd81d3542a419d6');
assert.equal(md5Hex('中文测试'), createHash('md5').update('中文测试', 'utf8').digest('hex'));
assert.equal(md5Bytes(utf8Encode('abc')).length, 16);
assert.equal(bytesToHex(md5Bytes(utf8Encode('abc'))), '900150983cd24fb0d6963f7d28e17f72');

for (let i = 0; i < 200; i += 1) {
  const bytes = randomBytes(i);
  const expected = createHash('md5').update(bytes).digest('hex');
  assert.equal(bytesToHex(md5Bytes(new Uint8Array(bytes))), expected);
}

console.log('md5: ok');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node "$env:TEMP\rulebox-crypto-tests\md5.test.mjs"`
Expected: `ERR_MODULE_NOT_FOUND`。

- [ ] **Step 3: 实现 md5.js**

创建 `d:\RuleBox\src\core\md5.js`：

```js
/**
 * 纯 JS MD5。
 * Web Crypto 不提供 MD5，而渗透场景又经常需要计算与校验 MD5，
 * 所以这里按 RFC 1321 实现一份，输入输出均为字节，避免编码歧义。
 */

import { bytesToHex, utf8Encode } from './codec.js';

const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];

const K = new Uint32Array(64);
for (let i = 0; i < 64; i += 1) {
  K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

function rotateLeft(value, bits) {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/** 计算 MD5，返回 16 字节摘要 */
export function md5Bytes(input) {
  const source = input instanceof Uint8Array ? input : new Uint8Array(input);
  const paddedLength = (((source.length + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(source);
  buffer[source.length] = 0x80;

  const view = new DataView(buffer.buffer);
  const bitLengthLow = (source.length * 8) >>> 0;
  const bitLengthHigh = Math.floor(source.length / 0x20000000) >>> 0;
  view.setUint32(paddedLength - 8, bitLengthLow, true);
  view.setUint32(paddedLength - 4, bitLengthHigh, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const block = new Uint32Array(16);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      block[i] = view.getUint32(offset + i * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }

      const sum = (a + f + K[i] + block[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotateLeft(sum, SHIFT[i])) >>> 0;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

/** 计算 MD5 并返回小写十六进制；字符串按 UTF-8 处理 */
export function md5Hex(value) {
  const bytes = typeof value === 'string' ? utf8Encode(value) : value;
  return bytesToHex(md5Bytes(bytes));
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node "$env:TEMP\rulebox-crypto-tests\md5.test.mjs"`
Expected: `md5: ok`

- [ ] **Step 5: 提交**

```powershell
git add src/core/md5.js
git commit -m "feat(tools): 新增纯 JS MD5 实现"
```

---

### Task 3: 哈希计算、HMAC 与格式识别

**Files:**
- Create: `d:\RuleBox\src\core\hash.js`
- Test: `%TEMP%\rulebox-crypto-tests\hash.test.mjs`（临时文件，不提交）

- [ ] **Step 1: 写失败测试**

创建 `%TEMP%\rulebox-crypto-tests\hash.test.mjs`：

```js
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  HASH_ALGOS, computeHash, computeHmac, computeHashes, splitBatch, identifyHash
} from 'file:///D:/RuleBox/src/core/hash.js';

assert.equal(await computeHash('md5', 'abc'), '900150983cd24fb0d6963f7d28e17f72');
assert.equal(
  await computeHash('sha256', 'abc'),
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
);
assert.equal(
  await computeHash('sha1', 'abc'),
  createHash('sha1').update('abc').digest('hex')
);
assert.equal(
  await computeHash('sha512', 'abc'),
  createHash('sha512').update('abc').digest('hex')
);
await assert.rejects(() => computeHash('nope', 'abc'), /不支持/);

assert.equal(
  await computeHmac('md5', 'The quick brown fox jumps over the lazy dog', 'key'),
  '80070713463e7749b90c2dc24911e275'
);
assert.equal(
  await computeHmac('sha256', 'abc', 'key'),
  createHmac('sha256', 'key').update('abc').digest('hex')
);

const batch = await computeHashes('md5', ['a', 'b']);
assert.deepEqual(batch, [
  { input: 'a', output: '0cc175b9c0f1b6a831c399e269772661' },
  { input: 'b', output: '92eb5ffee6ae2fec3ad71c777531578f' }
]);
assert.deepEqual(splitBatch(' a \n\n b\r\n'), ['a', 'b']);

assert.ok(identifyHash('900150983cd24fb0d6963f7d28e17f72').some((item) => item.name === 'MD5'));
assert.ok(identifyHash('a'.repeat(40)).some((item) => item.name === 'SHA-1'));
assert.ok(identifyHash('a'.repeat(64)).some((item) => item.name === 'SHA-256'));
assert.ok(identifyHash('$2y$10$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012').some((item) => item.name === 'bcrypt'));
assert.equal(identifyHash('').length, 0);
assert.equal(identifyHash('hello').length, 0);

assert.ok(HASH_ALGOS.some((algo) => algo.id === 'hmac-md5'));

console.log('hash: ok');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node "$env:TEMP\rulebox-crypto-tests\hash.test.mjs"`
Expected: `ERR_MODULE_NOT_FOUND`。

- [ ] **Step 3: 实现 hash.js**

创建 `d:\RuleBox\src\core\hash.js`：

```js
/**
 * 哈希计算与识别。
 * SHA 系列与 HMAC-SHA 走 Web Crypto；MD5 与 HMAC-MD5 走纯 JS，
 * 因为浏览器 Web Crypto 不提供这两项。
 */

import { utf8Encode, bytesToHex } from './codec.js';
import { md5Bytes, md5Hex } from './md5.js';

const WEB_HASH_NAME = {
  sha1: 'SHA-1',
  sha256: 'SHA-256',
  sha384: 'SHA-384',
  sha512: 'SHA-512'
};

/** 下拉框用算法清单，kind 用于分组与是否显示密钥输入 */
export const HASH_ALGOS = [
  { id: 'md5', name: 'MD5', kind: 'hash' },
  { id: 'sha1', name: 'SHA-1', kind: 'hash' },
  { id: 'sha256', name: 'SHA-256', kind: 'hash' },
  { id: 'sha384', name: 'SHA-384', kind: 'hash' },
  { id: 'sha512', name: 'SHA-512', kind: 'hash' },
  { id: 'hmac-md5', name: 'HMAC-MD5', kind: 'hmac' },
  { id: 'hmac-sha1', name: 'HMAC-SHA1', kind: 'hmac' },
  { id: 'hmac-sha256', name: 'HMAC-SHA256', kind: 'hmac' },
  { id: 'hmac-sha512', name: 'HMAC-SHA512', kind: 'hmac' }
];

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 纯 JS HMAC-MD5，keyBytes 与 messageBytes 均为字节 */
export function hmacMd5Bytes(keyBytes, messageBytes) {
  const blockSize = 64;
  const key = keyBytes.length > blockSize ? md5Bytes(keyBytes) : keyBytes;
  const padded = new Uint8Array(blockSize);
  padded.set(key);
  const innerPad = new Uint8Array(blockSize);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    innerPad[i] = padded[i] ^ 0x36;
    outerPad[i] = padded[i] ^ 0x5c;
  }
  return md5Bytes(concatBytes(outerPad, md5Bytes(concatBytes(innerPad, messageBytes))));
}

function normalizeAlgorithm(algo) {
  return String(algo ?? '').toLowerCase();
}

/** 计算单个哈希，返回小写十六进制 */
export async function computeHash(algo, text) {
  const id = normalizeAlgorithm(algo);
  if (id === 'md5') return md5Hex(text);

  const name = WEB_HASH_NAME[id];
  if (!name) throw new Error(`不支持的哈希算法：${algo}`);
  const buffer = await crypto.subtle.digest(name, utf8Encode(text));
  return bytesToHex(new Uint8Array(buffer));
}

/** 计算 HMAC，返回小写十六进制 */
export async function computeHmac(algo, text, key) {
  const id = normalizeAlgorithm(algo);
  const keyBytes = utf8Encode(key);

  if (id === 'md5') return bytesToHex(hmacMd5Bytes(keyBytes, utf8Encode(text)));

  const name = WEB_HASH_NAME[id];
  if (!name) throw new Error(`不支持的 HMAC 算法：${algo}`);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: name },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, utf8Encode(text));
  return bytesToHex(new Uint8Array(signature));
}

/** 按行批量计算，忽略空行 */
export async function computeHashes(algo, lines) {
  const results = [];
  for (const input of lines) {
    results.push({ input, output: await computeHash(algo, input) });
  }
  return results;
}

/** 把多行文本拆成非空条目 */
export function splitBatch(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

const HEX_LENGTH_HINTS = {
  8: '可能是 CRC32 或截断哈希',
  16: '可能是 MySQL 4.1 之前的密码哈希',
  32: '可能是 MD5 / NTLM / MD4',
  40: '可能是 SHA-1 / MySQL 4.1+ / RIPEMD-160',
  56: '可能是 SHA-224',
  64: '可能是 SHA-256 / SHA3-256 / BLAKE2s',
  96: '可能是 SHA-384',
  128: '可能是 SHA-512 / Whirlpool'
};

const HEX_LENGTH_NAMES = {
  32: 'MD5',
  40: 'SHA-1',
  56: 'SHA-224',
  64: 'SHA-256',
  96: 'SHA-384',
  128: 'SHA-512'
};

/** 识别常见哈希格式，返回候选列表；识别不出返回空数组 */
export function identifyHash(value) {
  const text = String(value ?? '').trim();
  if (!text) return [];
  const results = [];

  if (/^\$2[aby]?\$\d{2}\$[./A-Za-z0-9]{53}$/.test(text)) {
    results.push({ name: 'bcrypt', note: '带盐的自适应哈希，通常需要专用工具校验' });
  }
  if (/^\$argon2(id|i|d)\$/.test(text)) {
    results.push({ name: 'Argon2', note: '带参数的现代密码哈希' });
  }
  if (/^\$1\$[./A-Za-z0-9]{1,8}\$/.test(text)) {
    results.push({ name: 'md5crypt', note: 'Linux crypt(3) 的 MD5 变体' });
  }
  if (/^\$5\$[./A-Za-z0-9]{1,16}\$/.test(text)) {
    results.push({ name: 'sha256crypt', note: 'Linux crypt(3) 的 SHA-256 变体' });
  }
  if (/^\$6\$[./A-Za-z0-9]{1,16}\$/.test(text)) {
    results.push({ name: 'sha512crypt', note: 'Linux crypt(3) 的 SHA-512 变体' });
  }

  if (/^[a-f0-9]+$/i.test(text)) {
    const name = HEX_LENGTH_NAMES[text.length];
    const note = HEX_LENGTH_HINTS[text.length];
    if (name) results.push({ name, note });
  }

  return results;
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node "$env:TEMP\rulebox-crypto-tests\hash.test.mjs"`
Expected: `hash: ok`

- [ ] **Step 5: 提交**

```powershell
git add src/core/hash.js
git commit -m "feat(tools): 新增哈希计算与格式识别"
```

---

### Task 4: 对称加解密

**Files:**
- Create: `d:\RuleBox\src\core\symmetric.js`
- Test: `%TEMP%\rulebox-crypto-tests\symmetric.test.mjs`（临时文件，不提交）

- [ ] **Step 1: 写失败测试**

创建 `%TEMP%\rulebox-crypto-tests\symmetric.test.mjs`：

```js
import assert from 'node:assert/strict';
import {
  CIPHER_ALGOS, parseBytes, formatBytes, deriveKeyFromPassword,
  rc4, xorBytes, runSymmetricTransform, isOpenSslSalted
} from 'file:///D:/RuleBox/src/core/symmetric.js';
import { bytesToHex } from 'file:///D:/RuleBox/src/core/codec.js';

assert.equal(formatBytes(parseBytes('00ff10', 'hex'), 'hex'), '00ff10');
assert.equal(formatBytes(parseBytes('aGVsbG8=', 'base64'), 'utf8'), 'hello');
assert.equal(formatBytes(parseBytes('hello', 'utf8'), 'base64'), 'aGVsbG8=');
assert.throws(() => parseBytes('x', 'nope'), /未知/);

assert.equal(
  bytesToHex(await deriveKeyFromPassword('password', parseBytes('salt', 'utf8'), { iterations: 1, keyLength: 32 })),
  '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b'
);

assert.equal(bytesToHex(rc4(parseBytes('Key', 'utf8'), parseBytes('Plaintext', 'utf8'))), 'bbf316e8d940af0ad3');
assert.equal(
  bytesToHex(xorBytes(parseBytes('0102', 'hex'), parseBytes('00000000', 'hex'))),
  '01020102'
);
assert.throws(() => xorBytes(new Uint8Array(0), new Uint8Array(1)), /密钥/);

const ctr = await runSymmetricTransform({
  algorithm: 'aes-ctr',
  direction: 'encrypt',
  input: '6bc1bee22e409f96e93d7e117393172a',
  inputFormat: 'hex',
  outputFormat: 'hex',
  keySource: 'text',
  keyText: '2b7e151628aed2a6abf7158809cf4f3c',
  keyFormat: 'hex',
  ivText: 'f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff',
  ivFormat: 'hex'
});
assert.equal(ctr, '874d6191b620e3261bef6864990db6ce');

const cbcKey = {
  algorithm: 'aes-cbc',
  keySource: 'text',
  keyText: '00112233445566778899aabbccddeeff',
  keyFormat: 'hex',
  ivText: '000102030405060708090a0b0c0d0e0f',
  ivFormat: 'hex'
};
const cbcEncrypted = await runSymmetricTransform({
  ...cbcKey, direction: 'encrypt', input: 'hello 世界', outputFormat: 'base64'
});
const cbcDecrypted = await runSymmetricTransform({
  ...cbcKey, direction: 'decrypt', input: cbcEncrypted, inputFormat: 'base64', outputFormat: 'utf8'
});
assert.equal(cbcDecrypted, 'hello 世界');

const gcmKey = {
  algorithm: 'aes-gcm',
  keySource: 'text',
  keyText: '00112233445566778899aabbccddeeff',
  keyFormat: 'hex',
  ivText: '000102030405060708090a0b',
  ivFormat: 'hex'
};
const gcmEncrypted = await runSymmetricTransform({
  ...gcmKey, direction: 'encrypt', input: 'gcm data', outputFormat: 'base64'
});
assert.equal(
  await runSymmetricTransform({
    ...gcmKey, direction: 'decrypt', input: gcmEncrypted, inputFormat: 'base64', outputFormat: 'utf8'
  }),
  'gcm data'
);

const openssl = await runSymmetricTransform({
  algorithm: 'aes-cbc',
  direction: 'encrypt',
  input: 'secret',
  keySource: 'password',
  password: 'pass',
  saltText: '0102030405060708',
  saltFormat: 'hex',
  openSslCompat: true,
  outputFormat: 'base64'
});
const opensslBytes = parseBytes(openssl, 'base64');
assert.equal(isOpenSslSalted(opensslBytes), true);
assert.equal(bytesToHex(opensslBytes.slice(0, 8)), '53616c7465645f5f');
assert.equal(
  await runSymmetricTransform({
    algorithm: 'aes-cbc',
    direction: 'decrypt',
    input: openssl,
    inputFormat: 'base64',
    keySource: 'password',
    password: 'pass',
    openSslCompat: true,
    outputFormat: 'utf8'
  }),
  'secret'
);

assert.equal(await runSymmetricTransform({ algorithm: 'rot13', direction: 'encrypt', input: 'Hello' }), 'Uryyb');
assert.equal(await runSymmetricTransform({ algorithm: 'caesar', direction: 'encrypt', input: 'abc', caesarShiftValue: 3 }), 'def');
assert.equal(await runSymmetricTransform({ algorithm: 'caesar', direction: 'decrypt', input: 'def', caesarShiftValue: 3 }), 'abc');

assert.ok(CIPHER_ALGOS.some((item) => item.id === 'aes-gcm'));

console.log('symmetric: ok');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node "$env:TEMP\rulebox-crypto-tests\symmetric.test.mjs"`
Expected: `ERR_MODULE_NOT_FOUND`。

- [ ] **Step 3: 实现 symmetric.js**

创建 `d:\RuleBox\src\core\symmetric.js`：

```js
/**
 * 对称加解密。
 * AES 走 Web Crypto，RC4 / XOR 为纯 JS；
 * 口令派生使用 PBKDF2-SHA256；另提供 OpenSSL / CryptoJS Salted 兼容。
 */

import {
  utf8Encode, utf8Decode, bytesToHex, hexToBytes,
  bytesToBase64, base64ToBytes, bytesToBase64Url, base64UrlToBytes,
  rot13, caesarShift, caesarDecode
} from './codec.js';
import { md5Bytes } from './md5.js';

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 加密算法清单 */
export const CIPHER_ALGOS = [
  { id: 'aes-cbc', name: 'AES-CBC', type: 'aes', mode: 'CBC', ivLength: 16 },
  { id: 'aes-ctr', name: 'AES-CTR', type: 'aes', mode: 'CTR', ivLength: 16 },
  { id: 'aes-gcm', name: 'AES-GCM', type: 'aes', mode: 'GCM', ivLength: 12 },
  { id: 'rc4', name: 'RC4', type: 'stream', ivLength: 0 },
  { id: 'xor', name: 'XOR 重复密钥', type: 'stream', ivLength: 0 },
  { id: 'rot13', name: 'ROT13', type: 'text', ivLength: 0 },
  { id: 'caesar', name: 'Caesar 位移', type: 'text', ivLength: 0 }
];

export const DATA_FORMATS = ['utf8', 'hex', 'base64', 'base64url'];

/** 把文本按指定格式解析成字节 */
export function parseBytes(text, format = 'utf8') {
  switch (format) {
    case 'hex':
      return hexToBytes(text);
    case 'base64':
      return base64ToBytes(text);
    case 'base64url':
      return base64UrlToBytes(text);
    case 'utf8':
      return utf8Encode(text);
    default:
      throw new Error('未知的数据格式');
  }
}

/** 把字节按指定格式输出为文本 */
export function formatBytes(bytes, format = 'base64') {
  switch (format) {
    case 'hex':
      return bytesToHex(bytes);
    case 'base64':
      return bytesToBase64(bytes);
    case 'base64url':
      return bytesToBase64Url(bytes);
    case 'utf8':
      return utf8Decode(bytes);
    default:
      throw new Error('未知的数据格式');
  }
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

/** PBKDF2-SHA256 口令派生，返回原始密钥字节 */
export async function deriveKeyFromPassword(password, saltBytes, { iterations = 100000, keyLength = 32 } = {}) {
  if (!password) throw new Error('请输入口令');
  if (!saltBytes || saltBytes.length === 0) throw new Error('口令派生需要盐值');
  if (!Number.isInteger(iterations) || iterations < 1000) throw new Error('迭代次数至少 1000');
  if (![16, 24, 32].includes(keyLength)) throw new Error('密钥长度必须是 16 / 24 / 32 字节');

  const baseKey = await crypto.subtle.importKey(
    'raw',
    utf8Encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    keyLength * 8
  );
  return new Uint8Array(bits);
}

/** OpenSSL EVP_BytesToKey（MD5 版），用于解密 CryptoJS / OpenSSL Salted 数据 */
export function evpBytesToKey(passwordBytes, saltBytes, keyLength = 32, ivLength = 16) {
  const needed = keyLength + ivLength;
  const blocks = [];
  let previous = new Uint8Array(0);
  let total = 0;
  while (total < needed) {
    previous = md5Bytes(concatBytes(previous, passwordBytes, saltBytes));
    blocks.push(previous);
    total += previous.length;
  }
  const material = concatBytes(...blocks);
  return {
    key: material.slice(0, keyLength),
    iv: material.slice(keyLength, keyLength + ivLength)
  };
}

const OPENSSL_MAGIC = utf8Encode('Salted__');

/** 判断字节是否以 OpenSSL Salted 头开始 */
export function isOpenSslSalted(bytes) {
  if (bytes.length <= 16) return false;
  return OPENSSL_MAGIC.every((byte, index) => bytes[index] === byte);
}

async function aesEncrypt(mode, dataBytes, keyBytes, ivBytes) {
  if (![16, 24, 32].includes(keyBytes.length)) {
    throw new Error('AES 密钥必须是 16 / 24 / 32 字节');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: `AES-${mode}` },
    false,
    ['encrypt']
  );
  let algorithm;
  if (mode === 'GCM') {
    algorithm = { name: 'AES-GCM', iv: ivBytes, tagLength: 128 };
  } else if (mode === 'CTR') {
    algorithm = { name: 'AES-CTR', counter: ivBytes, length: 128 };
  } else {
    algorithm = { name: 'AES-CBC', iv: ivBytes };
  }
  const result = await crypto.subtle.encrypt(algorithm, key, dataBytes);
  return new Uint8Array(result);
}

async function aesDecrypt(mode, dataBytes, keyBytes, ivBytes) {
  if (![16, 24, 32].includes(keyBytes.length)) {
    throw new Error('AES 密钥必须是 16 / 24 / 32 字节');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: `AES-${mode}` },
    false,
    ['decrypt']
  );
  let algorithm;
  if (mode === 'GCM') {
    algorithm = { name: 'AES-GCM', iv: ivBytes, tagLength: 128 };
  } else if (mode === 'CTR') {
    algorithm = { name: 'AES-CTR', counter: ivBytes, length: 128 };
  } else {
    algorithm = { name: 'AES-CBC', iv: ivBytes };
  }
  const result = await crypto.subtle.decrypt(algorithm, key, dataBytes);
  return new Uint8Array(result);
}

/** OpenSSL Salted 加密：Salted__ + 8 字节盐 + AES-256-CBC 密文 */
export async function encryptOpenSslSalted(plaintextBytes, password, saltBytes) {
  if (!password) throw new Error('请输入口令');
  if (!saltBytes || saltBytes.length !== 8) throw new Error('OpenSSL Salted 的盐必须是 8 字节');
  const { key, iv } = evpBytesToKey(utf8Encode(password), saltBytes, 32, 16);
  const cipherBytes = await aesEncrypt('CBC', plaintextBytes, key, iv);
  return concatBytes(OPENSSL_MAGIC, saltBytes, cipherBytes);
}

/** OpenSSL Salted 解密 */
export async function decryptOpenSslSalted(cipherBytes, password) {
  if (!password) throw new Error('请输入口令');
  if (!isOpenSslSalted(cipherBytes)) throw new Error('数据不是 OpenSSL Salted 格式');
  const saltBytes = cipherBytes.slice(8, 16);
  const payload = cipherBytes.slice(16);
  const { key, iv } = evpBytesToKey(utf8Encode(password), saltBytes, 32, 16);
  return aesDecrypt('CBC', payload, key, iv);
}

/** RC4 流加密（加解密同一函数） */
export function rc4(keyBytes, dataBytes) {
  if (!keyBytes || keyBytes.length === 0) throw new Error('RC4 需要密钥');
  const state = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) state[i] = i;

  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + state[i] + keyBytes[i % keyBytes.length]) & 0xff;
    const tmp = state[i];
    state[i] = state[j];
    state[j] = tmp;
  }

  const out = new Uint8Array(dataBytes.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < dataBytes.length; k += 1) {
    i = (i + 1) & 0xff;
    j = (j + state[i]) & 0xff;
    const tmp = state[i];
    state[i] = state[j];
    state[j] = tmp;
    out[k] = dataBytes[k] ^ state[(state[i] + state[j]) & 0xff];
  }
  return out;
}

/** 重复密钥 XOR（加解密同一函数） */
export function xorBytes(keyBytes, dataBytes) {
  if (!keyBytes || keyBytes.length === 0) throw new Error('XOR 需要密钥');
  const out = new Uint8Array(dataBytes.length);
  for (let i = 0; i < dataBytes.length; i += 1) {
    out[i] = dataBytes[i] ^ keyBytes[i % keyBytes.length];
  }
  return out;
}

/**
 * 统一加解密入口。
 * 输入输出全部是字符串，UI 不需要理解字节细节。
 */
export async function runSymmetricTransform({
  algorithm = 'aes-cbc',
  direction = 'encrypt',
  input = '',
  inputFormat = 'utf8',
  outputFormat = '',
  keySource = 'text',
  keyText = '',
  keyFormat = 'utf8',
  password = '',
  saltText = '',
  saltFormat = 'utf8',
  iterations = 100000,
  keyLength = 32,
  ivText = '',
  ivFormat = 'hex',
  openSslCompat = false,
  caesarShiftValue = 3
} = {}) {
  const cipher = CIPHER_ALGOS.find((item) => item.id === algorithm);
  if (!cipher) throw new Error('未知的加密算法');
  const encrypting = direction === 'encrypt';

  if (cipher.type === 'text') {
    if (algorithm === 'rot13') return rot13(input);
    return encrypting ? caesarShift(input, caesarShiftValue) : caesarDecode(input, caesarShiftValue);
  }

  if (cipher.type === 'stream') {
    const keyBytes = parseBytes(keyText, keyFormat);
    if (keyBytes.length === 0) throw new Error('请输入密钥');
    const dataBytes = parseBytes(input, inputFormat);
    const result = algorithm === 'rc4' ? rc4(keyBytes, dataBytes) : xorBytes(keyBytes, dataBytes);
    return formatBytes(result, outputFormat || (encrypting ? 'base64' : 'utf8'));
  }

  const dataBytes = parseBytes(input, inputFormat);
  const targetFormat = outputFormat || (encrypting ? 'base64' : 'utf8');

  if (openSslCompat) {
    if (algorithm !== 'aes-cbc') throw new Error('OpenSSL Salted 仅支持 AES-CBC');
    if (keySource !== 'password') throw new Error('OpenSSL Salted 需要使用口令派生');
    if (!password) throw new Error('请输入口令');
    if (encrypting) {
      const saltBytes = saltText ? parseBytes(saltText, saltFormat) : randomBytes(8);
      if (saltBytes.length !== 8) throw new Error('OpenSSL Salted 的盐必须是 8 字节');
      const result = await encryptOpenSslSalted(dataBytes, password, saltBytes);
      return formatBytes(result, targetFormat === 'utf8' ? 'base64' : targetFormat);
    }
    const result = await decryptOpenSslSalted(dataBytes, password);
    return formatBytes(result, targetFormat);
  }

  let keyBytes;
  if (keySource === 'password') {
    const saltBytes = parseBytes(saltText, saltFormat);
    if (saltBytes.length < 8) throw new Error('口令派生的盐至少 8 字节');
    keyBytes = await deriveKeyFromPassword(password, saltBytes, { iterations, keyLength });
  } else {
    keyBytes = parseBytes(keyText, keyFormat);
  }

  if (![16, 24, 32].includes(keyBytes.length)) {
    throw new Error('AES 密钥必须是 16 / 24 / 32 字节');
  }

  const ivBytes = parseBytes(ivText, ivFormat);
  if (ivBytes.length !== cipher.ivLength) {
    throw new Error(`${cipher.mode} 的 IV 必须是 ${cipher.ivLength} 字节`);
  }

  const result = encrypting
    ? await aesEncrypt(cipher.mode, dataBytes, keyBytes, ivBytes)
    : await aesDecrypt(cipher.mode, dataBytes, keyBytes, ivBytes);
  return formatBytes(result, targetFormat);
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node "$env:TEMP\rulebox-crypto-tests\symmetric.test.mjs"`
Expected: `symmetric: ok`

- [ ] **Step 5: 提交**

```powershell
git add src/core/symmetric.js
git commit -m "feat(tools): 新增对称加解密与口令派生"
```

---

### Task 5: 哈希反查适配器

**Files:**
- Create: `d:\RuleBox\src\core\hash-lookup.js`
- Test: `%TEMP%\rulebox-crypto-tests\hash-lookup.test.mjs`（临时文件，不提交）

- [ ] **Step 1: 写失败测试**

创建 `%TEMP%\rulebox-crypto-tests\hash-lookup.test.mjs`：

```js
import assert from 'node:assert/strict';
import {
  LOOKUP_PROVIDERS, getLookupProvider, normalizeLookupHashes, sortLookupResults
} from 'file:///D:/RuleBox/src/core/hash-lookup.js';

const md5 = '900150983cd24fb0d6963f7d28e17f72';
const md5b = '0cc175b9c0f1b6a831c399e269772661';

const normalized = normalizeLookupHashes(`${md5}\n${md5}\n${md5b}\nnot-a-hash`);
assert.deepEqual(normalized.hashes, [md5, md5b]);
assert.deepEqual(normalized.invalid, ['not-a-hash']);
assert.equal(normalized.duplicates, 1);

const md5decrypt = getLookupProvider('md5decrypt');
const request = md5decrypt.buildRequest([md5], 'KEY123');
assert.equal(request.method, 'POST');
assert.equal(request.headers.Authorization, 'Bearer KEY123');
assert.deepEqual(JSON.parse(request.body), { action: 'lookup', hashes: [md5] });

const parsed = md5decrypt.parseResponse({
  success: true,
  results: [{ hash: md5, found: true, plaintext: 'abc', type: 'md5' }]
});
assert.deepEqual(parsed, [{ hash: md5, found: true, plaintext: 'abc', algorithm: 'md5', error: '' }]);
assert.throws(() => md5decrypt.parseResponse({ success: false }), /失败/);

const hashesCom = getLookupProvider('hashes');
const hashesRequest = hashesCom.buildRequest([md5, md5b], 'KEY456');
assert.equal(hashesRequest.body.get('key'), 'KEY456');
assert.deepEqual(hashesRequest.body.getAll('hashes[]'), [md5, md5b]);

const hashesParsed = hashesCom.parseResponse({
  success: true,
  founds: [{ hash: md5, plaintext: 'abc', algorithm: 'md5' }],
  unfounds: [{ hash: md5b }]
});
assert.equal(hashesParsed.length, 2);
assert.equal(hashesParsed.find((row) => row.hash === md5).plaintext, 'abc');
assert.equal(hashesParsed.find((row) => row.hash === md5b).found, false);

const sorted = sortLookupResults(hashesParsed, [md5b, md5]);
assert.equal(sorted[0].hash, md5b);
assert.equal(sorted[1].hash, md5);
assert.equal(sorted[0].plaintext, '');

assert.deepEqual(LOOKUP_PROVIDERS.map((item) => item.id), ['md5decrypt', 'hashes']);
assert.equal(getLookupProvider('unknown').id, 'md5decrypt');

console.log('hash-lookup: ok');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node "$env:TEMP\rulebox-crypto-tests\hash-lookup.test.mjs"`
Expected: `ERR_MODULE_NOT_FOUND`。

- [ ] **Step 3: 实现 hash-lookup.js**

创建 `d:\RuleBox\src\core\hash-lookup.js`：

```js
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
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node "$env:TEMP\rulebox-crypto-tests\hash-lookup.test.mjs"`
Expected: `hash-lookup: ok`

- [ ] **Step 5: 提交**

```powershell
git add src/core/hash-lookup.js
git commit -m "feat(tools): 新增哈希反查平台适配器"
```

---

### Task 6: Cookie 格式化

**Files:**
- Create: `d:\RuleBox\src\core\cookie.js`
- Test: `%TEMP%\rulebox-crypto-tests\cookie.test.mjs`（临时文件，不提交）

- [ ] **Step 1: 写失败测试**

创建 `%TEMP%\rulebox-crypto-tests\cookie.test.mjs`：

```js
import assert from 'node:assert/strict';
import {
  sortCookies, filterCookies, formatCookieHeader, formatCookieLines,
  formatCookieJson, formatCookieCurl, cookieFlags, maskCookieValue
} from 'file:///D:/RuleBox/src/core/cookie.js';

const cookies = [
  { name: 'sid', value: 'abc123', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax', session: true },
  { name: 'theme', value: 'dark', domain: '.example.com', path: '/app', secure: false, httpOnly: false, sameSite: 'no_restriction', expirationDate: 1800000000 }
];

assert.equal(formatCookieHeader(cookies), 'theme=dark; sid=abc123');
assert.equal(formatCookieLines(cookies), 'theme=dark\nsid=abc123');
assert.equal(formatCookieJson(cookies), JSON.stringify([
  {
    name: 'theme', value: 'dark', domain: '.example.com', path: '/app',
    secure: false, httpOnly: false, sameSite: 'no_restriction',
    expirationDate: 1800000000, session: false
  },
  {
    name: 'sid', value: 'abc123', domain: '.example.com', path: '/',
    secure: true, httpOnly: true, sameSite: 'lax',
    expirationDate: null, session: true
  }
], null, 2));

assert.deepEqual(cookieFlags(cookies[0]), ['SameSite=no_restriction']);
assert.deepEqual(cookieFlags(cookies[1]), ['Secure', 'HttpOnly', 'SameSite=Lax', 'Session']);
assert.equal(maskCookieValue(), '••••••');

assert.equal(
  formatCookieCurl(cookies, "https://example.com/a'b"),
  "curl 'https://example.com/a'\\''b' -H 'Cookie: theme=dark; sid=abc123'"
);

assert.deepEqual(sortCookies(cookies).map((item) => item.name), ['sid', 'theme']);
assert.deepEqual(filterCookies(cookies, 'dark').map((item) => item.name), ['theme']);
assert.deepEqual(filterCookies(cookies, 'EXAMPLE.COM').map((item) => item.name), ['sid', 'theme']);
assert.deepEqual(filterCookies(cookies, '').length, 2);

console.log('cookie: ok');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node "$env:TEMP\rulebox-crypto-tests\cookie.test.mjs"`
Expected: `ERR_MODULE_NOT_FOUND`。

- [ ] **Step 3: 实现 cookie.js**

创建 `d:\RuleBox\src\core\cookie.js`：

```js
/**
 * Cookie 格式化。
 * 只做纯数据转换，不访问 chrome.cookies，也不写存储。
 */

function hasExpiration(cookie) {
  return Number.isFinite(cookie.expirationDate);
}

/** 按域名、路径、名称排序，保证同一站点多次读取顺序稳定 */
export function sortCookies(cookies) {
  return [...cookies].sort((a, b) => {
    const domain = String(a.domain || '').localeCompare(String(b.domain || ''));
    if (domain !== 0) return domain;
    const path = String(a.path || '').localeCompare(String(b.path || ''));
    if (path !== 0) return path;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

/** 关键字筛选，匹配名称、值、域名、路径 */
export function filterCookies(cookies, keyword) {
  const text = String(keyword ?? '').trim().toLowerCase();
  if (!text) return cookies;
  return cookies.filter((cookie) => [cookie.name, cookie.value, cookie.domain, cookie.path]
    .some((field) => String(field ?? '').toLowerCase().includes(text)));
}

/** 请求头格式：name=value; name2=value2 */
export function formatCookieHeader(cookies) {
  return cookies
    .filter((cookie) => cookie.name)
    .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
    .join('; ');
}

/** 逐行格式：每行一个 name=value */
export function formatCookieLines(cookies) {
  return cookies
    .filter((cookie) => cookie.name)
    .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
    .join('\n');
}

/** JSON 格式，字段与 chrome.cookies.Cookie 对齐 */
export function formatCookieJson(cookies) {
  return JSON.stringify(cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: String(cookie.sameSite || 'unspecified'),
    expirationDate: hasExpiration(cookie) ? cookie.expirationDate : null,
    session: !hasExpiration(cookie)
  })), null, 2);
}

/** 单引号安全转义，避免 curl 命令被 Cookie 值截断 */
export function escapeShellSingleQuote(text) {
  return String(text ?? '').replace(/'/g, `'\\''`);
}

/** curl 命令格式 */
export function formatCookieCurl(cookies, url) {
  const header = formatCookieHeader(cookies);
  return `curl '${escapeShellSingleQuote(url)}' -H 'Cookie: ${escapeShellSingleQuote(header)}'`;
}

/** 展示用标志位 */
export function cookieFlags(cookie) {
  const flags = [];
  if (cookie.secure) flags.push('Secure');
  if (cookie.httpOnly) flags.push('HttpOnly');
  if (cookie.sameSite && cookie.sameSite !== 'unspecified') {
    const label = cookie.sameSite === 'lax'
      ? 'Lax'
      : cookie.sameSite === 'strict'
        ? 'Strict'
        : 'None';
    flags.push(`SameSite=${label}`);
  }
  if (!hasExpiration(cookie)) flags.push('Session');
  return flags;
}

/** 隐藏值时不泄露长度，统一用固定掩码 */
export function maskCookieValue() {
  return '••••••';
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node "$env:TEMP\rulebox-crypto-tests\cookie.test.mjs"`
Expected: `cookie: ok`

- [ ] **Step 5: 提交**

```powershell
git add src/core/cookie.js
git commit -m "feat(tools): 新增 Cookie 格式化模块"
```

---

### Task 7: 设置默认值与配置导出脱敏

**目标：** 为反查功能提供默认配置，并在导出配置时剔除 API Key。

**Files:**
- Modify: `src/core/defaults.js`、`src/core/storage.js`

**验收标准：**
- `DEFAULT_SETTINGS.tools.lookup` 含 `enabled: false`、`provider: 'md5decrypt'`、两个平台的 `apiKey: ''`。
- `mergeSettings` 对 `tools` 归一：`enabled` 强制布尔、`provider` 限定在已知枚举、Key 去首尾空格且最长 512 字符。
- `TAB_IDS` 增加 `'tools'`。
- `exportConfig` / `applyConfig` 导入导出时清空 `tools.lookup.providers[*].apiKey`，不把密钥写进配置文件。

- [ ] **Step 1: 实现并通过 Node 断言校验默认值与脱敏行为**
- [ ] **Step 2: 提交** `feat(tools): 新增反查默认配置与导出脱敏`

---

### Task 8: Service Worker 哈希反查通道

**目标：** 在 Service Worker 中实现 `rb:hash-lookup` 消息处理，统一做权限、限流、超时与错误脱敏。

**Files:**
- Modify: `src/background/service-worker.js`

**验收标准：**
- 校验 `settings.tools.lookup.enabled`、`sender.id`、目标平台 host 权限（未授权返回 `needPermission`）。
- 单批最多 20 条且不超过平台 `batchLimit`；2 秒冷却；30 秒请求超时。
- 请求头/请求体全部由 `hash-lookup.js` 构造，Key 只从 `chrome.storage.local` 读取。
- 错误信息脱敏后再返回，不泄露 Key、响应体细节。

- [ ] **Step 1: 用 mock fetch 覆盖成功、未授权、超时、冷却分支**
- [ ] **Step 2: 提交** `feat(tools): 新增哈希反查后台通道`

---

### Task 9: 主界面结构与样式

**目标：** 在 popup 中加入顶部 Cookie 按钮、第 6 个主标签与工具面板容器，并适配三端布局。

**Files:**
- Modify: `src/popup/popup.html`、`src/popup/popup.css`、`src/ui/icons.js`

**验收标准：**
- 头部新增 `#btn-cookie`（位于设置按钮之前），含 Cookie 图标。
- 标签新增 `#tab-tools`，`aria-controls="panel-tools"`；`.rb-tabs` 改为 6 列。
- 新增 `<section id="panel-tools" class="rb-panel rb-tools">` 与 `#tools-root`。
- `.rb-tools` 为纵向 flex、`height: 100%`，子区域可滚动、不穿模。
- 360 / 420 / 680 / 900px 下标签不换行、按钮不溢出、长文本可换行。

- [ ] **Step 1: 用浏览器/DevTools 检查四种宽度下无横向滚动与元素重叠**
- [ ] **Step 2: 提交** `feat(tools): 新增工具标签页结构与样式`

---

### Task 10: 工具主面板骨架

**目标：** 实现 `createToolsPanel`，一次性创建 DOM 并按子工具切换，保留各子工具输入状态。

**Files:**
- Create: `src/ui/tools-panel.js`

**验收标准：**
- 导出 `createToolsPanel({ root, activeTool, lookupProvider, onChange, onOpenSettings })`，返回 `{ element, setActiveTool, showCookie, refreshLookupStatus, clearCurrent }`。
- 子工具切换只切换 `is-active`，不清空其他子工具的输入。
- `onChange` 把 `{ activeTool, lookupProvider }` 回传给 `app.js` 持久化。

- [ ] **Step 1: 接入空面板，验证切换与状态持久化**
- [ ] **Step 2: 提交** `feat(tools): 新增工具主面板骨架`

---

### Task 11: 编码 / 解码子工具

**目标：** 接入 `codec.js`，提供编码方法选择、输入输出、交换与复制。

**验收标准：**
- 支持 Base64 / Base64URL / URL / Hex / HTML / Unicode / JWT / Base32 / Base58 / ROT13 / Caesar / 时间戳 / 进制转换 / JSON 转义。
- 解码非法输入给出可读错误提示，不抛出未捕获异常。
- “交换”把输出回填输入并反转方向；“复制”复用全局复制逻辑，含失败兜底。

- [ ] **Step 1: 逐方法走通编码与解码往返**
- [ ] **Step 2: 提交** `feat(tools): 新增编码解码子工具`

---

### Task 12: 哈希与 HMAC 子工具

**目标：** 接入 `hash.js`，支持批量哈希、HMAC 与格式识别。

**Files:**
- Modify: `src/ui/tools-panel.js`

**验收标准：**
- 支持 MD5 / SHA-1 / SHA-256 / SHA-384 / SHA-512 / HMAC-MD5 / HMAC-SHA1 / HMAC-SHA256。
- 批量模式下按行计算，结果与输入行一一对应；空行跳过并在提示中说明。
- 识别结果给出候选类型与置信度；未知格式提示“无法识别”。
- 按钮使用显式变量引用，不依赖易碎的 `:last-of-type` 选择器。

- [ ] **Step 1: 覆盖单条、批量、HMAC、识别四类场景**
- [ ] **Step 2: 提交** `feat(tools): 新增哈希与 HMAC 子工具`

---

### Task 13: 对称加解密子工具

**目标：** 接入 `symmetric.js`，提供 AES-CBC/CTR/GCM、RC4、XOR、ROT13、Caesar 与 OpenSSL 兼容。

**Files:**
- Modify: `src/ui/tools-panel.js`

**验收标准：**
- AES 支持明文密钥与口令派生（PBKDF2-SHA256）两种来源，密钥可 16/24/32 字节，IV 按模式校验长度。
- 口令模式加密且盐为空时自动生成 8 字节随机盐并回填。
- RC4 / XOR 只显示密钥输入，不显示 IV 与盐；文本类算法不显示字节相关字段。
- OpenSSL/CryptoJS Salted 仅对 AES-CBC + 口令模式开放。
- 解密失败（密钥/IV 错误）给出友好提示。

- [ ] **Step 1: 对 CBC/CTR/GCM/RC4/XOR/OpenSSL 做加密→解密往返**
- [ ] **Step 2: 提交** `feat(tools): 新增对称加解密子工具`

---

### Task 14: 哈希反查子工具

**目标：** 接入 `hash-lookup.js` 与 `rb:hash-lookup`，提供平台选择、批量查询与结果展示。

**Files:**
- Modify: `src/ui/tools-panel.js`

**验收标准：**
- 平台下拉来自 `LOOKUP_PROVIDERS`；未启用或未配置 Key 时按钮禁用并引导到设置页。
- 输入按行去重、去空，超过单批上限时提示而不是静默截断。
- 结果按“已解开 / 未解开 / 失败”分组展示，显示算法与明文。
- `needPermission` 时给出授权入口，授权成功后可直接重试。

- [ ] **Step 1: mock 消息通道覆盖未配置、未授权、成功、部分失败**
- [ ] **Step 2: 提交** `feat(tools): 新增哈希反查子工具`

---

### Task 15: Cookie 提取子工具

**目标：** 实现 `createCookieView`，读取当前标签页 Cookie 并支持搜索、隐藏值、复制多种格式。

**Files:**
- Create: `src/ui/cookie-view.js`

**验收标准：**
- 仅处理 http/https 页面；受限协议显示“当前页面不支持”。
- 通过 `chrome.tabs.query({active:true,currentWindow:true})` 取 URL，再 `chrome.cookies.getAll({url})` 读取，不写存储、不外传。
- 支持搜索、隐藏值（固定掩码）、复制请求头 / JSON / 逐行 / curl。
- 无权限或无 Cookie 时显示明确空状态，不显示报错堆栈。

- [ ] **Step 1: 在有/无 Cookie 与受限协议三种场景下验证**
- [ ] **Step 2: 提交** `feat(tools): 新增 Cookie 提取子工具`

---

### Task 16: 接线、设置页、清单与文档

**目标：** 把工具面板接入 `app.js` 与设置页，更新清单权限、版本与 README，并完成整体验证。

**Files:**
- Modify: `src/ui/app.js`、`src/ui/options.js`、`src/options/options.html`、`manifest.json`、`README.md`

**验收标准：**
- `app.js`：`TAB_IDS` 6 项、`TOOL_IDS` 5 项；Ctrl+1..6 切换；`#btn-cookie` 切到工具并打开 Cookie；`uiState` 持久化并校验恢复；footer 文案随标签变化；设置变化时刷新反查状态。
- 设置页：新增「工具」分区，含启用开关、平台下拉、两个 Key 输入与“保存并授权”按钮；Key 输入 500ms 防抖保存，页面隐藏时强制落盘。
- `manifest.json`：版本 2.3.0，新增 `cookies`、`activeTab` 权限，保留 `optional_host_permissions` 通配。
- README 更新功能、快捷键、权限说明与 FAQ。
- 全量检查：`node --check` 全部通过、核心 Node 测试全部通过、无明文密钥/日志泄露、接口均有校验。

- [ ] **Step 1: 加载扩展手动验证五个子工具与 Cookie 快捷入口**
- [ ] **Step 2: 清理临时测试目录，提交** `feat(tools): 接入加解密工具箱并更新设置与文档`
