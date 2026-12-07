/**
 * 翻译引擎
 * 两条链路，按“快 / 准”分工：
 * - 内置翻译：Chrome 138+ 自带的本地语言模型，粘贴后立刻出结果，不联网、不消耗额度；
 * - AI 精翻：复用扩展已配置的 OpenAI 兼容模型，带安全术语约束，准确率更高但需要 Key。
 *
 * 约束：
 * - 原文不写入存储，翻译完即随面板销毁；
 * - 只通过 textContent 渲染，不拼接 HTML；
 * - 本地翻译按行分块，避免超长报文一次塞进模型导致卡顿或截断。
 */

import { requestAI } from './ai-client.js';

/** 单次翻译上限：过长的响应包容易让本地模型长时间阻塞，超出部分明确提示 */
export const MAX_INPUT_CHARS = 20000;

/** 本地翻译单块字符数：取段落/行边界切分，保留原文换行结构 */
const MAX_CHUNK_CHARS = 2400;

/** 语言模型实例缓存：按语言方向复用，避免每次粘贴都重新创建 */
const translatorCache = new Map();

/** 浏览器是否提供内置翻译能力（Chrome 138+；扩展页面属于安全上下文，可直接使用） */
export function hasLocalTranslator() {
  return typeof globalThis !== 'undefined' && typeof globalThis.Translator !== 'undefined';
}

/**
 * 判断翻译方向。
 * 主要场景是“英文 → 中文”，但用户也可能粘贴中文文档，
 * 因此按中文字符占比决定方向，避免把中文再“翻译”成中文。
 */
export function detectDirection(text) {
  const value = String(text || '');
  const cjk = (value.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  if (cjk >= 4 && cjk >= latin * 0.25) {
    return { source: 'zh', target: 'en', label: '中文 → 英文' };
  }
  return { source: 'en', target: 'zh', label: '英文 → 中文' };
}

/** 查询某个语言方向在本机的可用状态：available / downloadable / downloading / unavailable / unsupported */
export async function localAvailability(direction) {
  if (!hasLocalTranslator()) return 'unsupported';
  try {
    return await globalThis.Translator.availability({
      sourceLanguage: direction.source,
      targetLanguage: direction.target
    });
  } catch {
    return 'unsupported';
  }
}

/**
 * 取得本地翻译器（带缓存）。
 * onProgress 只在首次创建、下载语言模型时回调，参数为 0~1 的进度。
 */
async function getLocalTranslator(direction, onProgress) {
  const key = `${direction.source}-${direction.target}`;
  const cached = translatorCache.get(key);
  if (cached) return cached;

  const task = globalThis.Translator.create({
    sourceLanguage: direction.source,
    targetLanguage: direction.target,
    monitor(monitor) {
      if (!onProgress) return;
      monitor.addEventListener('downloadprogress', (event) => {
        const loaded = Number(event?.loaded);
        onProgress(Number.isFinite(loaded) ? loaded : 0);
      });
    }
  });

  translatorCache.set(key, task);
  try {
    return await task;
  } catch (error) {
    // 创建失败不能留下坏缓存，否则后续粘贴会一直拿到同一个失败 Promise
    translatorCache.delete(key);
    throw error;
  }
}

/**
 * 预热内置翻译器：提前创建语言模型，避免首次粘贴时现场下载。
 * 首次创建在本机实测约 5 秒（模型下载），之后单次翻译仅十几毫秒，
 * 因此必须在用户手势（点击标签 / 聚焦输入框）内调用，否则 Chrome 会拒绝创建。
 * 成功后实例留在缓存里，后续 translateLocal 直接复用；失败会清空缓存并抛出，
 * 由调用方决定是否提示——不提示也能在真正翻译时再重试一次。
 */
export function prewarmLocalTranslator(direction, { onProgress } = {}) {
  if (!hasLocalTranslator()) {
    return Promise.reject(new Error('当前浏览器不支持内置翻译'));
  }
  return getLocalTranslator(direction, onProgress);
}

/**
 * 按行切分长文本，保证每块不超过 max 字符。
 * 不按句子切：HTTP 报文、代码、日志的换行本身就是结构信息，
 * 按行聚合既能控制块大小，也能让译文保持相近的段落形态。
 */
export function splitText(text, max = MAX_CHUNK_CHARS) {
  const value = String(text || '');
  if (value.length <= max) return [value];

  const chunks = [];
  let current = '';
  const flush = () => {
    if (current) {
      chunks.push(current);
      current = '';
    }
  };

  for (const line of value.split('\n')) {
    if (line.length > max) {
      flush();
      for (let index = 0; index < line.length; index += max) {
        chunks.push(line.slice(index, index + max));
      }
      continue;
    }
    if (current && current.length + line.length + 1 > max) flush();
    current = current ? `${current}\n${line}` : line;
  }
  flush();
  return chunks.length ? chunks : [''];
}

/**
 * 本地翻译。
 * onChunk 会在每块完成后回调，便于边翻译边渲染（长文本不必等全部结束）。
 * 本地 translate() 不支持 AbortSignal，因此在每块开始前检查一次取消状态。
 */
export async function translateLocal(text, { signal, onProgress, onChunk } = {}) {
  const direction = detectDirection(text);
  const chunks = splitText(text);
  const translator = await getLocalTranslator(direction, onProgress);
  const parts = [];

  for (let index = 0; index < chunks.length; index += 1) {
    if (signal?.aborted) throw abortError();
    const translated = await translator.translate(chunks[index]);
    parts.push(translated);
    if (onChunk) onChunk(parts.join('\n'), index + 1, chunks.length);
  }

  return { text: parts.join('\n'), direction };
}

/** 统一的取消错误：UI 按 name 判断，不依赖具体运行时实现 */
export function abortError() {
  const error = new Error('已取消');
  error.name = 'AbortError';
  return error;
}

/**
 * AI 精翻的系统提示词。
 * 术语约定只写行业通用译法，不绑定任何具体产品或组织。
 */
export function buildTranslateSystemPrompt(direction) {
  const target = direction.target === 'en' ? '英文' : '简体中文';
  const source = direction.source === 'en' ? '英文' : '中文';
  return [
    `你是网络安全领域的专业翻译，服务对象是进行授权测试的安全工程师。把用户提供的${source}文本翻译成${target}。`,
    '',
    '要求：',
    '1. 只输出译文本身，不要解释、不要总结、不要加代码块围栏或引号。',
    '2. 保留原文的换行与段落结构；HTTP 报文、代码、日志里的字段名、函数名、变量名、命令行参数、URL、域名、IP、端口、哈希、十六进制串、正则表达式、占位符一律保持原样，不翻译、不改写。',
    '3. 技术术语按安全行业习惯翻译，例如 exploit 译为“漏洞利用”、brute force 译为“暴力破解”、bypass 译为“绕过”、payload 译为“载荷”；协议名、产品名、工具名、CVE 编号、标准名保持原文。',
    '4. 原文中已经是目标语言的部分保持不动；语义含糊时忠实原文，不臆造内容。',
    '5. 若文本包含明显的敏感凭据（密码、Token、密钥），译文中保持原样，不要复述或扩散。'
  ].join('\n');
}

/**
 * AI 精翻。
 * 复用扩展的 AI 请求通道，遵守其频率限制、额度与超时设置，
 * 不支持 AI 时由调用方先做可用性判断并给出引导。
 */
export async function translateAI({ settings, text, direction, signal, onDelta }) {
  const dir = direction || detectDirection(text);
  return requestAI({
    settings,
    systemPrompt: buildTranslateSystemPrompt(dir),
    question: String(text || ''),
    history: [],
    signal,
    onDelta
  });
}
