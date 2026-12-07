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
