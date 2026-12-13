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
  return computeHmacBytes(algo, text, utf8Encode(key));
}

/** 用原始字节作为密钥计算 HMAC，便于界面支持 Hex / Base64 密钥 */
export async function computeHmacBytes(algo, text, keyBytes) {
  const id = normalizeAlgorithm(algo);

  // 空密钥在 WebCrypto 里会抛 DataError，纯 JS 版却算得出结果，这里统一拦截
  if (!keyBytes?.length) throw new Error('HMAC 密钥不能为空');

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

/** 把多行文本拆成非空条目；保留每行首尾空格（会影响哈希值），只跳过纯空白行 */
export function splitBatch(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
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
  8: 'CRC32 / 截断哈希',
  16: 'MySQL 4.1 之前哈希',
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
