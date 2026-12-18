/**
 * AI 代码块与联合查询的衔接判断：
 * 只做纯文本解析，不依赖界面，便于在测试中直接验证。
 */
import { getSearchProvider } from './search-providers.js';

// 代码块语言标记到测绘平台的映射
export const AI_CODE_PROVIDER_ALIASES = {
  fofa: 'fofa',
  hunter: 'hunter',
  quake: 'quake',
  zoomeye: 'zoomeye',
  shodan: 'shodan',
  zerozone: 'zerozone',
  '0zone': 'zerozone',
  daydaymap: 'daydaymap',
  ddm: 'daydaymap'
};

// 回复正文中出现的平台名称，用于没有语言标记时按上文判断归属
const CONTEXT_PLATFORM_PATTERNS = [
  [/fofa/i, 'fofa'],
  [/hunter|鹰图/i, 'hunter'],
  [/\bquake\b/i, 'quake'],
  [/zoomeye/i, 'zoomeye'],
  [/\bshodan\b/i, 'shodan'],
  [/零零信安|0\.zone|0zone/i, 'zerozone'],
  [/daydaymap/i, 'daydaymap']
];

function isTextLikeLang(key) {
  return !key || key === 'text' || key === 'plaintext' || key === 'txt';
}

/**
 * 判断一段代码是否像网络空间测绘查询语法。
 * 搜索引擎语法与常见 payload 片段不算，避免误给“去查询”按钮。
 */
export function looksLikeCyberQuery(code) {
  const text = String(code || '').trim();
  if (!text || text.length > 500 || /[\r\n]/.test(text)) return false;
  // 搜索引擎高级语法不适用于联合查询
  if (/\b(?:site|inurl|filetype|intitle|intext|allintext|allintitle|ext):/i.test(text)) return false;
  // URL、HTML 片段、SQL 逻辑片段与常见事件属性
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false;
  if (/<[a-z!/]/i.test(text) || /\bon[a-z]+\s*=/i.test(text)) return false;
  if (/^['"]?\s*(?:and|or|select|union|update|delete|insert)\b/i.test(text)) return false;
  if (/\b[a-z_][a-z0-9_.]*\s*(?:!==|==|!=|\*=|>=|<=|=|>|<|:)\s*(?:"[^"]*"|'[^']*'|[^\s&|()]+)/i.test(text)) return true;
  return /(?:&&|\|\|)/.test(text) && /[:=]/.test(text);
}

/** 从代码块前的说明文字中判断平台；同时提到多个平台时视为不确定 */
export function inferProviderFromContext(context) {
  const text = String(context || '').slice(-160);
  if (!text.trim()) return '';
  const found = new Set();
  for (const [pattern, id] of CONTEXT_PLATFORM_PATTERNS) {
    if (pattern.test(text)) found.add(id);
  }
  return found.size === 1 ? [...found][0] : '';
}

/** 从语法特征推断平台，只认区分度高的写法，拿不准时返回空 */
export function inferProviderFromSyntax(code) {
  const text = String(code || '');
  // 零零信安：值不加引号的 == 写法或 =empty 空值判断
  if (/\b(?:ssl_info\.detail|html_banner|root_domain|company|title|banner|email|tags|type)\s*==\s*[^"\s]/i.test(text)
    || /\b[a-z_][a-z0-9_.]*\s*=\s*empty\b/i.test(text)) {
    return 'zerozone';
  }
  // Shodan：http.* 冒号写法与 vuln、cpe 字段
  if (/\bhttp\.(?:title|html|favicon\.hash|component)\s*:|\b(?:vuln|cpe)\s*:/i.test(text)) {
    return 'shodan';
  }
  // FOFA：独占字段与独立 IP 语法
  if (/\b(?:status_code|icon_hash|fid|fidv2|header_hash|body_hash|js_md5|banner_hash|banner_fid|product\.version|port_size|ip_country|ip_region|ip_city|js_name|cname_domain|cert\.is_\w+)\s*(?:==|!=|=|\*=)/i.test(text)
    || /\b(?:ip_filter|ip_exclude)\s*\(/i.test(text)) {
    return 'fofa';
  }
  return '';
}

/**
 * 计算代码块对应的联合查询目标。
 * 返回 null 表示不显示“去查询”；providerId 为空表示需要用户在联合查询里确认平台。
 */
export function resolveAiCodeTarget({ lang, code, context = '', activePlatform = '' }) {
  const key = String(lang || '').trim().toLowerCase();
  const explicit = AI_CODE_PROVIDER_ALIASES[key] || '';
  if (explicit && getSearchProvider(explicit)) {
    return { providerId: explicit, generic: false };
  }
  if (!isTextLikeLang(key)) return null;
  if (!looksLikeCyberQuery(code)) return null;

  if (getSearchProvider(activePlatform)) {
    return { providerId: activePlatform, generic: false };
  }

  const inferred = inferProviderFromContext(context) || inferProviderFromSyntax(code);
  if (inferred && getSearchProvider(inferred)) {
    return { providerId: inferred, generic: false };
  }
  return { providerId: '', generic: true };
}
