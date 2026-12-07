/**
 * 微信小程序一键登录三要素加解密。
 * 微信使用 AES-128-CBC + PKCS#7：SessionKey 与 iv 各 16 字节，
 * EncryptedData 为加密后数据的 Base64。
 *
 * 全部在本地通过 WebCrypto 完成，不联网、不保存密钥。
 * 仅用于获得授权的安全测试。
 */
import { base64ToBytes, bytesToBase64, utf8Encode, utf8Decode } from './codec.js';

const BLOCK_SIZE = 16;

/** 粘贴的值可能来自 URL 参数，自动还原一次百分号编码 */
function normalizeEncoded(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/%[0-9a-f]{2}/i.test(text)) {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** 解析 SessionKey / iv：必须是 Base64，且解码后正好 16 字节 */
export function decodeWechatKey(value, label) {
  const text = normalizeEncoded(value);
  if (!text) throw new Error(`${label} 不能为空`);
  let bytes;
  try {
    bytes = base64ToBytes(text);
  } catch {
    throw new Error(`${label} 不是合法的 Base64`);
  }
  if (bytes.length !== BLOCK_SIZE) {
    throw new Error(`${label} 解码后应为 16 字节，当前为 ${bytes.length} 字节`);
  }
  return bytes;
}

/** 解析 EncryptedData：Base64，长度必须是 16 的整数倍 */
export function decodeWechatEncryptedData(value) {
  const text = normalizeEncoded(value);
  if (!text) throw new Error('EncryptedData 不能为空');
  let bytes;
  try {
    bytes = base64ToBytes(text);
  } catch {
    throw new Error('EncryptedData 不是合法的 Base64');
  }
  if (!bytes.length || bytes.length % BLOCK_SIZE !== 0) {
    throw new Error('EncryptedData 长度必须是 16 的整数倍');
  }
  return bytes;
}

async function importWechatKey(keyBytes) {
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
}

/** 解密 EncryptedData，返回 UTF-8 明文 */
export async function decryptWechatData({ sessionKey, iv, encryptedData }) {
  const keyBytes = decodeWechatKey(sessionKey, 'SessionKey');
  const ivBytes = decodeWechatKey(iv, 'iv');
  const dataBytes = decodeWechatEncryptedData(encryptedData);
  const key = await importWechatKey(keyBytes);

  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, key, dataBytes);
  } catch {
    throw new Error('解密失败：请检查 SessionKey、iv 是否匹配，以及 EncryptedData 是否完整');
  }
  return utf8Decode(new Uint8Array(plain));
}

/** 把明文按 AES-128-CBC 加密，返回 Base64 格式的 EncryptedData */
export async function encryptWechatData({ sessionKey, iv, plaintext }) {
  const keyBytes = decodeWechatKey(sessionKey, 'SessionKey');
  const ivBytes = decodeWechatKey(iv, 'iv');
  const text = String(plaintext ?? '');
  if (!text.trim()) throw new Error('明文内容不能为空');
  const key = await importWechatKey(keyBytes);

  const cipher = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ivBytes }, key, utf8Encode(text));
  return bytesToBase64(new Uint8Array(cipher));
}

/** 解密结果能解析成 JSON 时格式化展示，否则原样返回 */
export function prettifyWechatPlaintext(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
