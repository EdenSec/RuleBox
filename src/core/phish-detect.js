/**
 * 仿冒 / 钓鱼网址本地检测（纯逻辑模块，不依赖 DOM）。
 *
 * 面向搜索引擎结果里常见的软件仿冒下载站：从网址形态、品牌词、路径与页面特征给出可解释的风险评分。
 * 规则只做风险提示，不能替代拦截或杀毒软件；外部情报（如 VirusTotal）由界面层单独合并展示。
 */

/**
 * 常见被仿冒的软件 / 服务品牌。
 * keywords 是强品牌词，只匹配主机的独立 token；weakKeywords 是通用英文词，
 * 需要下载路径/可执行文件/可疑后缀等上下文佐证后才计入品牌命中，避免误报。
 */
export const BRANDS = [
  { id: 'wps', name: 'WPS Office', official: ['wps.cn', 'wps.com', 'kingsoft.com'], keywords: ['wps', 'kingsoft'], aliases: ['WPS', '金山办公', '金山文档'] },
  { id: 'chrome', name: 'Google Chrome', official: ['google.com', 'chrome.com'], keywords: ['chrome', 'chromium'], aliases: ['Chrome', '谷歌浏览器'] },
  { id: 'edge', name: 'Microsoft Edge', official: ['microsoft.com'], keywords: ['microsoft'], weakKeywords: ['edge'], aliases: ['Edge浏览器'] },
  { id: 'sogou', name: '搜狗输入法', official: ['sogou.com'], keywords: ['sogou', 'sogouinput'], aliases: ['搜狗'] },
  { id: 'wechat', name: '微信 / 企业微信', official: ['qq.com', 'weixin.qq.com', 'wechat.com'], keywords: ['wechat', 'weixin'], aliases: ['企业微信', 'WeChat', 'WeCom'] },
  { id: 'qq', name: 'QQ', official: ['qq.com'], keywords: [], weakKeywords: ['qq'] },
  { id: 'dingtalk', name: '钉钉', official: ['dingtalk.com', 'alibaba.com'], keywords: ['dingtalk'], aliases: ['DingTalk'] },
  { id: 'feishu', name: '飞书', official: ['feishu.cn', 'larksuite.com'], keywords: ['feishu'], weakKeywords: ['lark'] },
  { id: 'tencent', name: '腾讯会议 / 腾讯电脑管家', official: ['tencent.com', 'qq.com'], keywords: ['tencent'], weakKeywords: ['meeting'] },
  { id: 'youdao', name: '有道翻译', official: ['youdao.com', '163.com'], keywords: ['youdao'], weakKeywords: ['dict'], aliases: ['网易有道'] },
  { id: 'xunlei', name: '迅雷', official: ['xunlei.com'], keywords: ['xunlei'] },
  { id: 'baidu', name: '百度网盘', official: ['baidu.com'], keywords: ['baidu'], weakKeywords: ['pan'] },
  { id: 'aliyun', name: '阿里云盘', official: ['aliyundrive.com', 'alipan.com', 'aliyun.com'], keywords: ['aliyundrive', 'alipan', 'aliyun'], aliases: ['阿里云'] },
  { id: 'quark', name: '夸克', official: ['quark.cn'], keywords: ['quark'] },
  { id: 'huorong', name: '火绒安全', official: ['huorong.cn'], keywords: ['huorong'], aliases: ['火绒'] },
  { id: '360', name: '360 安全', official: ['360.cn', '360.com', '360safe.com'], keywords: ['360safe'], weakKeywords: ['360'], aliases: ['360安全卫士', '360杀毒', '360安全浏览器'] },
  { id: 'todesk', name: 'ToDesk', official: ['todesk.com', 'todesk.cn'], keywords: ['todesk'] },
  { id: 'sunlogin', name: '向日葵远程控制', official: ['sunlogin.oray.com', 'oray.com'], keywords: ['sunlogin', 'oray'], aliases: ['向日葵', '向日葵客户端', '贝锐', '花生壳'] },
  { id: 'anydesk', name: 'AnyDesk', official: ['anydesk.com'], keywords: ['anydesk'] },
  { id: 'teamviewer', name: 'TeamViewer', official: ['teamviewer.com'], keywords: ['teamviewer'] },
  { id: 'rustdesk', name: 'RustDesk', official: ['rustdesk.com'], keywords: ['rustdesk'] },
  { id: 'sangfor', name: '深信服', official: ['sangfor.com.cn', 'sangfor.com'], keywords: ['sangfor'], aliases: ['深信服'] },
  { id: 'yonyou', name: '用友', official: ['yonyou.com'], keywords: ['yonyou'], aliases: ['用友'] },
  { id: 'kingdee', name: '金蝶', official: ['kingdee.com'], keywords: ['kingdee'], aliases: ['金蝶'] },
  { id: 'chanjet', name: '畅捷通', official: ['chanjet.com'], keywords: ['chanjet'], aliases: ['畅捷通'] },
  { id: 'jinshan', name: '金山毒霸', official: ['ijinshan.com', 'kingsoft.com'], keywords: ['jinshan', 'duba'] },
  { id: 'capcut', name: '剪映', official: ['capcut.cn', 'capcut.com', 'jianying.com'], keywords: ['capcut', 'jianying'] },
  { id: 'douyin', name: '抖音', official: ['douyin.com'], keywords: ['douyin'] },
  { id: 'alipay', name: '支付宝', official: ['alipay.com'], keywords: ['alipay'] },
  { id: 'taobao', name: '淘宝 / 天猫', official: ['taobao.com', 'tmall.com'], keywords: ['taobao', 'tmall'] },
  { id: 'jd', name: '京东', official: ['jd.com'], keywords: ['jingdong'], weakKeywords: ['jd'] },
  { id: 'pinduoduo', name: '拼多多', official: ['pinduoduo.com'], keywords: ['pinduoduo'], weakKeywords: ['pdd'] },
  { id: 'sf', name: '顺丰', official: ['sf-express.com'], keywords: ['sfexpress', 'sf-express'], weakKeywords: ['sf'] }
];

/** 低成本、常被批量注册用于仿冒站点的后缀：只作中等权重提示，不能单凭后缀定性 */
export const SUSPICIOUS_TLDS = [
  'hl.cn', 'top', 'xyz', 'icu', 'cyou', 'vip', 'fit', 'cc', 'buzz', 'click',
  'cfd', 'sbs', 'shop', 'monster', 'rest', 'quest', 'bar', 'casa', 'work', 'lol'
];

/** 可执行文件扩展名：从网页直接下载并运行是仿冒站投递木马的关键一步 */
export const EXECUTABLE_EXTS = [
  'exe', 'msi', 'msp', 'scr', 'lnk', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse',
  'hta', 'com', 'pif', 'jar', 'apk', 'cpl', 'reg', 'wsf', 'wsh', 'url'
];

/** 压缩包扩展名：常作为二次投递载体，权重低于可执行文件 */
export const ARCHIVE_EXTS = ['zip', 'rar', '7z', 'tar', 'gz', 'iso', 'cab', 'img'];

/** 搜索页跳转域名 */
export const REDIRECT_HOSTS = [
  { provider: 'bing', hosts: ['bing.com'], path: '/ck/a' },
  { provider: 'baidu', hosts: ['baidu.com'], path: '/link' },
  { provider: 'sogou', hosts: ['sogou.com'], path: '/link' },
  { provider: 'so', hosts: ['so.com'], path: '/link' },
  { provider: 'google', hosts: ['google.com'], path: '/url' }
];

/** 下载 / 安装诱导词，均以解码后的完整 URL 文本匹配 */
const DOWNLOAD_WORDS = [
  'download', 'down', 'setup', 'install', 'update', 'upgrade', 'anzhuang', 'xiazai',
  '下载', '安装', '电脑版', '官方版', '正版', '免费版', '绿色版', '破解', '激活'
];

const WEAK_CONTEXT_TOKENS = new Set([
  'download', 'down', 'setup', 'install', 'update', 'upgrade', 'anzhuang', 'xiazai',
  'pc', 'app', 'official', 'vip', 'pro', 'plus', 'client', 'soft', 'driver'
]);
const WEAK_BRAND_TOKENS = new Set(BRANDS.flatMap((brand) => brand.weakKeywords || []));

const DOWNLOAD_WORD_MATCHERS = DOWNLOAD_WORDS.map((word) => (
  /^[a-z]+$/i.test(word)
    ? { word, regex: new RegExp(`(^|[^a-z])${word}([^a-z]|$)`, 'i') }
    : { word, literal: word }
));

/** 英文下载词按词边界匹配，避免 showdown 之类的普通单词命中 down */
function matchDownloadWords(text) {
  const hits = [];
  for (const matcher of DOWNLOAD_WORD_MATCHERS) {
    const hit = matcher.regex ? matcher.regex.test(text) : text.includes(matcher.literal);
    if (hit) hits.push(matcher.word);
    if (hits.length >= 3) break;
  }
  return hits;
}

/** 页面中常见的社工诱导话术：按危险程度分级，避免普通营销词叠加后误判高危 */
const LURE_GROUPS = [
  {
    weight: 14,
    phrases: [
      '关闭杀毒', '退出杀毒', '关闭360', '退出360', '关闭火绒', '退出火绒', '关闭电脑管家',
      '关闭Windows Defender', '退出Windows Defender', '添加信任', '添加排除', '信任此文件'
    ]
  },
  { weight: 10, phrases: ['解压密码', '以管理员身份运行', '管理员身份运行'] },
  { weight: 8, phrases: ['破解版', '绿色版', '激活工具', '永久免费'] },
  { weight: 4, phrases: ['扫码添加', '加QQ群', '加微信群', '关注公众号', '联系客服', '免费领取'] }
];

/** 页面中常见的社工诱导话术 */
export const LURE_PHRASES = LURE_GROUPS.flatMap((group) => group.phrases);

const ZERO_WIDTH_PATTERN = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/;
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_PATTERN = /^\[[0-9a-f:]+\]$/i;

const LEVEL_META = {
  high: { id: 'high', label: '高度可疑', tone: 'danger', min: 55 },
  suspicious: { id: 'suspicious', label: '可疑', tone: 'warn', min: 30 },
  low: { id: 'low', label: '低风险', tone: 'muted', min: 12 },
  none: { id: 'none', label: '未发现明显特征', tone: 'muted', min: 0 }
};

/** 按分数和外部情报命中情况划分等级；不输出“安全”结论 */
export function classifyRisk(score, { externalMalicious = 0 } = {}) {
  if (externalMalicious >= 2) return LEVEL_META.high;
  if (externalMalicious === 1 && score < LEVEL_META.high.min) return LEVEL_META.suspicious;
  const value = Number(score) || 0;
  if (value >= LEVEL_META.high.min) return LEVEL_META.high;
  if (value >= LEVEL_META.suspicious.min) return LEVEL_META.suspicious;
  if (value >= LEVEL_META.low.min) return LEVEL_META.low;
  return LEVEL_META.none;
}

/** 去掉首尾空白与从聊天/文档里带出来的标点 */
export function cleanUrlInput(raw) {
  let text = String(raw ?? '').trim();
  text = text.replace(/^[<("'“”‘’]+/, '').replace(/[>)"'“”‘’，。；;]+$/, '');
  if (text.startsWith('//')) text = `https:${text}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  // 没写协议的按网址处理；补 https 不会发起访问，只用于分析
  if (/^[^\s/]+\.[^\s/]+/.test(text)) return `https://${text}`;
  return text;
}

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/\.$/, '');
}

function matchesHost(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/** 主机标签拆成独立 token：连字符、下划线都算分隔符 */
function hostTokens(host) {
  return host.split('.').flatMap((label) => label.split(/[-_]/)).filter(Boolean);
}

/** base64url 解码，返回 UTF-8 文本；失败返回空字符串 */
export function decodeBase64Url(input) {
  const cleaned = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned) return '';
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

/** 识别 Bing 的 /ck/a 跳转并解码真实地址；无法解码返回空字符串 */
export function extractBingTarget(rawUrl) {
  try {
    const parsed = new URL(cleanUrlInput(rawUrl));
    const host = normalizeHost(parsed.hostname);
    if (!matchesHost(host, 'bing.com')) return '';
    if (!/^\/ck\/a\/?$/i.test(parsed.pathname)) return '';
    const param = parsed.searchParams.get('u') || '';
    if (!/^a1/i.test(param)) return '';
    const target = decodeBase64Url(param.slice(2)).trim();
    if (!/^https?:\/\//i.test(target)) return '';
    // 校验解码结果能构成完整网址，避免畸形目标导致后续分析抛错
    const parsedTarget = new URL(target);
    if (!['http:', 'https:'].includes(parsedTarget.protocol) || !parsedTarget.hostname) return '';
    return target;
  } catch {
    return '';
  }
}

/**
 * 判断是否为搜索引擎跳转链接。
 * 返回 { provider, needsExpand, target }：
 * - Bing 的可本地解码，target 为真实地址；
 * - 百度的 link?url= 为加密参数，需要联网展开（needsExpand = true）。
 */
export function classifyRedirect(rawUrl) {
  let parsed;
  try {
    parsed = new URL(cleanUrlInput(rawUrl));
  } catch {
    return null;
  }
  const host = normalizeHost(parsed.hostname);
  for (const item of REDIRECT_HOSTS) {
    if (!item.hosts.some((domain) => matchesHost(host, domain))) continue;
    if (!parsed.pathname.toLowerCase().startsWith(item.path)) continue;
    if (item.provider === 'bing') {
      const target = extractBingTarget(parsed.href);
      return target
        ? { provider: 'bing', needsExpand: false, target }
        : { provider: 'bing', needsExpand: true, target: '' };
    }
    return { provider: item.provider, needsExpand: true, target: '' };
  }
  return null;
}

const KEYWORD_PARTS_CACHE = new Map();

function keywordParts(keyword) {
  const key = String(keyword || '').toLowerCase();
  let parts = KEYWORD_PARTS_CACHE.get(key);
  if (!parts) {
    parts = key.split(/[-_]+/).filter(Boolean);
    KEYWORD_PARTS_CACHE.set(key, parts);
  }
  return parts;
}

/** 关键词按 token 序列匹配：既支持单词 wps，也支持多段词 sf-express */
function tokenSequenceMatch(tokens, keyword) {
  const parts = keywordParts(keyword);
  if (!parts.length) return false;
  if (parts.length === 1) return tokens.includes(parts[0]);
  for (let i = 0; i + parts.length <= tokens.length; i += 1) {
    let matched = true;
    for (let j = 0; j < parts.length; j += 1) {
      if (tokens[i + j] !== parts[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/* ---------------------- IDN / 同形字与近似域名辅助 ---------------------- */

// 常见西里尔、希腊字母及带音标拉丁字母的字形折叠表，用于识别视觉上接近拉丁品牌词的域名
const CONFUSABLE_CHAR_MAP = new Map([
  ['а', 'a'], ['в', 'b'], ['е', 'e'], ['ё', 'e'], ['к', 'k'], ['м', 'm'], ['н', 'h'], ['о', 'o'], ['р', 'p'],
  ['с', 'c'], ['т', 't'], ['у', 'y'], ['х', 'x'], ['і', 'i'], ['ї', 'i'], ['ј', 'j'], ['ѕ', 's'], ['ԁ', 'd'],
  ['ԛ', 'q'], ['ԝ', 'w'], ['һ', 'h'], ['ӏ', 'l'],
  ['α', 'a'], ['β', 'b'], ['ε', 'e'], ['ι', 'i'], ['κ', 'k'], ['μ', 'm'], ['ν', 'v'], ['ο', 'o'], ['ρ', 'p'],
  ['τ', 't'], ['υ', 'u'], ['χ', 'x'], ['ω', 'w'],
  ['ı', 'i'], ['ł', 'l'], ['ø', 'o'], ['đ', 'd'], ['ð', 'd'], ['æ', 'ae']
]);
const CYRILLIC_PATTERN = /[\u0400-\u052f]/;
const GREEK_PATTERN = /[\u0370-\u03ff\u1f00-\u1fff]/;

/** 按 RFC 3492 解码单个 xn-- 标签；格式非法时返回空字符串 */
export function decodePunycodeLabel(label) {
  const input = String(label || '').toLowerCase();
  if (!input.startsWith('xn--') || input.length <= 4) return '';
  const encoded = input.slice(4);
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  const initialBias = 72;
  const initialN = 128;
  const adapt = (delta, numPoints, firstTime) => {
    let value = firstTime ? Math.floor(delta / damp) : Math.floor(delta / 2);
    value += Math.floor(value / numPoints);
    let k = 0;
    while (value > Math.floor(((base - tMin) * tMax) / 2)) {
      value = Math.floor(value / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * value) / (value + skew));
  };
  const decodeDigit = (code) => {
    if (code >= 48 && code <= 57) return code - 22;
    if (code >= 97 && code <= 122) return code - 97;
    if (code >= 65 && code <= 90) return code - 65;
    return base;
  };
  const output = [];
  let index = 0;
  let n = initialN;
  let i = 0;
  let bias = initialBias;
  const delimiter = encoded.lastIndexOf('-');
  if (delimiter > 0) {
    for (let j = 0; j < delimiter; j += 1) {
      const code = encoded.charCodeAt(j);
      if (code >= 128) return '';
      output.push(encoded[j]);
    }
    index = delimiter + 1;
  }
  while (index < encoded.length) {
    const oldI = i;
    let weight = 1;
    for (let k = base; ; k += base) {
      if (index >= encoded.length) return '';
      const digit = decodeDigit(encoded.charCodeAt(index));
      index += 1;
      if (digit >= base) return '';
      if (digit > Math.floor((0x7fffffff - i) / weight)) return '';
      i += digit * weight;
      const threshold = k <= bias ? tMin : (k >= bias + tMax ? tMax : k - bias);
      if (digit < threshold) break;
      if (weight > Math.floor(0x7fffffff / (base - threshold))) return '';
      weight *= base - threshold;
    }
    const outLength = output.length + 1;
    bias = adapt(i - oldI, outLength, oldI === 0);
    if (Math.floor(i / outLength) > 0x10ffff - n) return '';
    n += Math.floor(i / outLength);
    i %= outLength;
    output.splice(i, 0, String.fromCodePoint(n));
    i += 1;
  }
  return output.join('');
}

/** 解码域名中的 xn-- 标签；无法解码的标签保持原样 */
export function decodePunycodeHost(host) {
  return String(host || '').toLowerCase().split('.').map((label) => {
    if (!label.startsWith('xn--')) return label;
    return decodePunycodeLabel(label) || label;
  }).join('.');
}

/** 折叠同形字符并去掉拉丁变音符号，便于比较视觉上相同的域名 */
export function foldConfusables(value) {
  const normalized = String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let result = '';
  for (const ch of normalized) result += CONFUSABLE_CHAR_MAP.get(ch) || ch;
  return result;
}

/** 域名同时混用拉丁与西里尔/希腊字母，或混用西里尔与希腊字母 */
export function hasMixedScript(value) {
  const text = String(value || '');
  const cyrillic = CYRILLIC_PATTERN.test(text);
  const greek = GREEK_PATTERN.test(text);
  const latin = /[a-z]/i.test(text);
  return (cyrillic || greek) && (latin || (cyrillic && greek));
}

/** 限定最大距离的 Levenshtein 编辑距离，超过 max 时返回 max + 1 */
function editDistanceAtMost(a, b, max) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, idx) => idx);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(prev[j] + 1, current[j - 1] + 1, prev[j - 1] + cost);
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    prev = current;
  }
  return prev[b.length];
}

/**
 * 计算候选品牌：优先返回主域名匹配到关键词的品牌。
 * 官方域名直接标记 official，后续跳过品牌仿冒类命中。
 * allowWeak 为真时才启用通用英文词（如 edge、pan、meeting）匹配，避免普通域名误报。
 */
export function matchBrands(host, { allowWeak = false } = {}) {
  const tokens = hostTokens(host);
  const matches = [];
  for (const brand of BRANDS) {
    const official = brand.official.some((domain) => matchesHost(host, domain));
    const strongHit = (brand.keywords || []).some((keyword) => tokenSequenceMatch(tokens, keyword));
    const weakKeyword = !strongHit && allowWeak
      ? (brand.weakKeywords || []).find((keyword) => tokenSequenceMatch(tokens, keyword)) || ''
      : '';
    const hit = strongHit || Boolean(weakKeyword);
    if (official || hit) {
      matches.push({ brand, official, hit, weak: Boolean(weakKeyword), strong: strongHit, weakKeyword });
    }
  }
  return matches;
}

const DECORATED_BRAND_SUFFIXES = new Set([
  'cn', 'com', 'net', 'download', 'down', 'setup', 'install', 'pc', 'app', 'vip', 'pro', 'plus', 'free',
  'mobile', 'wap', 'web', 'official', 'china', 'service', 'online', 'cloud', 'soft', 'client', 'safe', 'www'
]);

/** 品牌词后追加了数字/年份或前后缀，例如 wps-2024、chrome-download、wpscn、mobile-oray */
function decoratedBrandToken(label, keyword) {
  if (label === keyword) return false;
  if (!label.includes(keyword)) return false;
  const rest = label.replace(keyword, '').replace(/[-_]/g, '');
  // 去掉品牌词后只剩年份、版本号或常见下载/前缀词，说明是刻意拼出来的仿冒域名
  return !rest || /^\d{2,4}$/.test(rest) || DECORATED_BRAND_SUFFIXES.has(rest);
}

/** 把 0/o、1/l/i、5/s、rn/m 归一化后比较，用来识别常见混淆拼写 */
function skeleton(value) {
  return value
    .replace(/rn/g, 'm')
    .replace(/0/g, 'o')
    .replace(/1/g, 'l')
    .replace(/i/g, 'l')
    .replace(/5/g, 's');
}

/** 单个域名标签是否近似某品牌词：少/多一个字母、重复字母或字符混淆 */
function looksLikeTypoBrand(label, keywords) {
  // 至少 5 个字符才做编辑距离比较，避免 dark/diet/edgy 这类普通英文词被误判
  if (label.length < 5) return '';
  const normalized = skeleton(label);
  for (const keyword of keywords) {
    if (keyword.length < 5) continue;
    if (label === keyword) continue;
    if (normalized === skeleton(keyword)) return keyword;
    const maxDistance = keyword.length >= 10 ? 2 : 1;
    const distance = editDistanceAtMost(label, keyword, maxDistance);
    if (distance <= 1) return keyword;
    if (maxDistance === 2 && distance <= 2) return keyword;
  }
  return '';
}

function fileExtension(pathname) {
  const last = String(pathname || '').split('/').pop() || '';
  const dot = last.lastIndexOf('.');
  if (dot < 0) return '';
  return last.slice(dot + 1).toLowerCase();
}

// 常见的两段式公共后缀，用于比较两个主机是否属于同一站点
const TWO_PART_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'com.hk', 'com.tw', 'com.au', 'co.uk',
  'co.jp', 'co.kr', 'com.br', 'com.sg', 'com.my', 'co.in', 'com.tr', 'com.mx', 'com.ru', 'com.ar',
  'co.nz', 'co.za'
]);

/** 取主机名对应的可注册站点，如 login.wps.cn 与 account.wps.cn 同属 wps.cn */
export function siteOfHost(host) {
  const normalized = normalizeHost(host);
  const labels = normalized.split('.').filter(Boolean);
  if (labels.length <= 2) return normalized;
  const lastTwo = labels.slice(-2).join('.');
  if (TWO_PART_SUFFIXES.has(lastTwo) && labels.length >= 3) return labels.slice(-3).join('.');
  return lastTwo;
}

function decodeUrlForText(url) {
  const raw = `${url.pathname}${url.search}${url.hash}`;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // 编码不完整时保留原文，不影响其余规则
  }
  return decoded.toLowerCase();
}

/** 提取被 query/hash 包裹的二级链接（如 ?url=https://...），返回规范化后的目标地址 */
export function unwrapNestedUrl(rawUrl) {
  try {
    const parsed = new URL(cleanUrlInput(rawUrl));
    const texts = [];
    for (const name of ['url', 'u', 'target', 'to', 'redirect', 'redirect_url', 'link', 'goto']) {
      const value = parsed.searchParams.get(name);
      if (value) texts.push(value);
    }
    for (const value of parsed.searchParams.values()) texts.push(value);
    const rawRest = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    try {
      texts.push(decodeURIComponent(rawRest));
    } catch {
      texts.push(rawRest);
    }
    if (parsed.hash) {
      const hash = parsed.hash.slice(1);
      try {
        texts.push(decodeURIComponent(hash));
      } catch {
        texts.push(hash);
      }
    }

    for (const item of texts) {
      let candidate = String(item || '').trim();
      if (!/https?:\/\//i.test(candidate) && /%3a%2f%2f/i.test(candidate)) {
        try {
          candidate = decodeURIComponent(candidate);
        } catch {
          // 保持原值继续尝试
        }
      }
      const match = candidate.match(/https?:\/\/[^\s"'<>]+/i);
      if (!match) continue;
      try {
        const nested = new URL(match[0]);
        if (!['http:', 'https:'].includes(nested.protocol) || !nested.hostname) continue;
        // 不把外层链接自身当成内嵌目标
        if (nested.href === parsed.href) continue;
        return nested.href;
      } catch {
        continue;
      }
    }
  } catch {
    // 忽略非法地址
  }
  return '';
}

function pushHit(hits, id, title, weight, detail, category) {
  if (hits.some((hit) => hit.id === id)) return;
  hits.push({ id, title, weight, detail, category });
}

/** 通用品牌词只有落在下载/安装语境里才算仿冒证据 */
function hasWeakBrandContext(url, host, tokens) {
  const ext = fileExtension(String(url.pathname || ''));
  if (EXECUTABLE_EXTS.includes(ext) || ARCHIVE_EXTS.includes(ext)) return true;
  if (matchDownloadWords(decodeUrlForText(url)).length) return true;
  if (tokens.some((token) => WEAK_CONTEXT_TOKENS.has(token))) return true;
  for (const tld of SUSPICIOUS_TLDS) {
    if (host === tld || host.endsWith(`.${tld}`)) return true;
  }
  if (/-/.test(host) && tokens.some((token) => /^\d{2,4}$/.test(token))) return true;
  return false;
}

function analyzeDomain(url, rawInput, hits) {
  const host = normalizeHost(url.hostname);
  const tokens = hostTokens(host);
  const hasWeakToken = tokens.some((token) => WEAK_BRAND_TOKENS.has(token));
  const brandMatches = matchBrands(host, {
    allowWeak: hasWeakToken && hasWeakBrandContext(url, host, tokens)
  });
  const officialOnly = brandMatches.some((item) => item.official);
  const decodedHost = decodePunycodeHost(host);
  const foldedHost = foldConfusables(decodedHost);
  const mixedScriptHost = hasMixedScript(decodedHost);
  const scriptDisguised = decodedHost !== host || foldedHost !== host;

  let hostHasZeroWidth = false;
  let rawHasZeroWidth = false;
  try {
    hostHasZeroWidth = ZERO_WIDTH_PATTERN.test(new URL(rawInput).hostname);
  } catch {
    hostHasZeroWidth = ZERO_WIDTH_PATTERN.test(rawInput);
  }
  rawHasZeroWidth = ZERO_WIDTH_PATTERN.test(rawInput);
  if (hostHasZeroWidth || rawHasZeroWidth) {
    pushHit(hits, 'zero-width', '地址含不可见字符', 28, '网址中混入零宽字符或方向控制符，常被用来伪装成正常域名', 'domain');
  }

  const isIp = IPV4_PATTERN.test(url.hostname) || IPV6_PATTERN.test(url.hostname);
  if (isIp) {
    pushHit(hits, 'ip-host', '直接使用 IP 地址', 18, '以 IP 作为访问地址，缺少域名备案与品牌主体信息', 'domain');
  }

  if (host.includes('xn--')) {
    const readable = decodedHost !== host ? `，解码后为 ${Array.from(decodedHost).slice(0, 60).join('')}` : '';
    pushHit(hits, 'punycode', '域名使用 Punycode 编码', 14, `中文或特殊字符域名会被转码显示，可能借相近字形仿冒品牌${readable}`, 'domain');
  }

  if (mixedScriptHost && !officialOnly) {
    pushHit(hits, 'mixed-script', '域名混用多种文字脚本', 30, '域名同时混用拉丁字母与西里尔/希腊字母，是常见的同形字仿冒手法', 'domain');
  }

  if (url.port && !['80', '443', ''].includes(url.port)) {
    pushHit(hits, 'nonstandard-port', '使用非标准端口', 6, `访问端口为 ${url.port}，正常软件官网通常不会这样提供服务`, 'domain');
  }

  if (host.length > 42 || host.split('.').length >= 5) {
    pushHit(hits, 'long-host', '域名层级或长度异常', 6, '主机名过长或子域层级过多，常见于批量生成的仿冒子站', 'domain');
  }

  if (url.username || url.password) {
    pushHit(hits, 'userinfo', '地址包含 @ 凭据伪装', 34, 'URL 中 @ 前的内容只是用户名，真实主机是 @ 之后的域名，常被用来伪装成品牌官网', 'domain');
  }

  // 后缀与其他域名形态
  const lowerHost = host;
  for (const tld of SUSPICIOUS_TLDS) {
    const suffix = `.${tld}`;
    if (lowerHost === tld || lowerHost.endsWith(suffix)) {
      const weight = tld === 'hl.cn' ? 26 : 12;
      const detail = tld === 'hl.cn'
        ? '该免费域名后缀成本低、批量注册门槛低，常被用于搭建软件仿冒下载页'
        : '该后缀成本较低，仿冒下载站使用较多，需结合品牌与下载行为判断';
      pushHit(hits, `tld-${tld}`, `使用可疑域名后缀 .${tld}`, weight, detail, 'domain');
      break;
    }
  }

  const labels = host.split('.');
  const registrable = labels.slice(-3).join('.');
  // xn-- 是 IDN 的固定前缀，其中的连字符不代表拼接域名
  const hyphenCount = (registrable.match(/-/g) || []).length - (registrable.match(/xn--/g) || []).length * 2;
  if (hyphenCount >= 2) {
    pushHit(hits, 'many-hyphens', '域名包含多个连字符', 8, '连字符过多的域名看起来像拼接出来的下载站', 'domain');
  }
  // 只针对 www-xxx、www2、xxx-www 这类把 www 当域名一部分的形态，正常 www.example 不命中
  const fakeWww = /^www[-_]\S/.test(labels[0] || '')
    || /^www\d+$/.test(labels[0] || '')
    || labels.slice(0, -2).some((label) => /[-_]www(?:[-_]|$)/.test(label));
  if (fakeWww) {
    pushHit(hits, 'fake-www', '域名伪装成 www 前缀', 16, '把 www- 或 www2 当成域名的一部分，容易让用户误以为是官网', 'domain');
  }

  // 品牌仿冒：非官方域名里出现品牌 token
  if (!officialOnly) {
    const brandIds = new Set();
    for (const item of brandMatches) {
      if (item.official) continue;
      const brand = item.brand;
      brandIds.add(brand.id);
      pushHit(
        hits,
        `brand-${brand.id}`,
        `疑似冒充「${brand.name}」官网`,
        item.weak ? 20 : 34,
        item.weak
          ? `域名在下载/安装语境下出现 ${brand.name} 通用词，但不在该品牌官方域名内，请核对官网入口`
          : `域名包含 ${brand.name} 相关词，但不在该品牌官方域名内，请核对官网入口`,
        'brand'
      );
    }

    // 品牌词与数字/下载词拼接（如 wpscn、wpsdownload、chrome-download），遍历标签与 token
    const segments = Array.from(new Set([...labels, ...tokens]));
    for (const segment of segments) {
      for (const brand of BRANDS) {
        const keyword = (brand.keywords || []).find((word) => decoratedBrandToken(segment, word));
        if (!keyword) continue;
        if (!brandIds.has(brand.id)) {
          pushHit(
            hits,
            `brand-${brand.id}`,
            `疑似冒充「${brand.name}」官网`,
            20,
            `域名标签 ${segment} 使用品牌词拼接形态，但不在该品牌官方域名内，请核对官网入口`,
            'brand'
          );
          brandIds.add(brand.id);
        }
        pushHit(hits, `decorated-${brand.id}`, '品牌词拼接下载站特征', 22, `域名标签 ${segment} 由品牌词与前后缀、下载或年份等词拼接而成`, 'brand');
        break;
      }
    }

    // 未直接命中品牌词时，检查常见混淆拼写，如 chrome -> chr0me
    for (const segment of segments) {
      for (const brand of BRANDS) {
        if (brandIds.has(brand.id)) continue;
        const typo = looksLikeTypoBrand(segment, brand.keywords || []);
        if (!typo) continue;
        const typoDistance = editDistanceAtMost(segment, typo, 2);
        const typoWeight = typoDistance <= 1 ? 22 : 18;
        const typoDetail = typoDistance <= 1
          ? `标签 ${segment} 与品牌词 ${typo} 仅差一个字符，疑似刻意混淆`
          : `标签 ${segment} 与品牌词 ${typo} 相差两个字符，疑似刻意混淆`;
        pushHit(hits, `typo-${brand.id}`, `域名近似「${brand.name}」的拼写`, typoWeight, typoDetail, 'brand');
        brandIds.add(brand.id);
        break;
      }
    }

    // 同形字 / Punycode：解码并折叠后与官方域名或品牌词一致
    if (scriptDisguised) {
      const foldedTokens = hostTokens(foldedHost);
      for (const brand of BRANDS) {
        if (brandIds.has(brand.id)) continue;
        const foldedOfficial = (brand.official || []).some((domain) => matchesHost(foldedHost, foldConfusables(domain)));
        const foldedKeyword = (brand.keywords || []).some((keyword) => tokenSequenceMatch(foldedTokens, foldConfusables(keyword)));
        if (!foldedOfficial && !foldedKeyword) continue;
        pushHit(
          hits,
          `homoglyph-${brand.id}`,
          `域名使用同形字或转码字符仿冒「${brand.name}」`,
          foldedOfficial ? 36 : 32,
          `解码并折叠同形字符后与 ${brand.name} ${foldedOfficial ? '官方域名一致' : '品牌词高度相似'}，真实主机为 ${host}`,
          'brand'
        );
        brandMatches.push({ brand, official: false, hit: true, weak: false, strong: true, weakKeyword: '' });
        brandIds.add(brand.id);
        break;
      }
    }
  }

  return { host, tokens, brands: brandMatches, officialOnly };
}

function analyzePathAndQuery(url, hits) {
  const pathname = String(url.pathname || '');
  const fullText = decodeUrlForText(url);
  const ext = fileExtension(pathname);

  if (EXECUTABLE_EXTS.includes(ext)) {
    pushHit(hits, 'executable-link', '链接指向可执行文件', 32, `下载地址直接指向 .${ext} 可执行文件，运行前务必核对官网来源`, 'payload');
  } else if (ARCHIVE_EXTS.includes(ext)) {
    pushHit(hits, 'archive-link', '链接指向压缩包', 14, `下载地址指向 .${ext} 压缩包，可能被用来绕过检测或二次投递`, 'payload');
  }

  // 有些下载站把文件名放在 query 里，例如 file=setup.exe
  if (!ext) {
    const queryExt = fullText.match(/\.(exe|msi|scr|lnk|bat|cmd|ps1|vbs|hta)(?:[?#&\s]|$)/);
    if (queryExt) {
      pushHit(hits, 'executable-in-query', '参数中携带可执行文件名', 22, `链接参数里出现 .${queryExt[1]} 文件名，可能触发直接下载`, 'payload');
    }
  }

  const downloadHit = matchDownloadWords(fullText).slice(0, 3);
  if (downloadHit.length) {
    pushHit(hits, 'download-words', '包含下载或安装诱导词', 10, `路径或参数中出现「${downloadHit.join('、')}」`, 'path');
  }

  if (fullText.length > 160 || (url.search || '').length > 120) {
    pushHit(hits, 'long-url', '网址过长或参数复杂', 6, '超长链接常带有跟踪参数或混淆内容，复制时容易掩盖真实目标', 'path');
  }

  const visibleText = `${url.hostname}${pathname}`;
  if ((visibleText.match(/%[0-9a-f]{2}/gi) || []).length >= 6) {
    pushHit(hits, 'encoded-url', '地址包含大量编码字符', 8, '路径里百分号编码过多，可能用于隐藏真实文件名或参数', 'path');
  }

  return { ext, fullText };
}

function buildAdvice(level) {
  if (level === 'high') {
    return [
      '不要访问该链接，也不要下载或运行页面提供的安装包、压缩包与脚本。',
      '通过软件名称加“官网”手动搜索，认准品牌官方域名后再下载。',
      '如果已经运行过下载的文件，先断开网络，再用安全软件全盘查杀，必要时修改重要账号密码。'
    ];
  }
  if (level === 'suspicious') {
    return [
      '先核对是否为品牌官方域名，不要仅凭搜索结果的标题或“官网”标识判断。',
      '不要在页面内输入账号密码、验证码或支付信息。',
      '如只是查找软件，请改用官方渠道或应用商店下载。'
    ];
  }
  if (level === 'low') {
    return [
      '未发现典型仿冒特征，但仍建议确认域名与软件官网一致。',
      '下载的安装包建议在运行前做一次文件哈希信誉查询。'
    ];
  }
  return [
    '本地规则未命中明显特征，但规则无法覆盖所有新样本，请仍从官网或可信渠道下载软件。',
    '不确定时可以把网址加入上面的列表，或使用 VirusTotal 情报交叉核对。'
  ];
}

/**
 * 分析单个网址。
 * 支持自动解开 Bing 跳转；百度的加密跳转会在 redirect 字段标记 needsExpand，
 * 由调用方决定是否联网展开。
 */
export function analyzeUrl(rawInput, { allowRedirectExpand = true } = {}) {
  const input = String(rawInput ?? '').trim();
  if (!input) return { ok: false, error: '请输入网址' };

  let targetText = cleanUrlInput(input);
  let parsed;
  try {
    parsed = new URL(targetText);
  } catch {
    return { ok: false, error: '无法解析的网址格式' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, error: '仅支持 http 或 https 网址' };
  }

  const redirect = classifyRedirect(parsed.href);
  const unwrapped = allowRedirectExpand ? unwrapNestedUrl(parsed.href) : '';
  let finalUrl = parsed;
  let resolvedFrom = '';
  if (redirect?.target) {
    try {
      const candidate = new URL(redirect.target);
      if (['http:', 'https:'].includes(candidate.protocol) && candidate.hostname) {
        finalUrl = candidate;
        resolvedFrom = parsed.href;
      }
    } catch {
      // 解码结果畸形时按原始跳转地址继续分析，避免整批结果中断
    }
  }
  if (!resolvedFrom && unwrapped) {
    try {
      const candidate = new URL(unwrapped);
      if (['http:', 'https:'].includes(candidate.protocol) && candidate.hostname) {
        finalUrl = candidate;
        resolvedFrom = parsed.href;
      }
    } catch {
      finalUrl = parsed;
    }
  }

  const hits = [];
  if (redirect?.needsExpand) {
    pushHit(hits, 'redirect-unexpanded', '这是搜索引擎跳转链接', 8, '链接经过搜索平台跳转，真实目标需要展开或联网解析后再判断', 'redirect');
  } else if (resolvedFrom) {
    pushHit(hits, 'redirect-resolved', '已识别跳转后的真实地址', 0, `实际目标为 ${finalUrl.hostname}`, 'info');
  }

  const { host, brands, officialOnly } = analyzeDomain(finalUrl, input, hits);
  const { ext, fullText } = analyzePathAndQuery(finalUrl, hits);

  // 品牌 + 下载路径同时出现时加权：真正危险的往往是“仿冒品牌页再诱导下载”
  const brandHit = hits.some((hit) => hit.category === 'brand');
  const downloadWordHit = hits.some((hit) => hit.id === 'download-words');
  const executableHit = hits.some((hit) => hit.id === 'executable-link' || hit.id === 'executable-in-query');
  if (brandHit && downloadWordHit) {
    pushHit(hits, 'brand-download-combo', '仿冒品牌与下载诱导同时出现', 14, '非官方域名同时使用品牌词与下载/安装字样，是常见仿冒下载站组合特征', 'combo');
  }
  if (brandHit && executableHit) {
    pushHit(hits, 'brand-exec-combo', '仿冒品牌并直接提供可执行文件', 16, '非官方域名借品牌名义提供可执行文件，风险很高', 'combo');
  }

  // 品牌官网的常见下载路径不叠加仿冒分；官方域名上没有其它可疑特征时降低噪声
  const totalScore = hits.reduce((sum, hit) => sum + hit.weight, 0);
  const score = Math.max(0, Math.min(100, totalScore));
  const level = classifyRisk(score);

  return {
    ok: true,
    input,
    url: finalUrl.href,
    host,
    resolvedFrom,
    redirect,
    brands: brands.map((item) => ({
      id: item.brand.id,
      name: item.brand.name,
      official: item.official,
      officialSites: (item.brand.official || []).slice(0, 2)
    })),
    officialHost: officialOnly,
    fileExt: ext,
    score,
    level: level.id,
    levelLabel: level.label,
    tone: level.tone,
    hits: hits.sort((a, b) => b.weight - a.weight),
    advice: buildAdvice(level.id)
  };
}

const PAGE_BRAND_KEYWORD_SKIP = new Set(['microsoft', 'tencent', 'alibaba']);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ASCII_WORD_REGEX_CACHE = new Map();

function includesAsciiWord(text, word) {
  if (!word) return false;
  if (/^[a-z0-9]+$/i.test(word)) {
    const key = word.toLowerCase();
    let regex = ASCII_WORD_REGEX_CACHE.get(key);
    if (!regex) {
      regex = new RegExp(`(^|[^a-z0-9])${escapeRegExp(word)}([^a-z0-9]|$)`, 'i');
      ASCII_WORD_REGEX_CACHE.set(key, regex);
    }
    return regex.test(text);
  }
  return text.toLowerCase().includes(String(word).toLowerCase());
}

/**
 * 允许用户发布内容的平台：文章、教程里出现软件品牌名属于正常引用，
 * 不能因为标题写了“某某官方下载教程”就按仿冒官网处理。
 */
const CONTENT_PLATFORMS = [
  'zhihu.com', 'bilibili.com', 'weibo.com', 'csdn.net', 'jianshu.com', 'github.com', 'gitee.com',
  'juejin.cn', 'segmentfault.com', 'cnblogs.com', '51cto.com', 'oschina.net', 'sohu.com', '163.com',
  'toutiao.com', 'douyin.com', 'xiaohongshu.com', 'baidu.com', 'qq.com', 'wikipedia.org'
];

function isContentPlatform(host) {
  return CONTENT_PLATFORMS.some((domain) => matchesHost(host, domain));
}

/**
 * 搜索引擎页面：标题和正文里出现的是用户搜索词以及各站点摘要，
 * 内联脚本与超长查询参数也是搜索页常态，不能据此判断当前页面仿冒。
 */
const SEARCH_ENGINE_HOSTS = [
  'bing.com', 'google.com', 'baidu.com', 'sogou.com', 'so.com', 'duckduckgo.com',
  'yandex.com', 'yandex.ru', 'naver.com', 'yahoo.com', 'ecosia.org', 'startpage.com',
  'search.brave.com', 'qwant.com', 'ask.com'
];

/** 是否为搜索引擎结果页或入口页所在主机 */
export function isSearchEngineHost(host) {
  const target = normalizeHost(host);
  if (!target) return false;
  return SEARCH_ENGINE_HOSTS.some((domain) => matchesHost(target, domain));
}

/** 页面文本里的品牌识别：中文名/别名直接匹配，英文按词边界匹配，generic 词与厂商词不参与 */
function findPageBrand(combined) {
  if (!combined) return null;
  const lowered = combined.toLowerCase();
  for (const brand of BRANDS) {
    const names = [];
    for (const part of String(brand.name).split('/')) {
      const trimmed = part.trim();
      if (trimmed) names.push(trimmed);
    }
    names.push(brand.name);
    for (const alias of brand.aliases || []) names.push(alias);
    for (const name of names) {
      const term = String(name || '').trim();
      if (term.length < 2) continue;
      if (/[^\x00-\x7f]/.test(term)) {
        if (lowered.includes(term.toLowerCase())) return { brand, term };
      } else if (includesAsciiWord(combined, term)) {
        return { brand, term };
      }
    }
    for (const word of brand.keywords || []) {
      if (word.length < 4 || PAGE_BRAND_KEYWORD_SKIP.has(word.toLowerCase())) continue;
      if (/[^\x00-\x7f]/.test(word)) {
        if (lowered.includes(word.toLowerCase())) return { brand, term: word };
      } else if (includesAsciiWord(combined, word)) {
        return { brand, term: word };
      }
    }
  }
  return null;
}

/** 页面诱导话术按危险级别累计权重，最多返回 4 条 */
function findLurePhrases(combined) {
  const lowered = combined.toLowerCase();
  const found = [];
  const seen = new Set();
  for (const group of LURE_GROUPS) {
    for (const phrase of group.phrases) {
      if (seen.has(phrase)) continue;
      if (!lowered.includes(phrase.toLowerCase())) continue;
      seen.add(phrase);
      found.push({ phrase, weight: group.weight });
      if (found.length >= 4) return found;
    }
  }
  return found;
}

/**
 * 分析页面特征（由后台脚本注入提取，只传结构化摘要，不上传整页文本）。
 * features: { url, title, text, links: [{ href, text }], scripts: [src], metaRefresh: [url] }
 */
export function analyzePageFeatures(features = {}) {
  const base = analyzeUrl(features.url);
  if (!base.ok) return base;

  const hits = [...base.hits];
  const host = base.host;
  const official = base.officialHost;
  const title = String(features.title || '').slice(0, 300);
  const text = String(features.text || '').slice(0, 4000);
  const combined = `${title}\n${text}`;

  // 搜索页内容由查询词和第三方摘要组成，只保留网址本身的分析结果，避免把搜索词当页面主题
  if (isSearchEngineHost(host)) {
    return {
      ...base,
      pageScan: false,
      counts: { links: 0, fileLinks: 0, lureHits: 0, passwordForms: 0, frames: 0 }
    };
  }

  if (!official && !isContentPlatform(host)) {
    const claimPattern = /官网|官方网站|官方下载|正版下载|唯一官网/;
    const claimsOfficial = claimPattern.test(title);
    const tutorialLike = /教程|怎么|如何|安装步骤|使用方法|使用说明|评测|对比|推荐|排行榜|哪个好|是什么|是什么意思|攻略/.test(title);
    const urlBrandHit = hits.some((hit) => hit.category === 'brand');
    // 非品牌域名上的教程/评测文章允许引用“官方下载”字样，但域名本身带品牌词时不豁免
    if (!(tutorialLike && !urlBrandHit)) {
      // 标题里的品牌名更能代表页面主题，优先识别；正文出现品牌名可能只是普通引用，降低权重
      const titleBrand = findPageBrand(title);
      const brandMatch = titleBrand || findPageBrand(combined);
      if (brandMatch) {
        const inTitle = Boolean(titleBrand);
        pushHit(
          hits,
          'page-brand',
          inTitle ? `页面标题提及「${brandMatch.term}」` : `页面正文提及「${brandMatch.term}」`,
          inTitle ? 22 : 10,
          inTitle
            ? '非官方域名的页面标题使用品牌名称，可能是仿冒官网或下载页'
            : '非官方域名正文出现品牌名称，可能只是普通引用，需结合官网自称、下载或凭据收集等特征判断',
          'page'
        );
      }
      if (claimsOfficial) {
        pushHit(hits, 'page-official-claim', '页面自称官方网站', 14, '非品牌官方域名却以“官网”自居，需要进一步核对', 'page');
      }
      if (brandMatch && claimsOfficial) {
        const officialSites = (brandMatch.brand.official || []).slice(0, 2).join(' / ');
        pushHit(
          hits,
          `page-brand-official-${brandMatch.brand.id}`,
          `非官方域名冒充「${brandMatch.brand.name}」官网`,
          30,
          `当前域名 ${host} 不在官方域名（${officialSites}）范围内，页面却以官方名义提供下载或服务`,
          'page'
        );
      }
    }
  }

  const lureHits = findLurePhrases(combined);
  for (const item of lureHits) {
    pushHit(
      hits,
      `lure-${item.phrase}`,
      `出现诱导话术「${item.phrase}」`,
      item.weight,
      '要求关闭防护、添加信任或加群解压，是木马投递页的常见话术',
      'page'
    );
  }

  const links = Array.isArray(features.links) ? features.links.slice(0, 200) : [];
  const fileLinks = [];
  for (const link of links) {
    const href = String(link?.href || '');
    if (!/^https?:\/\//i.test(href)) continue;
    let linkUrl;
    try {
      linkUrl = new URL(href);
    } catch {
      continue;
    }
    const ext = fileExtension(linkUrl.pathname);
    if (EXECUTABLE_EXTS.includes(ext) || ARCHIVE_EXTS.includes(ext)) {
      fileLinks.push({ href: href.slice(0, 300), ext });
    }
  }
  if (fileLinks.length) {
    const hasExecutable = fileLinks.some((item) => EXECUTABLE_EXTS.includes(item.ext));
    const uniqueExts = Array.from(new Set(fileLinks.map((item) => item.ext))).slice(0, 4);
    pushHit(
      hits,
      'page-file-links',
      hasExecutable ? '页面提供可执行文件下载' : '页面提供压缩包下载',
      hasExecutable ? 24 : 12,
      `页面内有 ${fileLinks.length} 个文件链接（${uniqueExts.map((ext) => `.${ext}`).join('、')}）`,
      'page'
    );
  }

  const scripts = Array.isArray(features.scripts) ? features.scripts.join(' ') : '';
  const usesRiskyStat = /(?:51\.la|51yes\.com|cnzz\.com|umeng\.com|tencent-stat)/i.test(scripts);
  if (usesRiskyStat && (hits.some((hit) => hit.category === 'brand') || hits.some((hit) => hit.category === 'page'))) {
    pushHit(hits, 'page-stats', '页面使用常见统计脚本并伴随诱导特征', 8, '仿冒下载站常批量复用同一套统计或跳转脚本', 'page');
  }

  const metaRefresh = Array.isArray(features.metaRefresh) ? features.metaRefresh.join(' ') : '';
  if (metaRefresh && /\.(?:exe|msi|scr|lnk|bat|cmd|zip|rar|7z)(?:[?#&\s]|$)/i.test(metaRefresh)) {
    pushHit(hits, 'page-auto-download', '页面自动跳转到文件下载', 26, 'meta refresh 或 iframe 指向可执行文件/压缩包，可能在无交互时触发下载', 'page');
  }

  const scriptText = String(features.scriptText || '').slice(0, 20000);
  if (scriptText && /(?:eval\s*\(|atob\s*\(|unescape\s*\(|String\.fromCharCode)/.test(scriptText) && scriptText.length > 600) {
    pushHit(hits, 'page-obfuscated-script', '页面脚本疑似混淆', 10, '内联脚本包含 eval / atob 等解码执行特征且体积较大', 'page');
  }

  // 凭据表单与框架：只依据结构特征判断，不读取任何输入内容
  let pageProtocol = 'https:';
  try {
    pageProtocol = new URL(base.url).protocol;
  } catch {
    pageProtocol = 'https:';
  }
  const forms = Array.isArray(features.forms) ? features.forms.slice(0, 30) : [];
  const rawPasswordCount = Number(features.passwordFieldCount);
  const passwordForms = forms.filter((form) => form && form.hasPassword === true);
  const passwordFieldCount = Number.isFinite(rawPasswordCount) && rawPasswordCount > 0
    ? Math.min(Math.round(rawPasswordCount), 50)
    : passwordForms.length;
  const hasPassword = passwordForms.length > 0 || passwordFieldCount > 0;
  const frames = Array.isArray(features.frames) ? features.frames.slice(0, 40) : [];

  if (hasPassword) {
    if (pageProtocol === 'http:') {
      pushHit(hits, 'page-password-on-http', '页面在明文 HTTP 下要求输入密码', 32, '登录凭据会以明文经过网络传输，正常登录页应使用 HTTPS', 'page');
    }
    const pageSite = siteOfHost(host);
    let crossOriginAction = '';
    let badAction = '';
    for (const form of passwordForms) {
      const rawAction = String(form.action || '').trim();
      if (!rawAction) continue;
      let target;
      try {
        target = new URL(rawAction, base.url);
      } catch {
        badAction = '无法解析';
        continue;
      }
      if (target.protocol === 'javascript:' || target.protocol === 'data:' || target.protocol === 'blob:') {
        badAction = target.protocol;
        continue;
      }
      if (!['http:', 'https:'].includes(target.protocol)) {
        badAction = target.protocol;
        continue;
      }
      if (target.protocol === 'http:' && pageProtocol === 'https:') {
        badAction = 'http:';
        continue;
      }
      const targetHost = normalizeHost(target.hostname);
      if (siteOfHost(targetHost) !== pageSite) crossOriginAction = targetHost;
    }
    const contextScore = hits.reduce((sum, hit) => sum + hit.weight, 0);
    const brandSignal = hits.some((hit) => hit.category === 'brand' || hit.id === 'page-brand' || hit.id === 'page-official-claim');
    const riskyContext = brandSignal || contextScore >= 12;
    if (badAction) {
      pushHit(hits, 'page-credential-bad-action', '密码表单提交地址异常', 24, '密码表单提交到非 http(s) 协议、明文 HTTP 地址或无法解析的地址', 'page');
    }
    if (crossOriginAction) {
      const targetIsIp = IPV4_PATTERN.test(crossOriginAction) || IPV6_PATTERN.test(crossOriginAction);
      const targetBadTld = SUSPICIOUS_TLDS.some((tld) => crossOriginAction === tld || crossOriginAction.endsWith(`.${tld}`));
      if (targetIsIp || targetBadTld) {
        pushHit(hits, 'page-credential-cross-origin', '密码表单提交到高风险站点', 26, `密码表单的目标主机为 ${crossOriginAction}，与当前页面不属于同一站点`, 'page');
      } else if (!official && riskyContext) {
        pushHit(hits, 'page-credential-cross-origin', '密码表单提交到其他站点', 22, `密码表单将提交到 ${crossOriginAction}，但当前页面不在该站点官方域名内`, 'page');
      }
    }
    if (!official && brandSignal) {
      pushHit(hits, 'page-brand-credential', '疑似仿冒页面收集登录凭据', 18, '非官方域名页面展示品牌信息并要求输入密码，需警惕账号被窃取', 'page');
    }
    if (!official && riskyContext && frames.some((frame) => frame && frame.hidden === true && frame.crossOrigin !== false)) {
      pushHit(hits, 'page-hidden-cross-frame', '密码页面嵌套隐藏跨站框架', 14, '页面要求输入密码，同时嵌入隐藏的跨站 iframe，可能用于窃取输入', 'page');
    }
  }

  const frameFileLinks = [];
  for (const frame of frames) {
    const src = String(frame?.src || '');
    if (!/^https?:\/\//i.test(src)) continue;
    let frameUrl;
    try {
      frameUrl = new URL(src);
    } catch {
      continue;
    }
    const ext = fileExtension(frameUrl.pathname);
    if (EXECUTABLE_EXTS.includes(ext) || ARCHIVE_EXTS.includes(ext)) {
      frameFileLinks.push({ src: src.slice(0, 300), ext });
    }
  }
  if (frameFileLinks.length) {
    const hasExecutable = frameFileLinks.some((item) => EXECUTABLE_EXTS.includes(item.ext));
    const uniqueExts = Array.from(new Set(frameFileLinks.map((item) => item.ext))).slice(0, 4);
    pushHit(
      hits,
      'page-frame-download',
      hasExecutable ? '页面框架直接嵌入可执行文件' : '页面框架直接嵌入压缩包',
      22,
      `页面内嵌框架指向 ${frameFileLinks.length} 个文件（${uniqueExts.map((ext) => `.${ext}`).join('、')}）`,
      'page'
    );
  }

  const score = Math.max(0, Math.min(100, hits.reduce((sum, hit) => sum + hit.weight, 0)));
  const level = classifyRisk(score);

  return {
    ...base,
    pageScan: true,
    counts: {
      links: links.length,
      fileLinks: fileLinks.length,
      lureHits: lureHits.length,
      passwordForms: passwordForms.length,
      frames: frames.length
    },
    score,
    level: level.id,
    levelLabel: level.label,
    tone: level.tone,
    hits: hits.sort((a, b) => b.weight - a.weight),
    advice: buildAdvice(level.id)
  };
}

/** 批量分析搜索结果，保留原始顺序；无效链接单独标记但不抛错 */
export function analyzeSearchResults(items) {
  const list = Array.isArray(items) ? items : [];
  return list.map((item, index) => {
    const rawHref = String(item?.href || item?.url || '').trim();
    const title = String(item?.title || '').slice(0, 200);
    const result = rawHref ? analyzeUrl(rawHref) : { ok: false, error: '缺少链接' };
    return {
      index,
      title,
      originalHref: rawHref,
      ...result
    };
  });
}

/** 汇总一组结果的等级数量，用于列表顶部概览 */
export function summarizeResults(results) {
  const summary = { total: 0, high: 0, suspicious: 0, low: 0, none: 0, invalid: 0 };
  for (const item of Array.isArray(results) ? results : []) {
    summary.total += 1;
    if (!item?.ok) {
      summary.invalid += 1;
      continue;
    }
    summary[item.level] = (summary[item.level] || 0) + 1;
  }
  return summary;
}
