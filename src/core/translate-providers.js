/**
 * 在线翻译引擎
 * 与内置翻译（Chrome Translator）、AI 精翻并列，给用户第三种“快且稳定”的选择：
 * - google：翻译网页接口，无需 Key，适合临时使用；
 * - deepl：按 key 是否以 :fx 结尾自动选择免费 / 付费端点，术语与长句质量更稳；
 * - libretranslate：可配置公共实例或自建实例地址，按实例要求可选填 API Key。
 *
 * 约束：
 * - Key 只从本地设置读取，不落日志、不拼进错误信息；
 * - 数学符号先用占位符保护，翻完还原，避免公式被打散；
 * - 所有请求带超时与取消信号，结果只返回纯文本。
 */

import {
  detectDirection,
  protectMath,
  restoreMath,
  placeholdersIntact,
  splitMathSegments,
  joinMathSegments,
  hasTranslatableLetters,
  resolveTranslationGlossary,
  normalizeGlossary,
  protectGlossary,
  glossaryMarkersIntact,
  restoreGlossary,
  polishChineseTranslation,
  polishAcademicChinese
} from './translate.js';

/** 在线引擎可用 ID 列表（与内置 local、ai 一起构成完整引擎集合） */
export const ONLINE_PROVIDER_IDS = ['google', 'deepl', 'libretranslate'];

/**
 * 在线引擎元数据。
 * needsKey 表示必须配置后才能发起请求；needsUrl 表示必须填写实例地址。
 */
export const ONLINE_PROVIDERS = [
  {
    id: 'google',
    name: 'Google 翻译',
    shortName: 'Google',
    needsKey: false,
    needsUrl: false,
    description: '无需 Key，直接请求翻译网页接口；网络受限时可能失败，可切换其他引擎。'
  },
  {
    id: 'deepl',
    name: 'DeepL',
    shortName: 'DeepL',
    needsKey: true,
    needsUrl: false,
    description: '需要在设置里填写 DeepL API Key；以 :fx 结尾的免费 Key 自动走免费端点。'
  },
  {
    id: 'libretranslate',
    name: 'LibreTranslate',
    shortName: 'Libre',
    needsKey: false,
    needsUrl: true,
    description: '开源翻译服务，可填写公共实例或自建实例地址；实例要求鉴权时再填 API Key。'
  }
];

/** 在线引擎标识判断 */
export function isOnlineProvider(id) {
  return ONLINE_PROVIDER_IDS.includes(id);
}

/** 按 ID 取得在线引擎元数据 */
export function getOnlineProvider(id) {
  return ONLINE_PROVIDERS.find((provider) => provider.id === id) || null;
}

/** 在线翻译错误：带稳定的错误码，便于调用方决定提示与回退 */
export class TranslateProviderError extends Error {
  constructor(message, code = 'unknown', status = 0) {
    super(message);
    this.name = 'TranslateProviderError';
    this.code = code;
    this.status = status;
  }
}

/** 单块最大字符数：网页接口对单次请求长度有限制，切小更稳 */
const ONLINE_CHUNK_CHARS = 1600;

/** 占位符片段：切块时不能把带编号的公式占位符或术语占位符切成两半 */
const MATH_TOKEN = /⟦[MG]\d+⟧/g;

/** 从 start 开始找下一个切点，落在公式占位符中间时挪到占位符边界 */
function nextChunkCut(line, start, max) {
  let cut = Math.min(line.length, start + max);
  if (cut >= line.length) return cut;
  const from = Math.max(start, cut - 12);
  const window = line.slice(from, Math.min(line.length, cut + 12));
  for (const match of window.matchAll(MATH_TOKEN)) {
    const tokenStart = from + Number(match.index || 0);
    const tokenEnd = tokenStart + match[0].length;
    if (tokenStart < cut && tokenEnd > cut) {
      return tokenStart > start ? tokenStart : tokenEnd;
    }
  }
  return cut;
}

/**
 * 按长度切块，同时记录块与块之间原来的分隔符。
 * 只有原文本确实在换行处切开时才补换行；单行超长被硬切时直接拼接，避免凭空多出换行。
 */
function splitOnlineChunks(text, max = ONLINE_CHUNK_CHARS) {
  const value = String(text || '');
  if (value.length <= max) return [{ text: value, sep: '' }];
  const lines = value.split('\n');
  const chunks = [];
  let buffer = '';
  let bufferSep = '';
  let hasBuffer = false;
  const flush = () => {
    if (!hasBuffer) return;
    if (buffer) chunks.push({ text: buffer, sep: bufferSep });
    buffer = '';
    bufferSep = '';
    hasBuffer = false;
  };
  lines.forEach((line) => {
    if (line.length > max) {
      flush();
      let cursor = 0;
      while (cursor < line.length) {
        let cut = nextChunkCut(line, cursor, max);
        if (cut <= cursor) cut = Math.min(line.length, cursor + max);
        const sep = chunks.length ? (cursor === 0 ? '\n' : '') : '';
        chunks.push({ text: line.slice(cursor, cut), sep });
        cursor = cut;
      }
      return;
    }
    if (!hasBuffer) {
      buffer = line;
      bufferSep = chunks.length ? '\n' : '';
      hasBuffer = true;
      return;
    }
    if (buffer.length + 1 + line.length > max) {
      flush();
      buffer = line;
      bufferSep = '\n';
      hasBuffer = true;
      return;
    }
    buffer += `\n${line}`;
  });
  flush();
  return chunks;
}

/** 单次请求超时（毫秒） */
const REQUEST_TIMEOUT_MS = 30000;

/** 校验引擎配置，返回 { ready, message }；不发起任何网络请求 */
export function checkProviderReady(providerId, settings) {
  const provider = getOnlineProvider(providerId);
  if (!provider) return { ready: false, message: '不支持的在线翻译引擎' };
  const config = settings?.translate || {};
  if (provider.needsKey && !String(config.deeplApiKey || '').trim()) {
    return { ready: false, message: '请先在设置里填写 DeepL API Key' };
  }
  if (provider.needsUrl) {
    const url = String(config.libreUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { ready: false, message: '请先在设置里填写有效的 LibreTranslate 实例地址' };
    }
  }
  return { ready: true, message: '' };
}

/** 语言方向映射到各引擎的目标语言代码 */
function targetLanguage(providerId, direction) {
  const target = direction?.target === 'zh' ? 'zh' : direction?.target === 'en' ? 'en' : 'zh';
  if (providerId === 'google') return target === 'zh' ? 'zh-CN' : 'en';
  if (providerId === 'deepl') return target === 'zh' ? 'ZH-HANS' : 'EN-US';
  return target;
}

function sourceLanguage(providerId, direction) {
  const source = direction?.source === 'zh' ? 'zh' : direction?.source === 'en' ? 'en' : '';
  if (!source) return '';
  if (providerId === 'google') return source === 'zh' ? 'zh-CN' : 'en';
  if (providerId === 'deepl') return source === 'zh' ? 'ZH' : 'EN';
  return source;
}

/** 瞬时错误重试：网络错误与 5xx 重试一次；429 限流单独做两次更长的退避，避免整页连续请求瞬间打满配额 */
const RETRY_DELAY_MS = 300;
const RATE_LIMIT_DELAYS = [400, 900];
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
/** Google 网页接口对连续请求较敏感，同一会话内两次请求之间至少间隔这么久 */
const GOOGLE_MIN_INTERVAL_MS = 120;
let lastGoogleRequestAt = 0;

function makeAbortError() {
  const abort = new Error('aborted');
  abort.name = 'AbortError';
  return abort;
}

function waitBeforeRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 单次带超时与外部取消信号的 fetch；取消时抛出 AbortError，超时抛出 code=timeout 的错误 */
async function fetchOnce(url, options, signal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      // 避免把翻译正文或表单里的密钥随重定向转发给另一站点。
      redirect: 'error'
    });
    return response;
  } catch (error) {
    if (timedOut) throw new TranslateProviderError('请求超时，请检查网络或更换引擎', 'timeout');
    if (signal?.aborted || error?.name === 'AbortError') throw makeAbortError();
    throw new TranslateProviderError('网络请求失败，请检查网络或代理设置', 'network');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** 网络抖动或服务端瞬时错误时短退避重试一次，限流时多退避两次，避免用户手动重试整页 */
async function requestWithTimeout(url, options, signal) {
  let transientRetries = 0;
  let rateRetries = 0;
  while (true) {
    let response;
    try {
      response = await fetchOnce(url, options, signal);
    } catch (error) {
      if (error?.code === 'network' && transientRetries === 0 && !signal?.aborted) {
        transientRetries += 1;
        await waitBeforeRetry(RETRY_DELAY_MS, signal);
        continue;
      }
      throw error;
    }
    if (response.status === 429 && rateRetries < RATE_LIMIT_DELAYS.length) {
      const delay = RATE_LIMIT_DELAYS[rateRetries];
      rateRetries += 1;
      try { await response.body?.cancel?.(); } catch { /* 丢弃旧响应体，继续退避重试 */ }
      await waitBeforeRetry(delay, signal);
      continue;
    }
    if (RETRYABLE_STATUS.has(response.status) && transientRetries === 0) {
      transientRetries += 1;
      try { await response.body?.cancel?.(); } catch { /* 丢弃旧响应体，继续重试 */ }
      await waitBeforeRetry(RETRY_DELAY_MS, signal);
      continue;
    }
    return response;
  }
}

/** 统一处理非 2xx 响应，错误文案不包含任何凭据 */
async function ensureOk(response, providerName) {
  if (response.ok) return;
  const status = response.status;
  if (status === 401 || status === 403) {
    throw new TranslateProviderError(`${providerName} 凭据无效或无权限，请检查设置里的 Key`, 'auth', status);
  }
  if (status === 456) {
    throw new TranslateProviderError(`${providerName} 本月额度已用完`, 'quota', status);
  }
  if (status === 429) {
    throw new TranslateProviderError(`${providerName} 请求过于频繁，请稍后重试`, 'quota', status);
  }
  if (status >= 500) {
    throw new TranslateProviderError(`${providerName} 服务暂时不可用（${status}）`, 'server', status);
  }
  if (status === 400) {
    throw new TranslateProviderError(`${providerName} 拒绝了本次请求，请检查实例地址或语言设置`, 'request', status);
  }
  throw new TranslateProviderError(`${providerName} 请求失败（${status}）`, 'request', status);
}

/** Google 网页接口做最小间隔节流：长页面逐段请求时避免连续突发触发 429 */
async function paceGoogle(signal) {
  const now = Date.now();
  const wait = lastGoogleRequestAt + GOOGLE_MIN_INTERVAL_MS - now;
  if (wait > 0) await waitBeforeRetry(wait, signal);
  lastGoogleRequestAt = Date.now();
}

async function translateGoogle(chunks, target, source, signal) {
  const results = [];
  for (const chunk of chunks) {
    await paceGoogle(signal);
    const params = new URLSearchParams({ client: 'gtx', sl: source || 'auto', tl: target, dt: 't' });
    const url = `https://translate.googleapis.com/translate_a/single?${params.toString()}`;
    const response = await requestWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: `q=${encodeURIComponent(chunk)}`
    }, signal);
    await ensureOk(response, 'Google 翻译');
    let data;
    try {
      data = await response.json();
    } catch {
      throw new TranslateProviderError('Google 翻译返回了无法解析的内容', 'response');
    }
    const segments = Array.isArray(data?.[0]) ? data[0] : [];
    const text = segments.map((segment) => (Array.isArray(segment) ? String(segment[0] ?? '') : '')).join('');
    if (!text.trim()) throw new TranslateProviderError('Google 翻译返回了空译文', 'empty');
    results.push(text);
  }
  return results;
}

async function translateDeepL(chunks, target, source, settings, signal) {
  const key = String(settings?.translate?.deeplApiKey || '').trim();
  // DeepL 免费 Key 以 :fx 结尾，对应免费端点；其余走付费端点
  const endpoint = key.endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';
  const payload = {
    text: chunks,
    target_lang: target,
    preserve_formatting: true
  };
  if (source) payload.source_lang = source;
  const response = await requestWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `DeepL-Auth-Key ${key}`
    },
    body: JSON.stringify(payload)
  }, signal);
  await ensureOk(response, 'DeepL');
  let data;
  try {
    data = await response.json();
  } catch {
    throw new TranslateProviderError('DeepL 返回了无法解析的内容', 'response');
  }
  const list = Array.isArray(data?.translations) ? data.translations : [];
  const texts = list.map((item) => String(item?.text ?? ''));
  if (texts.length !== chunks.length || texts.some((text) => !text.trim())) {
    throw new TranslateProviderError('DeepL 返回的译文不完整', 'empty');
  }
  return texts;
}

async function translateLibre(chunks, target, source, settings, signal) {
  const base = String(settings?.translate?.libreUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(settings?.translate?.libreApiKey || '').trim();
  const url = `${base}/translate`;
  const results = [];
  for (const chunk of chunks) {
    const payload = {
      q: chunk,
      source: source || 'auto',
      target,
      format: 'text'
    };
    if (apiKey) payload.api_key = apiKey;
    const response = await requestWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, signal);
    await ensureOk(response, 'LibreTranslate');
    let data;
    try {
      data = await response.json();
    } catch {
      throw new TranslateProviderError('LibreTranslate 返回了无法解析的内容', 'response');
    }
    const text = String(data?.translatedText ?? '');
    if (!text.trim()) throw new TranslateProviderError('LibreTranslate 返回了空译文', 'empty');
    results.push(text);
  }
  return results;
}

/** 按引擎分发翻译一批文本块 */
async function translateChunks(providerId, chunks, direction, settings, signal) {
  const target = targetLanguage(providerId, direction);
  const source = sourceLanguage(providerId, direction);
  if (providerId === 'google') return translateGoogle(chunks, target, source, signal);
  if (providerId === 'deepl') return translateDeepL(chunks, target, source, settings, signal);
  if (providerId === 'libretranslate') return translateLibre(chunks, target, source, settings, signal);
  throw new TranslateProviderError('不支持的在线翻译引擎', 'config');
}

/** 翻译不带占位符的纯文本：分块、请求、按原分隔符拼回 */
async function translatePlainText(providerId, text, direction, config, signal) {
  const chunks = splitOnlineChunks(text, ONLINE_CHUNK_CHARS);
  if (!chunks.length) return '';
  const translatedChunks = await translateChunks(
    providerId,
    chunks.map((chunk) => chunk.text),
    direction,
    { translate: config },
    signal
  );
  return translatedChunks.map((part, index) => `${index === 0 ? '' : chunks[index].sep}${part}`).join('');
}

/** 占位符丢失或错位时的兜底：数学片段原样保留，只翻译非空正文片段，并继续保护术语 */
async function translateSegmentsOnline(providerId, text, direction, config, signal, glossary = null) {
  const parts = splitMathSegments(text);
  const translations = [];
  for (const part of parts) {
    if (part.math) continue;
    const piece = String(part.text || '').trim();
    if (!piece) continue;
    if (!hasTranslatableLetters(piece)) {
      translations.push(piece);
      continue;
    }
    if (!Array.isArray(glossary) || !glossary.length) {
      translations.push(await translatePlainText(providerId, piece, direction, config, signal));
      continue;
    }
    const termGuard = protectGlossary(piece, glossary);
    if (!termGuard.tokens.length) {
      translations.push(await translatePlainText(providerId, piece, direction, config, signal));
      continue;
    }
    const answer = await translatePlainText(providerId, termGuard.text, direction, config, signal);
    if (glossaryMarkersIntact(termGuard.text, answer)) {
      translations.push(restoreGlossary(answer, termGuard.tokens));
    } else {
      // 术语占位符被吞时再退回不带术语保护的纯文本翻译，宁可译名不统一也不能残留占位符
      translations.push(await translatePlainText(providerId, piece, direction, config, signal));
    }
  }
  return joinMathSegments(parts, translations);
}

/**
 * 使用在线引擎翻译整段文本。
 * @param {string} providerId google | deepl | libretranslate
 * @param {string} text 原文
 * @param {object} options { settings, direction, signal, onChunk, academic, glossary }
 * 与本地/AI 链路一致：英文译中文时解析学术术语表，保护公式与术语占位符，
 * 翻完校验占位符完整性并做中文排版/学术润色，避免在线引擎把 fiber 译成光纤、Let 译成让步。
 * @returns {Promise<{ text: string, direction: { source, target, label }, provider: object }>}
 */
export async function translateOnline(providerId, text, options = {}) {
  const provider = getOnlineProvider(providerId);
  if (!provider) throw new TranslateProviderError('不支持的在线翻译引擎', 'config');
  const config = options.settings?.translate || {};
  if (provider.needsKey && !String(config.deeplApiKey || '').trim()) {
    throw new TranslateProviderError('尚未配置 DeepL API Key，请先到设置页填写', 'config');
  }
  if (provider.needsUrl && !/^https?:\/\//i.test(String(config.libreUrl || '').trim())) {
    throw new TranslateProviderError('尚未配置 LibreTranslate 实例地址，请先到设置页填写', 'config');
  }

  const raw = String(text || '');
  const direction = options.direction || detectDirection(raw);
  if (!raw.trim()) {
    return { text: raw, direction, provider };
  }

  const resolved = direction.target === 'zh'
    ? resolveTranslationGlossary(raw, options.glossary, options.academic)
    : { academic: Boolean(options.academic), glossary: normalizeGlossary(options.glossary, 300) };
  const activeGlossary = resolved.glossary;
  const useAcademic = resolved.academic && direction.target === 'zh';

  // 先保护公式占位符，再保护术语占位符，最后按长度分块；切块会避开占位符边界
  const mathGuard = protectMath(raw);
  const termGuard = protectGlossary(mathGuard.text, activeGlossary);
  const chunks = splitOnlineChunks(termGuard.text, ONLINE_CHUNK_CHARS);
  if (!chunks.length) {
    return { text: raw, direction, provider };
  }
  const translatedChunks = await translateChunks(
    providerId,
    chunks.map((chunk) => chunk.text),
    direction,
    { translate: config },
    options.signal
  );

  // 按切块时记下的分隔符拼回：换行处补换行，单行硬切处直接拼接
  const joined = translatedChunks.map((part, index) => `${index === 0 ? '' : chunks[index].sep}${part}`).join('');
  // 引擎偶尔会吞掉占位符或调换位置，这时退回按公式片段切开、只翻正文片段（仍带术语保护）
  let restored = placeholdersIntact(joined, mathGuard.tokens.length) &&
    glossaryMarkersIntact(termGuard.text, joined)
    ? restoreGlossary(restoreMath(joined, mathGuard.tokens), termGuard.tokens)
    : await translateSegmentsOnline(providerId, raw, direction, config, options.signal, activeGlossary);

  if (direction.target === 'zh' && restored) {
    restored = polishChineseTranslation(restored);
    if (useAcademic) restored = polishAcademicChinese(restored);
  }

  if (typeof options.onChunk === 'function') {
    try {
      options.onChunk(restored);
    } catch {
      // 进度回调失败不影响翻译结果
    }
  }

  return { text: restored, direction, provider };
}
