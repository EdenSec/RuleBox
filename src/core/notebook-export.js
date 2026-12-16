/**
 * 笔记本内容清洗与导出
 * 安全边界：
 * - 所有写入编辑器或导出文件的 HTML 都先经过白名单清洗，剥离脚本、事件属性、外链图片与 SVG；
 * - 图片只接受 data:image/png|jpeg|gif|webp;base64，避免远程图片泄露浏览行为；
 * - 导出的 TXT / DOCX 不写入作者、设备、路径等元数据，只包含用户自己的正文。
 */

import { downloadBlob, sanitizeFilename, base64ToBytes } from './utils.js';

const ALLOWED_TAGS = new Set([
  'P', 'BR', 'DIV', 'H1', 'H2', 'H3', 'H4',
  'UL', 'OL', 'LI', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL',
  'BLOCKQUOTE', 'PRE', 'CODE', 'KBD', 'SAMP', 'A', 'IMG', 'HR', 'SPAN',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH'
]);

// 这些标签连同内部内容一起丢弃；其余未知标签只拆壳保留文本
const BLOCKED_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT', 'EMBED',
  'LINK', 'META', 'BASE', 'SVG', 'TEMPLATE', 'FORM', 'INPUT', 'BUTTON',
  'TEXTAREA', 'SELECT', 'OPTION', 'VIDEO', 'AUDIO', 'SOURCE', 'CANVAS', 'NOSCRIPT'
]);

const IMAGE_DATA_URL = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

/** 是否为允许内嵌的图片地址 */
export function isAllowedImageDataUrl(value) {
  return typeof value === 'string' && IMAGE_DATA_URL.test(value.trim());
}

/**
 * 笔记里允许保留的链接：外链只放行 http(s) / mailto；
 * 本扩展自己的 PDF 阅读页（带页码的深链）也放行，其余 chrome-extension: 地址一律拒绝。
 */
export function isAllowedNoteLink(href, extensionId = '') {
  const value = String(href || '').trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === 'mailto:') return true;
    if (url.protocol === 'https:' || url.protocol === 'http:') return /^https?:\/\//i.test(value);
    if (url.protocol !== 'chrome-extension:') return false;
    const id = String(extensionId || (typeof chrome !== 'undefined' ? chrome.runtime?.id : '') || '');
    if (!id || url.host !== id) return false;
    return url.pathname === '/src/reader/reader.html';
  } catch {
    return false;
  }
}

/** 递归清洗节点，返回可插入文档的安全节点 */
function cleanNode(node, doc) {
  if (node.nodeType === Node.TEXT_NODE) return doc.createTextNode(node.nodeValue);
  if (node.nodeType !== Node.ELEMENT_NODE) return null;

  const tag = node.tagName;
  if (BLOCKED_TAGS.has(tag)) return null;

  const children = [];
  for (const child of Array.from(node.childNodes)) {
    const cleaned = cleanNode(child, doc);
    if (cleaned) children.push(cleaned);
  }

  // 未知标签：拆掉外壳保留内容，例如 Word 粘贴带来的 <o:p>
  if (!ALLOWED_TAGS.has(tag)) {
    const fragment = doc.createDocumentFragment();
    children.forEach((child) => fragment.appendChild(child));
    return fragment;
  }

  if (tag === 'IMG') {
    const src = (node.getAttribute('src') || '').trim();
    if (!isAllowedImageDataUrl(src)) return null;
    const image = doc.createElement('img');
    image.setAttribute('src', src);
    const alt = (node.getAttribute('alt') || '').trim().slice(0, 200);
    if (alt) image.setAttribute('alt', alt);
    return image;
  }

  const out = doc.createElement(tag);
  if (tag === 'A') {
    const href = (node.getAttribute('href') || '').trim();
    // 链接地址被过滤掉时必须拆掉外壳只留文字：
    // 留下没有 href 的 <a> 会显示成“看起来像链接、点不动”的假链接
    if (!isAllowedNoteLink(href)) {
      const fragment = doc.createDocumentFragment();
      children.forEach((child) => fragment.appendChild(child));
      return fragment;
    }
    out.setAttribute('href', href);
    out.setAttribute('target', '_blank');
    out.setAttribute('rel', 'noopener noreferrer');
  }
  children.forEach((child) => out.appendChild(child));
  return out;
}

const PLAIN_URL = /^(?:https?:\/\/|www\.)[^\s<>"']+$/i;

function escapeHtmlText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

/**
 * 纯文本里粘进来的网址：转成可点的链接，显示文字保持用户粘贴的原样，
 * 这样笔记里看到的是 www.example.com，而不是对方网页的标题。
 */
export function linkifyPlainUrl(text) {
  const raw = String(text ?? '').trim();
  if (!PLAIN_URL.test(raw)) return '';
  const href = /^www\./i.test(raw) ? `https://${raw}` : raw;
  if (!isAllowedNoteLink(href)) return '';
  return `<a href="${escapeHtmlText(href)}" target="_blank" rel="noopener noreferrer">${escapeHtmlText(raw)}</a>`;
}

/**
 * 从网页复制来的链接，可见文字常常只有标题（“某某网”），粘贴后看不出它指向哪里。
 * 这里在文字后面补上真实地址；文字本身已经是网址时保持不变。
 */
export function revealLinkAddress(html) {
  if (!html || !html.includes('<a ')) return html;
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  doc.querySelectorAll('a[href]').forEach((anchor) => {
    const href = String(anchor.getAttribute('href') || '').trim();
    const text = (anchor.textContent || '').trim();
    if (!/^https?:\/\//i.test(href)) return;
    if (!text || text.includes(href)) return;
    anchor.append(doc.createTextNode(`（${href}）`));
  });
  return doc.body.innerHTML;
}

/** 清洗富文本 HTML，返回可安全写入编辑器 / 导出文件的字符串 */
export function sanitizeNoteHtml(html) {
  if (!html) return '';
  // 在不加载资源的模板中解析备份与剪贴板内容，清洗前不接触活动文档。
  const template = document.createElement('template');
  template.innerHTML = String(html);
  const doc = template.content.ownerDocument;
  const output = doc.createElement('div');
  for (const child of template.content.childNodes) {
    const cleaned = cleanNode(child, doc);
    if (cleaned) output.appendChild(cleaned);
  }
  return output.innerHTML;
}

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI',
  'BLOCKQUOTE', 'PRE', 'TABLE', 'TR', 'SECTION', 'ARTICLE', 'HR'
]);

/**
 * 富文本转纯文本，供预览、搜索与 TXT 导出使用。
 * options.codeIndent 给代码块加缩进、options.quoteMark 给引用加 > 前缀：
 * TXT 没有格式，只能靠缩进和符号把代码、引用和正文区分开。
 */
export function htmlToPlainText(html, options = {}) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  const codeIndent = typeof options.codeIndent === 'string' ? options.codeIndent : '';
  const quoteMark = options.quoteMark === true;
  const keepLinks = options.keepLinks === true;

  const walk = (node, list = null) => {
    let out = '';
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue;
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = child.tagName;
      if (tag === 'BR') {
        out += '\n';
        continue;
      }
      if (tag === 'IMG') {
        const alt = child.getAttribute('alt');
        // 截图单独占一行：笔记里的截图多夹在步骤文字中间，挤在同一行会让 TXT 导出难以阅读
        out += `\n${alt ? `[图片：${alt}]` : '[图片]'}\n`;
        continue;
      }
      if (tag === 'PRE' && codeIndent) {
        // 代码块前后各空一行，每行缩进，和正文一眼分得开
        const lines = prePlainText(child).replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').split('\n');
        out += `\n${lines.map((line) => `${codeIndent}${line}`).join('\n')}\n\n`;
        continue;
      }
      if (tag === 'BLOCKQUOTE' && quoteMark) {
        const text = walk(child, list).replace(/^\n+|\n+$/g, '');
        if (text) out += `\n${text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')}\n\n`;
        continue;
      }
      if (tag === 'A' && keepLinks) {
        // 纯文本里链接只剩文字就断了，把地址补在括号里
        const href = String(child.getAttribute('href') || '').trim();
        const text = walk(child, list);
        out += href && isAllowedNoteLink(href) && !text.includes(href) ? `${text} (${href})` : text;
        continue;
      }
      // 每层列表单独计数：嵌套列表的序号不能接着外层的编号往下排
      if (tag === 'UL' || tag === 'OL') {
        out += walk(child, { ordered: tag === 'OL', index: 0 });
        out += '\n';
        continue;
      }
      if (tag === 'LI') {
        if (list?.ordered) {
          list.index += 1;
          out += `${list.index}. `;
        } else {
          out += '• ';
        }
      }
      out += walk(child, list);
      // 相邻单元格必须分隔，否则 a、b 两格会粘成 "ab"，搜索和 TXT 导出都对不上
      if (tag === 'TD' || tag === 'TH') out += ' ';
      if (BLOCK_TAGS.has(tag)) out += '\n';
    }
    return out;
  };

  return walk(doc.body)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 生成导出用的文件名（不含扩展名） */
function noteBaseName(note) {
  const fallback = '未命名笔记';
  return sanitizeFilename(exportTitle(note) || fallback, fallback);
}

/** 自动取的标题会带省略号，导出时去掉，免得标题和文件名看着像被截断 */
function exportTitle(note) {
  return String(note?.title || '').trim().replace(/…+$/, '').trim();
}

/** 标题本来就是正文首行时，导出的正文前面不要再重复一遍 */
function titleEchoesBody(title, plainText) {
  if (!title) return false;
  const first = String(plainText || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
  return Boolean(first) && (first === title || first.startsWith(title));
}

/** 打开系统保存对话框；不支持或被策略拒绝时退回浏览器下载 */
async function chooseTarget({ suggestedName, mime, extension, description }) {
  if (typeof window === 'undefined' || typeof window.showSaveFilePicker !== 'function') {
    return { mode: 'download' };
  }
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName,
      types: [{ description, accept: { [mime]: [extension] } }]
    });
    return { mode: 'picker', handle };
  } catch (error) {
    // 用户主动取消：直接结束，不再触发下载
    if (error?.name === 'AbortError') return { mode: 'cancelled' };
    return { mode: 'download' };
  }
}

/** 把内容写入已选择的目标 */
async function writeTarget(target, data, filename, mime) {
  if (target.mode === 'cancelled') return { status: 'cancelled' };
  if (target.mode === 'picker') {
    const writable = await target.handle.createWritable();
    await writable.write(data);
    await writable.close();
    return { status: 'saved-picker' };
  }
  const parts = [typeof data === 'string' ? data : data];
  downloadBlob(filename, parts, mime);
  return { status: 'saved-download' };
}

/* ------------------------------------------------------------------ */
/* TXT                                                                 */
/* ------------------------------------------------------------------ */

function buildTxt(note) {
  const title = exportTitle(note);
  // 先清洗再转文本：避免脚本内容被当作正文导出，远程图片也不会混进 TXT
  const body = htmlToPlainText(sanitizeNoteHtml(note?.html || ''), {
    codeIndent: '    ',
    quoteMark: true,
    keepLinks: true
  });
  const heading = title && !titleEchoesBody(title, body) ? `${title}\n\n` : '';
  // 开头写 BOM：Windows 记事本、Excel 这类老工具不会把中文认成乱码
  return `\uFEFF${heading}${body}\n`;
}

export async function exportNoteAsTxt(note) {
  const filename = `${noteBaseName(note)}.txt`;
  const content = buildTxt(note);
  const target = await chooseTarget({
    suggestedName: filename,
    mime: 'text/plain',
    extension: '.txt',
    description: '纯文本文件'
  });
  return writeTarget(target, content, filename, 'text/plain;charset=utf-8');
}

/* ------------------------------------------------------------------ */
/* DOCX                                                                */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let j = 0; j < 8; j += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 以 store 模式打包 zip（无需压缩库），日期固定为 1980-01-01，避免写入本机时间 */
function zipStore(entries) {
  const encoder = new TextEncoder();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, 0, true);
    localView.setUint16(12, 0x21, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    localChunks.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0x21, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralChunks.push(central);

    offset += local.length + data.length;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);

  const total = offset + centralSize + end.length;
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, end]) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

function escapeXml(value) {
  return String(value)
    // XML 1.0 只允许 #x9 / #xA / #xD 三个控制字符，其余会让 document.xml 变成非法 XML
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function runProperties(fmt = {}) {
  const props = [];
  if (fmt.bold) props.push('<w:b/>');
  if (fmt.italic) props.push('<w:i/>');
  if (fmt.underline) props.push('<w:u w:val="single"/>');
  if (fmt.code) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
  if (fmt.size) props.push(`<w:sz w:val="${fmt.size}"/><w:szCs w:val="${fmt.size}"/>`);
  return props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
}

function run(text, fmt = {}) {
  const parts = String(text ?? '').split('\n');
  const body = parts
    .map((part, index) => {
      const br = index > 0 ? '<w:br/>' : '';
      return part ? `${br}<w:t xml:space="preserve">${escapeXml(part)}</w:t>` : br;
    })
    .join('');
  return `<w:r>${runProperties(fmt)}${body}</w:r>`;
}

function paragraph(runs, options = {}) {
  const props = [`<w:spacing w:after="${options.spacingAfter ?? 120}" w:line="300" w:lineRule="auto"/>`];
  if (options.indent) props.push(`<w:ind w:left="${options.indent}"/>`);
  return `<w:p><w:pPr>${props.join('')}</w:pPr>${runs.join('')}</w:p>`;
}

function imageSize(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({
      width: image.naturalWidth || image.width,
      height: image.naturalHeight || image.height
    });
    image.onerror = () => reject(new Error('图片读取失败'));
    image.src = src;
  });
}

/** 预先读取正文中的图片，分配关系 ID 与媒体文件名 */
async function prepareImages(container) {
  const map = new Map();
  for (const image of Array.from(container.querySelectorAll('img'))) {
    const src = (image.getAttribute('src') || '').trim();
    if (!isAllowedImageDataUrl(src)) {
      image.remove();
      continue;
    }
    if (map.has(src)) continue;
    const match = /^data:(image\/[a-z+]+);base64,/i.exec(src);
    const bytes = base64ToBytes(src);
    const size = await imageSize(src).catch(() => null);
    if (!match || !bytes || !size || !size.width || !size.height) {
      image.remove();
      continue;
    }
    const mime = match[1].toLowerCase();
    const ext = mime === 'image/jpeg' || mime === 'image/jpg' ? 'jpeg' : mime.split('/')[1];
    const index = map.size + 1;
    map.set(src, {
      bytes,
      ext,
      width: size.width,
      height: size.height,
      relId: `rIdImg${index}`,
      fileName: `image${index}.${ext}`
    });
  }
  return map;
}

const EMU_PER_INCH = 914400;
const MAX_IMAGE_EMU = 6 * EMU_PER_INCH;
/**
 * A4 正文区高约 9.69in（297mm 减上下各 1in 页边距）。
 * 手机截图多是 9:20 的长图，只限宽度会算出 13in 以上的高度：既超出正文区被 Word
 * 裁掉，又会一张占满一页，七张截图的笔记轻松膨胀到十几页。
 * 高度上限取正文区的一半（4.6in），一页能放两张截图，正文也能跟着图片排。
 */
const MAX_IMAGE_HEIGHT_EMU = 4.6 * EMU_PER_INCH;

/**
 * 按 96 DPI 把像素换算成 EMU，并压进宽高上限（保持原始比例）。
 * 单独导出便于单测覆盖长截图、横图、超大图等边界。
 */
export function fitImageSize(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return { cx: 0, cy: 0 };
  const ratio = h / w;
  let cx = Math.min((w / 96) * EMU_PER_INCH, MAX_IMAGE_EMU);
  let cy = cx * ratio;
  if (cy > MAX_IMAGE_HEIGHT_EMU) {
    cy = MAX_IMAGE_HEIGHT_EMU;
    cx = cy / ratio;
  }
  return { cx: Math.round(cx), cy: Math.round(cy) };
}

function imageParagraph(info, id) {
  const { cx: width, cy: height } = fitImageSize(info.width, info.height);
  return `<w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${width}" cy="${height}"/><wp:docPr id="${id}" name="Picture ${id}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${escapeXml(info.fileName)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${info.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function hasBlockChild(node) {
  return Array.from(node.children).some((child) => BLOCK_TAGS.has(child.tagName));
}

/**
 * 代码块转纯文本：Chrome 在 <pre> 里按回车生成的是 <br>，
 * 直接读 textContent 会把多行代码粘成一行，导出的 Word 里就只剩一整段。
 */
function prePlainText(node) {
  let out = '';
  const walk = (parent) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue;
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (child.tagName === 'BR') {
        out += '\n';
        continue;
      }
      walk(child);
      if (BLOCK_TAGS.has(child.tagName)) out += '\n';
    }
  };
  walk(node);
  return out.replace(/\u00a0/g, ' ').replace(/\n+$/, '');
}

/**
 * 按文档顺序收集行内内容。
 * 不能只把图片塞进单独的数组最后统一输出：笔记里的截图常常夹在步骤文字中间，
 * 那样会让所有截图堆到段落末尾，正文和图片的先后关系全乱。
 * 这里用 parts 记录文字与图片的原始顺序，交给上层按顺序拆分段落。
 */
function collectInline(node, fmt, parts, options = {}) {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = child.nodeValue.replace(/\s+/g, ' ');
      if (text) parts.push({ run: run(text, fmt) });
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = child.tagName;
    if (tag === 'BR') {
      parts.push({ run: '<w:r><w:br/></w:r>' });
      continue;
    }
    if (tag === 'IMG') {
      parts.push({ image: child });
      continue;
    }
    if (options.skipLists && (tag === 'UL' || tag === 'OL')) continue;
    const next = { ...fmt };
    if (tag === 'STRONG' || tag === 'B') next.bold = true;
    else if (tag === 'EM' || tag === 'I') next.italic = true;
    else if (tag === 'U') next.underline = true;
    else if (tag === 'CODE' || tag === 'KBD' || tag === 'SAMP') next.code = true;
    else if (tag === 'A') next.underline = true;
    collectInline(child, next, parts, options);
  }
}

function pushImageNode(image, output, context) {
  const info = context.images.get((image.getAttribute('src') || '').trim());
  if (!info) return;
  context.imageId += 1;
  output.push(imageParagraph(info, context.imageId));
}

function pushInlineParagraph(node, output, context, options = {}) {
  const parts = [];
  // 透传 options，让 skipLists 等控制项继续下沉到子节点
  collectInline(node, options.format || {}, parts, options);
  if (options.prefix) parts.unshift({ run: run(options.prefix, options.format || {}) });

  // 文字攒成一段，遇到图片就先落段再插图，保证导出顺序与笔记一致
  let pending = [];
  const flushText = () => {
    if (!pending.length) return;
    output.push(paragraph(pending, { indent: options.indent, spacingAfter: options.spacingAfter }));
    pending = [];
  };
  for (const part of parts) {
    if (part.image) {
      flushText();
      pushImageNode(part.image, output, context);
    } else if (part.run) {
      pending.push(part.run);
    }
  }
  flushText();
}

function pushHeading(node, tag, output, context) {
  const sizes = { H1: 32, H2: 28, H3: 24, H4: 22 };
  pushInlineParagraph(node, output, context, {
    format: { bold: true, size: sizes[tag] || 24 },
    spacingAfter: 160
  });
}

function pushList(list, ordered, output, context, level = 0) {
  let index = 1;
  for (const item of Array.from(list.children)) {
    if (item.tagName !== 'LI') continue;
    // 列表项自身只输出当前层级文字，嵌套列表在下方递归处理，
    // 否则子列表文字会被当作本项内容重复导出一次
    pushInlineParagraph(item, output, context, {
      prefix: ordered ? `${index}. ` : '• ',
      indent: 420 + level * 300,
      skipLists: true
    });
    for (const child of Array.from(item.children)) {
      if (child.tagName === 'UL') pushList(child, false, output, context, level + 1);
      else if (child.tagName === 'OL') pushList(child, true, output, context, level + 1);
    }
    index += 1;
  }
}

function walkBlocks(parent, output, context) {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue.replace(/\s+/g, ' ');
      if (text.trim()) output.push(paragraph([run(text)]));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = node.tagName;
    if (tag === 'IMG') {
      pushImageNode(node, output, context);
      continue;
    }
    if (tag === 'BR') continue;
    if (tag === 'HR') {
      output.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="999999"/></w:pBdr></w:pPr></w:p>');
      continue;
    }
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4') {
      pushHeading(node, tag, output, context);
      continue;
    }
    if (tag === 'UL' || tag === 'OL') {
      pushList(node, tag === 'OL', output, context);
      continue;
    }
    if (tag === 'BLOCKQUOTE') {
      pushInlineParagraph(node, output, context, {
        format: { italic: true },
        indent: 420,
        spacingAfter: 160
      });
      continue;
    }
    if (tag === 'PRE') {
      output.push(paragraph([run(prePlainText(node), { code: true })], { spacingAfter: 160 }));
      continue;
    }
    if (tag === 'TABLE') {
      for (const row of Array.from(node.querySelectorAll('tr'))) {
        const cells = Array.from(row.children).map((cell) => cell.textContent.replace(/\s+/g, ' ').trim());
        if (!cells.some(Boolean)) continue;
        output.push(paragraph([run(cells.join('  |  '))], { spacingAfter: 80 }));
      }
      continue;
    }
    if (hasBlockChild(node)) {
      walkBlocks(node, output, context);
      continue;
    }
    pushInlineParagraph(node, output, context);
  }
}

async function buildDocx(note) {
  const container = document.createElement('div');
  container.innerHTML = sanitizeNoteHtml(note?.html || '');
  const images = await prepareImages(container);
  const context = { images, imageId: 0 };
  const blocks = [];

  const title = exportTitle(note);
  const plain = htmlToPlainText(container.innerHTML);
  if (title && !titleEchoesBody(title, plain)) {
    blocks.push(paragraph([run(title, { bold: true, size: 32 })], { spacingAfter: 240 }));
  }
  walkBlocks(container, blocks, context);
  if (!blocks.length) blocks.push(paragraph([run('（无正文）', { italic: true })]));

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"` +
    ` xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"` +
    ` xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"` +
    ` xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"` +
    ` xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<w:body>${blocks.join('')}` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>` +
    `</w:body></w:document>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Default Extension="jpeg" ContentType="image/jpeg"/>` +
    `<Default Extension="png" ContentType="image/png"/>` +
    `<Default Extension="gif" ContentType="image/gif"/>` +
    `<Default Extension="webp" ContentType="image/webp"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`;

  const imageList = Array.from(images.values());
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    imageList
      .map((info) => `<Relationship Id="${info.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${info.fileName}"/>`)
      .join('') +
    `</Relationships>`;

  // 带上默认样式：中文按等线、西文按 Calibri，公式里的数学斜体也能落到有字形的字体上
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults><w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="等线" w:cs="Calibri"/>` +
    `<w:sz w:val="22"/><w:szCs w:val="22"/>` +
    `</w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>` +
    `</w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
    `</w:styles>`;

  const encoder = new TextEncoder();
  const files = [
    { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
    { name: '_rels/.rels', data: encoder.encode(rootRels) },
    { name: 'word/document.xml', data: encoder.encode(documentXml) },
    { name: 'word/styles.xml', data: encoder.encode(stylesXml) },
    { name: 'word/_rels/document.xml.rels', data: encoder.encode(documentRels) },
    ...imageList.map((info) => ({ name: `word/media/${info.fileName}`, data: info.bytes }))
  ];

  return zipStore(files);
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export async function exportNoteAsDocx(note) {
  const filename = `${noteBaseName(note)}.docx`;
  // 先弹出保存对话框，保证 showSaveFilePicker 仍在用户点击手势内；
  // 生成文档（读取图片尺寸）放到选择目标之后执行。
  const target = await chooseTarget({
    suggestedName: filename,
    mime: DOCX_MIME,
    extension: '.docx',
    description: 'Word 文档'
  });
  if (target.mode === 'cancelled') return { status: 'cancelled' };
  const bytes = await buildDocx(note);
  return writeTarget(target, bytes, filename, DOCX_MIME);
}

/* ------------------------------------------------------------------ */
/* PDF（走系统打印，另存为 PDF 时可自选路径）                          */
/* ------------------------------------------------------------------ */

const PRINT_CSS =
  `@page{size:A4;margin:18mm}` +
  `*{box-sizing:border-box}` +
  `body{margin:0;color:#1f2328;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei","PingFang SC",Arial,sans-serif;font-size:14px;line-height:1.75;word-break:break-word}` +
  `.doc-title{margin:0 0 18px;font-size:24px;line-height:1.4;padding-bottom:10px;border-bottom:1px solid #d1d9e0}` +
  `h1,h2,h3,h4{line-height:1.4;margin:20px 0 10px}` +
  `p{margin:0 0 10px}` +
  `ul,ol{margin:0 0 10px;padding-left:24px}` +
  `li{margin:2px 0}` +
  `blockquote{margin:12px 0;padding:8px 14px;border-left:3px solid #d1d9e0;color:#57606a}` +
  `pre{margin:12px 0;padding:10px 12px;border:1px solid #d1d9e0;border-radius:6px;background:#f6f8fa;font-family:Consolas,"Courier New",monospace;font-size:12px;white-space:pre-wrap}` +
  `code{font-family:Consolas,"Courier New",monospace;font-size:12px;background:#f6f8fa;padding:1px 4px;border-radius:4px}` +
  `pre code{padding:0;background:none}` +
  `table{border-collapse:collapse;width:100%;margin:12px 0}` +
  `td,th{border:1px solid #d1d9e0;padding:6px 8px;text-align:left;vertical-align:top}` +
  // 与 Word 保持同一套尺寸：长截图最高 120mm，一页放得下两张，不会跨页被切
  `img{max-width:100%;max-height:120mm;height:auto}` +
  `a{color:#0969da;text-decoration:none}` +
  `@media print{body{font-size:12pt}.doc-title{font-size:20pt}img{break-inside:avoid;page-break-inside:avoid}}`;

/** 打印文档的标题、样式与正文；标签页打印与隐藏 iframe 打印共用同一份结构 */
export function buildPrintDocument(note) {
  const title = exportTitle(note) || '未命名笔记';
  const body = sanitizeNoteHtml(note?.html || '');
  const echo = titleEchoesBody(exportTitle(note), htmlToPlainText(body));
  return {
    title,
    css: PRINT_CSS,
    bodyHtml: (note?.title && !echo ? `<h1 class="doc-title">${escapeXml(title)}</h1>` : '') + `<article>${body}</article>`
  };
}

function buildPrintHtml(note) {
  const { title, css, bodyHtml } = buildPrintDocument(note);
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<title>${escapeXml(title)}</title><style>${css}</style></head><body>${bodyHtml}</body></html>`;
}

/** 打印内容的临时存储键：笔记本写入，打印页读取后清空 */
export const PRINT_PAYLOAD_KEY = 'notebook:print-payload';

/**
 * 在隐藏 iframe 里打印。
 * 仅在拿不到 chrome.tabs（例如非扩展环境）时兜底：扩展弹窗一旦失去焦点就会被
 * 浏览器销毁，打印预览还没出来页面就没了，所以正式路径走独立标签页。
 */
function printInHiddenFrame(note) {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    iframe.srcdoc = buildPrintHtml(note);

    const cleanup = () => {
      if (iframe.parentNode) iframe.remove();
    };

    iframe.onload = () => {
      try {
        const win = iframe.contentWindow;
        win.focus();
        win.addEventListener('afterprint', cleanup, { once: true });
        win.print();
        setTimeout(cleanup, 60000);
        resolve({ status: 'print' });
      } catch (error) {
        cleanup();
        reject(error);
      }
    };

    document.body.appendChild(iframe);
  });
}

/**
 * 导出 PDF：把笔记交给独立标签页渲染后打印，用户选「另存为 PDF」即可。
 * 不在弹窗里直接打印，原因见 printInHiddenFrame 的说明。
 */
export async function exportNoteAsPdf(note) {
  const snapshot = { title: String(note?.title || ''), html: String(note?.html || '') };
  const canOpenTab = typeof chrome !== 'undefined' &&
    chrome?.tabs?.create && chrome?.storage?.session && chrome?.runtime?.getURL;
  if (!canOpenTab) return printInHiddenFrame(snapshot);

  try {
    await chrome.storage.session.set({ [PRINT_PAYLOAD_KEY]: snapshot });
  } catch {
    // storage.session 有配额上限，超限时给出可操作的提示，而不是统一的“导出失败”
    throw new Error('笔记内容过大，无法准备打印页；请先导出 Word 或 TXT');
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL('src/popup/print.html') });
  return { status: 'print' };
}

/* ------------------------------------------------------------------ */
/* 整库备份 / 恢复（JSON）                                             */
/* ------------------------------------------------------------------ */

const BACKUP_KIND = 'rulebox-notebook-backup';
const BACKUP_VERSION = 1;
const MAX_BACKUP_BYTES = 60 * 1024 * 1024;
const MAX_BACKUP_NOTES = 5000;
const MAX_BACKUP_TITLE = 200;

/** 备份文件名带日期，便于用户在多台设备间区分版本 */
function backupDateStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

/**
 * 导出整库备份。
 * 文件只包含笔记正文与时间，不写入作者、设备、浏览器、路径等任何环境信息；
 * 用户换设备或重装浏览器后，可在笔记本侧栏直接导入这份 JSON。
 */
export async function exportNotebookBackup(notes) {
  const list = Array.isArray(notes) ? notes : [];
  // 导出与导入使用同一套上限，避免生成一份自己都导不回来的备份
  if (list.length > MAX_BACKUP_NOTES) {
    throw new Error(`笔记数量超过 ${MAX_BACKUP_NOTES} 条，无法一次备份`);
  }

  const filename = `RuleBox-笔记备份-${backupDateStamp()}.json`;
  // 先弹保存对话框，序列化放到之后，保证仍在用户点击手势内
  const target = await chooseTarget({
    suggestedName: filename,
    mime: 'application/json',
    extension: '.json',
    description: 'JSON 备份文件'
  });
  if (target.mode === 'cancelled') return { status: 'cancelled' };

  const payload = {
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    notes: list.map((note) => ({
      id: String(note?.id || ''),
      title: String(note?.title || ''),
      html: String(note?.html || ''),
      createdAt: Number(note?.createdAt) || 0,
      updatedAt: Number(note?.updatedAt) || 0
    }))
  };

  const json = JSON.stringify(payload);
  if (new TextEncoder().encode(json).length > MAX_BACKUP_BYTES) {
    throw new Error('备份内容超过 60MB，无法一次备份');
  }
  return writeTarget(target, json, filename, 'application/json');
}

/**
 * 校验并解析备份文件，返回清洗后的笔记数组。
 * - 正文统一重新清洗，防止备份文件被篡改成脚本注入载体；
 * - 文本由清洗后的正文重新生成，避免 title / text 与正文不一致；
 * - 格式不符时抛出可读错误，由界面提示用户。
 */
export function parseNotebookBackup(text) {
  // Windows 记事本保存的 UTF-8 文件可能带 BOM，先去掉，否则 JSON.parse 会直接失败
  const raw = String(text || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) throw new Error('备份文件是空的');
  if (raw.length > MAX_BACKUP_BYTES) throw new Error('备份文件超过 60MB，暂不支持导入');
  // 与导出侧保持同一口径：上限按 UTF-8 字节数算，中文正文不能按 UTF-16 字符数放宽
  if (new TextEncoder().encode(raw).length > MAX_BACKUP_BYTES) {
    throw new Error('备份文件超过 60MB，暂不支持导入');
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error('不是有效的 JSON 备份文件');
  }

  // 兼容完整备份对象与用户自己整理的笔记数组
  if (!Array.isArray(payload)) {
    if (payload?.kind && payload.kind !== BACKUP_KIND) {
      throw new Error('不是 RuleBox 笔记备份文件');
    }
    if (Number(payload?.version) > BACKUP_VERSION) {
      throw new Error('备份文件版本过高，请先更新扩展');
    }
  }
  const list = Array.isArray(payload) ? payload : payload?.notes;
  if (!Array.isArray(list)) throw new Error('备份文件里没有笔记数据');
  if (list.length > MAX_BACKUP_NOTES) throw new Error(`笔记数量超过 ${MAX_BACKUP_NOTES} 条`);

  const now = Date.now();
  const notes = [];
  let skipped = 0;

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      skipped += 1;
      continue;
    }
    const html = sanitizeNoteHtml(typeof item.html === 'string' ? item.html : '');
    const plain = htmlToPlainText(html);
    const title = String(item.title || '').trim().slice(0, MAX_BACKUP_TITLE);
    // 只剩 <div><br></div> 这类空壳结构、既没有正文也没有标题的条目，导入后是空笔记，直接跳过
    if (!plain && !title) {
      skipped += 1;
      continue;
    }
    const rawCreated = Number(item.createdAt);
    const rawUpdated = Number(item.updatedAt);
    // 时间戳收敛到现在：Infinity、未来时间会让列表排序和“已保存”时间显示异常
    const createdAt = Number.isFinite(rawCreated) && rawCreated > 0
      ? Math.min(rawCreated, now)
      : now;
    const updatedAt = Number.isFinite(rawUpdated) && rawUpdated > 0
      ? Math.min(rawUpdated, now)
      : createdAt;
    notes.push({
      id: typeof item.id === 'string' ? item.id.trim().slice(0, 80) : '',
      title,
      html,
      text: plain,
      createdAt,
      updatedAt
    });
  }

  if (!notes.length) throw new Error('没有可导入的有效笔记');
  return { notes, skipped };
}
