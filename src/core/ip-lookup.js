/**
 * 公网 IP 查询：只请求固定的公共接口，读取出口 IP 与归属地。
 *
 * 安全边界：
 * - 本模块不 import 任何存储 / 设置模块，也不接收调用方传入的凭据；
 * - 请求固定为 GET，显式 credentials: 'omit'，只带 Accept 头，
 *   不会把 API Key、Cookie、收藏或设置带给第三方；
 * - 接口地址是常量，不拼接用户输入，杜绝 SSRF；
 * - 返回值只保留校验通过的 IP 与截断后的归属地文本，展示端一律用 textContent。
 *
 * 说明：内网 IP 无法由浏览器扩展获取，本模块只负责公网出口地址。
 */

const REQUEST_TIMEOUT_MS = 8000;

// 主来源返回归属地与运营商；备用来源只保证能拿到公网 IP
const PRIMARY_ENDPOINT = 'https://ipwho.is/';
const FALLBACK_ENDPOINT = 'https://api.ipify.org?format=json';
const PRIMARY_LABEL = 'ipwho.is';
const FALLBACK_LABEL = 'ipify';

const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** 校验 IPv4 / IPv6 文本，避免把接口返回的异常内容当成地址展示 */
function isValidIp(value) {
  const text = String(value ?? '').trim();
  if (!text || text.length > 45) return false;
  if (IPV4_PATTERN.test(text)) {
    return text.split('.').every((part) => Number(part) <= 255);
  }
  return text.includes(':') && /^[0-9a-f:]+$/i.test(text) && !text.includes(':::');
}

/** 清洗归属地等展示文本：去掉控制字符、压缩空白并限制长度 */
function cleanText(value, maxLength = 48) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/** 发起一次带超时的 JSON 请求；失败时抛出可直接展示的中文原因 */
async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (!response.ok) throw new Error('接口暂时不可用');
    return await response.json();
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('查询超时，请检查网络后重试');
    throw error instanceof Error ? error : new Error('查询失败，请稍后重试');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 查询公网 IP。
 * 先尝试带归属地的来源，失败或内容异常时退到只返回 IP 的备用接口。
 * @returns {Promise<{ip: string, location: string, isp: string, sourceLabel: string}>}
 */
export async function queryPublicIp() {
  try {
    const data = await fetchJson(PRIMARY_ENDPOINT);
    if (data?.success !== false && isValidIp(data?.ip)) {
      const location = [...new Set(
        [data.country, data.region, data.city].map((part) => cleanText(part)).filter(Boolean)
      )].join(' ');
      return {
        ip: String(data.ip).trim(),
        location,
        isp: cleanText(data?.connection?.isp),
        sourceLabel: PRIMARY_LABEL
      };
    }
  } catch {
    // 主来源不可用时继续走备用来源
  }

  const data = await fetchJson(FALLBACK_ENDPOINT);
  const ip = String(data?.ip ?? '').trim();
  if (!isValidIp(ip)) throw new Error('接口返回的 IP 格式异常');
  return { ip, location: '', isp: '', sourceLabel: FALLBACK_LABEL };
}
