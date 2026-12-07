/**
 * 公网 IP 查询：同时查询 IPv4 与 IPv6 出口地址，并尽量补充归属地与运营商。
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

const REQUEST_TIMEOUT_MS = 6000;

// 分别使用只解析 A / AAAA 的探测接口，确保拿到对应协议族的出口地址
const IPV4_ECHO_ENDPOINT = 'https://api.ipify.org?format=json';
const IPV6_ECHO_ENDPOINT = 'https://api6.ipify.org?format=json';
// 归属地查询：把已校验的 IP 作为路径参数，接口地址仍是固定常量
const GEO_ENDPOINT = 'https://ipwho.is/';

const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** 校验 IPv4 文本，并确认每一段不超过 255 */
function isIPv4(value) {
  const text = String(value ?? '').trim();
  return IPV4_PATTERN.test(text) && text.split('.').every((part) => Number(part) <= 255);
}

/** 校验 IPv6 文本：只允许十六进制与冒号，排除常见的畸形写法 */
function isIPv6(value) {
  const text = String(value ?? '').trim();
  if (!text || text.length > 45 || !text.includes(':')) return false;
  return /^[0-9a-f:]+$/i.test(text) && !text.includes(':::');
}

/** 返回地址所属协议族，无法识别时返回 null */
function ipFamily(value) {
  if (isIPv4(value)) return 'ipv4';
  if (isIPv6(value)) return 'ipv6';
  return null;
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

/** 向指定协议族的探测接口取出口 IP；该协议不可用时返回 null */
async function fetchEchoIp(endpoint, family) {
  try {
    const data = await fetchJson(endpoint);
    const ip = String(data?.ip ?? '').trim();
    return ipFamily(ip) === family ? ip : null;
  } catch {
    return null;
  }
}

/** 查询归属地与运营商；失败时只返回空字段，不影响 IP 展示 */
async function fetchGeo(ip) {
  try {
    const data = await fetchJson(`${GEO_ENDPOINT}${ip}`);
    if (data?.success === false) return { location: '', isp: '' };
    const location = [...new Set(
      [data.country, data.region, data.city].map((part) => cleanText(part)).filter(Boolean)
    )].join(' ');
    return { location, isp: cleanText(data?.connection?.isp) };
  } catch {
    return { location: '', isp: '' };
  }
}

/** 查询单个协议族的出口地址与归属地 */
async function lookupFamily(endpoint, family) {
  const ip = await fetchEchoIp(endpoint, family);
  if (!ip) return null;
  const geo = await fetchGeo(ip);
  return { ip, location: geo.location, isp: geo.isp };
}

/**
 * 查询公网出口 IP，IPv4 与 IPv6 独立查询。
 * 任一协议不可用时对应字段为 null；两者都失败才抛出异常。
 * @returns {Promise<{ipv4: {ip: string, location: string, isp: string} | null, ipv6: {ip: string, location: string, isp: string} | null}>}
 */
export async function queryPublicIps() {
  const [ipv4, ipv6] = await Promise.all([
    lookupFamily(IPV4_ECHO_ENDPOINT, 'ipv4'),
    lookupFamily(IPV6_ECHO_ENDPOINT, 'ipv6')
  ]);

  if (!ipv4 && !ipv6) {
    throw new Error('未能获取公网 IP，请检查网络或代理设置后重试');
  }
  return { ipv4, ipv6 };
}
