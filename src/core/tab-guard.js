/**
 * 当前标签页自动钓鱼检测的纯逻辑工具：
 * 可信站点清洗与匹配、页面特征白名单裁剪、判定结果归一化与角标映射。
 * 不依赖 DOM 与 chrome API，可直接在后台脚本和单元测试中复用。
 */

export const MAX_TRUSTED_HOSTS = 200;

/** 规范化并校验单个可信主机名，非法值返回空字符串 */
export function normalizeTrustedHost(value) {
  let raw = String(value || '').trim().toLowerCase();
  if (!raw || raw.length > 300) return '';
  let host = '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch {
      return '';
    }
  } else {
    if (/[\s/@?#\\:]/.test(raw)) return '';
    try {
      host = new URL(`http://${raw}`).hostname;
    } catch {
      return '';
    }
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253 || !host.includes('.') || host.startsWith('.') || host.includes('..')) return '';
  const labels = host.split('.');
  const valid = labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  return valid ? host : '';
}

/** 批量清洗可信站点列表：去重、限制数量 */
export function sanitizeTrustedHosts(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  const seen = new Set();
  for (const item of value) {
    const host = normalizeTrustedHost(item);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    result.push(host);
    if (result.length >= MAX_TRUSTED_HOSTS) break;
  }
  return result;
}

/** 判断主机是否命中可信列表（精确匹配或子域匹配），返回命中的可信条目 */
export function matchTrustedHost(host, list) {
  const target = normalizeTrustedHost(host);
  if (!target || !Array.isArray(list)) return '';
  for (const item of sanitizeTrustedHosts(list)) {
    if (target === item || target.endsWith(`.${item}`)) return item;
  }
  return '';
}

/** 新增可信主机；已命中现有条目或达到上限时不重复追加 */
export function addTrustedHost(list, host) {
  const cleaned = sanitizeTrustedHosts(list);
  const target = normalizeTrustedHost(host);
  if (!target) return cleaned;
  if (matchTrustedHost(target, cleaned)) return cleaned;
  if (cleaned.length >= MAX_TRUSTED_HOSTS) return cleaned;
  return [...cleaned, target];
}

/** 从可信列表中移除指定主机（按规范化后的精确值移除） */
export function removeTrustedHost(list, host) {
  const cleaned = sanitizeTrustedHosts(list);
  const target = normalizeTrustedHost(host);
  if (!target) return cleaned;
  return cleaned.filter((item) => item !== target);
}

/** 把页面采集结果裁剪为分析模块需要的固定字段，不包含任何输入内容 */
export function sanitizePageFeatures(data, fallbackUrl = '') {
  const source = data && typeof data === 'object' ? data : {};
  const text = (value, max) => String(value ?? '').slice(0, max);
  const rawUrl = typeof source.url === 'string' && /^https?:\/\//i.test(source.url.trim())
    ? source.url.trim()
    : String(fallbackUrl || '').trim();
  const links = Array.isArray(source.links)
    ? source.links.slice(0, 200).map((item) => ({
      href: text(item?.href, 2048),
      text: text(item?.text, 200)
    })).filter((item) => /^https?:\/\//i.test(item.href))
    : [];
  const scripts = Array.isArray(source.scripts)
    ? source.scripts.slice(0, 100).map((item) => text(item, 2048)).filter(Boolean)
    : [];
  const metaRefresh = Array.isArray(source.metaRefresh)
    ? source.metaRefresh.slice(0, 20).map((item) => text(item, 2048)).filter(Boolean)
    : [];
  const forms = Array.isArray(source.forms)
    ? source.forms.slice(0, 30).map((item) => ({
      action: text(item?.action, 2048),
      method: text(item?.method, 10).toLowerCase(),
      hasPassword: item?.hasPassword === true,
      hasUsername: item?.hasUsername === true
    })).filter((item) => item.hasPassword || item.action)
    : [];
  const rawPasswordCount = Number(source.passwordFieldCount);
  const passwordFieldCount = Number.isFinite(rawPasswordCount) && rawPasswordCount > 0
    ? Math.min(Math.round(rawPasswordCount), 100)
    : 0;
  const frames = Array.isArray(source.frames)
    ? source.frames.slice(0, 40).map((item) => ({
      src: text(item?.src, 2048),
      hidden: item?.hidden === true,
      crossOrigin: item?.crossOrigin !== false
    })).filter((item) => /^https?:\/\//i.test(item.src))
    : [];
  return {
    url: rawUrl,
    title: text(source.title, 300),
    text: text(source.text, 20000),
    links,
    scripts,
    metaRefresh,
    scriptText: text(source.scriptText, 80000),
    forms,
    passwordFieldCount,
    frames
  };
}

/** 从分析结果生成紧凑的标签页判定记录，仅保留解释需要的字段 */
export function buildGuardVerdict(analysis, meta = {}) {
  if (!analysis || analysis.ok === false) return null;
  const rawHits = Array.isArray(analysis.hits) ? analysis.hits : [];
  const hits = rawHits.slice(0, 8).map((hit) => ({
    id: String(hit?.id || ''),
    title: String(hit?.title || ''),
    detail: String(hit?.detail || ''),
    weight: Number(hit?.weight) || 0,
    category: String(hit?.category || '')
  }));
  const rawBrands = Array.isArray(analysis.brands) ? analysis.brands : [];
  const brands = rawBrands.slice(0, 6).map((item) => ({
    id: String(item?.id || item?.brand?.id || ''),
    name: String(item?.name || item?.brand?.name || ''),
    official: Boolean(item?.official),
    officialSites: Array.isArray(item?.officialSites)
      ? item.officialSites.map((site) => String(site || '').trim()).filter(Boolean).slice(0, 2)
      : []
  })).filter((item) => item.id || item.name);
  const rawAdvice = Array.isArray(analysis.advice) ? analysis.advice : [];
  return {
    ok: true,
    url: String(analysis.url || meta.url || ''),
    host: String(meta.host || analysis.host || ''),
    score: Math.max(0, Math.min(100, Number(analysis.score) || 0)),
    level: String(analysis.level || 'none'),
    levelLabel: String(analysis.levelLabel || '未发现明显特征'),
    tone: String(analysis.tone || 'muted'),
    pageScan: Boolean(analysis.pageScan),
    officialHost: Boolean(analysis.officialHost),
    brands,
    hits,
    advice: rawAdvice.slice(0, 4).map((item) => String(item || '')).filter(Boolean),
    at: Number(meta.at) || Date.now()
  };
}

/** 只有高度可疑或可疑等级才触发角标与页内警告条 */
export function shouldWarnVerdict(verdict) {
  if (!verdict || verdict.ok === false) return false;
  return verdict.level === 'high' || verdict.level === 'suspicious';
}

/** 根据判定结果生成标签页角标；无风险时返回空文本，避免干扰正常浏览 */
export function badgeForVerdict(verdict) {
  if (!shouldWarnVerdict(verdict)) return { text: '', color: '' };
  if (verdict.level === 'high') return { text: '!', color: '#b3261e' };
  return { text: '?', color: '#8a5a00' };
}
