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
import { logger } from './logger.js';

/** 单次翻译上限：过长的响应包容易让本地模型长时间阻塞，超出部分明确提示 */
export const MAX_INPUT_CHARS = 20000;

/**
 * 本地翻译单块字符数：取段落/行边界切分，保留原文换行结构。
 * 内置模型单次输入还有 inputQuota 限制，超限会抛 QuotaExceededError，
 * 由 translateChunkSafe 兜底二分，这里只是常规分块。
 */
const MAX_CHUNK_CHARS = 2400;

/**
 * AI 精翻批处理的字符预算：一次请求翻多段，避免几十页论文把每日请求数打满。
 * 3000 字符英文大致对应 1500~2000 个中文 token，仍低于默认 4096 的输出上限。
 */
export const AI_BATCH_CHARS = 3000;

/** 批处理时分段用的标记：单独一行，模型容易原样保留 */
export const BATCH_SEPARATOR = '<<<SEG>>>';

/** 语言模型实例缓存：按语言方向复用，避免每次粘贴都重新创建；限制容量与有效期，防止长期占用内存 */
const TRANSLATOR_CACHE_MAX = 4;
const TRANSLATOR_CACHE_TTL = 30 * 60 * 1000;
const translatorCache = new Map();

/** 清理过期条目，并按最久未使用顺序淘汰超出容量的条目 */
function pruneTranslatorCache(now = Date.now()) {
  for (const [key, entry] of translatorCache) {
    if (!entry || now - entry.createdAt > TRANSLATOR_CACHE_TTL) translatorCache.delete(key);
  }
  while (translatorCache.size > TRANSLATOR_CACHE_MAX) {
    const oldest = translatorCache.keys().next().value;
    translatorCache.delete(oldest);
  }
}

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
  if (cached && Date.now() - cached.createdAt <= TRANSLATOR_CACHE_TTL) return cached.task;
  if (cached) translatorCache.delete(key);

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

  translatorCache.set(key, { task, createdAt: Date.now() });
  pruneTranslatorCache();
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
 * 把过长文本从中间切开，优先切在空格上，切点保留在原位（后半段带着分隔空格），
 * 这样两段译文直接拼接就能还原原文的空白。
 */function splitInHalf(text) {
  const middle = Math.floor(text.length / 2);
  let index = text.lastIndexOf(' ', middle);
  if (index < middle / 2) index = text.indexOf(' ', middle);
  if (index <= 0 || index >= text.length - 1) index = middle;
  return [text.slice(0, index), text.slice(index)];
}

/**
 * 数学符号与公式字符：希腊字母、上下标、箭头、数学运算符、数学字母数字。
 * PDF 里的行内公式会被机器翻译拆得七零八落（"删除 ∖ n"），
 * 翻译前先换成占位符，翻完再原样放回去，符号就不会被吃掉或改写。
 */
const MATH_RUN = /[\u0370-\u03FF\u1D00-\u1DBF\u2070-\u209F\u2100-\u214F\u2190-\u21FF\u2200-\u22FF\u2300-\u23FF\u27C0-\u27EF\u2980-\u29FF\u2A00-\u2AFF\u{1D400}-\u{1D7FF}]+/gu;

/** 一个段落里数学符号占比，用于提示「这段公式多，机翻仅供参考」 */
export function mathDensity(text) {
  const value = String(text || '');
  if (!value) return 0;
  const matches = value.match(MATH_RUN) || [];
  const size = matches.reduce((sum, match) => sum + match.length, 0);
  return size / value.length;
}

/** 与 restoreMath 配对：同时识别括号占位符和标签占位符 */
const PLACEHOLDER_ANY = /(?:<\s*x\b[^>]*?\bid\s*=\s*["']?\s*m?(\d+)\s*["']?[^>]*?\/?\s*>|[⟦【[]\s*M\s*(\d+)\s*[⟧】\]])/gi;

/**
 * 把公式片段换成占位符，返回替换后的文本与还原表。
 * style 默认是 ⟦M1⟧，适合 AI 与在线引擎；
 * 本地内置模型会把括号占位符改写（大小写变化、括号变 ≦），改用标签式 <x id="1"/> 可稳定保留。
 */
export function protectMath(text, style = 'bracket') {
  const tokens = [];
  const make = style === 'tag'
    ? (index) => `<x id="${index}"/>`
    : (index) => `⟦M${index}⟧`;
  const guarded = String(text || '').replace(MATH_RUN, (match) => {
    tokens.push(match);
    return make(tokens.length);
  });
  return { text: guarded, tokens };
}

/** 还原占位符；模型偶尔会把括号写坏，这里同时兼容括号形态与标签形态 */
export function restoreMath(text, tokens) {
  if (!tokens.length) return String(text || '');
  return String(text || '').replace(PLACEHOLDER_ANY, (whole, tagIndex, bracketIndex) => {
    const value = tokens[Number(tagIndex || bracketIndex) - 1];
    return value === undefined ? '' : value;
  });
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function glossaryKey(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 数学占位符（括号形态或标签形态）的统一识别，术语保护时要原样跳过 */
const PROTECTED_MATH_TOKEN = /(?:<\s*x\b[^>]*?\bid\s*=\s*["']?\s*m?(\d+)\s*["']?[^>]*?\/?\s*>|⟦M\d+⟧)/gi;

/** 与 restoreGlossary 配对：同时识别括号占位符与标签占位符 */
const GLOSSARY_MARKER_ANY = /(?:<\s*g\b[^>]*?\bid\s*=\s*["']?\s*(\d+)\s*["']?[^>]*?\/?\s*>|[⟦【[]\s*G\s*(\d+)\s*[⟧】\]])/gi;

/**
 * 术语占位保护：把原文里命中的术语替换成占位符，翻译后再还原成术语表指定的译名。
 * style 默认是 ⟦G1⟧，适合 AI 与在线引擎；本地内置模型改用标签式 <g id="1"/> 更稳。
 * 已有数学占位符（⟦M#⟧ 或 <x id="1"/>）原样跳过，避免误伤公式。
 */
export function protectGlossary(text, glossary, { style = 'bracket' } = {}) {
  const value = String(text || '');
  const list = normalizeGlossary(glossary, 300);
  if (!list.length || !value) return { text: value, tokens: [] };

  const entries = list.map((item, index) => ({
    ...item,
    marker: style === 'tag' ? `<g id="${index + 1}"/>` : `⟦G${index + 1}⟧`
  }));
  const byKey = new Map(entries.map((item) => [glossaryKey(item.term), item]));
  // 长术语优先，避免短术语先命中把长术语拆碎
  const alternatives = entries
    .slice()
    .sort((a, b) => b.term.length - a.term.length)
    .map((item) => {
      const body = item.term.split(/\s+/).map(escapeRegExp).join('\\s+');
      const prefix = /^[A-Za-z0-9_]/.test(item.term) ? '(?<![A-Za-z0-9_])' : '';
      const suffix = /[A-Za-z0-9_]$/.test(item.term) ? '(?![A-Za-z0-9_])' : '';
      return `${prefix}(?:${body})${suffix}`;
    });
  const pattern = new RegExp(alternatives.join('|'), 'gi');
  const mathSplit = new RegExp(`(${PROTECTED_MATH_TOKEN.source})`, 'gi');
  const mathToken = new RegExp(`^(?:${PROTECTED_MATH_TOKEN.source})$`, 'i');
  const parts = value.split(mathSplit).map((part) => {
    if (!part) return part;
    if (mathToken.test(part)) return part;
    return part.replace(pattern, (match) => byKey.get(glossaryKey(match))?.marker || match);
  });
  return { text: parts.join(''), tokens: entries.map((item) => item.target) };
}

/** 文本里出现的术语占位符序号（括号形态与标签形态都算） */
export function glossaryMarkerOrder(text) {
  const order = [];
  for (const match of String(text || '').matchAll(new RegExp(GLOSSARY_MARKER_ANY.source, 'gi'))) {
    order.push(Number(match[1] || match[2]));
  }
  return order;
}

/**
 * 译文里的术语占位符是否完整：每个序号的出现次数必须与受保护原文一致。
 * 允许译文调整语序（术语位置会变化），但不允许丢失、重复或凭空多出占位符。
 */
export function glossaryMarkersIntact(source, translated) {
  const expected = glossaryMarkerOrder(source);
  if (!expected.length) return true;
  const actual = glossaryMarkerOrder(translated);
  if (actual.length !== expected.length) return false;
  const counts = new Map();
  for (const value of expected) counts.set(value, (counts.get(value) || 0) + 1);
  for (const value of actual) counts.set(value, (counts.get(value) || 0) - 1);
  for (const value of counts.values()) if (value !== 0) return false;
  return true;
}

/** 还原术语占位符：允许模型在占位符内部加空格、改大小写、换用常见括号或标签 */
export function restoreGlossary(text, tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  if (!list.length) return String(text || '');
  return String(text || '').replace(
    new RegExp(GLOSSARY_MARKER_ANY.source, 'gi'),
    (whole, tagIndex, bracketIndex) => {
      const value = list[Number(tagIndex || bracketIndex) - 1];
      return value === undefined ? '' : value;
    }
  );
}

/**
 * 内置学术术语表：数学、范畴论、形式化方法与计算机理论论文里的多义词，
 * 内置本地模型只看单句时极易按日常词义直译（episode→剧集、fiber→光纤、map→地图、case→案例），
 * 这里固定常见译法，配合占位保护把指定译名原样写回。
 * 仅在学术模式启用（PDF 对照阅读显式开启，或文本命中足够的学术信号），不影响通用翻译。
 */
export const ACADEMIC_GLOSSARY = [
  { term: 'Grothendieck construction', target: 'Grothendieck 构造' },
  { term: 'Grothendieck fibration', target: 'Grothendieck 纤维化' },
  { term: 'Kan extension', target: 'Kan 扩张' },
  { term: 'spatiotemporal composability', target: '时空可组合性' },
  { term: 'programming paradigm', target: '编程范式' },
  { term: 'recovery exactness', target: '恢复精确性' },
  { term: 'natural transformation', target: '自然变换' },
  { term: 'natural transformations', target: '自然变换' },
  { term: 'commutative diagram', target: '交换图' },
  { term: 'commutative diagrams', target: '交换图' },
  { term: 'fiber functor', target: '纤维函子' },
  { term: 'fiber functors', target: '纤维函子' },
  { term: 'action fibration', target: '作用纤维化' },
  { term: 'action fibrations', target: '作用纤维化' },
  { term: 'monoidal category', target: '幺半范畴' },
  { term: 'monoidal categories', target: '幺半范畴' },
  { term: 'simplicial set', target: '单纯集' },
  { term: 'simplicial sets', target: '单纯集' },
  { term: 'index set', target: '指标集' },
  { term: 'index sets', target: '指标集' },
  { term: 'control field', target: '控制字段' },
  { term: 'control fields', target: '控制字段' },
  { term: 'empty table', target: '空表' },
  { term: 'empty tables', target: '空表' },
  { term: 'fibration', target: '纤维化' },
  { term: 'fibrations', target: '纤维化' },
  { term: 'fiber', target: '纤维' },
  { term: 'fibers', target: '纤维' },
  { term: 'fibre', target: '纤维' },
  { term: 'fibres', target: '纤维' },
  { term: 'episode', target: '片段' },
  { term: 'episodes', target: '片段' },
  { term: 'functor', target: '函子' },
  { term: 'functors', target: '函子' },
  { term: 'category', target: '范畴' },
  { term: 'categories', target: '范畴' },
  { term: 'morphism', target: '态射' },
  { term: 'morphisms', target: '态射' },
  { term: 'isomorphism', target: '同构' },
  { term: 'isomorphisms', target: '同构' },
  { term: 'epimorphism', target: '满态射' },
  { term: 'epimorphisms', target: '满态射' },
  { term: 'monomorphism', target: '单态射' },
  { term: 'monomorphisms', target: '单态射' },
  { term: 'endomorphism', target: '自同态' },
  { term: 'endomorphisms', target: '自同态' },
  { term: 'automorphism', target: '自同构' },
  { term: 'automorphisms', target: '自同构' },
  { term: 'adjunction', target: '伴随' },
  { term: 'adjunctions', target: '伴随' },
  { term: 'left adjoint', target: '左伴随' },
  { term: 'right adjoint', target: '右伴随' },
  { term: 'adjoint', target: '伴随' },
  { term: 'monad', target: '单子' },
  { term: 'monads', target: '单子' },
  { term: 'colimit', target: '余极限' },
  { term: 'colimits', target: '余极限' },
  { term: 'limit', target: '极限' },
  { term: 'limits', target: '极限' },
  { term: 'pullback', target: '拉回' },
  { term: 'pullbacks', target: '拉回' },
  { term: 'pushout', target: '推出' },
  { term: 'pushouts', target: '推出' },
  { term: 'simplex', target: '单纯形' },
  { term: 'simplices', target: '单纯形' },
  { term: 'simplicial', target: '单纯' },
  { term: 'monoidal', target: '幺半' },
  { term: 'monoid', target: '幺半群' },
  { term: 'monoids', target: '幺半群' },
  { term: 'tensor', target: '张量' },
  { term: 'tensors', target: '张量' },
  { term: 'lax', target: '松弛' },
  { term: 'presheaf', target: '预层' },
  { term: 'presheaves', target: '预层' },
  { term: 'map', target: '映射' },
  { term: 'maps', target: '映射' },
  { term: 'case', target: '情况' },
  { term: 'cases', target: '情况' },
  { term: 'step', target: '步骤' },
  { term: 'steps', target: '步骤' },
  { term: 'table', target: '表' },
  { term: 'tables', target: '表' },
  { term: 'entry', target: '条目' },
  { term: 'entries', target: '条目' },
  { term: 'index', target: '指标' },
  { term: 'indices', target: '指标' },
  { term: 'instantiation', target: '实例化' },
  { term: 'instantiations', target: '实例化' },
  { term: 'accumulator', target: '累加器' },
  { term: 'accumulators', target: '累加器' },
  { term: 'declaration', target: '声明' },
  { term: 'declarations', target: '声明' },
  { term: 'premise', target: '前提' },
  { term: 'premises', target: '前提' },
  { term: 'witness', target: '见证' },
  { term: 'witnesses', target: '见证' },
  { term: 'theorem', target: '定理' },
  { term: 'theorems', target: '定理' },
  { term: 'lemma', target: '引理' },
  { term: 'lemmas', target: '引理' },
  { term: 'lemmata', target: '引理' },
  { term: 'proof', target: '证明' },
  { term: 'proofs', target: '证明' },
  { term: 'definition', target: '定义' },
  { term: 'definitions', target: '定义' },
  { term: 'proposition', target: '命题' },
  { term: 'propositions', target: '命题' },
  { term: 'corollary', target: '推论' },
  { term: 'corollaries', target: '推论' },
  { term: 'remark', target: '注记' },
  { term: 'remarks', target: '注记' },
  { term: 'notation', target: '记号' },
  { term: 'object', target: '对象' },
  { term: 'objects', target: '对象' },
  { term: 'equivalence', target: '等价' },
  { term: 'equivalences', target: '等价' },
  { term: 'composition', target: '复合' },
  { term: 'diagram', target: '图表' },
  { term: 'diagrams', target: '图表' },
  { term: 'variable', target: '变量' },
  { term: 'variables', target: '变量' },
  { term: 'equation', target: '等式' },
  { term: 'equations', target: '等式' },
  { term: 'formula', target: '公式' },
  { term: 'formulas', target: '公式' },
  { term: 'element', target: '元素' },
  { term: 'elements', target: '元素' },
  { term: 'subset', target: '子集' },
  { term: 'subsets', target: '子集' },
  { term: 'polynomial', target: '多项式' },
  { term: 'polynomials', target: '多项式' },
  { term: 'matrix', target: '矩阵' },
  { term: 'matrices', target: '矩阵' },
  { term: 'vector', target: '向量' },
  { term: 'vectors', target: '向量' },
  { term: 'boundary', target: '边界' },
  { term: 'boundaries', target: '边界' },
  { term: 'interface', target: '接口' },
  { term: 'interfaces', target: '接口' },
  { term: 'graph', target: '图' },
  { term: 'graphs', target: '图' },
  { term: 'vertex', target: '顶点' },
  { term: 'vertices', target: '顶点' },
  { term: 'path', target: '路径' },
  { term: 'paths', target: '路径' },
  { term: 'node', target: '节点' },
  { term: 'nodes', target: '节点' },
  { term: 'if and only if', target: '当且仅当' },
  { term: 'without loss of generality', target: '不失一般性' },
  { term: 'such that', target: '使得' },
  { term: 'for every', target: '对每个' },
  { term: 'Let', target: '设' },
  { term: 'applying', target: '应用' },
  { term: 'applies', target: '应用' },
  { term: 'applied', target: '应用' },
  { term: 'apply', target: '应用' },
  { term: 'taking', target: '取' },
  { term: 'takes', target: '取' },
  { term: 'taken', target: '取' },
  { term: 'take', target: '取' }
];

/**
 * 判断文本是否像学术论文：靠可核验的术语信号而不是固定比例，至少命中 3 个信号，
 * 或命中 2 个信号且其中包含范畴论/形式化方法的高辨识度术语。
 * 普通安全文档、网页正文不会误触发。
 */
export function looksLikeAcademic(text) {
  const value = String(text || '');
  if (!value) return false;
  const patterns = [
    ['theorem', /\btheorems?\b/i],
    ['lemma', /\blemma(?:s|ta)?\b/i],
    ['proof', /\bproofs?\b/i],
    ['definition', /\bdefinitions?\b/i],
    ['proposition', /\bpropositions?\b/i],
    ['corollary', /\bcorollar(?:y|ies)\b/i],
    ['functor', /\bfunctors?\b/i],
    ['category', /\bcategor(?:y|ies)\b/i],
    ['morphism', /\bmorphisms?\b/i],
    ['simplicial', /\bsimplic(?:ial|es|ex)\b/i],
    ['fibration', /\bfibration?s?\b/i],
    ['adjunction', /\badjunctions?\b/i],
    ['monad', /\bmonads?\b/i],
    ['isomorphism', /\bisomorphisms?\b/i],
    ['commutative', /\bcommutative\s+diagrams?\b/i],
    ['monoidal', /\bmonoidal\b/i],
    ['paper', /\b(?:in\s+this\s+paper|we\s+prove|we\s+show|arxiv)\b/i]
  ];
  const hits = new Set();
  for (const [name, pattern] of patterns) {
    if (pattern.test(value)) hits.add(name);
  }
  if (hits.size >= 3) return true;
  const strong = ['functor', 'category', 'morphism', 'simplicial', 'fibration', 'adjunction', 'monad', 'isomorphism'];
  return hits.size >= 2 && strong.some((name) => hits.has(name));
}

/**
 * 解析本次翻译要用的术语表：
 * - academic 未显式指定时，按文本信号自动判断；
 * - 学术模式且目标语言是中文时，把内置学术术语表合并进来，用户自定义术语优先。
 */
export function resolveTranslationGlossary(text, glossary = null, academic) {
  const list = normalizeGlossary(glossary, 300);
  const useAcademic = typeof academic === 'boolean' ? academic : looksLikeAcademic(text);
  if (!useAcademic) return { academic: false, glossary: list };
  const seen = new Set(list.map((item) => glossaryKey(item.term)));
  const merged = list.slice();
  for (const item of ACADEMIC_GLOSSARY) {
    const key = glossaryKey(item.term);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return { academic: true, glossary: normalizeGlossary(merged, 300) };
}

/** 提示词里的术语表只保留原文实际出现的条目，避免每次请求都塞入整张术语表 */
function relevantGlossary(text, glossary) {
  const source = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  if (!source) return [];
  return (glossary || []).filter((item) => source.includes(String(item.term || '').toLowerCase()));
}

/** 较长的原文与译文完全一致时，提示可能存在未翻译段落；只记录长度，不记录原文 */
export function looksUntranslated(original, translated, minLength = 40) {
  const source = String(original || '').trim();
  const target = String(translated || '').trim();
  if (!source || !target || source.length < minLength) return false;
  return source === target;
}

/**
 * 校验并还原单个批量翻译结果：空译文、公式占位符不完整或术语占位符丢失都算失败，交给调用方回退。
 * glossarySource 是术语保护后的原文，传入时会核对每个术语占位符是否都还在。
 */
export function resolveBatchPart(part, tokens, glossaryTokens, glossarySource = '') {
  if (!String(part || '').trim()) return { ok: false, text: '' };
  if (!placeholdersIntact(part, Array.isArray(tokens) ? tokens.length : 0)) return { ok: false, text: '' };
  if (glossarySource && !glossaryMarkersIntact(glossarySource, part)) return { ok: false, text: '' };
  return { ok: true, text: restoreGlossary(restoreMath(part, tokens || []), glossaryTokens) };
}

/**
 * 段落里的数学片段：与 protectMath 保护的是同一批字符（希腊字母、上下标、箭头、运算符）。
 * 两边口径必须一致，否则按片段重翻时会漏掉本该原样保留的符号。
 */
const MATH_SEGMENT = new RegExp(MATH_RUN.source, 'gu');

/**
 * 把一段文本切成「正文 / 数学」两类片段，顺序保持原样。
 * 切分结果是拼回译文的唯一依据，因此不做任何重排与去空。
 */
export function splitMathSegments(text) {
  const value = String(text || '');
  const parts = [];
  let cursor = 0;
  for (const match of value.matchAll(MATH_SEGMENT)) {
    const start = Number(match.index) || 0;
    if (start > cursor) parts.push({ math: false, text: value.slice(cursor, start) });
    parts.push({ math: true, text: match[0] });
    cursor = start + match[0].length;
  }
  if (cursor < value.length) parts.push({ math: false, text: value.slice(cursor) });
  return parts.length ? parts : [{ math: false, text: value }];
}

/**
 * 按原顺序拼回：数学片段原样保留，正文片段换成译文。
 * translations 只对应「非空的正文片段」，顺序必须与 splitMathSegments 一致。
 */
export function joinMathSegments(parts, translations) {
  let index = 0;
  return (parts || []).map((part) => {
    if (part.math) return part.text;
    const raw = String(part.text || '');
    if (!raw.trim()) return part.text;
    const translated = translations[index];
    index += 1;
    if (translated === undefined || translated === null || translated === '') return part.text;
    // 保留片段两端的空白：中英文混排时公式前后的空格不能丢，否则译文会和符号粘在一起
    const lead = raw.match(/^\s*/)?.[0] || '';
    const trail = raw.match(/\s*$/)?.[0] || '';
    return `${lead}${String(translated).trim()}${trail}`;
  }).join('');
}

/** 占位符（⟦M1⟧ 或 <x id="1"/>）在文本里出现的序号，用来对账模型有没有丢符号、挪位置 */
export function placeholderOrder(text) {
  const order = [];
  for (const match of String(text || '').matchAll(new RegExp(PLACEHOLDER_ANY.source, 'gi'))) {
    order.push(Number(match[1] || match[2]));
  }
  return order;
}

/** 译文里的占位符是否完整且顺序未变；changed 为 true 就要按片段重翻 */
export function placeholdersIntact(translated, count) {
  if (!count) return true;
  const order = placeholderOrder(translated);
  if (order.length !== count) return false;
  return order.every((value, index) => value === index + 1);
}

/**
 * 单块翻译，必要时按输入配额二分。
 * Chrome 内置模型对单次输入有上限（超出抛 QuotaExceededError），
 * 长段落在桌面端通常没问题，但表格碎片、整页正文拼成的段落会触发，不能直接失败。
 */
async function translateChunkSafe(translator, chunk, depth = 0) {
  if (depth === 0 && typeof translator.measureInputUsage === 'function') {
    try {
      const quota = Number(translator.inputQuota);
      const usage = await translator.measureInputUsage(chunk);
      if (Number.isFinite(quota) && quota > 0 && usage > quota) {
        const [head, tail] = splitInHalf(chunk);
        const left = await translateChunkSafe(translator, head, depth + 1);
        const right = await translateChunkSafe(translator, tail, depth + 1);
        return `${left}${right}`;
      }
    } catch {
      // 配额查询不可用（老版本或实现差异）时直接进入正常翻译流程
    }
  }

  try {
    return await translator.translate(chunk);
  } catch (error) {
    if (error?.name === 'QuotaExceededError' && depth < 5 && chunk.length > 2) {
      const [head, tail] = splitInHalf(chunk);
      const left = await translateChunkSafe(translator, head, depth + 1);
      const right = await translateChunkSafe(translator, tail, depth + 1);
      return `${left}${right}`;
    }
    throw error;
  }
}

/** 按句切分并保留句间空白，兜底重试时尽量保住句内上下文 */
function splitSentenceChunks(text) {
  const value = String(text || '');
  const pieces = value.match(/[^.!?。！？；;]+[.!?。！？；;]*\s*/g);
  return pieces && pieces.length ? pieces : [value];
}

/**
 * 受保护翻译：公式换成标签式占位符、术语换成术语标签占位符，
 * 两者都完整保留才还原；任一被丢掉或改乱就判失败，交给上层降级处理。
 */
async function translatePieceSafely(translator, text, glossary) {
  const mathGuard = protectMath(text, 'tag');
  const termGuard = protectGlossary(mathGuard.text, glossary, { style: 'tag' });
  const translated = await translateChunkSafe(translator, termGuard.text);
  if (!placeholdersIntact(translated, mathGuard.tokens.length)) return { ok: false, text: '' };
  if (!glossaryMarkersIntact(termGuard.text, translated)) return { ok: false, text: '' };
  return {
    ok: true,
    text: restoreGlossary(restoreMath(translated, mathGuard.tokens), termGuard.tokens)
  };
}

/**
 * 单块本地翻译：先整块翻（公式与术语都换成标签式占位符，内置模型能稳定保留），
 * 任一占位符被丢掉或改乱时按句重试，仍失败才退回「按数学片段切开、只翻正文片段」。
 * 逐个数学片段翻译会把一句话拆成十几个碎块，既慢又容易丢失上下文，
 * 因此只在整块、按句都失败时才走最后一步。
 */
async function translateChunkWithMath(translator, chunk, glossary = null) {
  const whole = await translatePieceSafely(translator, chunk, glossary);
  if (whole.ok) return whole.text;

  const sentences = splitSentenceChunks(chunk);
  if (sentences.length > 1) {
    const translatedSentences = [];
    let recovered = true;
    for (const sentence of sentences) {
      if (!sentence.trim() || !hasTranslatableLetters(sentence)) {
        translatedSentences.push(sentence);
        continue;
      }
      const lead = sentence.match(/^\s*/)?.[0] || '';
      const trail = sentence.match(/\s*$/)?.[0] || '';
      const piece = sentence.trim();
      const result = await translatePieceSafely(translator, piece, glossary);
      if (!result.ok) {
        recovered = false;
        break;
      }
      translatedSentences.push(`${lead}${result.text.trim()}${trail}`);
    }
    if (recovered) return translatedSentences.join('');
  }

  return translateSegmentsLocally(translator, chunk, glossary);
}

/** 片段里是否有需要翻译的字母：纯空白、运算符、数字不送翻译，避免符号被引擎改写 */
export function hasTranslatableLetters(text) {
  return /\p{L}/u.test(String(text || ''));
}

/** 按片段翻：数学片段与纯符号原样保留，只把含字母的正文片段送去翻译 */
async function translateSegmentsLocally(translator, chunk, glossary = null) {
  const parts = splitMathSegments(chunk);
  const translations = [];
  for (const part of parts) {
    if (part.math) continue;
    const piece = String(part.text || '').trim();
    // 空白片段不送翻译，也不占译文位；纯符号片段原样占位，保证译文与片段顺序对齐
    if (!piece) continue;
    if (!hasTranslatableLetters(piece)) {
      translations.push(piece);
      continue;
    }
    const guarded = await translatePieceSafely(translator, piece, glossary);
    translations.push(guarded.ok ? guarded.text : await translateChunkSafe(translator, piece));
  }
  return joinMathSegments(parts, translations);
}

const CJK_RANGE = '\\u3400-\\u4dbf\\u4e00-\\u9fff';
/** 中英文/公式混排时需要与汉字隔开的字符：拉丁字母、数字、希腊字母、数学字母数字与常见括号 */
const LATIN_OR_MATH_RANGE = 'A-Za-z0-9\\u0370-\\u03ff\\u1d00-\\u1dbf\\u2070-\\u209f\\u{1d400}-\\u{1d7ff}\\[\\]()';
const CJK_TO_TOKEN = new RegExp(`([${CJK_RANGE}])([${LATIN_OR_MATH_RANGE}])`, 'gu');
const TOKEN_TO_CJK = new RegExp(`([${LATIN_OR_MATH_RANGE}])([${CJK_RANGE}])`, 'gu');

/**
 * 整理中文译文的排版：
 * 内置模型输出的中文常把公式、变量直接粘在汉字上（“让𝑛在𝑏处打开”），标点也混用半角，
 * 这里只做低风险的排版修正：中英/公式之间补单空格，中文后的半角标点换成全角，
 * 不改动符号本身，也不碰 URL、数字、已有空格，方便对照阅读。
 */
export function polishChineseTranslation(text) {
  const value = String(text || '');
  if (!value) return '';
  return value
    .replace(new RegExp(`([${CJK_RANGE}])[ \\t]*,[ \\t]*`, 'g'), '$1，')
    .replace(new RegExp(`([${CJK_RANGE}])[ \\t]*;[ \\t]*(?=[${CJK_RANGE}])`, 'g'), '$1；')
    .replace(new RegExp(`([${CJK_RANGE}])[ \\t]*:[ \\t]*`, 'g'), '$1：')
    .replace(new RegExp(`([${CJK_RANGE}])[ \\t]*\\?[ \\t]*`, 'g'), '$1？')
    .replace(new RegExp(`([${CJK_RANGE}])[ \\t]*![ \\t]*`, 'g'), '$1！')
    .replace(new RegExp(`([${CJK_RANGE}])\\.(?=[ \\t\\r\\n]|$)`, 'g'), '$1。')
    .replace(new RegExp(`([，。！？；：])[ \\t]+(?=[${CJK_RANGE}])`, 'g'), '$1')
    .replace(CJK_TO_TOKEN, '$1 $2')
    .replace(TOKEN_TO_CJK, '$1 $2');
}

/**
 * 学术中文润色：句首的 Let x ... 在内置模型里常被直译成“让 x”，改成数学论文惯用的“设 x”。
 * 只在句首（行首或中文句末标点之后）且后面紧跟拉丁/希腊/数学字母时替换，不碰“让步”“让位”这类普通词。
 */
export function polishAcademicChinese(text) {
  const value = String(text || '');
  if (!value) return '';
  const token = `[A-Za-z0-9\\u0370-\\u03ff\\u1d00-\\u1dbf\\u2070-\\u209f\\u{1d400}-\\u{1d7ff}]`;
  // 句界同时认中文标点与英文标点：英译中时句号未必已经替换成中文句号
  const regex = new RegExp(`(^|[。；：，、!！?？.,;:\\n]\\s*)让\\s*(?=${token})`, 'gu');
  return value.replace(regex, '$1设 ');
}

/**
 * 本地翻译。
 * onChunk 会在每块完成后回调，便于边翻译边渲染（长文本不必等全部结束）。
 * 本地 translate() 不支持 AbortSignal，因此在每块开始前检查一次取消状态。
 * academic 为 true 时启用内置学术术语表与学术润色；不传时按文本信号自动判断。
 */
export async function translateLocal(text, { signal, onProgress, onChunk, academic, glossary = null } = {}) {
  const direction = detectDirection(text);
  const chunks = splitText(text);
  const translator = await getLocalTranslator(direction, onProgress);
  const resolved = resolveTranslationGlossary(text, glossary, academic);
  const useAcademic = resolved.academic && direction.target === 'zh';
  const activeGlossary = resolved.glossary.length ? resolved.glossary : null;
  const parts = [];
  const polish = (value) => {
    if (direction.target !== 'zh') return value;
    const polished = polishChineseTranslation(value);
    return useAcademic ? polishAcademicChinese(polished) : polished;
  };

  for (let index = 0; index < chunks.length; index += 1) {
    if (signal?.aborted) throw abortError();
    parts.push(await translateChunkWithMath(translator, chunks[index], activeGlossary));
    if (onChunk) onChunk(polish(parts.join('\n')), index + 1, chunks.length);
  }

  return { text: polish(parts.join('\n')), direction };
}

/** 统一的取消错误：UI 按 name 判断，不依赖具体运行时实现 */
export function abortError() {
  const error = new Error('已取消');
  error.name = 'AbortError';
  return error;
}

/**
 * 翻译通用要求：单段与批量共用同一份措辞，避免两条链路的术语约定漂移。
 * 术语约定只写行业通用译法，不绑定任何具体产品或组织。
 */
const TRANSLATE_RULES = [
  '1. 只输出译文本身，不要解释、不要总结、不要加代码块围栏或引号。',
  '2. 保留原文的换行与段落结构；HTTP 报文、代码、日志里的字段名、函数名、变量名、命令行参数、URL、域名、IP、端口、哈希、十六进制串、正则表达式、占位符一律保持原样，不翻译、不改写。',
  '3. 技术术语按安全行业习惯翻译，例如 exploit 译为“漏洞利用”、brute force 译为“暴力破解”、bypass 译为“绕过”、payload 译为“载荷”；协议名、产品名、工具名、CVE 编号、标准名保持原文。',
  '4. 原文中已经是目标语言的部分保持不动；语义含糊时忠实原文，不臆造内容。',
  '5. 若文本包含明显的敏感凭据（密码、Token、密钥），译文中保持原样，不要复述或扩散。',
  '6. 译文中可能出现 ⟦M1⟧、⟦M2⟧ 这样的占位符，它们代表数学符号或公式，必须原样保留，不要翻译、改写或调换顺序。',
  '7. 译文中可能出现 ⟦G1⟧、⟦G2⟧ 这样的术语占位符，它们代表术语表里的专有名词，必须原样保留，不要翻译、改写或调换顺序，还原由程序完成。'
];

/**
 * 学术论文翻译要求：与安全通用规则区分开，避免把安全行业术语规则套到数学/计算机论文上。
 * 占位符、编号、公式、标识符的保留要求与通用规则保持一致。
 */
const ACADEMIC_TRANSLATE_RULES = [
  '1. 只输出译文本身，不要解释、不要总结、不要加代码块围栏或引号，也不要补充原文没有的说明。',
  '2. 保留原文的换行与段落结构；公式、数学符号、变量名、定理/引理/定义/章节编号、参考文献标记（如 [12]）、图表编号、代码标识符、URL 一律保持原样，不翻译、不改写。',
  '3. 按数学、范畴论与计算机科学论文的规范译法翻译术语：functor 译为“函子”、category 译为“范畴”、morphism 译为“态射”、isomorphism 译为“同构”、fiber 译为“纤维”、fibration 译为“纤维化”、episode 译为“片段”、map 译为“映射”、case 译为“情况”、step 译为“步骤”、table 译为“表”、index set 译为“指标集”、instantiation 译为“实例化”、theorem 译为“定理”、lemma 译为“引理”、proof 译为“证明”、definition 译为“定义”；禁止按日常词义直译（如把 fiber 译成“光纤”、episode 译成“剧集”、map 译成“地图”、case 译成“案例”）。',
  '4. 句首的 Let x ... 译为“设 x …”，For every ... 译为“对任意/对每个 …”，保持学术中文通顺、逻辑清楚、忠实原文，不增删内容。',
  '5. 原文中已经是目标语言的部分保持不动；语义含糊时忠实原文，不臆造内容。',
  '6. 若文本包含明显的敏感凭据（密码、Token、密钥），译文中保持原样，不要复述或扩散。',
  '7. 译文中可能出现 ⟦M1⟧、⟦M2⟧ 这样的占位符，它们代表数学符号或公式，必须原样保留，不要翻译、改写或调换顺序。',
  '8. 译文中可能出现 ⟦G1⟧、⟦G2⟧ 这样的术语占位符，它们代表术语表里的专有名词，必须原样保留，不要翻译、改写或调换顺序，还原由程序完成。'
];

/** 术语表条目清洗：去掉换行与控制字符，限制长度与条数，避免把用户输入拼成指令 */
export function normalizeGlossary(glossary, max = 60) {
  const list = Array.isArray(glossary) ? glossary : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const term = String(item?.term ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    const target = String(item?.target ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!term || !target) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ term, target });
    if (out.length >= max) break;
  }
  return out;
}

/** 术语表提示词片段：仅 AI 精翻生效，本地离线模型不接受自定义提示词 */
export function formatGlossaryPrompt(glossary) {
  const list = normalizeGlossary(glossary, 300);
  if (!list.length) return '';
  return `\n\n术语表（原文出现下列术语时必须使用指定译名，其余部分仍按上述要求翻译）：\n${list
    .map((item) => `- ${item.term} → ${item.target}`)
    .join('\n')}`;
}

/** 单段翻译的系统提示词：academic 为 true 时切换为学术论文翻译角色与规则 */
export function buildTranslateSystemPrompt(direction, glossary = null, { academic = false } = {}) {
  const target = direction.target === 'en' ? '英文' : '简体中文';
  const source = direction.source === 'en' ? '英文' : '中文';
  const role = academic
    ? `你是数学、范畴论与计算机科学领域的学术翻译，擅长把英文论文准确翻译成规范的学术中文。把用户提供的${source}文本翻译成${target}。`
    : `你是网络安全领域的专业翻译，服务对象是进行授权测试的安全工程师。把用户提供的${source}文本翻译成${target}。`;
  return [
    role,
    '',
    '要求：',
    ...(academic ? ACADEMIC_TRANSLATE_RULES : TRANSLATE_RULES)
  ].join('\n') + formatGlossaryPrompt(glossary);
}

/**
 * 批量翻译的系统提示词。
 * 论文一篇几十页时，逐段请求会很快打满每日请求上限，因此把多段合并成一次请求，
 * 用固定标记分隔，要求模型原样保留段落数与顺序。
 */
export function buildBatchTranslateSystemPrompt(direction, count, glossary = null, { academic = false } = {}) {
  const target = direction.target === 'en' ? '英文' : '简体中文';
  const source = direction.source === 'en' ? '英文' : '中文';
  const role = academic
    ? `你是数学、范畴论与计算机科学领域的学术翻译。用户会给出 ${count} 段${source}论文文本，请分别翻译成规范的学术${target}。`
    : `你是网络安全领域的专业翻译，服务对象是进行授权测试的安全工程师。用户会给出 ${count} 段${source}文本，请分别翻译成${target}。`;
  return [
    role,
    '',
    `输入格式：每两段之间有一行单独的 ${BATCH_SEPARATOR} 作为分隔标记。`,
    '输出要求：',
    `0. 逐段翻译，段与段之间也用单独一行的 ${BATCH_SEPARATOR} 分隔，分段数量与顺序必须与原文完全一致，不要合并、不要拆分、不要遗漏，不要给每段加编号。`,
    ...(academic ? ACADEMIC_TRANSLATE_RULES : TRANSLATE_RULES)
  ].join('\n') + formatGlossaryPrompt(glossary);
}

/**
 * 把待译文本按字符预算分组。
 * 返回的是输入数组的下标，调用方能据此把译文写回对应位置。
 */
export function planTextBatches(texts, max = AI_BATCH_CHARS) {
  const batches = [];
  let current = [];
  let size = 0;
  (texts || []).forEach((text, index) => {
    const length = String(text || '').length;
    // 单段就超预算时也要单独成批，不能跳过，否则这一段永远不翻
    if (current.length && size + length > max) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(index);
    size += length;
  });
  if (current.length) batches.push(current);
  return batches;
}

/**
 * AI 精翻。
 * 复用扩展的 AI 请求通道，遵守其频率限制、额度与超时设置，
 * 不支持 AI 时由调用方先做可用性判断并给出引导。
 */
export async function translateAI({ settings, text, direction, signal, onDelta, glossary = null, academic }) {
  const dir = direction || detectDirection(text);
  const resolved = dir.target === 'zh'
    ? resolveTranslationGlossary(text, glossary, academic)
    : { academic: Boolean(academic), glossary: normalizeGlossary(glossary, 300) };
  const activeGlossary = resolved.glossary;
  const guarded = protectMath(text);
  const termGuard = protectGlossary(guarded.text, activeGlossary);
  const answer = await requestAI({
    settings,
    systemPrompt: buildTranslateSystemPrompt(dir, relevantGlossary(text, activeGlossary), { academic: resolved.academic }),
    question: termGuard.text,
    history: [],
    signal,
    onDelta
  });
  if (!placeholdersIntact(answer, guarded.tokens.length) || !glossaryMarkersIntact(termGuard.text, answer)) {
    return translateSegmentsByAI({
      settings,
      text,
      direction: dir,
      signal,
      glossary: activeGlossary,
      academic: resolved.academic
    });
  }
  return restoreGlossary(restoreMath(answer, guarded.tokens), termGuard.tokens);
}

/** 占位符没保住时的兜底：把正文片段当成一批短段重新翻 */
async function translateSegmentsByAI({ settings, text, direction, signal, glossary = null, academic, depth = 0 }) {
  const parts = splitMathSegments(text);
  const pieces = parts
    .filter((part) => !part.math && String(part.text || '').trim())
    .map((part) => String(part.text).trim());
  if (!pieces.length) return parts.map((part) => part.text).join('');
  // 片段里已经没有公式，再失败就不再往下兜底，避免请求无限套娃
  if (depth > 0) return parts.map((part) => part.text).join('');
  const translated = await translateAIBatch({
    settings,
    texts: pieces,
    direction,
    signal,
    glossary,
    academic,
    depth: depth + 1
  });
  return joinMathSegments(parts, translated);
}

/**
 * AI 批量翻译：一次请求翻多段，段数必须与输入一致。
 * 段数对不上说明模型合并或漏掉了段落，抛 BatchFormatError 交给调用方逐段兜底，
 * 宁可多花几次请求，也不能把错位的译文贴到别的段落上。
 */
export async function translateAIBatch({ settings, texts, direction, signal, depth = 0, glossary = null, academic }) {
  const list = (texts || []).map((text) => String(text || ''));
  if (!list.length) return [];
  const joined = list.join('\n');
  const dir = direction || detectDirection(joined);
  const resolved = dir.target === 'zh'
    ? resolveTranslationGlossary(joined, glossary, academic)
    : { academic: Boolean(academic), glossary: normalizeGlossary(glossary, 300) };
  const activeGlossary = resolved.glossary;
  // 每段单独保护公式与术语，占位符序号在同一请求内不重复
  const guarded = list.map((text) => {
    const mathGuard = protectMath(text);
    const termGuard = protectGlossary(mathGuard.text, activeGlossary);
    return { text: termGuard.text, tokens: mathGuard.tokens, glossaryTokens: termGuard.tokens };
  });
  const answer = await requestAI({
    settings,
    systemPrompt: buildBatchTranslateSystemPrompt(dir, list.length, relevantGlossary(joined, activeGlossary), {
      academic: resolved.academic
    }),
    question: guarded.map((item) => item.text).join(`\n${BATCH_SEPARATOR}\n`),
    history: [],
    signal
  });

  const parts = String(answer || '')
    .replace(/^\s*```[a-zA-Z0-9_+-]*\s*/, '')
    .replace(/```\s*$/, '')
    .split(BATCH_SEPARATOR)
    .map((part) => part.trim());

  if (parts.length !== list.length) {
    const error = new Error(`模型返回 ${parts.length} 段，与原文 ${list.length} 段不一致`);
    error.name = 'BatchFormatError';
    throw error;
  }

  // 空译文、公式或术语占位符丢失的段落先用空串占位，统一在一次追加请求里按片段重翻
  const broken = [];
  const results = parts.map((part, index) => {
    const resolvedPart = resolveBatchPart(part, guarded[index].tokens, guarded[index].glossaryTokens, guarded[index].text);
    if (!resolvedPart.ok) {
      broken.push(index);
      return '';
    }
    if (looksUntranslated(list[index], resolvedPart.text)) {
      logger.warn('批量翻译有一段译文与原文完全一致，可能未翻译', { chars: list[index].length });
    }
    return resolvedPart.text;
  });
  if (!broken.length) return results;
  // 片段里已经没有公式，再失败就保留原文，不再往下兜底
  if (depth > 0) return results.map((value, index) => value || list[index]);

  const pieces = [];
  const starts = new Map();
  broken.forEach((index) => {
    starts.set(index, pieces.length);
    splitMathSegments(list[index]).forEach((part) => {
      if (!part.math && String(part.text || '').trim()) pieces.push(String(part.text).trim());
    });
  });

  let segmentTranslations = [];
  try {
    segmentTranslations = await translateAIBatch({
      settings,
      texts: pieces,
      direction: dir,
      signal,
      depth: depth + 1,
      glossary: activeGlossary,
      academic: resolved.academic
    });
  } catch {
    // 追加请求失败时保留原文，好过把错位的译文贴出去
    segmentTranslations = [];
  }

  return results.map((value, index) => {
    if (!starts.has(index)) return value || list[index];
    const start = starts.get(index);
    const segments = splitMathSegments(list[index]);
    const count = segments.filter((part) => !part.math && String(part.text || '').trim()).length;
    return joinMathSegments(segments, segmentTranslations.slice(start, start + count));
  });
}
