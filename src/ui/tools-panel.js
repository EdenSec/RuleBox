/**
 * 工具主面板：编码 / 哈希（计算、反查）/ 对称加解密 / 小程序解密 / IP / Cookie。
 * 所有计算优先在本地完成，只有哈希反查会在用户显式点击后经 Service Worker 发出请求。
 */
import { el, copyText } from '../core/utils.js';
import {
  CODEC_METHODS,
  getCodecMethod,
  decodeJwt,
  timestampToDate,
  dateToTimestamp,
  convertRadix,
  caesarShift,
  caesarDecode,
  bytesToHex,
  bytesToBase64,
  hexToBytes,
  base64ToBytes,
  utf8Encode,
  utf8Decode
} from '../core/codec.js';
import {
  HASH_ALGOS,
  computeHash,
  computeHmacBytes,
  splitBatch,
  identifyHash
} from '../core/hash.js';
import {
  CIPHER_ALGOS,
  runSymmetricTransform,
  parseBytes,
  formatBytes,
  isOpenSslSalted,
  decryptOpenSslSalted
} from '../core/symmetric.js';
import { getSettings } from '../core/storage.js';
import { LOOKUP_PROVIDERS, getLookupProvider, normalizeLookupHashes } from '../core/hash-lookup.js';
import { queryPublicIps } from '../core/ip-lookup.js';
import { createCookieView } from './cookie-view.js';
import { decryptWechatData, encryptWechatData, prettifyWechatPlaintext } from '../core/wechat.js';

const TOOL_META = {
  codec: { label: '编码 / 解码', hint: '选择方法后粘贴内容，点击执行或 Ctrl+Enter' },
  hash: { label: '哈希', hint: '计算或反查哈希，输入像哈希时会自动识别类型' },
  crypto: { label: '对称加解密', hint: 'Key、IV 只存在当前页面，不会保存' },
  wechat: { label: '小程序解密', hint: '微信小程序 EncryptedData / SessionKey / iv 本地解密与加密，仅用于授权测试' },
  ip: { label: 'IP 查询', hint: '查询公网出口 IP；内网 IP 提供各系统查看命令' },
  cookie: { label: 'Cookie', hint: '读取当前站点 Cookie，并展示最近一次接口请求的 Authorization；仅存本机内存，不上传' }
};

const LOOKUP_LIMIT = 20;
const BASE64_HINT = /^[A-Za-z0-9+/_-]+={0,2}$/;

function field(label, control, extraClass = '') {
  return el('div', { className: `rb-field${extraClass ? ` ${extraClass}` : ''}` }, [
    el('label', { className: 'rb-field-label', text: label }),
    control
  ]);
}

function textarea(placeholder, rows = 3) {
  return el('textarea', {
    className: 'rb-textarea rb-tool-textarea',
    attrs: { placeholder, rows, spellcheck: 'false' }
  });
}

function outputBox(placeholder) {
  return el('pre', { className: 'rb-tool-output', attrs: { 'data-placeholder': placeholder } });
}

function hintBox() {
  return el('div', { className: 'rb-tool-hint' });
}

function makeSelect(options, value) {
  const select = el('select', { className: 'rb-select' });
  for (const option of options) {
    select.append(el('option', { attrs: { value: option.value }, text: option.label }));
  }
  select.value = value;
  return select;
}

function numberInput(value, min, max) {
  return el('input', {
    className: 'rb-input',
    attrs: { type: 'number', min, max, value: String(value) }
  });
}

function button(text, className = 'rb-btn rb-btn--sm') {
  return el('button', { className, attrs: { type: 'button' }, text });
}

function setHint(node, text, state = '') {
  node.textContent = text;
  node.dataset.state = state;
}

// 编解码 / 哈希 / 加解密都是主线程同步处理，超大输入会让面板明显卡顿，统一设上限
const MAX_TEXT_INPUT = 1000000;

/** 输入超出上限时提示并返回 true，调用方直接 return */
function rejectOversized(text, hint) {
  if (String(text || '').length <= MAX_TEXT_INPUT) return false;
  setHint(hint, `内容超过 ${MAX_TEXT_INPUT / 10000} 万字符，请分段处理`, 'warn');
  return true;
}

async function copyToClipboard(text, hintNode, okText) {
  // copyText 用返回值表示成功与否，不会抛异常；必须判断返回值，否则失败也会提示“已复制”
  const ok = await copyText(text);
  setHint(hintNode, ok ? okText : '复制失败，请手动选择文本复制', ok ? 'ok' : 'error');
}

const RAW_ERROR_HINTS = [
  {
    test: /operation-specific reason/i,
    text: '算法执行失败：Key、IV 或密文不匹配，或密文长度不是分组长度（16 字节）的整数倍'
  },
  {
    test: /data provided to an operation does not meet requirements|DataError/i,
    text: 'Key、IV 或密文的长度不符合该算法要求'
  },
  {
    test: /URI malformed/i,
    text: 'URL 编码格式不合法，存在不完整的 %xx 转义'
  }
];

const CJK_PATTERN = /[\u4e00-\u9fa5]/;

/**
 * 把浏览器底层报错翻译成可读提示。
 * WebCrypto 只给英文 OperationError/DataError，直接展示用户看不懂，也判断不出错在哪一步。
 */
function describeToolError(error, fallback) {
  const raw = String(error?.message || '').trim();
  if (!raw) return fallback;
  const hit = RAW_ERROR_HINTS.find((item) => item.test.test(raw));
  if (hit) return hit.text;
  // 本项目自己抛的都是中文提示，原样展示；其余英文系统报错统一用兜底文案
  return CJK_PATTERN.test(raw) ? raw : fallback;
}

function detectCodec(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(raw)) {
    try {
      decodeJwt(raw);
      return { id: 'jwt' };
    } catch {
      // 继续尝试其他规则
    }
  }

  if (/^\d{10}$|^\d{13}$/.test(raw)) {
    const year = new Date(raw.length === 13 ? Number(raw) : Number(raw) * 1000).getFullYear();
    if (year >= 1970 && year <= 2100) return { id: 'timestamp' };
  }

  if (/^(\\["\\/bfnrtu])/.test(raw)) return { id: 'json', direction: 'decode' };
  if (/%[0-9a-f]{2}/i.test(raw)) return { id: 'url', direction: 'decode' };
  if (/^[0-9a-f]+$/i.test(raw) && raw.length % 2 === 0) return { id: 'hex', direction: 'decode' };
  if (BASE64_HINT.test(raw) && raw.length >= 4 && raw.length % 4 !== 1 && /[A-Za-z+/_-]/.test(raw)) {
    return { id: 'base64', direction: 'decode' };
  }
  return null;
}

export function createToolsPanel({
  root,
  activeTool = 'codec',
  hashLookup = false,
  lookupProvider = 'gromweb',
  onChange = () => {},
  onOpenSettings = () => {}
}) {
  root.textContent = '';

  const navButtons = new Map();
  const sections = new Map();

  const nav = el('div', { className: 'rb-tool-nav', attrs: { role: 'tablist', 'aria-label': '工具分类' } });
  const topbar = el('div', { className: 'rb-tool-topbar' });
  const titleNode = el('span', { className: 'rb-tool-title' });
  const clearBtn = button('清空当前工具', 'rb-btn rb-btn--sm rb-btn--ghost');
  topbar.append(titleNode, clearBtn);

  const body = el('div', { className: 'rb-tool-body' });
  root.append(nav, topbar, body);

  for (const [id, meta] of Object.entries(TOOL_META)) {
    const btn = el('button', {
      className: 'rb-tool-tab',
      attrs: { type: 'button', role: 'tab', 'aria-selected': 'false', 'data-tool': id },
      text: meta.label
    });
    btn.addEventListener('click', () => setActiveTool(id));
    navButtons.set(id, btn);
    nav.append(btn);
  }

  /* ------------------------------ 编码 / 解码 ------------------------------ */

  const codecSelect = makeSelect(CODEC_METHODS.map((item) => ({ value: item.id, label: item.name })), 'base64');
  const codecInput = textarea('输入要编码或解码的内容…', 4);
  const codecOutput = outputBox('结果会显示在这里');
  const codecHint = hintBox();
  const codecExtras = el('div', { className: 'rb-tool-row' });
  const codecInLabel = el('span', { text: '输入' });
  const codecOutLabel = el('span', { text: '输出' });
  const codecSwapBtn = button('交换');
  const codecUseBtn = button('回填');
  const codecCopyBtn = button('复制');
  const codecRunBtn = button('编码', 'rb-btn rb-btn--sm rb-btn--primary');

  // 方向用分段控件显式展示：选中的那一段就是点击执行时会做的事，避免“按钮文字是状态还是动作”的歧义
  const CODEC_MODES = [
    { id: 'encode', label: '编码' },
    { id: 'decode', label: '解码' },
    { id: 'auto', label: '自动识别' }
  ];
  const codecModeButtons = new Map();
  const codecModeSeg = el('div', { className: 'rb-seg', attrs: { role: 'group', 'aria-label': '选择编码或解码' } });
  for (const mode of CODEC_MODES) {
    const btn = el('button', {
      className: 'rb-seg-btn',
      attrs: { type: 'button', 'aria-pressed': 'false', 'data-codec-mode': mode.id },
      text: mode.label
    });
    btn.addEventListener('click', () => {
      codecMode = mode.id;
      syncCodecForm();
    });
    codecModeButtons.set(mode.id, btn);
    codecModeSeg.append(btn);
  }
  const codecModeField = field('操作', codecModeSeg);

  let codecMode = 'encode';

  const codecSection = el('section', {
    className: 'rb-tool-section',
    attrs: { role: 'tabpanel' },
    dataset: { toolSection: 'codec' }
  }, [
    el('div', { className: 'rb-tool-row' }, [
      field('方法', codecSelect, 'rb-grow')
    ]),
    codecModeField,
    el('div', { className: 'rb-tool-row' }, [codecExtras]),
    el('div', { className: 'rb-split' }, [
      el('div', { className: 'rb-pane' }, [
        el('div', { className: 'rb-pane-head' }, [codecInLabel]),
        codecInput
      ]),
      el('div', { className: 'rb-pane' }, [
        el('div', { className: 'rb-pane-head' }, [
          codecOutLabel,
          el('span', { className: 'rb-tool-actions' }, [codecCopyBtn, codecUseBtn, codecSwapBtn])
        ]),
        codecOutput
      ])
    ]),
    el('div', { className: 'rb-tool-actions' }, [codecRunBtn]),
    codecHint
  ]);

  codecSelect.addEventListener('change', () => {
    syncCodecForm();
  });

  codecRunBtn.addEventListener('click', runCodec);
  codecInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      runCodec();
    }
  });
  codecCopyBtn.addEventListener('click', () => {
    if (!codecOutput.textContent) return;
    void copyToClipboard(codecOutput.textContent, codecHint, '已复制结果');
  });
  codecUseBtn.addEventListener('click', () => {
    if (!codecOutput.textContent) return;
    codecInput.value = codecOutput.textContent;
    setHint(codecHint, '已回填到输入', 'ok');
  });
  codecSwapBtn.addEventListener('click', () => {
    if (!codecOutput.textContent) {
      setHint(codecHint, '输出为空，没有可交换的结果', 'warn');
      return;
    }
    const temp = codecInput.value;
    codecInput.value = codecOutput.textContent;
    codecOutput.textContent = temp;
    setHint(codecHint, '已交换输入与输出', 'ok');
    syncCodecActions();
  });

  /** 输出为空时禁用复制、回填、交换，避免点了没有任何反应 */
  function syncCodecActions() {
    const hasOutput = Boolean(codecOutput.textContent);
    codecCopyBtn.disabled = !hasOutput;
    codecUseBtn.disabled = !hasOutput;
    codecSwapBtn.disabled = !hasOutput;
  }

  function syncCodecForm() {
    const method = getCodecMethod(codecSelect.value);
    // JWT / 时间戳 / 进制转换只有单一动作，没有编码、解码之分，此时隐藏方向选择
    const hasDirection = !method.special || method.special === 'caesar';

    codecModeField.hidden = !hasDirection;
    for (const [id, btn] of codecModeButtons) {
      const active = id === codecMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    codecExtras.textContent = '';

    if (method.id === 'caesar') {
      const shift = numberInput(3, 1, 25);
      shift.dataset.role = 'codec-caesar-shift';
      codecExtras.append(field('位移量（1-25）', shift));
    } else if (method.id === 'radix') {
      const from = numberInput(16, 2, 36);
      const to = numberInput(10, 2, 36);
      from.dataset.role = 'codec-radix-from';
      to.dataset.role = 'codec-radix-to';
      codecExtras.append(field('源进制', from), field('目标进制', to));
    } else if (method.id === 'timestamp') {
      // 时间转换同时给出秒与毫秒，单位选择没有实际意义，因此不再提供该下拉
    } else if (method.id === 'jwt') {
      codecExtras.append(el('div', { className: 'rb-tool-hint', text: '只解析 header 与 payload，不校验签名。' }));
    }

    // 执行按钮直接写明点击后会发生什么，不再使用含糊的“执行”
    if (method.special === 'jwt') {
      codecRunBtn.textContent = '解析 JWT';
    } else if (method.special === 'timestamp') {
      codecRunBtn.textContent = '转换时间';
    } else if (method.special === 'radix') {
      codecRunBtn.textContent = '转换进制';
    } else if (codecMode === 'auto') {
      codecRunBtn.textContent = '自动识别并执行';
    } else {
      codecRunBtn.textContent = codecMode === 'decode' ? '解码' : '编码';
    }

    codecOutLabel.textContent = hasDirection
      ? (codecMode === 'auto' ? '输出（自动识别）' : codecMode === 'decode' ? '输出（解码结果）' : '输出（编码结果）')
      : '输出';

    if (method.special === 'timestamp') {
      codecInput.placeholder = '输入 Unix 时间戳或日期时间，例如 1700000000 / 2023-11-14 22:13:20';
    } else if (method.special === 'jwt') {
      codecInput.placeholder = '粘贴 JWT，例如 eyJhbGciOiJIUzI1NiIs…';
    } else if (method.special === 'radix') {
      codecInput.placeholder = '输入要转换的数字，例如 FF';
    } else if (method.special === 'caesar') {
      codecInput.placeholder = '输入要位移的文本…';
    } else if (codecMode === 'auto') {
      codecInput.placeholder = '粘贴内容，自动识别编码类型并执行…';
    } else if (codecMode === 'decode') {
      codecInput.placeholder = '输入要解码的内容…';
    } else {
      codecInput.placeholder = '输入要编码的内容…';
    }
  }

  function runCodec() {
    const input = codecInput.value;
    if (!input.trim()) {
      setHint(codecHint, '请先输入内容', 'warn');
      return;
    }
    if (rejectOversized(input, codecHint)) return;

    let autoNote = '';
    let detected = null;
    if (codecMode === 'auto') {
      detected = detectCodec(input);
      if (!detected) {
        setHint(codecHint, '未能识别编码类型，请手动选择方法，或切换为「编码 / 解码」后重试', 'warn');
        return;
      }
      if (detected.id !== codecSelect.value) codecSelect.value = detected.id;
      autoNote = `已自动识别为 ${getCodecMethod(codecSelect.value).name}`;
      syncCodecForm();
    }

    const method = getCodecMethod(codecSelect.value);
    // 自动模式由识别结果决定方向；识别不出方向时按解码处理，粘贴的通常是已编码内容。
    // 凯撒位移同时支持编码与解码，必须尊重用户显式选择的段位，只有自动模式才回退。
    const direction = method.special === 'caesar'
      ? (codecMode === 'auto' ? 'encode' : codecMode)
      : method.special ? 'decode' : codecMode === 'auto' ? (detected?.direction || 'decode') : codecMode;
    const prefix = autoNote ? `${autoNote}，` : '';

    try {
      let output = '';
      if (method.special === 'jwt') {
        const parsed = decodeJwt(input);
        output = `${parsed.header}\n\n${parsed.payload}`;
        setHint(codecHint, `${prefix}签名未校验，仅用于查看声明内容`, 'warn');
      } else if (method.special === 'caesar') {
        const shift = Number(codecExtras.querySelector('[data-role="codec-caesar-shift"]')?.value || 3);
        output = direction === 'decode' ? caesarDecode(input, shift) : caesarShift(input, shift);
        setHint(codecHint, `${prefix}${direction === 'decode' ? '位移解码' : '位移编码'}完成`, 'ok');
      } else if (method.special === 'timestamp') {
        output = convertTimestamp(input);
        setHint(codecHint, `${prefix}时间转换完成`, 'ok');
      } else if (method.special === 'radix') {
        // 源进制被清空时不能默默按 10 解释，否则 "11" 会算成 11 而不是 17
        const fromText = String(codecExtras.querySelector('[data-role="codec-radix-from"]')?.value || '').trim();
        const toText = String(codecExtras.querySelector('[data-role="codec-radix-to"]')?.value || '').trim();
        if (!fromText || !toText) {
          setHint(codecHint, '请填写源进制与目标进制（2-36）', 'warn');
          return;
        }
        output = convertRadix(input, Number(fromText), Number(toText));
        setHint(codecHint, `${prefix}进制转换完成`, 'ok');
      } else {
        output = direction === 'decode' ? method.decode(input) : method.encode(input);
        if (direction === 'decode' && output.includes('\uFFFD')) {
          // 输入只是恰好由 Base64 / Hex 字符组成时也能“解开”，但结果是二进制而非文本
          setHint(codecHint, `${prefix}解码结果是二进制或非 UTF-8 文本，乱码属正常；可切到 Hex 查看真实字节，或确认方法是否选错`, 'warn');
        } else {
          const action = direction === 'decode' ? '解码' : '编码';
          setHint(codecHint, autoNote ? `${autoNote}，已按${action}执行` : `${method.name}${action}完成`, 'ok');
        }
      }
      codecOutput.textContent = output;
    } catch (error) {
      codecOutput.textContent = '';
      setHint(codecHint, describeToolError(error, '处理失败'), 'error');
    } finally {
      syncCodecActions();
    }
  }

  function convertTimestamp(input) {
    const raw = input.trim();
    if (/^\d{9,14}$/.test(raw)) {
      const result = timestampToDate(raw);
      return `ISO：${result.iso}\n本地：${result.local}\n毫秒：${result.ms}`;
    }
    const seconds = dateToTimestamp(raw, 'seconds');
    const ms = dateToTimestamp(raw, 'ms');
    return `秒：${seconds}\n毫秒：${ms}`;
  }

  /* --------------------------------- 哈希 --------------------------------- */

  const hashAlgo = makeSelect(HASH_ALGOS.map((item) => ({ value: item.id, label: item.name })), 'md5');
  const hashFormat = makeSelect([
    { value: 'hex', label: 'Hex' },
    { value: 'base64', label: 'Base64' }
  ], 'hex');
  const hashBatch = el('input', { attrs: { type: 'checkbox' } });
  const hashOnly = el('input', { attrs: { type: 'checkbox' } });
  const hashInput = textarea('输入要计算哈希的文本，批量模式下一行一条…', 4);
  const hashKey = textarea('HMAC 密钥…', 1);
  const hashKeyFormat = makeSelect([
    { value: 'utf8', label: 'UTF-8' },
    { value: 'hex', label: 'Hex' },
    { value: 'base64', label: 'Base64' }
  ], 'utf8');
  const hashOutput = outputBox('哈希结果会显示在这里');
  const hashHint = hintBox();
  const hashIdentify = el('div', { className: 'rb-tool-hint' });
  const hashKeyField = field('密钥', hashKey);
  const hashKeyFormatField = field('密钥格式', hashKeyFormat);
  const hashRunBtn = button('计算', 'rb-btn rb-btn--sm rb-btn--primary');
  const hashCopyBtn = button('复制结果');
  const hashUseBtn = button('回填');
  const hashLookupBtn = button('去反查', 'rb-btn rb-btn--sm');
  hashLookupBtn.hidden = true;

  // 计算与反查是同一类需求的两个方向，合并在哈希页内切换，避免顶部标签过多
  const HASH_MODES = [
    { id: 'compute', label: '计算' },
    { id: 'lookup', label: '反查' }
  ];
  let hashMode = hashLookup ? 'lookup' : 'compute';
  const hashModeButtons = new Map();
  const hashModeSeg = el('div', { className: 'rb-seg rb-seg--2', attrs: { role: 'group', 'aria-label': '选择哈希计算或反查' } });
  for (const mode of HASH_MODES) {
    const btn = el('button', {
      className: 'rb-seg-btn',
      attrs: { type: 'button', 'aria-pressed': 'false', 'data-hash-mode': mode.id },
      text: mode.label
    });
    btn.addEventListener('click', () => switchHashMode(mode.id));
    hashModeButtons.set(mode.id, btn);
    hashModeSeg.append(btn);
  }

  const hashComputePanel = el('div', { className: 'rb-hash-compute' }, [
    el('div', { className: 'rb-tool-row' }, [field('算法', hashAlgo), field('输出格式', hashFormat)]),
    el('div', { className: 'rb-tool-inline' }, [
      el('label', { className: 'rb-tool-check' }, [hashBatch, '批量模式']),
      el('label', { className: 'rb-tool-check' }, [hashOnly, '仅输出哈希'])
    ]),
    field('输入', hashInput),
    hashKeyField,
    hashKeyFormatField,
    hashIdentify,
    el('div', { className: 'rb-tool-actions' }, [hashRunBtn, hashCopyBtn, hashUseBtn, hashLookupBtn]),
    hashOutput,
    hashHint
  ]);

  const hashSection = el('section', {
    className: 'rb-tool-section',
    attrs: { role: 'tabpanel' },
    dataset: { toolSection: 'hash' }
  }, [field('操作', hashModeSeg), hashComputePanel]);

  function syncHashForm() {
    const algo = HASH_ALGOS.find((item) => item.id === hashAlgo.value) || HASH_ALGOS[0];
    const isHmac = algo.kind === 'hmac';
    hashKeyField.hidden = !isHmac;
    hashKeyFormatField.hidden = !isHmac;
  }

  hashAlgo.addEventListener('change', syncHashForm);
  hashBatch.addEventListener('change', () => {
    hashInput.placeholder = hashBatch.checked
      ? '一行一条，结果按行输出…'
      : '输入要计算哈希的文本…';
    updateHashIdentify();
  });
  hashInput.addEventListener('input', updateHashIdentify);
  hashRunBtn.addEventListener('click', () => {
    void runHash();
  });
  hashCopyBtn.addEventListener('click', () => {
    if (!hashOutput.textContent) return;
    void copyToClipboard(hashOutput.textContent, hashHint, '已复制哈希');
  });
  hashUseBtn.addEventListener('click', () => {
    if (!hashOutput.textContent) return;
    hashInput.value = hashOutput.textContent;
    setHint(hashHint, '已回填到输入', 'ok');
  });

  /** 哈希结果为空时禁用复制与回填 */
  function syncHashActions() {
    const hasOutput = Boolean(hashOutput.textContent);
    hashCopyBtn.disabled = !hasOutput;
    hashUseBtn.disabled = !hasOutput;
  }
  // 识别到单条哈希时，切换到哈希页内的反查模式；反查需要用户在设置中配置平台 Key
  hashLookupBtn.addEventListener('click', () => {
    const value = hashInput.value.trim().split(/\s+/)[0];
    if (!value) return;
    lookupInput.value = value;
    switchHashMode('lookup');
    updateLookupIdentify();
    setHint(lookupHint, '已带入哈希，确认平台与 Key 后点击「查询」', 'ok');
    lookupInput.focus();
    lookupInput.setSelectionRange(0, value.length);
  });

  function updateHashIdentify() {
    hashIdentify.textContent = '';
    hashLookupBtn.hidden = true;
    delete hashIdentify.dataset.state;
    if (hashBatch.checked || !hashInput.value.trim()) return;
    const value = hashInput.value.trim();
    const matches = identifyHash(value);
    if (!matches.length) return;
    hashIdentify.textContent = `识别：${matches.map((item) => `${item.name}（${item.note}）`).join('；')}。计算会对这段文本重新取哈希，想还原明文请切到「反查」`;
    hashIdentify.dataset.state = 'warn';
    if (!/\s/.test(value)) hashLookupBtn.hidden = false;
  }

  async function runHash() {
    const algo = HASH_ALGOS.find((item) => item.id === hashAlgo.value) || HASH_ALGOS[0];
    const isHmac = algo.kind === 'hmac';
    if (rejectOversized(hashInput.value, hashHint)) return;
    const lines = hashBatch.checked ? splitBatch(hashInput.value) : [hashInput.value];

    if (!hashBatch.checked && !hashInput.value.trim()) {
      setHint(hashHint, '请先输入内容', 'warn');
      return;
    }
    if (!lines.length) {
      setHint(hashHint, '没有可计算的非空行', 'warn');
      return;
    }
    if (isHmac && !hashKey.value) {
      setHint(hashHint, 'HMAC 需要填写密钥', 'warn');
      return;
    }

    hashRunBtn.disabled = true;
    try {
      let keyBytes = null;
      if (isHmac) keyBytes = parseKeyBytes(hashKey.value, hashKeyFormat.value);

      const results = [];
      for (const line of lines) {
        const hex = isHmac
          ? await computeHmacBytes(algo.id.replace(/^hmac-/, ''), line, keyBytes)
          : await computeHash(algo.id, line);
        const value = hashFormat.value === 'base64' ? bytesToBase64(hexToBytes(hex)) : hex;
        results.push({ line, value });
      }

      if (hashBatch.checked) {
        hashOutput.textContent = results
          .map((item) => (hashOnly.checked ? item.value : `${item.line}\t${item.value}`))
          .join('\n');
      } else {
        hashOutput.textContent = results[0].value;
      }
      setHint(hashHint, `已计算 ${results.length} 条`, 'ok');
    } catch (error) {
      hashOutput.textContent = '';
      setHint(hashHint, describeToolError(error, '计算失败'), 'error');
    } finally {
      hashRunBtn.disabled = false;
      syncHashActions();
    }
  }

  function parseKeyBytes(text, format) {
    if (format === 'hex') return hexToBytes(text);
    if (format === 'base64') return base64ToBytes(text);
    return utf8Encode(text);
  }

  /* ------------------------------- 对称加解密 ------------------------------ */

  const cryptoAlgo = makeSelect(CIPHER_ALGOS.map((item) => ({ value: item.id, label: item.name })), 'aes-cbc');
  // 按钮文字写“点击后会发生什么”，避免把模式切换按钮误当成执行按钮
  const cryptoDirectionBtn = button('切换到解密');
  const cryptoInputFormat = makeSelect([
    { value: 'utf8', label: 'UTF-8' },
    { value: 'hex', label: 'Hex' },
    { value: 'base64', label: 'Base64' }
  ], 'utf8');
  const cryptoOutputFormat = makeSelect([
    { value: 'utf8', label: 'UTF-8' },
    { value: 'hex', label: 'Hex' },
    { value: 'base64', label: 'Base64' }
  ], 'base64');
  const cryptoKeySource = makeSelect([
    { value: 'text', label: '原始 Key' },
    { value: 'password', label: '口令派生（PBKDF2）' }
  ], 'text');
  const cryptoKeyText = textarea('Key 内容…', 1);
  const cryptoKeyFormat = makeSelect([
    { value: 'utf8', label: 'UTF-8' },
    { value: 'hex', label: 'Hex' },
    { value: 'base64', label: 'Base64' }
  ], 'utf8');
  const cryptoPassword = el('input', {
    className: 'rb-input',
    attrs: { type: 'password', placeholder: '口令', autocomplete: 'off' }
  });
  const cryptoSalt = el('input', {
    className: 'rb-input',
    attrs: { type: 'text', placeholder: '盐（留空自动生成 8 字节）', autocomplete: 'off' }
  });
  const cryptoSaltFormat = makeSelect([
    { value: 'utf8', label: 'UTF-8' },
    { value: 'hex', label: 'Hex' },
    { value: 'base64', label: 'Base64' }
  ], 'utf8');
  const cryptoIterations = numberInput(100000, 1000, 1000000);
  const cryptoKeyLength = makeSelect([
    { value: '16', label: '16 字节（AES-128）' },
    { value: '24', label: '24 字节（AES-192）' },
    { value: '32', label: '32 字节（AES-256）' }
  ], '32');
  const cryptoIv = el('input', {
    className: 'rb-input',
    attrs: { type: 'text', placeholder: 'IV（留空加密时自动生成）', autocomplete: 'off' }
  });
  const cryptoIvFormat = makeSelect([
    { value: 'hex', label: 'Hex' },
    { value: 'utf8', label: 'UTF-8' },
    { value: 'base64', label: 'Base64' }
  ], 'hex');
  const cryptoCaesar = numberInput(3, 1, 25);
  const cryptoOpenSsl = el('input', { attrs: { type: 'checkbox' } });
  const cryptoInput = textarea('输入要加密或解密的内容…', 4);
  const cryptoOutput = outputBox('结果会显示在这里');
  const cryptoHint = hintBox();

  const cryptoKeyField = field('Key', cryptoKeyText);
  const cryptoKeyFormatField = field('Key 格式', cryptoKeyFormat);
  const cryptoPasswordField = field('口令', cryptoPassword);
  const cryptoSaltField = field('盐', cryptoSalt);
  const cryptoSaltFormatField = field('盐格式', cryptoSaltFormat);
  const cryptoIterationsField = field('迭代次数', cryptoIterations);
  const cryptoKeyLengthField = field('派生长度', cryptoKeyLength);
  const cryptoIvField = field('IV', cryptoIv);
  const cryptoIvFormatField = field('IV 格式', cryptoIvFormat);
  const cryptoCaesarField = field('位移量（1-25）', cryptoCaesar);
  const cryptoOpenSslField = el('label', { className: 'rb-tool-check' }, [cryptoOpenSsl, '输出 OpenSSL Salted 格式']);
  const cryptoExtras = el('div', { className: 'rb-tool-row' });
  const cryptoRunBtn = button('加密', 'rb-btn rb-btn--sm rb-btn--primary');
  const cryptoGenIvBtn = button('生成 IV');

  let cryptoDirection = 'encrypt';
  // 用户手动改过输入/输出格式后，切换方向时不再自动调整，避免覆盖用户的选择
  let cryptoFormatTouched = false;

  const cryptoSection = el('section', {
    className: 'rb-tool-section',
    attrs: { role: 'tabpanel' },
    dataset: { toolSection: 'crypto' }
  }, [
    el('div', { className: 'rb-tool-row' }, [field('算法', cryptoAlgo), cryptoDirectionBtn]),
    el('div', { className: 'rb-tool-row' }, [field('输入格式', cryptoInputFormat), field('输出格式', cryptoOutputFormat)]),
    field('Key 来源', cryptoKeySource),
    cryptoKeyField,
    cryptoKeyFormatField,
    el('div', { className: 'rb-tool-row' }, [
      cryptoPasswordField,
      cryptoSaltField,
      cryptoSaltFormatField
    ]),
    el('div', { className: 'rb-tool-row' }, [cryptoIterationsField, cryptoKeyLengthField]),
    el('div', { className: 'rb-tool-row' }, [cryptoIvField, cryptoIvFormatField, cryptoGenIvBtn]),
    cryptoExtras,
    cryptoOpenSslField,
    el('div', { className: 'rb-split' }, [
      el('div', { className: 'rb-pane' }, [
        el('div', { className: 'rb-pane-head' }, [el('span', { text: '输入' })]),
        cryptoInput
      ]),
      el('div', { className: 'rb-pane' }, [
        el('div', { className: 'rb-pane-head' }, [
          el('span', { text: '输出' }),
          el('span', { className: 'rb-tool-actions' }, [
            button('复制'),
            button('回填')
          ])
        ]),
        cryptoOutput
      ])
    ]),
    el('div', { className: 'rb-tool-actions' }, [cryptoRunBtn]),
    cryptoHint
  ]);

  const cryptoActionButtons = cryptoSection.querySelectorAll('.rb-pane .rb-tool-actions .rb-btn');
  const cryptoCopyBtn = cryptoActionButtons[0];
  const cryptoUseBtn = cryptoActionButtons[1];

  cryptoAlgo.addEventListener('change', syncCryptoForm);
  cryptoKeySource.addEventListener('change', syncCryptoForm);
  cryptoInputFormat.addEventListener('change', () => { cryptoFormatTouched = true; });
  cryptoOutputFormat.addEventListener('change', () => { cryptoFormatTouched = true; });
  cryptoDirectionBtn.addEventListener('click', () => {
    cryptoDirection = cryptoDirection === 'encrypt' ? 'decrypt' : 'encrypt';
    // 解密的主流程是“粘贴 Base64 密文 → 得到 UTF-8 明文”，首次切换时把默认格式调成对应值
    if (!cryptoFormatTouched) {
      cryptoInputFormat.value = cryptoDirection === 'decrypt' ? 'base64' : 'utf8';
      cryptoOutputFormat.value = cryptoDirection === 'decrypt' ? 'utf8' : 'base64';
    }
    syncCryptoForm();
  });
  cryptoGenIvBtn.addEventListener('click', () => {
    const cipher = CIPHER_ALGOS.find((item) => item.id === cryptoAlgo.value);
    if (!cipher?.ivLength) return;
    cryptoIv.value = randomHex(cipher.ivLength);
    // 生成的是十六进制串，必须同步 IV 格式，否则会被按 UTF-8/Base64 解析导致长度不符
    cryptoIvFormat.value = 'hex';
    setHint(cryptoHint, '已生成随机 IV', 'ok');
  });
  cryptoRunBtn.addEventListener('click', () => {
    void runCrypto();
  });
  cryptoCopyBtn.addEventListener('click', () => {
    if (!cryptoOutput.textContent) return;
    void copyToClipboard(cryptoOutput.textContent, cryptoHint, '已复制结果');
  });
  cryptoUseBtn.addEventListener('click', () => {
    if (!cryptoOutput.textContent) return;
    cryptoInput.value = cryptoOutput.textContent;
    setHint(cryptoHint, '已回填到输入', 'ok');
  });

  /** 加解密结果为空时禁用复制与回填 */
  function syncCryptoActions() {
    const hasOutput = Boolean(cryptoOutput.textContent);
    cryptoCopyBtn.disabled = !hasOutput;
    cryptoUseBtn.disabled = !hasOutput;
  }

  function syncCryptoForm() {
    const cipher = CIPHER_ALGOS.find((item) => item.id === cryptoAlgo.value) || CIPHER_ALGOS[0];
    cryptoDirectionBtn.textContent = cryptoDirection === 'decrypt' ? '切换到加密' : '切换到解密';
    cryptoRunBtn.textContent = cryptoDirection === 'decrypt' ? '解密' : '加密';

    const isText = cipher.type === 'text';
    const isAes = cipher.type === 'aes';
    const usePassword = isAes && cryptoKeySource.value === 'password';
    const openSsl = isAes && cipher.mode === 'CBC' && usePassword && cryptoDirection === 'encrypt' && cryptoOpenSsl.checked;

    cryptoKeySource.closest('.rb-field').hidden = isText || cipher.type === 'stream';
    cryptoKeyField.hidden = isText || usePassword;
    cryptoKeyFormatField.hidden = isText || usePassword;
    cryptoPasswordField.hidden = isText || !usePassword;
    cryptoSaltField.hidden = isText || !usePassword;
    cryptoSaltFormatField.hidden = isText || !usePassword;
    cryptoIterationsField.hidden = isText || !usePassword;
    cryptoKeyLengthField.hidden = isText || !usePassword;
    cryptoInputFormat.closest('.rb-field').hidden = isText;
    cryptoOutputFormat.closest('.rb-field').hidden = isText;

    const showIv = isAes && !openSsl;
    cryptoIvField.hidden = !showIv;
    cryptoIvFormatField.hidden = !showIv;
    cryptoGenIvBtn.hidden = !showIv;

    cryptoOpenSslField.hidden = !(isAes && cipher.mode === 'CBC' && usePassword && cryptoDirection === 'encrypt');
    cryptoCaesarField.hidden = cipher.id !== 'caesar';

    cryptoExtras.textContent = '';
    if (cipher.id === 'caesar') {
      cryptoExtras.append(cryptoCaesarField);
    }
  }

  async function runCrypto() {
    const cipher = CIPHER_ALGOS.find((item) => item.id === cryptoAlgo.value) || CIPHER_ALGOS[0];
    const usePassword = cipher.type === 'aes' && cryptoKeySource.value === 'password';
    const openSsl = cipher.type === 'aes' && cipher.mode === 'CBC' && usePassword
      && cryptoDirection === 'encrypt' && cryptoOpenSsl.checked;

    if (!cryptoInput.value.trim()) {
      setHint(cryptoHint, '请先输入内容', 'warn');
      return;
    }
    if (rejectOversized(cryptoInput.value, cryptoHint)) return;

    // 解密时优先识别 CryptoJS / OpenSSL Salted 密文（Base64 解码后以 Salted__ 开头）
    if (cryptoDirection === 'decrypt') {
      const saltedBytes = detectOpenSslSalted(cryptoInput.value, cryptoInputFormat.value);
      if (saltedBytes) {
        // 口令框在“原始 Key”模式下是隐藏的，可能还留着上次输入的值，必须先确认来源
        if (cryptoKeySource.value !== 'password' || !cryptoPassword.value) {
          setHint(cryptoHint, '检测到 OpenSSL Salted 密文，请把 Key 来源切到“口令派生”并输入口令', 'warn');
          return;
        }
        cryptoRunBtn.disabled = true;
        try {
          const bytes = await decryptOpenSslSalted(saltedBytes, cryptoPassword.value);
          cryptoOutput.textContent = formatBytes(bytes, cryptoOutputFormat.value || 'utf8');
          setHint(cryptoHint, '已按 OpenSSL Salted（AES-256-CBC）解密', 'ok');
        } catch (error) {
          cryptoOutput.textContent = '';
          setHint(cryptoHint, describeToolError(error, '解密失败：请检查口令或密文格式'), 'error');
        } finally {
          cryptoRunBtn.disabled = false;
          syncCryptoActions();
        }
        return;
      }
    }

    if (cipher.type === 'aes' && cryptoDirection === 'encrypt' && !openSsl && !cryptoIv.value.trim()) {
      cryptoIv.value = randomHex(cipher.ivLength);
      cryptoIvFormat.value = 'hex';
      setHint(cryptoHint, '已自动生成随机 IV 并回填', 'ok');
    }
    // 口令派生需要盐值：留空时生成一次并回填，否则解密方无从复现同一个密钥
    if (cipher.type === 'aes' && usePassword && cryptoDirection === 'encrypt'
      && !openSsl && !cryptoSalt.value.trim()) {
      cryptoSalt.value = randomHex(8);
      cryptoSaltFormat.value = 'hex';
      setHint(cryptoHint, '已自动生成随机盐并回填', 'ok');
    }

    cryptoRunBtn.disabled = true;
    try {
      const result = await runSymmetricTransform({
        algorithm: cipher.id,
        direction: cryptoDirection,
        input: cryptoInput.value,
        inputFormat: cryptoInputFormat.value,
        outputFormat: cryptoOutputFormat.value,
        keySource: usePassword ? 'password' : 'text',
        keyText: cryptoKeyText.value,
        keyFormat: cryptoKeyFormat.value,
        password: cryptoPassword.value,
        saltText: cryptoSalt.value,
        saltFormat: cryptoSaltFormat.value,
        iterations: Number(cryptoIterations.value),
        keyLength: Number(cryptoKeyLength.value),
        ivText: cryptoIv.value,
        ivFormat: cryptoIvFormat.value,
        openSslCompat: openSsl,
        caesarShiftValue: Number(cryptoCaesar.value)
      });
      cryptoOutput.textContent = result;
      setHint(cryptoHint, cryptoDirection === 'decrypt' ? '解密完成' : '加密完成', 'ok');
    } catch (error) {
      cryptoOutput.textContent = '';
      const fallback = cryptoDirection === 'decrypt'
        ? '解密失败：请检查 Key、IV、模式和输入格式'
        : '加密失败：请检查 Key、IV 和输入格式';
      setHint(cryptoHint, describeToolError(error, fallback), 'error');
    } finally {
      cryptoRunBtn.disabled = false;
      syncCryptoActions();
    }
  }

  function randomHex(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytesToHex(bytes);
  }

  /** 尝试把输入按 Base64 解析成字节，并判断是否为 OpenSSL Salted 密文 */
  function detectOpenSslSalted(text, format) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    try {
      let bytes = null;
      if (format === 'base64' || format === 'base64url') {
        bytes = parseBytes(raw, format);
      } else if (BASE64_HINT.test(raw)) {
        bytes = base64ToBytes(raw);
      }
      return bytes && isOpenSslSalted(bytes) ? bytes : null;
    } catch {
      return null;
    }
  }

  /* --------------------------- 小程序三要素解密 --------------------------- */

  const wechatSessionKey = el('input', {
    className: 'rb-input',
    attrs: {
      type: 'text',
      placeholder: 'SessionKey（Base64，16 字节）',
      autocomplete: 'off',
      spellcheck: 'false'
    }
  });
  const wechatIv = el('input', {
    className: 'rb-input',
    attrs: {
      type: 'text',
      placeholder: 'iv（Base64，16 字节）',
      autocomplete: 'off',
      spellcheck: 'false'
    }
  });
  const wechatPlain = textarea('解密后的明文，或修改后待加密的 JSON…', 5);
  const wechatCipher = textarea('EncryptedData（Base64）', 5);
  const wechatHint = hintBox();
  const wechatDecryptBtn = button('解密 →', 'rb-btn rb-btn--sm rb-btn--primary');
  const wechatEncryptBtn = button('← 加密');
  const wechatCopyPlainBtn = button('复制明文');
  const wechatCopyCipherBtn = button('复制 EncryptedData');
  const wechatNotice = el('div', {
    className: 'rb-tool-notice',
    text: '全部在本地解密与加密，不上传、不保存 SessionKey。请仅用于已获授权的安全测试。'
  });

  const wechatSection = el('section', {
    className: 'rb-tool-section',
    attrs: { role: 'tabpanel' },
    dataset: { toolSection: 'wechat' }
  }, [
    el('div', { className: 'rb-tool-row' }, [
      field('SessionKey', wechatSessionKey),
      field('iv', wechatIv)
    ]),
    wechatNotice,
    el('div', { className: 'rb-split' }, [
      el('div', { className: 'rb-pane' }, [
        el('div', { className: 'rb-pane-head' }, [
          el('span', { text: '明文' }),
          el('span', { className: 'rb-tool-actions' }, [wechatCopyPlainBtn])
        ]),
        wechatPlain
      ]),
      el('div', { className: 'rb-pane' }, [
        el('div', { className: 'rb-pane-head' }, [
          el('span', { text: 'EncryptedData' }),
          el('span', { className: 'rb-tool-actions' }, [wechatCopyCipherBtn])
        ]),
        wechatCipher
      ])
    ]),
    el('div', { className: 'rb-tool-actions' }, [wechatDecryptBtn, wechatEncryptBtn]),
    wechatHint
  ]);

  wechatDecryptBtn.addEventListener('click', () => {
    void runWechatDecrypt();
  });
  wechatEncryptBtn.addEventListener('click', () => {
    void runWechatEncrypt();
  });
  wechatCopyPlainBtn.addEventListener('click', () => {
    if (!wechatPlain.value) return;
    void copyToClipboard(wechatPlain.value, wechatHint, '已复制明文');
  });
  wechatCopyCipherBtn.addEventListener('click', () => {
    if (!wechatCipher.value.trim()) return;
    void copyToClipboard(wechatCipher.value.trim(), wechatHint, '已复制 EncryptedData');
  });

  /** 两个文本框都可手动编辑，复制按钮状态需要跟着内容走 */
  function syncWechatActions() {
    wechatCopyPlainBtn.disabled = !wechatPlain.value;
    wechatCopyCipherBtn.disabled = !wechatCipher.value.trim();
  }
  wechatPlain.addEventListener('input', syncWechatActions);
  wechatCipher.addEventListener('input', syncWechatActions);

  // 清空或重复执行时让上一次异步结果失效，避免旧结果写回已清空的界面
  let wechatRunToken = 0;

  async function runWechatDecrypt() {
    if (!wechatCipher.value.trim()) {
      setHint(wechatHint, '请先粘贴 EncryptedData', 'warn');
      return;
    }
    const runToken = ++wechatRunToken;
    wechatDecryptBtn.disabled = true;
    try {
      const plain = await decryptWechatData({
        sessionKey: wechatSessionKey.value,
        iv: wechatIv.value,
        encryptedData: wechatCipher.value
      });
      if (runToken !== wechatRunToken) return;
      const pretty = prettifyWechatPlaintext(plain);
      wechatPlain.value = pretty;
      // 密钥/iv 不匹配或数据被截断时 WebCrypto 仍可能解出字节，只是不是 UTF-8；
      // 不能提示“解密完成”，否则用户会把乱码当成真实明文
      if (pretty.includes('\uFFFD')) {
        setHint(wechatHint, '已解出内容，但明文不是 UTF-8（含替换字符），请核对 SessionKey / iv 或确认数据是否被截断', 'warn');
      } else {
        setHint(wechatHint, '解密完成', 'ok');
      }
    } catch (error) {
      if (runToken !== wechatRunToken) return;
      wechatPlain.value = '';
      setHint(wechatHint, error?.message || '解密失败', 'error');
    } finally {
      wechatDecryptBtn.disabled = false;
      syncWechatActions();
    }
  }

  async function runWechatEncrypt() {
    if (!wechatPlain.value.trim()) {
      setHint(wechatHint, '请先在左侧填写明文', 'warn');
      return;
    }
    const runToken = ++wechatRunToken;
    wechatEncryptBtn.disabled = true;
    try {
      const cipher = await encryptWechatData({
        sessionKey: wechatSessionKey.value,
        iv: wechatIv.value,
        plaintext: wechatPlain.value
      });
      if (runToken !== wechatRunToken) return;
      wechatCipher.value = cipher;
      setHint(wechatHint, '加密完成，已生成新的 EncryptedData', 'ok');
    } catch (error) {
      if (runToken !== wechatRunToken) return;
      // 不清空输入框：这里常放着用户用于解密的原始密文，清掉会丢失粘贴内容
      setHint(wechatHint, error?.message || '加密失败', 'error');
    } finally {
      wechatEncryptBtn.disabled = false;
      syncWechatActions();
    }
  }

  /* --------------------------------- 反查 --------------------------------- */

  const lookupProviderSelect = makeSelect(
    LOOKUP_PROVIDERS.map((item) => ({ value: item.id, label: item.name })),
    lookupProvider
  );
  const lookupStatus = el('div', { className: 'rb-tool-hint' });
  const lookupInput = textarea('一行一个哈希（MD5 / SHA-1 / SHA-256 / SHA-512…），也支持逗号或分号分隔…', 4);
  const lookupIdentify = el('div', { className: 'rb-tool-hint' });
  const lookupNotice = el('div', {
    className: 'rb-tool-notice',
    text: '哈希会发送到第三方平台，请确认内容不含敏感信息。'
  });
  const lookupResults = el('div', { className: 'rb-lookup-list' });
  const lookupHint = hintBox();
  const lookupRunBtn = button('查询', 'rb-btn rb-btn--sm rb-btn--primary');
  const lookupClearBtn = button('清空');
  const lookupSettingsBtn = button('去设置');
  const lookupCopyAllBtn = button('复制全部结果');

  // 作为哈希页的反查面板存在，不再占用顶部独立标签
  const lookupPanel = el('div', {
    className: 'rb-hash-lookup',
    dataset: { toolPanel: 'lookup' }
  }, [
    el('div', { className: 'rb-tool-row' }, [field('平台', lookupProviderSelect), lookupSettingsBtn]),
    lookupStatus,
    field('哈希', lookupInput),
    lookupIdentify,
    lookupNotice,
    el('div', { className: 'rb-tool-actions' }, [lookupRunBtn, lookupClearBtn, lookupCopyAllBtn]),
    lookupHint,
    lookupResults
  ]);

  let lookupConfigured = false;
  let lookupAutoChecked = false;
  let lookupResultsData = [];
  // 切换平台会让进行中的状态查询和反查结果失效，用令牌丢弃迟到的旧响应
  let lookupStatusToken = 0;
  let lookupRunToken = 0;

  // 常见长度的粗识别：32 位无法区分 MD5 / NTLM / MD4，提示时保留这个不确定性
  const LOOKUP_LENGTH_NAMES = {
    32: '可能是 MD5 / NTLM / MD4',
    40: '可能是 SHA-1',
    56: '可能是 SHA-224',
    64: '可能是 SHA-256',
    96: '可能是 SHA-384',
    128: '可能是 SHA-512'
  };

  /** 实时识别输入里的哈希长度，并提示当前平台能否查询 */
  function updateLookupIdentify() {
    lookupIdentify.textContent = '';
    delete lookupIdentify.dataset.state;
    const text = lookupInput.value.trim();
    if (!text) return;

    const normalized = normalizeLookupHashes(text);
    // 带盐哈希（hash:salt、$1$...）无法直接反查，单独说明，避免用户以为是格式写错
    const salted = normalized.invalid.filter((item) => /[:$]/.test(item)).length;
    if (!normalized.hashes.length) {
      lookupIdentify.textContent = salted
        ? '带盐哈希（如 hash:salt、$1$...）无法直接反查，反查平台只接受哈希本身'
        : '没有识别到合法的十六进制哈希（只接受 8-128 位 0-9a-f）';
      lookupIdentify.dataset.state = 'warn';
      return;
    }

    const counts = new Map();
    for (const hash of normalized.hashes) counts.set(hash.length, (counts.get(hash.length) || 0) + 1);
    const parts = [...counts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([length, count]) => `${count} 条 ${length} 位${LOOKUP_LENGTH_NAMES[length] ? `（${LOOKUP_LENGTH_NAMES[length]}）` : ''}`);
    const saltedNote = salted ? `（其中 ${salted} 条是带盐哈希，反查平台不支持）` : '';
    const invalidNote = normalized.invalid.length ? `，另有 ${normalized.invalid.length} 条不是合法哈希${saltedNote}` : '';
    lookupIdentify.textContent = `识别到 ${normalized.hashes.length} 条：${parts.join('，')}${invalidNote}`;
    lookupIdentify.dataset.state = 'ok';

    const provider = getLookupProvider(lookupProviderSelect.value);
    if (typeof provider.supports !== 'function') return;
    const unsupported = normalized.hashes.filter((hash) => !provider.supports(hash));
    if (!unsupported.length) return;

    const alternatives = LOOKUP_PROVIDERS
      .filter((item) => item.id !== provider.id && item.requiresKey !== false)
      .map((item) => item.name)
      .join(' / ');
    lookupIdentify.textContent += `。当前平台 ${provider.name} 无法查询其中 ${unsupported.length} 条${provider.costNote ? `（${provider.costNote}）` : ''}`;
    if (alternatives) lookupIdentify.textContent += `，可切换到 ${alternatives}（需在设置中填写 Key）`;
    lookupIdentify.dataset.state = 'warn';
  }

  lookupProviderSelect.addEventListener('change', () => {
    onChange({ lookupProvider: lookupProviderSelect.value });
    // 切换平台后，进行中的查询、上一条提示和结果都属于旧平台，继续保留会造成误导
    lookupRunToken += 1;
    lookupResultsData = [];
    lookupResults.textContent = '';
    setHint(lookupHint, '');
    lookupClearBtn.disabled = false;
    updateLookupIdentify();
    updateLookupStatus();
  });
  lookupSettingsBtn.addEventListener('click', () => onOpenSettings('tools'));
  lookupInput.addEventListener('input', updateLookupIdentify);
  lookupClearBtn.addEventListener('click', () => {
    lookupInput.value = '';
    lookupIdentify.textContent = '';
    delete lookupIdentify.dataset.state;
    lookupResultsData = [];
    lookupResults.textContent = '';
    setHint(lookupHint, '');
  });
  lookupRunBtn.addEventListener('click', () => {
    void runLookup();
  });
  lookupCopyAllBtn.addEventListener('click', () => {
    if (!lookupResultsData.length) return;
    const payload = lookupResultsData
      .filter((item) => item.found)
      .map((item) => ({ hash: item.hash, plaintext: item.plaintext, algorithm: item.algorithm }));
    if (!payload.length) {
      setHint(lookupHint, '没有命中结果可复制', 'warn');
      return;
    }
    void copyToClipboard(JSON.stringify(payload, null, 2), lookupHint, '已复制全部命中结果为 JSON');
  });

  async function updateLookupStatus() {
    const token = ++lookupStatusToken;
    const provider = getLookupProvider(lookupProviderSelect.value);
    lookupStatus.textContent = '';
    try {
      const settings = await getSettings();
      // 连续切换平台时，只保留最后一次调用的结果，避免旧状态覆盖新状态
      if (token !== lookupStatusToken) return;
      const config = settings.tools?.lookup || {};

      if (provider.requiresKey === false) {
        lookupConfigured = true;
        lookupStatus.textContent = `${provider.name}：免费平台，无需 Key。${provider.costNote ? `${provider.costNote}。` : ''}单批最多 ${Math.min(LOOKUP_LIMIT, provider.batchLimit || LOOKUP_LIMIT)} 条。`;
        lookupStatus.dataset.state = 'ok';
      } else {
        const apiKey = String(config.providers?.[provider.id]?.apiKey || '').trim();
        lookupConfigured = config.enabled === true && Boolean(apiKey);
        if (config.enabled !== true) {
          lookupStatus.textContent = `${provider.name}：未启用。请到设置 → 工具开启并填写 API Key。`;
          lookupStatus.dataset.state = 'warn';
        } else if (!apiKey) {
          lookupStatus.textContent = `${provider.name}：已启用，但还没有填写 API Key。`;
          lookupStatus.dataset.state = 'warn';
        } else {
          lookupStatus.textContent = `${provider.name}：已配置。单批最多 ${Math.min(LOOKUP_LIMIT, provider.batchLimit || LOOKUP_LIMIT)} 条。`;
          lookupStatus.dataset.state = 'ok';
        }

        // 首次打开时如果停在未配置的付费平台，自动切到免费平台，保证开箱可用；
        // 用户之后仍可手动切回并配置 Key。
        if (!lookupAutoChecked && !lookupConfigured && !apiKey) {
          lookupAutoChecked = true;
          const free = LOOKUP_PROVIDERS.find((item) => item.requiresKey === false);
          if (free && free.id !== provider.id) {
            lookupProviderSelect.value = free.id;
            onChange({ lookupProvider: free.id });
            await updateLookupStatus();
            return;
          }
        }
      }
      lookupAutoChecked = true;
    } catch {
      if (token !== lookupStatusToken) return;
      lookupConfigured = false;
      lookupStatus.textContent = '无法读取本地设置，请重新打开扩展面板。';
      lookupStatus.dataset.state = 'error';
    }
    if (token !== lookupStatusToken) return;
    lookupRunBtn.disabled = !lookupConfigured;
  }

  async function runLookup() {
    const provider = getLookupProvider(lookupProviderSelect.value);
    if (provider.requiresKey !== false && !lookupConfigured) {
      setHint(lookupHint, '请先在设置 → 工具中启用并配置 API Key', 'warn');
      return;
    }
    const normalized = normalizeLookupHashes(lookupInput.value);
    if (!normalized.hashes.length) {
      const invalidNote = normalized.invalid.length
        ? `（${normalized.invalid.length} 条不是合法的十六进制哈希）`
        : '';
      setHint(lookupHint, `请输入至少一个合法的哈希${invalidNote}`, 'warn');
      return;
    }

    // 免费平台有长度限制，超出范围的哈希不发送，直接提示可查询数量与替代平台
    const supports = typeof provider.supports === 'function' ? (hash) => provider.supports(hash) : () => true;
    const queryable = normalized.hashes.filter((hash) => supports(hash));
    const unsupportedCount = normalized.hashes.length - queryable.length;
    if (!queryable.length) {
      const alternatives = LOOKUP_PROVIDERS
        .filter((item) => item.id !== provider.id && item.requiresKey !== false)
        .map((item) => item.name)
        .join(' / ');
      setHint(
        lookupHint,
        `当前平台 ${provider.name} 无法查询这些哈希${provider.costNote ? `（${provider.costNote}）` : ''}${alternatives ? `，请切换到 ${alternatives}` : ''}`,
        'warn'
      );
      return;
    }

    // 非法与重复条目会被静默丢弃，必须在结果里说明，否则用户以为每行都查过
    const skipParts = [];
    if (normalized.invalid.length) skipParts.push(`跳过 ${normalized.invalid.length} 条非法输入`);
    if (normalized.duplicates) skipParts.push(`去重 ${normalized.duplicates} 条`);
    if (unsupportedCount) skipParts.push(`${unsupportedCount} 条超出平台支持范围`);
    const skipNote = skipParts.length ? `；已${skipParts.join('，')}` : '';

    const limit = Math.min(LOOKUP_LIMIT, provider.batchLimit || LOOKUP_LIMIT);
    const hashes = queryable.slice(0, limit);
    const overflowNote = queryable.length > limit
      ? `；可查询 ${queryable.length} 条，仅查询前 ${limit} 条`
      : '';
    if (overflowNote) {
      setHint(lookupHint, `单次最多 ${limit} 条，已截取前 ${limit} 条${skipNote}`, 'warn');
    } else {
      setHint(lookupHint, '正在查询…');
    }

    // 查询期间切换平台时，旧响应直接丢弃，避免把旧平台结果显示到新平台下
    const runToken = ++lookupRunToken;
    lookupRunBtn.disabled = true;
    lookupClearBtn.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'rb:hash-lookup',
        provider: provider.id,
        hashes
      });
      if (runToken !== lookupRunToken) return;
      if (!response?.ok) {
        const message = response?.error || '查询失败';
        setHint(lookupHint, message, 'error');
        if (response?.needPermission) onOpenSettings('tools');
        return;
      }
      lookupResultsData = response.results || [];
      renderLookupResults();
      const found = lookupResultsData.filter((item) => item.found).length;
      setHint(
        lookupHint,
        `已查询 ${response.submitted} 条，命中 ${found} 条${response.truncated ? '（已截断）' : ''}${skipNote}`,
        found ? 'ok' : ''
      );
    } catch (error) {
      if (runToken !== lookupRunToken) return;
      setHint(lookupHint, error?.message || '查询失败，请确认扩展后台已加载', 'error');
    } finally {
      if (runToken === lookupRunToken) {
        lookupRunBtn.disabled = !lookupConfigured;
      }
      lookupClearBtn.disabled = false;
    }
  }

  function renderLookupResults() {
    lookupResults.textContent = '';
    if (!lookupResultsData.length) return;
    const provider = getLookupProvider(lookupProviderSelect.value);

    for (const item of lookupResultsData) {
      const state = item.found ? 'found' : (item.error ? 'error' : 'miss');
      const missText = provider.requiresKey === false ? '未找到（免费库未收录，可换付费平台）' : '未找到';
      const statusText = item.found
        ? `已找到 · ${item.algorithm || '未知算法'}`
        : (item.error || missText);
      const plain = item.found ? item.plaintext : statusText;
      const copyBtn = button('复制明文');
      copyBtn.disabled = !item.found;
      copyBtn.addEventListener('click', () => {
        void copyToClipboard(item.plaintext, lookupHint, '已复制明文');
      });

      lookupResults.append(el('div', {
        className: 'rb-lookup-item',
        dataset: { state }
      }, [
        el('div', { className: 'rb-lookup-hash', text: item.hash }),
        el('div', { className: 'rb-lookup-plain', text: plain }),
        el('div', { className: 'rb-lookup-meta' }, [
          el('span', { text: statusText }),
          copyBtn
        ])
      ]));
    }
  }

  /* --------------------------------- IP 查询 -------------------------------- */

  const ipPlaceholder = el('div', {
    className: 'rb-ip-placeholder',
    text: '点击「查询公网 IP」获取当前出口地址；有 IPv6 时同时显示 IPv4 与 IPv6。'
  });
  const ipResults = el('div', { className: 'rb-ip-list' }, [ipPlaceholder]);
  const ipHint = hintBox();
  const ipQueryBtn = button('查询公网 IP', 'rb-btn rb-btn--sm rb-btn--primary');
  let ipLookupToken = 0;

  /** 生成单个协议族的结果卡片，只展示实际查询到的地址 */
  function createIpResultCard(family, result) {
    const label = family === 'ipv4' ? 'IPv4' : 'IPv6';
    const copyBtn = button('复制');
    copyBtn.addEventListener('click', () => {
      void copyToClipboard(result.ip, ipHint, `已复制 ${label} 地址`);
    });
    const metaParts = [];
    if (result.location) metaParts.push(`归属地：${result.location}`);
    if (result.isp) metaParts.push(`运营商：${result.isp}`);

    return el('div', { className: 'rb-ip-item', dataset: { family } }, [
      el('div', { className: 'rb-ip-item-head' }, [
        el('span', { className: 'rb-ip-tag', text: label }),
        copyBtn
      ]),
      el('pre', { className: 'rb-ip-result', text: result.ip }),
      el('div', {
        className: 'rb-ip-meta',
        text: metaParts.join(' · ') || '未获取到归属地信息'
      })
    ]);
  }

  /** 按 IPv4、IPv6 的顺序渲染结果，缺失的协议不生成卡片 */
  function renderIpResults(result) {
    ipResults.textContent = '';
    for (const family of ['ipv4', 'ipv6']) {
      if (result[family]) ipResults.append(createIpResultCard(family, result[family]));
    }
  }

  function createIpCommandRow(command, successText) {
    const copyBtn = button('复制');
    copyBtn.addEventListener('click', () => {
      void copyToClipboard(command, ipHint, successText);
    });
    return el('div', { className: 'rb-ip-cmd' }, [
      el('code', { text: command }),
      copyBtn
    ]);
  }

  const ipSection = el('section', {
    className: 'rb-tool-section',
    attrs: { role: 'tabpanel' },
    dataset: { toolSection: 'ip' }
  }, [
    el('div', { className: 'rb-field-label', text: '公网出口 IP（IPv4 / IPv6 自动查询）' }),
    ipResults,
    el('div', { className: 'rb-tool-actions' }, [ipQueryBtn]),
    ipHint,
    el('div', {
      className: 'rb-tool-hint',
      text: '查询只向固定的公共 IP 接口发送少量 GET 请求（IPv4、IPv6 各一次，必要时补充归属地查询），已禁用凭据；不会读取或发送 API Key、Cookie、设置、收藏等任何本地数据。'
    }),
    el('div', { className: 'rb-field-label', text: '内网 IP（需在本机查看）' }),
    el('div', {
      className: 'rb-tool-notice',
      text: '浏览器扩展没有读取网卡信息的权限，无法自动显示 192.168 / 10.x 这类内网地址。请按下面系统命令在本机查看，命令可一键复制。'
    }),
    el('div', { className: 'rb-ip-os' }, [
      el('div', { className: 'rb-ip-os-title', text: 'Windows' }),
      el('div', {
        className: 'rb-ip-os-desc',
        text: '按 Win+R 打开「运行」，输入 cmd 回车，执行下面的命令，在输出里找到「IPv4 地址」。'
      }),
      createIpCommandRow('ipconfig', '已复制 Windows 命令')
    ]),
    el('div', { className: 'rb-ip-os' }, [
      el('div', { className: 'rb-ip-os-title', text: 'macOS' }),
      el('div', {
        className: 'rb-ip-os-desc',
        text: '打开「终端」，执行下面的命令，查看 en0 / en1 下的 inet 地址；127.0.0.1 是回环地址，不是内网 IP。'
      }),
      createIpCommandRow('ifconfig | grep "inet "', '已复制 macOS 命令')
    ]),
    el('div', { className: 'rb-ip-os' }, [
      el('div', { className: 'rb-ip-os-title', text: 'Linux' }),
      el('div', {
        className: 'rb-ip-os-desc',
        text: '打开终端，执行下面的命令，查看 192.168 / 10. / 172.16-31 开头的 inet 地址。'
      }),
      createIpCommandRow('ip addr', '已复制 Linux 命令')
    ])
  ]);

  ipQueryBtn.addEventListener('click', async () => {
    const token = ++ipLookupToken;
    ipQueryBtn.disabled = true;
    setHint(ipHint, '正在查询公网 IP…');
    try {
      const result = await queryPublicIps();
      if (token !== ipLookupToken) return;
      renderIpResults(result);
      if (result.ipv4 && result.ipv6) {
        setHint(ipHint, '已获取 IPv4 与 IPv6 出口地址', 'ok');
      } else if (result.ipv4) {
        setHint(ipHint, '仅获取到 IPv4 地址，未查询到 IPv6（可能当前网络无 IPv6 出口，或接口暂时不可用）', 'ok');
      } else {
        setHint(ipHint, '仅获取到 IPv6 地址，未查询到 IPv4（可能当前网络无 IPv4 出口，或接口暂时不可用）', 'ok');
      }
    } catch (error) {
      if (token !== ipLookupToken) return;
      setHint(ipHint, error?.message || '查询失败，请检查网络后重试', 'error');
    } finally {
      if (token === ipLookupToken) ipQueryBtn.disabled = false;
    }
  });

  /* --------------------------------- Cookie -------------------------------- */

  const cookieView = createCookieView({ mount: body });

  /* --------------------------------- 组装 --------------------------------- */

  sections.set('codec', codecSection);
  sections.set('hash', hashSection);
  sections.set('crypto', cryptoSection);
  sections.set('wechat', wechatSection);
  sections.set('ip', ipSection);
  sections.set('cookie', cookieView.element);
  hashSection.append(lookupPanel);
  for (const section of sections.values()) body.append(section);

  function syncHashMode() {
    hashComputePanel.hidden = hashMode !== 'compute';
    lookupPanel.hidden = hashMode !== 'lookup';
    for (const [id, btn] of hashModeButtons) {
      const active = id === hashMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function switchHashMode(mode) {
    const next = mode === 'lookup' ? 'lookup' : 'compute';
    if (hashMode !== next) hashMode = next;
    syncHashMode();
    onChange({ activeTool: 'hash', hashLookup: hashMode === 'lookup' });
  }

  function setActiveTool(id, options = {}) {
    // 兼容旧持久化值：以前「哈希反查」是独立标签，现在归入哈希页的反查模式
    const requested = id === 'lookup' ? 'hash' : id;
    const tool = TOOL_META[requested] ? requested : 'codec';
    if (tool === 'hash') {
      if (id === 'lookup') hashMode = 'lookup';
      else if (typeof options.hashLookup === 'boolean') hashMode = options.hashLookup ? 'lookup' : 'compute';
      syncHashMode();
    }
    for (const [key, btn] of navButtons) {
      const active = key === tool;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    for (const [key, section] of sections) {
      section.classList.toggle('is-active', key === tool);
    }
    titleNode.textContent = TOOL_META[tool].label;
    onChange(tool === 'hash' ? { activeTool: tool, hashLookup: hashMode === 'lookup' } : { activeTool: tool });

    if (tool === 'cookie') void cookieView.activate();
  }

  clearBtn.addEventListener('click', () => {
    const tool = [...sections.entries()].find(([, section]) => section.classList.contains('is-active'))?.[0] || 'codec';
    if (tool === 'codec') {
      codecInput.value = '';
      codecOutput.textContent = '';
      setHint(codecHint, '');
      syncCodecActions();
    } else if (tool === 'hash') {
      if (hashMode === 'lookup') {
        // 进行中的反查仍可被清空，用令牌丢弃迟到的旧响应
        lookupRunToken += 1;
        lookupInput.value = '';
        lookupIdentify.textContent = '';
        delete lookupIdentify.dataset.state;
        lookupResultsData = [];
        lookupResults.textContent = '';
        lookupRunBtn.disabled = !lookupConfigured;
        lookupClearBtn.disabled = false;
        setHint(lookupHint, '');
      } else {
        hashInput.value = '';
        hashKey.value = '';
        hashOutput.textContent = '';
        updateHashIdentify();
        setHint(hashHint, '');
        syncHashActions();
      }
    } else if (tool === 'crypto') {
      cryptoInput.value = '';
      cryptoKeyText.value = '';
      cryptoPassword.value = '';
      cryptoSalt.value = '';
      cryptoIv.value = '';
      cryptoOutput.textContent = '';
      setHint(cryptoHint, '');
      syncCryptoActions();
    } else if (tool === 'wechat') {
      wechatRunToken += 1;
      wechatSessionKey.value = '';
      wechatIv.value = '';
      wechatPlain.value = '';
      wechatCipher.value = '';
      wechatDecryptBtn.disabled = false;
      wechatEncryptBtn.disabled = false;
      setHint(wechatHint, '');
      syncWechatActions();
    } else if (tool === 'ip') {
      // 清空时让进行中的请求失效，避免结果回填到已清空的界面
      ipLookupToken += 1;
      ipResults.textContent = '';
      ipResults.append(ipPlaceholder);
      ipQueryBtn.disabled = false;
      setHint(ipHint, '');
    } else {
      cookieView.clear();
    }
  });

  syncCodecForm();
  syncHashForm();
  syncCryptoForm();
  syncCodecActions();
  syncHashActions();
  syncCryptoActions();
  syncWechatActions();
  syncHashMode();
  setActiveTool(activeTool);
  void updateLookupStatus();

  return {
    element: root,
    setActiveTool,
    showCookie: () => setActiveTool('cookie'),
    refreshLookupStatus: updateLookupStatus,
    clearCurrent: () => clearBtn.click()
  };
}
