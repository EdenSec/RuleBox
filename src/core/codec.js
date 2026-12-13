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
  // RFC 4648 允许的尾部字符数为 0/2/4/5/7，其余长度无法还原成完整字节
  const remainder = cleaned.length % 8;
  if (remainder === 1 || remainder === 3 || remainder === 6) {
    throw new Error('Base32 长度不合法，有效长度应为 2、4、5、7 或 8 的整数倍');
  }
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
  const source = String(text ?? '');
  if (source.length > 2048) throw new Error('Base58 内容过长，请控制在 2048 字符以内');
  const bytes = utf8Encode(source);
  if (!bytes.length) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  // 全部是零字节时没有可转换的有效位，digits 会停留在初始的 [0]，会多输出一个字符
  if (zeros === bytes.length) return '1'.repeat(zeros);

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
  // 纯前导 '1' 没有有效数值位，bytes 同样停在初始的 [0]，会多解出一个零字节
  if (zeros === cleaned.length) return utf8Decode(new Uint8Array(zeros));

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
    const code = lower.startsWith('#x')
      ? parseInt(lower.slice(2), 16)
      : lower.startsWith('#') ? parseInt(lower.slice(1), 10) : null;
    if (code !== null) {
      // 与浏览器解析保持一致：空码点、代理区、超出 Unicode 范围的码点都还原成替换字符
      if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '\uFFFD';
      }
      return String.fromCodePoint(code);
    }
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
  const amount = Number(shift);
  // 小数位移会被 String.fromCharCode 静默截断，先明确拒绝，避免出现看似生效的错误结果
  if (!Number.isInteger(amount)) throw new Error('位移量必须是整数');
  const normalized = ((amount % 26) + 26) % 26;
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

/** 时间戳转日期；10 位及以下按秒、11 位及以上按毫秒 */
export function timestampToDate(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{9,14}$/.test(raw)) throw new Error('请输入 9-14 位数字时间戳');
  const num = Number(raw);
  // 11-12 位按秒会得到 5138 年之后的怪值，按毫秒才是合理时间，因此以 11 位为分界
  const ms = raw.length >= 11 ? num : num * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) throw new Error('时间戳超出可解析范围');
  return { iso: date.toISOString(), local: formatLocal(date), ms };
}

/** 日期转时间戳；unit 为 seconds 或 ms */
export function dateToTimestamp(value, unit = 'seconds') {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('请输入日期时间');
  const withTime = text.includes('T') ? text : text.replace(' ', 'T');
  // 纯日期要补上本地零点：new Date('2024-01-01') 按 UTC 解析，
  // 与 '2024-01-01 00:00:00'（本地）相差 8 小时，同一工具里必须统一口径
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(withTime) ? `${withTime}T00:00:00` : withTime;
  let date = new Date(normalized);
  // 斜杠日期（2024/01/01 10:00:00）在部分实现里不认带 T 的写法，回退按原样解析
  if (Number.isNaN(date.getTime()) && normalized !== text) date = new Date(text);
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
  if (text.length > 4096) throw new Error('数值过长，请控制在 4096 字符以内');

  const negative = text.startsWith('-');
  const digits = negative ? text.slice(1) : text;
  if (!digits) throw new Error('请输入要转换的数值');

  let result = 0n;
  for (const ch of digits) {
    const digit = RADIX_DIGITS.indexOf(ch);
    if (digit === -1 || digit >= from) throw new Error(`字符 ${ch} 不属于 ${from} 进制`);
    result = result * BigInt(from) + BigInt(digit);
  }
  return (negative ? '-' : '') + result.toString(to);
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

const BASE64_SHAPE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const BASE32_SHAPE = /^[A-Z2-7]+=*$/;

/**
 * 解码结果是否像正常文本。
 * 二进制数据解出来是替换字符与控制字符，不能拿它当解码结果展示，
 * 否则「自动识别」会把普通单词当 Base64 解出一屏乱码。
 */
function isReadableText(text, sample = 400) {
  const slice = String(text ?? '').slice(0, sample);
  if (!slice) return false;
  let bad = 0;
  for (const ch of slice) {
    const code = ch.codePointAt(0);
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 0x20 || code === 0xfffd) bad += 1;
  }
  return bad / Array.from(slice).length <= 0.02;
}

/**
 * 自动识别：判断输入是「已编码的内容」还是「待编码的原文」。
 * 每种候选都会真正解一次并校验可读性，只认得下可读文本的那一种；
 * 认不出时返回 null，由调用方按原文编码处理。
 */
export function detectCodec(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  // JWT 三段结构最好认，但也要能解出 JSON 才算
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(raw)) {
    try {
      decodeJwt(raw);
      return { id: 'jwt', direction: 'decode' };
    } catch {
      // 结构像但不是合法 JWT，继续往下判断
    }
  }

  if (/^\d{10}$|^\d{13}$/.test(raw)) {
    const year = new Date(raw.length === 13 ? Number(raw) : Number(raw) * 1000).getFullYear();
    if (year >= 1970 && year <= 2100) return { id: 'timestamp', direction: 'decode' };
  }

  if (/^(\\["\\/bfnrtu]|\\u[0-9a-fA-F]{4})/.test(raw)) {
    try {
      const decoded = jsonUnescape(raw);
      if (decoded !== raw && isReadableText(decoded)) return { id: 'json', direction: 'decode' };
    } catch {
      // 不是合法的 JSON 转义
    }
  }

  if (/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/.test(raw)) {
    const decoded = htmlEntityDecode(raw);
    if (decoded !== raw && isReadableText(decoded)) return { id: 'html', direction: 'decode' };
  }

  if (/%[0-9a-f]{2}/i.test(raw)) {
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded !== raw && isReadableText(decoded)) return { id: 'url', direction: 'decode' };
    } catch {
      // 存在不完整的 %xx 转义，按原文处理
    }
  }

  if (/^[0-9a-f]+$/i.test(raw) && raw.length >= 4 && raw.length % 2 === 0) {
    if (isReadableText(utf8Decode(hexToBytes(raw)))) return { id: 'hex', direction: 'decode' };
  }

  if (BASE64_SHAPE.test(raw) && raw.length >= 8 && raw.length % 4 !== 1) {
    try {
      const decoded = utf8Decode(base64ToBytes(raw));
      if (isReadableText(decoded)) {
        return { id: /[-_]/.test(raw) ? 'base64url' : 'base64', direction: 'decode' };
      }
    } catch {
      // 非法 Base64，按原文处理
    }
  }

  if (BASE32_SHAPE.test(raw) && raw.length >= 16 && /[2-7]/.test(raw)) {
    try {
      if (isReadableText(base32Decode(raw))) return { id: 'base32', direction: 'decode' };
    } catch {
      // 非法 Base32，按原文处理
    }
  }

  return null;
}
