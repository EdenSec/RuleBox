/**
 * MurmurHash3（x86_32）与 favicon 哈希。
 *
 * 部分测绘平台返回的图标指纹是「图标文件经标准 Base64 编码后，
 * 按每 76 字符换行并保留末尾换行」这段文本的有符号 32 位 MurmurHash3。
 * 与文件本身的 MD5 / SHA-256 不同源，因此这里单独实现，便于本地图片比对。
 */

import { bytesToBase64, utf8Encode } from './codec.js';

const LINE_LENGTH = 76;

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  return utf8Encode(input);
}

/** 计算 MurmurHash3 x86_32，返回有符号 32 位整数 */
export function murmur3_32(input, seed = 0) {
  const bytes = asBytes(input);
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let hash = seed >>> 0;

  const blocks = bytes.length >>> 2;
  for (let i = 0; i < blocks; i += 1) {
    const offset = i * 4;
    let k = bytes[offset]
      | (bytes[offset + 1] << 8)
      | (bytes[offset + 2] << 16)
      | (bytes[offset + 3] << 24);
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    hash ^= k;
    hash = (hash << 13) | (hash >>> 19);
    hash = (Math.imul(hash, 5) + 0xe6546b64) | 0;
  }

  const tailOffset = blocks * 4;
  let tail = 0;
  switch (bytes.length & 3) {
    case 3:
      tail ^= bytes[tailOffset + 2] << 16;
    // fallthrough
    case 2:
      tail ^= bytes[tailOffset + 1] << 8;
    // fallthrough
    case 1:
      tail ^= bytes[tailOffset];
      tail = Math.imul(tail, c1);
      tail = (tail << 15) | (tail >>> 17);
      tail = Math.imul(tail, c2);
      hash ^= tail;
      break;
    default:
      break;
  }

  hash ^= bytes.length;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash | 0;
}

/** 按 favicon 指纹约定生成 Base64 文本：每 76 字符换行，末尾保留换行 */
export function faviconBase64(bytes) {
  const encoded = bytesToBase64(asBytes(bytes));
  if (!encoded) return '';
  const lines = [];
  for (let i = 0; i < encoded.length; i += LINE_LENGTH) {
    lines.push(encoded.slice(i, i + LINE_LENGTH));
  }
  return `${lines.join('\n')}\n`;
}

/** 计算图片的 favicon 指纹，返回有符号 32 位整数字符串 */
export function faviconHash(bytes) {
  return String(murmur3_32(faviconBase64(bytes)));
}
