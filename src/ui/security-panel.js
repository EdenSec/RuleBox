/**
 * 安全检测面板
 * 1. 钓鱼网址：本地规则检测，支持扫描当前搜索结果页、当前页面特征，跳转链接联网展开
 * 2. 文件查杀：本地静态特征分析，可按 SHA-256 查询 VirusTotal，确认后上传样本
 * 所有联网动作都由用户显式点击触发；API Key 只在发起请求时从本地设置读取，不写入 DOM、不打印日志。
 */
import { el, copyText, formatBytes } from '../core/utils.js';
import { getSettings, patchSettings } from '../core/storage.js';
import {
  addTrustedHost,
  matchTrustedHost,
  normalizeTrustedHost,
  sanitizeTrustedHosts
} from '../core/tab-guard.js';
import {
  analyzeUrl,
  analyzePageFeatures,
  analyzeSearchResults,
  summarizeResults
} from '../core/phish-detect.js';
import {
  MAX_ANALYZE_BYTES,
  MAX_VT_UPLOAD_BYTES,
  analyzeFile,
  classifyFileRisk,
  normalizeVtStats
} from '../core/file-scan.js';
import { confirmDialog } from './components.js';

const VT_API_BASE = 'https://www.virustotal.com/api/v3';
const VT_POLL_ATTEMPTS = 6;
const VT_POLL_INTERVAL = 4000;
const VT_UPLOAD_TIMEOUT = 120000;
const PHISH_MAX_LINES = 50;
const PHISH_TITLE_MAX = 120;

const SECTION_META = {
  phish: { label: '钓鱼网址' },
  file: { label: '文件查杀' }
};

function sendBg(message, timeoutMs = 20000) {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      resolve({ ok: false, error: '后台服务不可用，请重新打开扩展' });
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: '请求超时，请稍后重试' });
    }, timeoutMs);
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 读取 lastError 以免控制台出现未处理的扩展消息错误
      const lastError = chrome.runtime?.lastError;
      if (result && typeof result === 'object') {
        resolve(result);
        return;
      }
      resolve({ ok: false, error: lastError ? '后台服务响应失败，请重试' : '后台服务未返回结果' });
    };
    try {
      chrome.runtime.sendMessage(message, done);
    } catch {
      done(null);
    }
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function button(text, className = 'rb-btn rb-btn--sm') {
  return el('button', { className, attrs: { type: 'button' }, text });
}

function hintBox() {
  return el('div', { className: 'rb-tool-hint' });
}

function setHint(node, text, state = '') {
  if (!node) return;
  node.textContent = text || '';
  if (state) node.dataset.state = state;
  else delete node.dataset.state;
}

function textarea(placeholder, rows = 4) {
  const node = el('textarea', {
    className: 'rb-textarea rb-tool-textarea',
    attrs: { rows: String(rows), spellcheck: 'false', autocomplete: 'off' }
  });
  node.placeholder = placeholder;
  return node;
}

function formatTimestamp(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  try {
    return new Date(value * 1000).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

function describeVtError(result) {
  if (!result) return 'VirusTotal 查询失败，请稍后重试';
  if (result.needKey) return '请先在设置页填写 VirusTotal API Key';
  if (result.invalidKey) return 'VirusTotal API Key 无效或无权限，请到设置页检查';
  if (result.rateLimited) return `VirusTotal 请求过于频繁，请约 ${Number(result.retryAfter) > 0 ? Number(result.retryAfter) : 60} 秒后再试`;
  return String(result.error || 'VirusTotal 查询失败，请稍后重试');
}

function activeTabQuery() {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      resolve(null);
      return;
    }
    const finish = (tabs) => resolve(Array.isArray(tabs) && tabs[0] ? tabs[0] : null);
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (Array.isArray(tabs) && tabs.length) {
          finish(tabs);
          return;
        }
        chrome.tabs.query({ active: true, lastFocusedWindow: true }, finish);
      });
    } catch {
      resolve(null);
    }
  });
}

export function createSecurityPanel({ root, activeSection = 'phish', onChange = () => {}, onOpenSettings = () => {} }) {
  const state = {
    activeSection: SECTION_META[activeSection] ? activeSection : 'phish',
    hasVtKey: false,
    phishBusy: false,
    fileBusy: false,
    phishResults: [],
    phishMeta: { source: 'manual' },
    guardBusy: false,
    guard: { enabled: true, verdict: null, trusted: false, skipped: false, loading: true, error: '' },
    fileRecord: null,
    fileToken: 0
  };
  let guardRequestSeq = 0;

  root.classList.add('rb-tools-root');

  /* ------------------------------ 骨架 ------------------------------ */

  const navButtons = new Map();
  const sections = new Map();

  const nav = el('div', { className: 'rb-tool-nav rb-sec-nav', attrs: { role: 'tablist', 'aria-label': '安全检测分类' } });
  const titleNode = el('span', { className: 'rb-tool-title', text: '安全检测' });
  const clearBtn = button('清空当前工具', 'rb-btn rb-btn--sm rb-btn--ghost');
  const topbar = el('div', { className: 'rb-tool-topbar' }, [titleNode, clearBtn]);
  const body = el('div', { className: 'rb-tool-body' });
  root.append(nav, topbar, body);

  /* ------------------------------ 钓鱼网址 ------------------------------ */

  const phishVtStatus = hintBox();
  const phishSettingsBtn = button('打开设置', 'rb-btn rb-btn--sm rb-btn--ghost');
  phishSettingsBtn.addEventListener('click', () => onOpenSettings('security'));

  const phishGuardStatus = hintBox();
  phishGuardStatus.style.flex = '1 1 200px';
  phishGuardStatus.style.minWidth = '0';
  const phishTrustBtn = button('信任当前站点', 'rb-btn rb-btn--sm rb-btn--ghost');
  phishTrustBtn.hidden = true;
  phishTrustBtn.addEventListener('click', () => {
    void trustCurrentHost();
  });

  const phishInput = textarea('每行一个网址，例如 https://example.test/download', 4);
  const phishRunBtn = button('本地检测', 'rb-btn rb-btn--sm rb-btn--primary');
  const phishSearchBtn = button('扫描当前搜索结果', 'rb-btn rb-btn--sm');
  const phishPageBtn = button('检测当前页面', 'rb-btn rb-btn--sm');
  const phishCopyBtn = button('复制结果', 'rb-btn rb-btn--sm rb-btn--ghost');
  phishCopyBtn.hidden = true;
  const phishHint = hintBox();
  const phishSummary = el('div', { className: 'rb-sec-summary' });
  phishSummary.hidden = true;
  const phishList = el('div', { className: 'rb-sec-list' });
  const phishEmpty = el('div', {
    className: 'rb-sec-empty',
    text: '输入网址，或在百度、必应等搜索结果页、目标网页上点击上方按钮开始检测。'
  });

  const phishSection = el('section', {
    className: 'rb-tool-section rb-sec-section',
    attrs: { role: 'tabpanel', 'aria-label': '钓鱼网址检测' },
    dataset: { secSection: 'phish' }
  }, [
    el('div', { className: 'rb-tool-inline' }, [phishVtStatus, phishSettingsBtn]),
    el('div', { className: 'rb-tool-inline' }, [phishGuardStatus, phishTrustBtn]),
    el('div', {
      className: 'rb-tool-notice',
      text: '本地规则只分析网址结构、跳转参数和页面特征，不会自动打开链接，也不会上传页面内容。云端 VirusTotal 查询仅在你点击按钮后联网。'
    }),
    phishInput,
    el('div', { className: 'rb-tool-actions' }, [phishRunBtn, phishSearchBtn, phishPageBtn, phishCopyBtn]),
    phishHint,
    phishSummary,
    phishList,
    phishEmpty
  ]);

  function setPhishButtonsDisabled(disabled) {
    for (const node of [phishRunBtn, phishSearchBtn, phishPageBtn]) node.disabled = Boolean(disabled);
  }

  function renderVtError(container, result) {
    container.hidden = false;
    container.textContent = '';
    container.append(el('div', { className: 'rb-tool-hint', text: describeVtError(result), dataset: { state: 'error' } }));
    if (result?.needKey || result?.invalidKey) {
      const openBtn = button('打开设置', 'rb-btn rb-btn--sm rb-btn--ghost');
      openBtn.addEventListener('click', () => onOpenSettings('security'));
      container.append(el('div', { className: 'rb-sec-actions' }, [openBtn]));
    }
  }

  function appendReportLink(container, reportUrl) {
    const target = String(reportUrl || '');
    if (!/^https:\/\/www\.virustotal\.com\//.test(target)) return;
    const link = el('a', {
      className: 'rb-btn rb-btn--ghost rb-btn--sm',
      text: '打开 VirusTotal 报告',
      attrs: { href: target, target: '_blank', rel: 'noopener noreferrer' }
    });
    container.append(el('div', { className: 'rb-sec-actions' }, [link]));
  }

  function renderVtStats(container, data, reportUrl) {
    const stats = normalizeVtStats(data?.stats);
    const total = stats.malicious + stats.suspicious + stats.undetected + stats.harmless + stats.timeout + stats.failure + stats['type-unsupported'];
    let label = '暂无引擎统计';
    let tone = '';
    if (stats.malicious > 0) {
      label = `恶意 ${stats.malicious} / ${total}`;
      tone = 'danger';
    } else if (stats.suspicious > 0) {
      label = `可疑 ${stats.suspicious} / ${total}`;
      tone = 'warn';
    } else if (total > 0) {
      label = `0 / ${total} 引擎报毒`;
    }
    const head = el('div', { className: 'rb-sec-vt-head' }, [
      el('span', { className: 'rb-sec-vt-summary', text: 'VirusTotal' }),
      el('span', { className: 'rb-sec-badge', text: label, dataset: tone ? { tone } : {} })
    ]);
    container.append(head);

    const parts = [];
    if (total > 0) {
      parts.push(`未检出 ${stats.undetected}`, `无害 ${stats.harmless}`);
      if (stats.timeout > 0) parts.push(`超时 ${stats.timeout}`);
      if (stats.failure > 0) parts.push(`失败 ${stats.failure}`);
      if (stats['type-unsupported'] > 0) parts.push(`不支持 ${stats['type-unsupported']}`);
    }
    const reputation = Number(data?.reputation);
    if (data?.reputation !== null && data?.reputation !== undefined && Number.isFinite(reputation)) {
      parts.push(`声誉 ${reputation}`);
    }
    const time = formatTimestamp(data?.lastAnalysisDate);
    if (time) parts.push(`最近分析 ${time}`);
    if (parts.length) container.append(el('div', { className: 'rb-tool-hint', text: parts.join(' · ') }));

    const extra = [];
    if (data?.meaning) extra.push(`常用文件名：${String(data.meaning).slice(0, 120)}`);
    if (data?.typeDescription) extra.push(`文件类型：${String(data.typeDescription).slice(0, 80)}`);
    if (Array.isArray(data?.names) && data.names.length) extra.push(`已知名称：${data.names.slice(0, 8).join('、')}`);
    if (Array.isArray(data?.categories) && data.categories.length) extra.push(`分类：${data.categories.join('、')}`);
    for (const line of extra) container.append(el('div', { className: 'rb-tool-hint', text: line }));

    const engineLines = [];
    for (const item of Array.isArray(data?.maliciousEngines) ? data.maliciousEngines : []) {
      if (item?.engine) engineLines.push({ text: `${item.engine}：${item.result || '恶意'}`, tone: 'malicious' });
    }
    for (const item of Array.isArray(data?.suspiciousEngines) ? data.suspiciousEngines : []) {
      if (item?.engine) engineLines.push({ text: `${item.engine}：${item.result || '可疑'}`, tone: 'suspicious' });
    }
    if (engineLines.length) {
      const hits = el('ul', { className: 'rb-sec-hits' });
      for (const line of engineLines) hits.append(el('li', { className: 'rb-sec-hit', text: line.text }));
      container.append(hits);
    }
    appendReportLink(container, reportUrl || data?.reportUrl);
  }

  async function pollVtAnalysis(analysisId, container, reportUrl) {
    for (let attempt = 0; attempt < VT_POLL_ATTEMPTS; attempt += 1) {
      if (!container.isConnected) return;
      container.textContent = '';
      container.append(el('div', {
        className: 'rb-tool-hint',
        text: attempt === 0 ? '已提交分析，正在等待 VirusTotal 引擎结果…' : `正在等待分析结果（${attempt + 1}/${VT_POLL_ATTEMPTS}）…`
      }));
      const result = await sendBg({ type: 'rb:vt-analysis', analysisId }, 25000);
      if (!container.isConnected) return;
      if (!result.ok) {
        renderVtError(container, result);
        return;
      }
      if (result.status === 'completed') {
        container.textContent = '';
        renderVtStats(container, result, reportUrl);
        return;
      }
      if (attempt < VT_POLL_ATTEMPTS - 1) await delay(VT_POLL_INTERVAL);
    }
    if (!container.isConnected) return;
    container.textContent = '';
    container.append(el('div', { className: 'rb-tool-hint', text: '分析仍在进行中，可稍后打开报告查看最新结果。' }));
    appendReportLink(container, reportUrl);
  }

  function createPhishCard(entry, index, meta) {
    const card = el('div', {
      className: 'rb-sec-card',
      dataset: { tone: entry.tone || 'muted' }
    });

    if (entry.ok === false) {
      card.dataset.tone = 'muted';
      card.append(
        el('div', { className: 'rb-sec-card-head' }, [
          el('div', { className: 'rb-sec-card-main' }, [
            el('div', { className: 'rb-sec-title', text: String(entry.originalHref || entry.input || '无效输入').slice(0, PHISH_TITLE_MAX) }),
            el('div', { className: 'rb-sec-url', text: '无法解析为有效网址' })
          ]),
          el('span', { className: 'rb-sec-badge', text: '跳过' })
        ]),
        el('div', { className: 'rb-sec-sub', text: entry.error || '链接格式无效' })
      );
      return card;
    }

    const isPage = meta.source === 'page';
    const titleText = isPage
      ? '当前页面检测结果'
      : String(entry.title || '').trim().slice(0, PHISH_TITLE_MAX) || entry.host || entry.url;
    const tone = entry.tone === 'danger' ? 'danger' : entry.tone === 'warn' ? 'warn' : '';
    const badge = el('span', {
      className: 'rb-sec-badge',
      text: `${entry.levelLabel} · ${entry.score} 分`,
      dataset: tone ? { tone } : {}
    });
    const main = el('div', { className: 'rb-sec-card-main' }, [
      el('div', { className: 'rb-sec-title', text: titleText }),
      el('div', { className: 'rb-sec-url', text: entry.url || entry.originalHref || '' })
    ]);
    card.append(el('div', { className: 'rb-sec-card-head' }, [main, badge]));

    const subParts = [];
    if (isPage && entry.title) subParts.push(`页面标题：${entry.title}`);
    if (entry.redirect?.needsExpand) {
      subParts.push('搜索引擎跳转链接，尚未还原真实地址');
    } else {
      if (entry.host) subParts.push(`域名：${entry.host}`);
      if (entry.officialHost) subParts.push(`匹配官方域名：${entry.officialHost}`);
      else if (Array.isArray(entry.brands) && entry.brands.length) {
        subParts.push(`涉及品牌：${entry.brands.map((item) => item.name).join('、')}`);
      }
      if (entry.fileExt) subParts.push(`链接指向 .${entry.fileExt} 文件`);
      if (entry.resolvedFrom) subParts.push('真实地址已从跳转链接还原');
      if (entry.counts) subParts.push(`页面链接 ${entry.counts.links} 个，其中文件链接 ${entry.counts.fileLinks} 个`);
    }
    if (subParts.length) card.append(el('div', { className: 'rb-sec-sub', text: subParts.join(' · ') }));

    const hits = Array.isArray(entry.hits) ? entry.hits : [];
    if (hits.length) {
      const list = el('ul', { className: 'rb-sec-hits' });
      for (const hit of hits) {
        list.append(el('li', { className: 'rb-sec-hit' }, [
          el('span', { text: String(hit.title || '') }),
          el('span', { className: 'rb-sec-hit-detail', text: `：${String(hit.detail || '')}` })
        ]));
      }
      card.append(list);
    }

    const cardHint = hintBox();
    const vtContainer = el('div', { className: 'rb-sec-vt' });
    vtContainer.hidden = true;
    const actions = el('div', { className: 'rb-sec-actions' });

    if (entry.redirect?.needsExpand) {
      const expandBtn = button('展开真实地址', 'rb-btn rb-btn--sm rb-btn--primary');
      expandBtn.addEventListener('click', () => {
        void expandPhishEntry(index, entry, expandBtn, cardHint);
      });
      actions.append(expandBtn);
    } else {
      const vtBtn = button('查询 VirusTotal', 'rb-btn rb-btn--sm rb-btn--ghost');
      vtBtn.addEventListener('click', () => {
        void queryPhishVt(entry, vtContainer, cardHint, vtBtn);
      });
      actions.append(vtBtn);
    }
    if (actions.childNodes.length) card.append(actions);
    card.append(cardHint, vtContainer);
    return card;
  }

  function renderPhishResults(results, meta) {
    state.phishResults = Array.isArray(results) ? results : [];
    state.phishMeta = meta || { source: 'manual' };
    phishList.textContent = '';

    const summary = summarizeResults(state.phishResults);
    phishSummary.textContent = '';
    phishSummary.hidden = false;
    phishSummary.append(el('span', { text: `共 ${summary.total} 条` }));
    const tags = [
      { text: `高度可疑 ${summary.high}`, tone: summary.high > 0 ? 'danger' : '' },
      { text: `可疑 ${summary.suspicious}`, tone: summary.suspicious > 0 ? 'warn' : '' },
      { text: `低风险 ${summary.low}`, tone: '' },
      { text: `未命中 ${summary.none}`, tone: '' }
    ];
    if (summary.invalid > 0) tags.push({ text: `无效 ${summary.invalid}`, tone: '' });
    const tagWrap = el('span', { className: 'rb-sec-tags' });
    for (const tag of tags) {
      tagWrap.append(el('span', { className: 'rb-sec-tag', text: tag.text, dataset: tag.tone ? { tone: tag.tone } : {} }));
    }
    phishSummary.append(tagWrap);

    if (!state.phishResults.length) {
      phishEmpty.hidden = false;
      phishCopyBtn.hidden = true;
      return;
    }
    phishEmpty.hidden = true;
    phishCopyBtn.hidden = false;
    state.phishResults.forEach((entry, idx) => {
      phishList.append(createPhishCard(entry, idx, state.phishMeta));
    });
  }

  async function expandPhishEntry(index, entry, expandBtn, cardHint) {
    const target = entry.originalHref || entry.input || entry.url;
    if (!target) return;
    expandBtn.disabled = true;
    setHint(cardHint, '正在联网展开真实地址…', '');
    const result = await sendBg({ type: 'rb:expand-url', url: target }, 18000);
    expandBtn.disabled = false;
    if (!result.ok || !result.finalUrl) {
      setHint(cardHint, result.error || '展开真实地址失败，可直接复制原始链接人工确认', 'error');
      return;
    }
    const analyzed = analyzeUrl(result.finalUrl);
    const merged = {
      ...analyzed,
      title: entry.title || '',
      index: entry.index,
      originalHref: entry.originalHref || target,
      resolvedFrom: target
    };
    if (Array.isArray(state.phishResults) && index >= 0 && index < state.phishResults.length) {
      state.phishResults[index] = merged;
    }
    renderPhishResults(state.phishResults, state.phishMeta);
    const sum = summarizeResults(state.phishResults);
    setHint(phishHint, `真实地址已展开：当前共高度可疑 ${sum.high} 条、可疑 ${sum.suspicious} 条`, sum.high + sum.suspicious > 0 ? 'warn' : 'ok');
  }

  async function queryPhishVt(entry, vtContainer, cardHint, vtBtn) {
    if (!state.hasVtKey) {
      setHint(cardHint, '请先在设置页填写 VirusTotal API Key 后再查询', 'warn');
      return;
    }
    const target = entry.url || entry.originalHref;
    if (!target) return;
    if (vtBtn) vtBtn.disabled = true;
    vtContainer.hidden = false;
    vtContainer.textContent = '';
    vtContainer.append(el('div', { className: 'rb-tool-hint', text: '正在查询 VirusTotal 网址信誉（会把待查网址发送给 VirusTotal）…' }));
    setHint(cardHint, '', '');
    const result = await sendBg({ type: 'rb:vt-url', url: target }, 25000);
    if (vtBtn?.isConnected) vtBtn.disabled = false;
    if (!vtContainer.isConnected) return;
    if (!result.ok) {
      renderVtError(vtContainer, result);
      return;
    }
    if (result.found) {
      vtContainer.textContent = '';
      renderVtStats(vtContainer, result);
      return;
    }
    vtContainer.textContent = '';
    vtContainer.append(el('div', { className: 'rb-tool-hint', text: 'VirusTotal 尚未收录该网址。' }));
    const submitBtn = button('提交分析（公开）', 'rb-btn rb-btn--sm rb-btn--ghost');
    submitBtn.addEventListener('click', () => {
      void submitPhishUrl(target, vtContainer, submitBtn);
    });
    vtContainer.append(el('div', { className: 'rb-sec-actions' }, [submitBtn]));
  }

  async function submitPhishUrl(target, vtContainer, submitBtn) {
    const confirmed = await confirmDialog({
      title: '提交网址到 VirusTotal 分析',
      message: '提交后，该网址会被发送到 VirusTotal 并生成公开分析记录，其他用户也可能看到该链接。确认该网址不包含敏感信息后再提交。',
      confirmText: '确认提交',
      danger: true
    });
    if (!confirmed) return;
    submitBtn.disabled = true;
    vtContainer.textContent = '';
    vtContainer.append(el('div', { className: 'rb-tool-hint', text: '正在提交网址分析…' }));
    const result = await sendBg({ type: 'rb:vt-url', url: target, submit: true }, 25000);
    if (!vtContainer.isConnected) return;
    if (!result.ok || !result.analysisId) {
      renderVtError(vtContainer, result.error ? result : { error: 'VirusTotal 提交分析失败，请稍后重试' });
      return;
    }
    await pollVtAnalysis(result.analysisId, vtContainer, result.reportUrl);
  }

  phishRunBtn.addEventListener('click', runPhishLocal);
  phishSearchBtn.addEventListener('click', () => {
    void scanActiveTab('search');
  });
  phishPageBtn.addEventListener('click', () => {
    void scanActiveTab('page');
  });
  phishCopyBtn.addEventListener('click', () => {
    if (!state.phishResults.length) return;
    void copyText(buildPhishReport(state.phishResults, state.phishMeta)).then((copied) => {
      setHint(phishHint, copied ? '检测结果已复制到剪贴板' : '复制失败，请手动选择文本复制', copied ? 'ok' : 'error');
    });
  });

  function runPhishLocal() {
    if (state.phishBusy) return;
    const allLines = String(phishInput.value || '')
      .split(/[\r\n]+/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!allLines.length) {
      setHint(phishHint, '请先输入至少一个网址（每行一个）', 'warn');
      return;
    }
    const lines = allLines.slice(0, PHISH_MAX_LINES);
    const results = lines.map((line) => ({
      ...analyzeUrl(line),
      originalHref: line,
      title: ''
    }));
    renderPhishResults(results, { source: 'manual' });
    const sum = summarizeResults(results);
    const risky = sum.high + sum.suspicious;
    const extra = allLines.length > lines.length ? `（仅检测前 ${PHISH_MAX_LINES} 行）` : '';
    setHint(
      phishHint,
      risky > 0
        ? `本地检测完成：高度可疑 ${sum.high} 条、可疑 ${sum.suspicious} 条${extra}`
        : `本地检测完成：未发现明显风险特征${extra}。规则结果仅供参考，请勿仅凭此判定网站安全。`,
      risky > 0 ? 'warn' : 'ok'
    );
  }

  async function scanActiveTab(mode) {
    if (state.phishBusy) return;
    state.phishBusy = true;
    setPhishButtonsDisabled(true);
    setHint(phishHint, mode === 'search' ? '正在读取当前页面的搜索结果链接…' : '正在读取当前页面特征…', '');
    try {
      const tab = await activeTabQuery();
      if (!tab || !Number.isInteger(tab.id)) {
        setHint(phishHint, '未找到当前标签页，请切回要检测的页面后重试', 'error');
        return;
      }
      const result = await sendBg({ type: 'rb:phish-page-scan', tabId: tab.id, mode }, 20000);
      if (!result.ok) {
        setHint(phishHint, result.error || '页面扫描失败', 'error');
        return;
      }
      if (mode === 'search') {
        const items = Array.isArray(result.items) ? result.items : [];
        if (!items.length) {
          setHint(phishHint, '未识别到搜索结果链接，请确认当前页面是百度、必应等搜索结果页', 'warn');
          return;
        }
        const results = analyzeSearchResults(items);
        renderPhishResults(results, { source: 'search' });
        const sum = summarizeResults(results);
        const risky = sum.high + sum.suspicious;
        setHint(
          phishHint,
          risky > 0
            ? `已检查 ${sum.total} 条搜索结果：高度可疑 ${sum.high} 条、可疑 ${sum.suspicious} 条，建议跳过带风险标记的结果`
            : `已检查 ${sum.total} 条搜索结果：未发现明显风险，但仍需留意域名与下载来源`,
          risky > 0 ? 'warn' : 'ok'
        );
        return;
      }
      const features = result.features;
      if (!features || typeof features !== 'object') {
        setHint(phishHint, '未能读取当前页面特征', 'error');
        return;
      }
      const pageResult = analyzePageFeatures(features);
      renderPhishResults([pageResult], { source: 'page' });
      setHint(
        phishHint,
        `当前页面检测完成：${pageResult.levelLabel || '未知'}（${pageResult.score ?? 0} 分）。规则结果仅供参考，请结合页面内容判断。`,
        pageResult.tone === 'danger' ? 'error' : pageResult.tone === 'warn' ? 'warn' : 'ok'
      );
    } finally {
      state.phishBusy = false;
      setPhishButtonsDisabled(false);
      void refreshGuardStatus({ silent: true });
    }
  }

  function renderGuardStatus() {
    const guard = state.guard;
    phishTrustBtn.hidden = true;
    if (!guard.enabled) {
      setHint(phishGuardStatus, '当前页面自动检测已在设置中关闭', '');
      return;
    }
    if (guard.loading) {
      setHint(phishGuardStatus, '正在检查当前页面…', '');
      return;
    }
    if (guard.error) {
      setHint(phishGuardStatus, guard.error, 'error');
      return;
    }
    if (guard.trusted) {
      setHint(phishGuardStatus, '当前站点已在可信名单中，不再自动检测', 'ok');
      return;
    }
    if (guard.skipped || !guard.verdict) {
      setHint(phishGuardStatus, '当前页面不是公网 HTTP(S) 页面，跳过自动检测', '');
      return;
    }
    const verdict = guard.verdict;
    const host = String(verdict.host || '');
    const score = Number(verdict.score) || 0;
    if (verdict.level === 'high') {
      setHint(phishGuardStatus, `自动检测：高度可疑（${score} 分）${host}`, 'error');
    } else if (verdict.level === 'suspicious') {
      setHint(phishGuardStatus, `自动检测：可疑（${score} 分）${host}`, 'warn');
    } else if (verdict.level === 'low') {
      setHint(phishGuardStatus, `自动检测：低风险特征（${score} 分）${host}`, '');
    } else {
      setHint(phishGuardStatus, `自动检测：未发现明显风险${host ? `（${host}）` : ''}`, 'ok');
    }
    if ((verdict.level === 'high' || verdict.level === 'suspicious') && normalizeTrustedHost(host)) {
      phishTrustBtn.hidden = false;
    }
  }

  async function refreshGuardStatus(options = {}) {
    const seq = ++guardRequestSeq;
    if (!options.silent) {
      state.guard.loading = true;
      state.guard.error = '';
      renderGuardStatus();
    }
    try {
      const tab = await activeTabQuery();
      const result = await sendBg({ type: 'rb:phish-guard-status', tabId: tab?.id }, 12000);
      if (seq !== guardRequestSeq) return;
      if (!result || result.ok === false) {
        state.guard = {
          ...state.guard,
          enabled: true,
          verdict: null,
          trusted: false,
          skipped: false,
          loading: false,
          error: result?.error || '读取自动检测状态失败'
        };
        renderGuardStatus();
        return;
      }
      state.guard = {
        enabled: result.enabled !== false,
        verdict: result.verdict && typeof result.verdict === 'object' ? result.verdict : null,
        trusted: result.trusted === true,
        skipped: result.skipped === true,
        loading: false,
        error: ''
      };
      renderGuardStatus();
    } catch {
      if (seq !== guardRequestSeq) return;
      state.guard = { ...state.guard, loading: false, error: '读取自动检测状态失败' };
      renderGuardStatus();
    }
  }

  async function trustCurrentHost() {
    if (state.guardBusy) return;
    const verdict = state.guard.verdict;
    const host = normalizeTrustedHost(verdict?.host || '');
    if (!host) return;
    state.guardBusy = true;
    phishTrustBtn.disabled = true;
    try {
      const saved = await patchSettings((draft) => {
        const current = sanitizeTrustedHosts(draft.security?.trustedHosts);
        draft.security = {
          ...(draft.security || {}),
          trustedHosts: addTrustedHost(current, host)
        };
        return draft;
      });
      const trustedHosts = sanitizeTrustedHosts(saved?.security?.trustedHosts);
      if (!matchTrustedHost(host, trustedHosts)) {
        setHint(phishHint, '可信站点已达上限或保存失败', 'error');
        return;
      }
      setHint(phishHint, `已将 ${host} 加入可信站点，后续访问不再自动检测`, 'ok');
      void sendBg({ type: 'rb:sync' }, 3000);
      await refreshGuardStatus({ silent: true });
    } catch {
      setHint(phishHint, '保存可信站点失败，请重试', 'error');
    } finally {
      state.guardBusy = false;
      phishTrustBtn.disabled = false;
    }
  }

  function buildPhishReport(results, meta) {
    const sourceLabel = meta.source === 'search' ? '当前搜索结果页' : meta.source === 'page' ? '当前页面特征扫描' : '手动输入';
    const lines = [
      '【仿冒 / 钓鱼网址检测结果】',
      `来源：${sourceLabel}`,
      `检查时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      ''
    ];
    results.forEach((item, idx) => {
      if (item.ok === false) {
        lines.push(`${idx + 1}. [跳过] ${item.originalHref || item.input || ''}`);
        lines.push(`   问题：${item.error || '链接格式无效'}`);
        return;
      }
      const title = String(item.title || '').trim();
      lines.push(`${idx + 1}. [${item.levelLabel} ${item.score} 分] ${item.url || item.originalHref || ''}`);
      if (title && meta.source !== 'page') lines.push(`   标题：${title.slice(0, PHISH_TITLE_MAX)}`);
      if (item.resolvedFrom) lines.push(`   原始跳转：${item.resolvedFrom}`);
      if (item.officialHost) lines.push(`   匹配官方域名：${item.officialHost}`);
      for (const hit of item.hits || []) lines.push(`   - ${hit.title}：${hit.detail}`);
    });
    lines.push('', '说明：结果由本地规则生成，仅作风险提示，不能替代浏览器拦截或专业安全软件。');
    return lines.join('\n');
  }

  /* ------------------------------ 文件查杀 ------------------------------ */

  const fileVtStatus = hintBox();
  const fileSettingsBtn = button('打开设置', 'rb-btn rb-btn--sm rb-btn--ghost');
  fileSettingsBtn.addEventListener('click', () => onOpenSettings('security'));

  const fileInput = el('input', { attrs: { type: 'file' } });
  fileInput.hidden = true;
  const dropZone = el('div', {
    className: 'rb-sec-drop',
    attrs: { role: 'button', tabindex: '0', 'aria-label': '选择或拖入要检测的文件' }
  }, [
    el('div', { text: '拖入文件，或点击选择文件' }),
    el('div', {
      className: 'rb-sec-drop-sub',
      text: `本地静态分析上限 ${formatBytes(MAX_ANALYZE_BYTES)}；VirusTotal 哈希查询不发文件，上传样本上限 ${formatBytes(MAX_VT_UPLOAD_BYTES)}`
    })
  ]);
  const fileHint = hintBox();
  const fileList = el('div', { className: 'rb-sec-list' });
  const fileEmpty = el('div', {
    className: 'rb-sec-empty',
    text: '尚未选择文件。分析在本机完成，不会自动联网。'
  });

  const fileSection = el('section', {
    className: 'rb-tool-section rb-sec-section',
    attrs: { role: 'tabpanel', 'aria-label': '文件静态查杀' },
    dataset: { secSection: 'file' }
  }, [
    el('div', { className: 'rb-tool-inline' }, [fileVtStatus, fileSettingsBtn]),
    el('div', {
      className: 'rb-tool-notice',
      text: '文件内容只在本机浏览器内做静态特征分析，不会自动上传。只有点击“查询 VirusTotal（哈希）”才会发送 SHA-256；只有确认上传后才会把样本发送给 VirusTotal，且样本可能被公开数据集收录。'
    }),
    dropZone,
    fileInput,
    fileHint,
    fileList,
    fileEmpty
  ]);

  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    fileInput.click();
  });
  dropZone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dropZone.classList.add('is-dragover');
  });
  dropZone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropZone.classList.add('is-dragover');
  });
  dropZone.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && dropZone.contains(event.relatedTarget)) return;
    dropZone.classList.remove('is-dragover');
  });
  dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropZone.classList.remove('is-dragover');
    const files = event.dataTransfer?.files;
    if (!files || !files.length) return;
    if (files.length > 1) setHint(fileHint, '一次只分析一个文件，已取列表中的第一个', 'warn');
    void handleFile(files[0]);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) void handleFile(file);
  });

  async function handleFile(file) {
    const token = state.fileToken + 1;
    state.fileToken = token;
    state.fileBusy = true;
    state.fileRecord = null;
    fileList.textContent = '';
    fileEmpty.hidden = false;
    fileEmpty.textContent = '尚未选择文件。分析在本机完成，不会自动联网。';
    if (file.size > MAX_ANALYZE_BYTES) {
      state.fileBusy = false;
      setHint(fileHint, `文件大小 ${formatBytes(file.size)} 超过本地分析上限 ${formatBytes(MAX_ANALYZE_BYTES)}，请改用 VirusTotal 官方网页上传`, 'error');
      return;
    }
    setHint(fileHint, `正在本地分析“${file.name}”…`, '');
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      if (token === state.fileToken) {
        state.fileBusy = false;
        setHint(fileHint, '读取文件失败，请确认文件未被占用后重试', 'error');
      }
      return;
    }
    if (token !== state.fileToken) return;
    let result;
    try {
      result = await analyzeFile({ name: file.name, bytes });
    } catch {
      result = { ok: false, error: '文件分析失败，请稍后重试' };
    }
    if (token !== state.fileToken) return;
    state.fileBusy = false;
    if (!result || !result.ok) {
      setHint(fileHint, result?.error || '文件分析失败，请稍后重试', 'error');
      return;
    }
    state.fileRecord = { file, name: file.name, size: file.size, result };
    renderFileRecord();
    if (result.level === 'high') {
      setHint(fileHint, '本地静态分析完成：发现高风险特征，请不要运行该文件，建议删除或交由专业沙箱进一步分析', 'error');
    } else if (result.level === 'suspicious') {
      setHint(fileHint, '本地静态分析完成：存在可疑特征，建议先查询 VirusTotal 或多引擎查杀', 'warn');
    } else {
      setHint(fileHint, '本地静态分析完成：未发现明显恶意特征，但静态规则不能替代多引擎查杀，仍请谨慎运行', 'ok');
    }
  }

  function renderFileRecord() {
    fileList.textContent = '';
    const record = state.fileRecord;
    if (!record) {
      fileEmpty.hidden = false;
      return;
    }
    fileEmpty.hidden = true;
    const { result } = record;
    const tone = result.tone === 'danger' ? 'danger' : result.tone === 'warn' ? 'warn' : '';
    const card = el('div', { className: 'rb-sec-card', dataset: { tone: result.tone || 'muted' } });

    const badge = el('span', {
      className: 'rb-sec-badge',
      text: `${result.levelLabel} · ${result.score} 分`,
      dataset: tone ? { tone } : {}
    });
    const headMain = el('div', { className: 'rb-sec-card-main' }, [
      el('div', { className: 'rb-sec-title', text: record.name }),
      el('div', { className: 'rb-sec-sub', text: `${result.type?.label || '未知类型'} · ${formatBytes(result.size)}` })
    ]);
    card.append(el('div', { className: 'rb-sec-card-head' }, [headMain, badge]));

    const typeNotes = [];
    if (result.type?.mismatch) typeNotes.push('扩展名与实际文件头不一致');
    if (result.scriptAnalyzed) typeNotes.push('已做脚本文本规则分析');
    if (typeNotes.length) card.append(el('div', { className: 'rb-sec-sub', text: typeNotes.join(' · ') }));

    const hashes = result.hashes || {};
    const hashGrid = el('div', { className: 'rb-sec-hash-grid' });
    for (const [label, value] of [['MD5', hashes.md5], ['SHA-1', hashes.sha1], ['SHA-256', hashes.sha256]]) {
      hashGrid.append(
        el('div', { className: 'rb-sec-hash-label', text: label }),
        el('div', { className: 'rb-sec-hash-value', text: value || '—' })
      );
    }
    card.append(hashGrid);

    if (result.pe) {
      const peBits = [];
      peBits.push(result.pe.is64 ? '64 位' : '32 位');
      if (result.pe.isDll) peBits.push('DLL');
      peBits.push(result.pe.hasSignature ? '含签名数据（未验证签名有效性）' : '未发现代码签名');
      if (result.pe.upxPacked) peBits.push('疑似 UPX 加壳');
      peBits.push(`${Array.isArray(result.pe.sections) ? result.pe.sections.length : 0} 个节区`);
      card.append(el('div', { className: 'rb-sec-sub', text: `PE 结构：${peBits.join(' · ')}` }));
    }
    if (result.zip) {
      const entries = Array.isArray(result.zip.entries) ? result.zip.entries : [];
      card.append(el('div', { className: 'rb-sec-sub', text: `压缩包：共 ${result.zip.total ?? entries.length} 个条目` }));
      if (entries.length) {
        const tags = el('div', { className: 'rb-sec-tags' });
        for (const entry of entries.slice(0, 6)) {
          const name = String(entry?.name || '');
          const shortName = name.length > 42 ? `${name.slice(0, 39)}…` : name;
          tags.append(el('span', { className: 'rb-sec-tag', text: `${shortName}${entry?.encrypted ? '（加密）' : ''}` }));
        }
        if ((result.zip.total ?? entries.length) > 6) {
          tags.append(el('span', { className: 'rb-sec-tag', text: `另有 ${(result.zip.total ?? entries.length) - 6} 项` }));
        }
        card.append(tags);
      }
    }

    const findings = Array.isArray(result.findings) ? result.findings : [];
    if (findings.length) {
      const list = el('ul', { className: 'rb-sec-hits' });
      for (const item of findings) {
        list.append(el('li', { className: 'rb-sec-hit' }, [
          el('span', { text: String(item.title || '') }),
          el('span', { className: 'rb-sec-hit-detail', text: `：${String(item.detail || '')}` })
        ]));
      }
      card.append(list);
    }
    const advice = Array.isArray(result.advice) ? result.advice : [];
    if (advice.length) {
      const list = el('ul', { className: 'rb-sec-hits' });
      for (const line of advice) list.append(el('li', { className: 'rb-sec-hit', text: `建议：${line}` }));
      card.append(list);
    }

    const cardHint = hintBox();
    const vtContainer = el('div', { className: 'rb-sec-vt' });
    vtContainer.hidden = true;
    const copyBtn = button('复制报告', 'rb-btn rb-btn--sm rb-btn--ghost');
    const vtBtn = button('查询 VirusTotal（哈希）', 'rb-btn rb-btn--sm rb-btn--ghost');
    const actions = el('div', { className: 'rb-sec-actions' }, [copyBtn, vtBtn]);

    copyBtn.addEventListener('click', () => {
      void copyText(buildFileReport(record)).then((copied) => {
        setHint(cardHint, copied ? '检测报告已复制到剪贴板' : '复制失败，请手动选择文本复制', copied ? 'ok' : 'error');
      });
    });
    vtBtn.addEventListener('click', () => {
      void queryFileVt(record, vtContainer, cardHint, { card, badge, vtBtn });
    });

    card.append(actions, cardHint, vtContainer);
    fileList.append(card);
  }

  function buildFileReport(record) {
    const result = record.result;
    const lines = [
      '【文件本地静态检测报告】',
      `文件名：${record.name}`,
      `大小：${formatBytes(record.size)}`,
      `类型：${result.type?.label || '未知类型'}`,
      `风险等级：${result.levelLabel}（${result.score} 分）`,
      `MD5：${result.hashes?.md5 || '—'}`,
      `SHA-1：${result.hashes?.sha1 || '—'}`,
      `SHA-256：${result.hashes?.sha256 || '—'}`
    ];
    if (result.pe) lines.push(`PE：${result.pe.is64 ? '64 位' : '32 位'}${result.pe.isDll ? ' · DLL' : ''}${result.pe.upxPacked ? ' · 疑似 UPX 加壳' : ''}`);
    if (result.zip) lines.push(`压缩包条目：${result.zip.total ?? (result.zip.entries?.length || 0)}`);
    lines.push('', '发现：');
    if (result.findings?.length) {
      for (const item of result.findings) lines.push(`- ${item.title}：${item.detail}`);
    } else {
      lines.push('- 未发现明显特征');
    }
    if (result.advice?.length) {
      lines.push('', '建议：');
      for (const line of result.advice) lines.push(`- ${line}`);
    }
    lines.push('', '说明：本地静态特征不能替代多引擎查杀，未命中不代表文件绝对安全。');
    return lines.join('\n');
  }

  async function queryFileVt(record, vtContainer, cardHint, ui = {}) {
    if (!state.hasVtKey) {
      setHint(cardHint, '请先在设置页填写 VirusTotal API Key 后再查询', 'warn');
      return;
    }
    if (ui.vtBtn) ui.vtBtn.disabled = true;
    vtContainer.hidden = false;
    vtContainer.textContent = '';
    vtContainer.append(el('div', { className: 'rb-tool-hint', text: '正在按 SHA-256 查询 VirusTotal（不会上传文件）…' }));
    setHint(cardHint, '', '');
    const result = await sendBg({ type: 'rb:vt-file-hash', hash: record.result.hashes.sha256 }, 25000);
    if (ui.vtBtn?.isConnected) ui.vtBtn.disabled = false;
    if (!vtContainer.isConnected) return;
    if (!result.ok) {
      renderVtError(vtContainer, result);
      return;
    }
    vtContainer.textContent = '';
    if (result.found) {
      const risk = classifyFileRisk(record.result.score, result.stats);
      if (ui.badge?.isConnected) {
        ui.badge.textContent = `${risk.levelLabel} · ${record.result.score} 分`;
        if (risk.tone === 'danger' || risk.tone === 'warn') ui.badge.dataset.tone = risk.tone;
      }
      if (ui.card?.isConnected) ui.card.dataset.tone = risk.tone || 'muted';
      vtContainer.append(el('div', {
        className: 'rb-sec-sub',
        text: `结合本地特征与 VirusTotal 结果：${risk.levelLabel}`
      }));
      renderVtStats(vtContainer, result);
      return;
    }
    vtContainer.append(el('div', { className: 'rb-tool-hint', text: 'VirusTotal 尚未收录该文件的 SHA-256。' }));
    if (record.size > MAX_VT_UPLOAD_BYTES) {
      vtContainer.append(el('div', {
        className: 'rb-tool-hint',
        text: `文件超过 ${formatBytes(MAX_VT_UPLOAD_BYTES)}，公共 API 不支持直接上传，请使用 VirusTotal 官方网页手动上传。`
      }));
      return;
    }
    const uploadBtn = button('上传样本到 VirusTotal', 'rb-btn rb-btn--sm rb-btn--ghost');
    uploadBtn.addEventListener('click', () => {
      void uploadSampleToVt(record, vtContainer, cardHint);
    });
    vtContainer.append(el('div', { className: 'rb-sec-actions' }, [uploadBtn]));
  }

  async function uploadSampleToVt(record, vtContainer, cardHint) {
    if (!state.hasVtKey) {
      setHint(cardHint, '请先在设置页填写 VirusTotal API Key 后再上传样本', 'warn');
      return;
    }
    const file = record.file;
    if (!file) return;
    if (file.size > MAX_VT_UPLOAD_BYTES) {
      setHint(cardHint, `文件超过 ${formatBytes(MAX_VT_UPLOAD_BYTES)}，公共 API 不支持直接上传`, 'warn');
      return;
    }
    const confirmed = await confirmDialog({
      title: '上传样本到 VirusTotal',
      message: `将把“${record.name}”（${formatBytes(record.size)}）上传到 VirusTotal 做多引擎分析。样本可能被 VirusTotal 收录并与其合作方或公开数据集共享，请仅上传你有权分享且不含敏感个人信息的文件。`,
      confirmText: '确认上传',
      danger: true
    });
    if (!confirmed) return;

    vtContainer.hidden = false;
    vtContainer.textContent = '';
    vtContainer.append(el('div', { className: 'rb-tool-hint', text: '正在上传样本到 VirusTotal，请勿关闭扩展窗口…' }));
    const settings = await getSettings();
    const apiKey = String(settings?.security?.virustotalApiKey || '').trim();
    if (!apiKey) {
      state.hasVtKey = false;
      renderVtStatus();
      renderVtError(vtContainer, { needKey: true });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VT_UPLOAD_TIMEOUT);
    let response;
    try {
      const form = new FormData();
      form.append('file', file, record.name);
      response = await fetch(`${VT_API_BASE}/files`, {
        method: 'POST',
        headers: { 'x-apikey': apiKey },
        body: form,
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal
      });
    } catch (error) {
      if (!vtContainer.isConnected) return;
      renderVtError(vtContainer, { error: error?.name === 'AbortError' ? '上传超时，请检查网络或稍后重试' : '上传失败，请检查网络后重试' });
      return;
    } finally {
      clearTimeout(timer);
    }
    if (!vtContainer.isConnected) return;

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        renderVtError(vtContainer, { invalidKey: true });
        return;
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after') || 0);
        renderVtError(vtContainer, { rateLimited: true, retryAfter: retryAfter > 0 ? retryAfter : 60 });
        return;
      }
      if (response.status === 413) {
        renderVtError(vtContainer, { error: '文件超过 VirusTotal 单次上传限制' });
        return;
      }
      renderVtError(vtContainer, { error: `VirusTotal 上传失败（HTTP ${response.status}），请稍后重试` });
      return;
    }
    const analysisId = String(payload?.data?.id || '').trim();
    if (!analysisId) {
      renderVtError(vtContainer, { error: 'VirusTotal 未返回分析任务 ID' });
      return;
    }
    const reportUrl = `https://www.virustotal.com/gui/file/${record.result.hashes.sha256}`;
    await pollVtAnalysis(analysisId, vtContainer, reportUrl);
  }

  /* ------------------------------ 共用逻辑 ------------------------------ */

  function renderVtStatus() {
    const text = state.hasVtKey
      ? 'VirusTotal：已配置 API Key，仅在你点击查询、提交或上传时联网'
      : 'VirusTotal：未配置 API Key，当前只能使用本地检测';
    setHint(phishVtStatus, text, state.hasVtKey ? 'ok' : '');
    setHint(fileVtStatus, text, state.hasVtKey ? 'ok' : '');
  }

  async function refreshStatus() {
    try {
      const settings = await getSettings();
      state.hasVtKey = Boolean(String(settings?.security?.virustotalApiKey || '').trim());
    } catch {
      state.hasVtKey = false;
    }
    renderVtStatus();
    void refreshGuardStatus({ silent: true });
  }

  function setActiveSection(id, options = {}) {
    const target = SECTION_META[id] ? id : 'phish';
    state.activeSection = target;
    for (const [key, btn] of navButtons) {
      const active = key === target;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    for (const [key, section] of sections) {
      section.classList.toggle('is-active', key === target);
    }
    titleNode.textContent = `安全检测 / ${SECTION_META[target].label}`;
    if (!options.silent) onChange({ activeSection: target });
    if (target === 'phish') void refreshGuardStatus({ silent: true });
  }

  function clearCurrent() {
    if (state.activeSection === 'phish') {
      phishInput.value = '';
      state.phishResults = [];
      phishList.textContent = '';
      phishSummary.textContent = '';
      phishSummary.hidden = true;
      phishEmpty.hidden = false;
      phishCopyBtn.hidden = true;
      setHint(phishHint, '', '');
      return;
    }
    state.fileToken += 1;
    state.fileBusy = false;
    state.fileRecord = null;
    fileInput.value = '';
    fileList.textContent = '';
    fileEmpty.hidden = false;
    setHint(fileHint, '', '');
  }

  for (const [id, meta] of Object.entries(SECTION_META)) {
    const navBtn = el('button', {
      className: 'rb-tool-tab',
      attrs: { type: 'button', role: 'tab', 'aria-selected': 'false', 'data-sec': id },
      text: meta.label
    });
    navBtn.addEventListener('click', () => setActiveSection(id));
    navButtons.set(id, navBtn);
    nav.append(navBtn);
  }
  sections.set('phish', phishSection);
  sections.set('file', fileSection);
  body.append(phishSection, fileSection);

  clearBtn.addEventListener('click', clearCurrent);

  setActiveSection(state.activeSection, { silent: true });
  renderVtStatus();
  void refreshStatus();
  void refreshGuardStatus();

  return {
    element: root,
    setActiveSection(id, options = {}) {
      setActiveSection(id, { silent: true, ...options });
    },
    refreshStatus,
    clearCurrent
  };
}
