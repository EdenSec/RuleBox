/**
 * 轻量日志
 * 仅在内存中保留最近若干条，便于在设置页查看；不写入磁盘，不上传。
 * 严禁把密钥、Cookie、Token 写入日志。
 */

const MAX_ENTRIES = 100;
const entries = [];

/**
 * 脱敏规则
 * 不能只认 sk- 前缀：测绘平台的 Key 会出现在 URL 查询串（FOFA 的 key=、Shodan 的 key=、
 * 0.zone 的 zone_key_id=），阅读页与 Cookie 工具还会接触 Authorization / Cookie。
 * 每条都保留键名，只替换值，方便排障时判断“哪一类凭据被隐藏了”。
 */
const MASK_RULES = [
  // Cookie 请求头可能包含多个键值对，整段替换到行尾或引号结束
  [
    /\b(cookie|set-cookie)\b(["']?\s*[:=]\s*["']?)[^"'\r\n]+/gi,
    (match, name, sep) => `${name}${sep}[已隐藏]`
  ],
  // 请求头 / JSON 字段：Authorization、token、password、api-key、access_token 等
  // 认证方案（Bearer / Basic…）保留下来，只替换其后的凭据
  [
    /\b(authorization|api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|secret|session[_-]?id)\b(["'\s:=]+)((?:Bearer|Basic|Digest|Token|Bot)\s+)?([^\s"',;}]{6,})/gi,
    (match, name, sep, scheme) => `${name}${sep}${scheme || ''}[已隐藏]`
  ],
  // Bearer / Basic 等认证方案后的令牌（没有请求头字段名时兜底）
  [/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, (match) => `${match.split(/\s+/)[0]} [已隐藏]`],
  // OpenAI 风格的 sk- Key
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[已隐藏]'],
  // URL 查询串里的 Key（平台接口无法改用请求头，只能在这里兜住）
  [/([?&](?:key|api[_-]?key|api-key|zone_key_id)=)[^&\s#]+/gi, '$1[已隐藏]']
];

/** 脱敏 */
export function mask(text) {
  let value = String(text ?? '');
  for (const [pattern, replacement] of MASK_RULES) {
    value = value.replace(pattern, replacement);
  }
  return value;
}

function push(level, message, extra) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message: mask(message),
    extra: extra ? mask(typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.shift();

  if (level === 'error') {
    console.error('[RuleBox]', entry.message, entry.extra);
  } else if (level === 'warn') {
    console.warn('[RuleBox]', entry.message, entry.extra);
  }
}

export const logger = {
  info(message, extra) {
    push('info', message, extra);
  },
  warn(message, extra) {
    push('warn', message, extra);
  },
  error(message, extra) {
    push('error', message, extra);
  },
  list() {
    return entries.slice();
  },
  clear() {
    entries.length = 0;
  }
};
