/**
 * 网络地址守卫
 *
 * 扩展持有全站 host 权限，以下入口会用扩展身份直接抓取任意 URL：
 * - 整页翻译前的 PDF 类型探测（Service Worker）
 * - PDF 对照阅读页读取文档
 * - 离线 OCR 读取图片
 *
 * 这些入口若不校验，等于给页面提供了一个访问 127.0.0.1 与内网服务的通道。
 * 本模块只做纯字符串判断，不依赖 DOM / chrome，Service Worker 与页面均可复用。
 */

/** 是否为 IPv4 字面量并落在本机 / 内网 / 链路本地 / CGNAT 网段 */
function isPrivateIpv4(host) {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16：链路本地，也是云厂商元数据服务的常见地址
  if (a === 169 && b === 254) return true;
  // 100.64.0.0/10：运营商级 NAT
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** 是否为 IPv6 回环 / 未指定 / 链路本地 / 唯一本地地址 */
function isPrivateIpv6(host) {
  if (host === '::1' || host === '::') return true;
  // IPv4-mapped：::ffff:127.0.0.1 这类写法浏览器会按 IPv4 连接
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mapped) return isPrivateIpv4(mapped[1]);
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  return false;
}

/**
 * 判断主机名是否为本机 / 内网地址。
 * @param {string} hostname 已解析 URL 的 hostname（IPv6 可带方括号）
 */
export function isPrivateHostname(hostname) {
  // 末尾的点（127.0.0.1.）与大小写都不影响实际连接目标，先归一化
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  // mDNS / 内网常用后缀，不是公网可直接解析的域名
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true;
  if (host === '0.0.0.0') return true;
  // 浏览器也接受十进制 / 十六进制形式的 IPv4（如 2130706433 = 127.0.0.1），一并按内网处理
  if (/^[0-9]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^[0-9.]+$/.test(host)) return isPrivateIpv4(host);
  if (host.includes(':')) return isPrivateIpv6(host);
  return false;
}

/** 是否为 http(s) 地址且指向本机 / 内网 */
export function isPrivateUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return isPrivateHostname(parsed.hostname);
}
