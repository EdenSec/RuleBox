/**
 * 笔记本面板
 *
 * 定位：浏览网页时随手记知识点，内容只保存在本机 IndexedDB，不发起任何网络请求。
 * 交互：头部按钮打开覆盖层，左侧是笔记列表（搜索、切换），右侧是阅读区；
 *       默认只读，点「编辑」后进入编辑模式，支持粘贴/上传图片、格式化、撤销重做、
 *       Ctrl+S 保存，以及导出 TXT / Word / PDF。
 * 防丢失：编辑中的内容会定期写入草稿表。浏览器弹窗被点击外部关闭时，
 *       下次打开会自动恢复草稿，避免未保存内容直接消失。
 *
 * 安全约束：
 * - 正文统一走 sanitizeNoteHtml 清洗后再落库，导出与重新打开都不会带回脚本、远程图片。
 * - 图片只接受本地选择的位图，压缩后转成 data URL，不引用外部链接。
 * - 不读取、不写入任何设备、账号、路径信息；导出元数据只包含用户正文。
 */

import { el, uid, debounce, formatTime, truncate } from '../core/utils.js';
import { searchNotes } from '../core/search.js';
import { icon } from './icons.js';
import { openImageViewer } from './image-viewer.js';
import { toast, confirmDialog } from './components.js';
import {
  listNotes,
  putNote,
  deleteNote,
  saveDraft,
  getDraft,
  clearDraft
} from '../core/notebook-store.js';
import {
  sanitizeNoteHtml,
  htmlToPlainText,
  exportNoteAsTxt,
  exportNoteAsDocx,
  exportNoteAsPdf,
  exportNotebookBackup,
  parseNotebookBackup,
  linkifyPlainUrl,
  revealLinkAddress
} from '../core/notebook-export.js';
import { buildReaderPath } from '../core/reader-model.js';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_WIDTH = 1400;
const MAX_IMAGE_HEIGHT = 2000;
/** 备份文件上限：防止误选超大文件把页面卡死 */
const MAX_BACKUP_FILE_BYTES = 60 * 1024 * 1024;
/** 压缩阈值：低于这个体积且无需缩放时保留原图，避免反复转码损失清晰度 */
const COMPRESS_THRESHOLD = 900 * 1024;
/** GIF 在阈值内保留原始数据，否则动画会丢失 */
const GIF_KEEP_BYTES = 1.5 * 1024 * 1024;
/** 草稿写入间隔：弹窗随时可能被浏览器关闭，间隔不能太长 */
const DRAFT_DELAY = 600;

function emptyNote() {
  return { id: '', title: '', html: '', text: '', createdAt: 0, updatedAt: 0 };
}

/**
 * 判断链接是不是本扩展的对照阅读页。
 * 笔记里的原文出处由阅读页生成，点击后要回到同一个阅读页，
 * 不能交给浏览器当普通地址处理（扩展页地址会被拦下，表现为点了没反应）。
 */
function isReaderLink(href) {
  try {
    const url = new URL(String(href || ''));
    if (url.protocol !== 'chrome-extension:') return false;
    const id = String(chrome?.runtime?.id || '');
    return Boolean(id) && url.host === id && url.pathname === '/src/reader/reader.html';
  } catch {
    return false;
  }
}

/** 直接指向 PDF 的链接：点击时转成对照阅读，避免落到浏览器内置阅读器 */
function isPdfLink(href) {
  const value = String(href || '');
  if (!/^https?:\/\//i.test(value)) return false;
  return /\.pdf(?:[?#]|$)/i.test(value);
}

/** 笔记本里点链接的统一出口：PDF 与阅读页深链都走对照阅读，其余按普通链接打开 */
function openNoteLink(href) {
  let target = String(href || '').trim();
  if (!target) return;
  if (isPdfLink(target)) {
    try {
      target = chrome.runtime.getURL(buildReaderPath({ src: target }));
    } catch {
      return;
    }
  }
  if (chrome?.tabs?.create) void chrome.tabs.create({ url: target });
  else window.open(target, '_blank', 'noopener');
}

/** 悬停说明链接去向，避免“看起来能点却不知道点去哪” */
function noteLinkHint(href) {
  if (isReaderLink(href)) return '在对照阅读中打开，可回到原文页码';
  if (isPdfLink(href)) return '这篇 PDF 会在对照阅读中打开';
  return '';
}

/** 给阅读态里的链接补上去向说明；只改提示，不改正文与保存内容 */
function decorateNoteLinks(root) {
  if (!root) return;
  root.querySelectorAll('a[href]').forEach((anchor) => {
    const hint = noteLinkHint(anchor.getAttribute('href'));
    if (hint) anchor.title = hint;
  });
}

export function createNotebook() {
  let built = false;
  let overlay = null;
  let shell = null;
  let listEl = null;
  let countEl = null;
  let searchInput = null;
  let titleInput = null;
  let editor = null;
  let placeholderEl = null;
  let charsEl = null;
  let statusEl = null;
  let saveButton = null;
  let deleteButton = null;
  let exportButton = null;
  let exportMenu = null;
  let editButton = null;
  let readButton = null;
  let toolbar = null;
  let fileInput = null;
  let editorWrap = null;
  let restoreInput = null;
  let searchDebounce = null;

  let notes = [];
  let current = emptyNote();
  let dirty = false;
  let saving = false;
  let editVersion = 0;
  let editorGeneration = 0;
  let keyword = '';
  let savedRange = null;
  /** 当前是否处于编辑模式；默认阅读模式，避免误触键盘直接改内容 */
  let editing = false;
  /** 草稿写入定时器 */
  let draftTimer = null;
  /** 打开笔记本前的焦点，关闭后归还给触发按钮 */
  let lastFocused = null;
  /** 持久化存储权限只申请一次，失败不打扰用户 */
  let persistTried = false;

  /* ------------------------------------------------------------------ */
  /* 构建界面                                                            */
  /* ------------------------------------------------------------------ */

  function iconButton(name, title, onClick, extraClass = '') {
    const button = el('button', {
      className: `rb-btn rb-btn--ghost rb-btn--icon${extraClass ? ` ${extraClass}` : ''}`,
      attrs: { type: 'button', title, 'aria-label': title }
    }, [icon(name)]);
    button.addEventListener('click', onClick);
    return button;
  }

  function toolButton(label, title, command, value, className = '') {
    const button = el('button', {
      className: `rb-note-tool${className ? ` ${className}` : ''}`,
      text: label,
      attrs: { type: 'button', title, 'aria-label': title, 'aria-pressed': 'false' }
    });
    button.dataset.command = command;
    button.dataset.value = value || '';
    // 阻止默认行为，避免点击工具栏时编辑器失焦；同时记录点击前的真实选区，
    // 否则会沿用陈旧选区，导致加粗/斜体等命令作用在错误的位置（表现为“点了没反应”）
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      rememberSelection();
    });
    button.addEventListener('click', () => {
      editor.focus();
      restoreSelection();
      const blockTag = command === 'formatBlock'
        ? String(value || '').replace(/[<>]/g, '').toUpperCase()
        : '';
      const listCommand = command === 'insertUnorderedList' || command === 'insertOrderedList';
      const headingCommand = Boolean(blockTag) && blockTag !== 'PRE';
      const anchorNode = window.getSelection()?.anchorNode || null;
      const codeBlock = closestBlock(anchorNode, new Set(['PRE']));
      const listBlock = closestBlock(anchorNode, new Set(['UL', 'OL']));
      const headingBlock = closestBlock(anchorNode, new Set(['H1', 'H2', 'H3', 'H4']));

      // 代码块内点列表 / 标题：就地转换代码块，保留内容，不再把光标甩到代码块外面。
      // 这样 •、1.、</>、H 四个块级格式在同一个位置可以互相切换，不会出现“点了没反应”或跳走。
      if (codeBlock) {
        if (listCommand) {
          convertBlockFormat(codeBlock, command === 'insertOrderedList' ? 'OL' : 'UL');
          return;
        }
        if (headingCommand) {
          convertBlockFormat(codeBlock, blockTag);
          return;
        }
        if (blockTag === 'PRE') {
          // 再点一次代码块：就地转回普通段落，内容保留、光标不跳走，形成真正的开关
          convertBlockFormat(codeBlock, 'DIV');
          return;
        }
      }

      // 列表 / 标题里点代码块：整块转成代码块，每行一条，避免生成 <pre><ul> 这种嵌套
      if (blockTag === 'PRE' && listBlock) {
        convertBlockFormat(listBlock, 'PRE');
        return;
      }
      if (blockTag === 'PRE' && headingBlock) {
        convertBlockFormat(headingBlock, 'PRE');
        return;
      }
      // 标题里点列表：直接把标题内容转成列表，避免浏览器生成 <h2><ul> 或 <div><ul> 这类多余嵌套
      if (listCommand && headingBlock) {
        convertBlockFormat(headingBlock, command === 'insertOrderedList' ? 'OL' : 'UL');
        return;
      }
      // 列表类型切换：浏览器在边界光标下会把列表拆成两段（只剩当前项变格式），
      // 这里整块转换，保证圆点列表和数字列表互换时所有条目一起变。
      // 同一种列表再点一次＝取消列表，回到普通段落，行为和标题按钮保持一致。
      if (listCommand && listBlock) {
        const target = command === 'insertOrderedList' ? 'OL' : 'UL';
        convertBlockFormat(listBlock, listBlock.tagName === target ? 'DIV' : target);
        return;
      }

      if (headingCommand) {
        // 列表里点标题：先取消列表，否则会生成 <h2><ul> 这样的嵌套
        if (listBlock) {
          document.execCommand(listBlock.tagName === 'UL' ? 'insertUnorderedList' : 'insertOrderedList', false, null);
        }
      }
      if (blockTag) {
        let current = '';
        try {
          current = String(document.queryCommandValue('formatBlock') || '').replace(/[<>]/g, '').toUpperCase();
        } catch {
          current = '';
        }
        const inside = closestBlock(window.getSelection()?.anchorNode, new Set([blockTag]));
        // 再次点击同一格式视为退出：代码块插入新段落，标题恢复为正文
        if (current === blockTag || inside) {
          if (blockTag === 'PRE') {
            const pre = closestBlock(window.getSelection()?.anchorNode, new Set(['PRE']));
            if (pre) exitCodeBlock(pre);
            return;
          }
          document.execCommand('formatBlock', false, '<div>');
          markDirty();
          syncToolbarState();
          return;
        }
      }
      document.execCommand(command, false, value);
      if (blockTag === 'PRE') {
        // 在列表里插入代码块时，Chrome 会生成 <pre><ul>…</ul></pre> 这种嵌套结构，
        // 立刻压平成纯代码文本，并把光标放回代码块末尾
        const pre = closestBlock(window.getSelection()?.anchorNode, new Set(['PRE']));
        if (pre) {
          if (normalizeCodeBlock(pre)) placeCaretIn(pre, false);
          // 代码块后面固定留一行普通段落，用户可以直接点过去写正文，不用先想办法退出
          ensureParagraphAfter(pre);
        }
      }
      markDirty();
      syncToolbarState();
      if (blockTag === 'PRE') {
        toast('代码块已插入：在空行上再按一次回车，或按 Esc / Ctrl+Enter，就能回到正文', 'info', 3800);
      }
    });
    return button;
  }

  /** 从光标节点向上查找指定块级标签，用于判断当前是否在代码块 / 标题里 */
  function closestBlock(node, tags) {
    if (!node || !editor.contains(node)) return null;
    let nodeEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (nodeEl && nodeEl !== editor) {
      if (nodeEl.nodeType === Node.ELEMENT_NODE && tags.has(nodeEl.tagName)) return nodeEl;
      nodeEl = nodeEl.parentElement;
    }
    return null;
  }

  /** 找到直接挂在编辑器下的顶层块，避免段落插进引用、列表等嵌套结构里 */
  function topLevelBlock(node) {
    let block = node;
    while (block && block.parentElement && block.parentElement !== editor) {
      block = block.parentElement;
    }
    return block && block.parentElement === editor ? block : null;
  }

  /** 普通段落（div / p）才算“代码块外面”，其余块级元素继续落光标仍会被困在里面 */
  function isPlainParagraph(node) {
    return Boolean(node) && (node.tagName === 'DIV' || node.tagName === 'P');
  }

  /** 代码块下方补一行普通段落：紧邻的不是普通段落就补一行，保证代码块外面始终有点得进去的位置 */
  function ensureParagraphAfter(pre) {
    const block = topLevelBlock(pre);
    if (!block) return null;
    let next = block.nextElementSibling;
    if (!isPlainParagraph(next)) {
      next = document.createElement('div');
      next.appendChild(document.createElement('br'));
      block.after(next);
    }
    return next;
  }

  /** 代码块上方补一行普通段落：紧邻的不是普通段落就补一行，按上方向键也能回到正文 */
  function ensureParagraphBefore(pre) {
    const block = topLevelBlock(pre);
    if (!block) return null;
    let previous = block.previousElementSibling;
    if (!isPlainParagraph(previous)) {
      previous = document.createElement('div');
      previous.appendChild(document.createElement('br'));
      block.before(previous);
    }
    return previous;
  }

  /**
   * 找出“以这个代码块收尾”的顶层块。
   * 粘贴进来的代码块经常被包成 <div><pre>…</pre></div>，此时顶层块虽然是 div，
   * 光标点进去仍会落到 pre 里面，所以不能把这种包装层当成“可以写正文的普通段落”。
   * 代码块后面还有真内容（文字、图片、别的块）时返回 null，表示光标天然落在代码块外面。
   */
  function topLevelBlockEndingWithPre(pre) {
    let node = pre;
    while (node && node !== editor) {
      for (let sibling = node.nextSibling; sibling; sibling = sibling.nextSibling) {
        if (sibling.nodeType === Node.TEXT_NODE) {
          if (sibling.nodeValue.trim()) return null;
          continue;
        }
        if (sibling.nodeType !== Node.ELEMENT_NODE) return null;
        if (sibling.tagName === 'BR') continue;
        // 空的包装 div 不算内容，会一并被当成“代码块还在收尾”
        if (!sibling.textContent.trim() && !sibling.querySelector('img')) continue;
        return null;
      }
      if (node.parentElement === editor) return node;
      node = node.parentElement;
    }
    return null;
  }

  /**
   * 正文末尾补一行普通段落。
   * 笔记以代码块 / 列表 / 标题 / 图片收尾时，编辑器下方的留白点下去会把光标塞回最后一个块里，
   * 用户会以为“出不去、只能继续当代码写”。补一行空段落，留白就永远有落点。
   */
  function ensureTrailingParagraph() {
    const last = editor.lastElementChild;
    if (!last || isPlainParagraph(last)) return last;
    const paragraph = document.createElement('div');
    paragraph.appendChild(document.createElement('br'));
    last.after(paragraph);
    return paragraph;
  }

  /** 代码块内只承载代码：列表、标题等块级标签属于外面的正文结构 */
  const CODE_BLOCK_TAGS = new Set([
    'DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'UL', 'OL', 'LI', 'BLOCKQUOTE', 'TABLE', 'HR', 'PRE'
  ]);

  /**
   * 压平单个代码块里的块级结构，返回是否改动。
   * Chrome 在列表里执行「代码块」会生成 <pre><ul>…</ul></pre>，之后块级命令会继续
   * 作用在 pre 内部，表现为“在代码块外面点列表，结果又插到了代码块里”。
   * 这里把代码块内的块级节点压平成代码文本，保留内容、去掉冲突的排版结构。
   */
  function normalizeCodeBlock(pre) {
    const hasBlockChild = Array.from(pre.children).some((child) => CODE_BLOCK_TAGS.has(child.tagName));
    if (!hasBlockChild) return false;

    const fragment = document.createDocumentFragment();
    let hasContent = false;
    const pushLine = (text) => {
      if (!text) return;
      if (hasContent) fragment.appendChild(document.createTextNode('\n'));
      fragment.appendChild(document.createTextNode(text));
      hasContent = true;
    };

    for (const child of Array.from(pre.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (!child.nodeValue) continue;
        fragment.appendChild(document.createTextNode(child.nodeValue));
        hasContent = true;
      } else if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      } else if (child.tagName === 'UL' || child.tagName === 'OL') {
        pushLine(Array.from(child.querySelectorAll('li')).map((item) => item.textContent).join('\n'));
      } else if (child.tagName === 'BR') {
        fragment.appendChild(document.createElement('br'));
      } else if (CODE_BLOCK_TAGS.has(child.tagName)) {
        pushLine(child.textContent);
      } else {
        // 行内元素和图片原样保留，避免清理排版结构时误删用户内容
        fragment.appendChild(child);
        hasContent = true;
      }
    }
    pre.replaceChildren(fragment);
    return true;
  }

  /** 遍历修正全部代码块，返回是否发生了改动，便于调用方同步内存中的 HTML */
  function normalizeCodeBlocks(root) {
    let changed = false;
    for (const pre of Array.from(root.querySelectorAll('pre'))) {
      if (normalizeCodeBlock(pre)) changed = true;
    }
    return changed;
  }

  /**
   * 把一个块里的内容按“行”取出来：文本里的换行、<br>、列表项、嵌套块都算换行。
   * 转换格式时用行来重建结构，避免把多行代码揉成一行，也避免把列表项粘在一起。
   */
  function blockTextLines(block, { trimTrailing = true } = {}) {
    let out = '';
    const walk = (node) => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          out += child.nodeValue;
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const tag = child.tagName;
        if (tag === 'BR') {
          out += '\n';
        } else if (tag === 'IMG') {
          // 图片不参与文本转换，由调用方单独搬运
          continue;
        } else if (CODE_BLOCK_TAGS.has(tag)) {
          walk(child);
          out += '\n';
        } else {
          walk(child);
        }
      }
    };
    walk(block);

    const lines = out.replace(/\r\n?/g, '\n').split('\n');
    // 结构标签会在末尾留下额外换行，去掉尾部空行，避免转换后多一行空白
    if (trimTrailing) {
      while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop();
    }
    return lines.length ? lines : [''];
  }

  /**
   * 光标是否停在代码块最后一行、且这一行是空行。
   * Chrome 在 <pre> 里按回车生成的是 <br>，所以不能只看 textContent；
   * 空行要靠“按行展开”的结果判断，再保留最后一行空行时按回车才算“退出代码块”。
   */
  function isCaretOnBlankLastLine(pre) {
    const lines = blockTextLines(pre, { trimTrailing: false });
    if (lines.length < 2) return false;
    if (lines[lines.length - 1].trim()) return false;
    return lines.slice(0, -1).some((line) => line.trim());
  }

  /** 退出代码块时去掉末尾空行，避免每按一次回车就在代码块里留下一条空白代码行 */
  function trimTrailingBlankLines(pre) {
    let changed = false;
    for (let guard = 0; guard < 200; guard += 1) {
      const last = pre.lastChild;
      if (!last) break;
      if (last.nodeType === Node.TEXT_NODE) {
        const value = last.nodeValue;
        const trimmed = value.replace(/[ \t\u00a0]+$/, '');
        if (trimmed.endsWith('\n')) {
          const stripped = trimmed.slice(0, -1);
          if (stripped) last.nodeValue = stripped;
          else last.remove();
          changed = true;
          continue;
        }
        if (trimmed !== value) {
          last.nodeValue = trimmed;
          changed = true;
        }
        break;
      }
      if (last.nodeType !== Node.ELEMENT_NODE) break;
      if (last.tagName === 'BR') {
        last.remove();
        changed = true;
        continue;
      }
      if (last.tagName === 'IMG') break;
      // 空的行块（Chrome 稍微不同的结构下会生成 div/p）一起清掉，有文字就停下
      if (CODE_BLOCK_TAGS.has(last.tagName) && !last.textContent.trim() && !last.querySelector('img')) {
        last.remove();
        changed = true;
        continue;
      }
      break;
    }
    return changed;
  }

  /**
   * 就地转换块级格式：代码块、圆点列表、数字列表、标题之间互相切换。
   * target 取 'UL' | 'OL' | 'PRE' | 'H2' 等标题标签；内容按行迁移，图片搬到新块后面，避免丢失。
   */
  function convertBlockFormat(block, target) {
    if (!block || !block.isConnected) return;
    const lines = blockTextLines(block);
    const images = Array.from(block.querySelectorAll('img')).map((img) => img.cloneNode(true));

    let replacement = null;
    let caretNode = null;

    if (target === 'UL' || target === 'OL') {
      replacement = document.createElement(target);
      lines.forEach((line) => {
        const item = document.createElement('li');
        if (line) {
          item.textContent = line;
        } else {
          item.appendChild(document.createElement('br'));
        }
        replacement.appendChild(item);
      });
      caretNode = replacement.lastElementChild || replacement;
    } else if (target === 'PRE') {
      replacement = document.createElement('pre');
      replacement.textContent = lines.join('\n');
      caretNode = replacement;
    } else {
      replacement = document.createElement(target);
      lines.forEach((line, index) => {
        if (index > 0) replacement.appendChild(document.createElement('br'));
        if (line) replacement.appendChild(document.createTextNode(line));
      });
      if (!replacement.firstChild) replacement.appendChild(document.createElement('br'));
      caretNode = replacement;
    }

    block.replaceWith(replacement);

    if (images.length) {
      const holder = document.createElement('div');
      images.forEach((img) => holder.appendChild(img));
      replacement.after(holder);
    }

    // 转换后仍然保证下方有一行普通段落，光标不会又被锁在块里
    ensureParagraphAfter(replacement);
    placeCaretAtEnd(caretNode);
    markDirty();
    syncToolbarState();
  }

  /**
   * 给每个代码块补上可点击的普通段落，并保证正文末尾也是普通段落。
   * 打开笔记、粘贴、恢复草稿、点击正文留白后都要跑一次，
   * 否则用户会遇到“看起来外面有位置、光标却还在代码块里”的情况。
   * 返回是否补出过节点，便于调用方同步内存中的 HTML。
   */
  function ensureCodeBlockNeighbors() {
    let changed = false;
    for (const pre of Array.from(editor.querySelectorAll('pre'))) {
      // 代码块被 <div> 包住时，包装层看起来是普通段落，实际上光标进去仍会落在 pre 里，
      // 所以按“以代码块收尾的顶层块”判断，在它后面单独补一行
      const block = topLevelBlockEndingWithPre(pre);
      if (!block || isPlainParagraph(block.nextElementSibling)) continue;
      const paragraph = document.createElement('div');
      paragraph.appendChild(document.createElement('br'));
      block.after(paragraph);
      changed = true;
    }
    const last = editor.lastElementChild;
    if (last && !isPlainParagraph(last)) {
      ensureTrailingParagraph();
      changed = true;
    }
    return changed;
  }

  /** 把光标放到某个块的开始或结尾，并同步缓存选区，工具栏状态随之一致 */
  function placeCaretIn(node, atStart) {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(Boolean(atStart));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    savedRange = range.cloneRange();
    node.scrollIntoView({ block: 'nearest' });
  }

  /**
   * 把光标放到某个块的内容末尾。
   * 直接 selectNodeContents 落在元素边界上，浏览器会把它当成“块外”，
   * 后续块级命令容易把列表拆成两段；优先定位到最后一个文本节点末尾更稳。
   */
  function placeCaretAtEnd(node) {
    let target = null;
    const walk = (parent) => {
      for (const child of Array.from(parent.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (child.nodeValue.trim()) target = child;
        } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName !== 'IMG') {
          walk(child);
        }
      }
    };
    if (node) walk(node);
    if (!target) {
      placeCaretIn(node, false);
      return;
    }
    editor.focus();
    const range = document.createRange();
    range.setStart(target, target.nodeValue.length);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    savedRange = range.cloneRange();
    if (node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
  }

  /** 退出代码块：光标移到代码块后面的普通段落，代码内容保持原样 */
  function exitCodeBlock(pre) {
    // 空代码块没有任何保留价值，退出时一并删掉，避免留下点不进去的空块
    const empty = !pre.textContent.trim() && !pre.querySelector('img');
    const trimmed = empty ? false : trimTrailingBlankLines(pre);
    const nextBefore = topLevelBlock(pre)?.nextElementSibling || null;
    const paragraph = ensureParagraphAfter(pre);
    if (empty) pre.remove();
    if (paragraph) placeCaretIn(paragraph, true);
    // 只有真正删掉空代码块、补出新段落或清掉末尾空行才算内容变化；
    // 单纯把光标移出代码块不应该把笔记标记成未保存
    if (empty || trimmed || nextBefore !== paragraph) markDirty();
    syncToolbarState();
  }

  /** 判断光标是否贴在块的开头或结尾，用于代码块边界的方向键跳出 */
  function isCaretAtBlockEdge(range, block, edge) {
    const probe = document.createRange();
    probe.selectNodeContents(block);
    try {
      if (edge === 'start') {
        probe.setEnd(range.startContainer, range.startOffset);
      } else {
        probe.setStart(range.endContainer, range.endOffset);
      }
    } catch {
      return false;
    }
    return probe.toString().length === 0;
  }

  /**
   * 编辑器内的键盘处理，目标是“随时能离开代码块去写正文”：
   * - 最后一行空行再按一次回车：退出代码块（和常见的代码块编辑器一致）；
   * - Ctrl / Cmd + Enter：随时退出；
   * - 最后一行按向下 / 向右、第一行按向上 / 向左：光标回到普通段落；
   * - Tab：代码块内缩进两个空格，方便贴缩进代码。
   */
  function handleEditorKeydown(event) {
    if (!editing || event.isComposing || event.altKey) return;
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    const pre = closestBlock(range.startContainer, new Set(['PRE']));
    if (!pre) return;

    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      // 拦在本编辑器内：否则会冒泡到面板的 Tab 焦点循环，光标直接被甩到工具栏
      event.preventDefault();
      event.stopPropagation();
      document.execCommand('insertText', false, '  ');
      markDirty();
      return;
    }

    if (event.key === 'Enter') {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        exitCodeBlock(pre);
        return;
      }
      // 普通回车：最后一行是空行时退出代码块，否则保持换行（Shift+Enter 永远只换行）
      if (!event.shiftKey && !event.repeat && range.collapsed &&
        isCaretAtBlockEdge(range, pre, 'end') && isCaretOnBlankLastLine(pre)) {
        event.preventDefault();
        exitCodeBlock(pre);
      }
      return;
    }

    const forwardKey = event.key === 'ArrowDown' || event.key === 'ArrowRight';
    const backwardKey = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
    if (!forwardKey && !backwardKey) return;
    if (!range.collapsed) return;

    const atEnd = forwardKey && isCaretAtBlockEdge(range, pre, 'end');
    const atStart = backwardKey && isCaretAtBlockEdge(range, pre, 'start');
    if (!atEnd && !atStart) return;

    event.preventDefault();
    if (atEnd) {
      exitCodeBlock(pre);
      return;
    }
    const previousBefore = topLevelBlock(pre)?.previousElementSibling || null;
    const paragraph = ensureParagraphBefore(pre);
    if (paragraph) placeCaretIn(paragraph, false);
    // 只有补出新的普通段落才改变内容，避免仅移动光标就变成“未保存”
    if (previousBefore !== paragraph) markDirty();
    syncToolbarState();
  }

  /** 让工具栏按钮跟随光标处的格式状态，避免用户不知道当前是否已加粗、是否在列表里 */
  function syncToolbarState() {
    if (!toolbar || toolbar.hidden) return;
    const inCodeBlock = Boolean(closestBlock(window.getSelection()?.anchorNode, new Set(['PRE'])));
    for (const button of toolbar.querySelectorAll('.rb-note-tool[data-command]')) {
      const command = button.dataset.command;
      let active = false;
      try {
        if (command === 'undo' || command === 'redo') {
          button.disabled = !document.queryCommandEnabled(command);
          continue;
        }
        if (command === 'formatBlock') {
          const target = button.dataset.value.replace(/[<>]/g, '').toUpperCase();
          if (inCodeBlock) {
            // 代码块里只认代码块这一种块级格式，避免 • 和 </> 同时高亮、状态互相打架
            active = target === 'PRE';
          } else {
            const current = String(document.queryCommandValue('formatBlock') || '').toUpperCase();
            active = current === target;
          }
        } else if (command === 'insertUnorderedList' || command === 'insertOrderedList') {
          active = !inCodeBlock && document.queryCommandState(command);
        } else {
          active = document.queryCommandState(command);
        }
      } catch {
        active = false;
      }
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function menuItem(title, desc, onClick) {
    const item = el('button', {
      className: 'rb-note-menu-item',
      attrs: { type: 'button', role: 'menuitem' }
    }, [
      el('span', { className: 'rb-note-menu-title', text: title }),
      el('span', { className: 'rb-note-menu-desc', text: desc })
    ]);
    item.addEventListener('click', onClick);
    return item;
  }

  function build() {
    if (built) return;
    built = true;

    searchInput = el('input', {
      className: 'rb-input rb-note-search-input',
      attrs: {
        type: 'search',
        placeholder: '多个关键词用空格分隔',
        title: '搜索标题和正文，回车打开首条结果',
        'aria-label': '搜索笔记',
        autocomplete: 'off',
        spellcheck: 'false'
      }
    });
    listEl = el('div', { className: 'rb-note-list' });
    countEl = el('span', { className: 'rb-note-count', text: '0 条笔记' });

    const newButton = el('button', {
      className: 'rb-btn rb-btn--primary rb-note-new',
      attrs: { type: 'button' }
    }, [icon('plus'), el('span', { text: '新建笔记' })]);
    newButton.addEventListener('click', () => void createNew());

    const backupButton = el('button', {
      className: 'rb-note-foot-btn',
      attrs: { type: 'button', title: '把全部笔记备份为 JSON 文件', 'aria-label': '备份全部笔记' }
    }, [icon('download'), el('span', { text: '备份' })]);
    backupButton.addEventListener('click', () => void backupAll());

    const restoreButton = el('button', {
      className: 'rb-note-foot-btn',
      attrs: { type: 'button', title: '从 JSON 备份文件恢复笔记', 'aria-label': '恢复笔记备份' }
    }, [icon('upload'), el('span', { text: '恢复' })]);
    restoreButton.addEventListener('click', () => restoreInput.click());

    restoreInput = el('input', {
      className: 'rb-note-file',
      attrs: { type: 'file', accept: 'application/json,.json', 'aria-hidden': 'true', tabindex: '-1' }
    });
    restoreInput.addEventListener('change', () => void handleRestoreFile());

    const sidebar = el('aside', { className: 'rb-note-sidebar' }, [
      el('div', { className: 'rb-note-sidebar-head' }, [
        el('span', { className: 'rb-note-brand' }, [icon('book'), el('span', { text: '笔记本' })]),
        iconButton('close', '关闭笔记本', () => void close())
      ]),
      newButton,
      el('div', { className: 'rb-note-search' }, [icon('search'), searchInput]),
      listEl,
      el('div', { className: 'rb-note-sidebar-foot' }, [
        el('div', { className: 'rb-note-foot-actions' }, [backupButton, restoreButton, restoreInput]),
        countEl
      ])
    ]);

    titleInput = el('input', {
      className: 'rb-note-title',
      attrs: {
        type: 'text',
        placeholder: '标题（可留空，自动取正文首行）',
        'aria-label': '笔记标题',
        autocomplete: 'off',
        spellcheck: 'false'
      }
    });

    editor = el('div', {
      className: 'rb-note-editor',
      attrs: {
        contenteditable: 'false',
        tabindex: '0',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-readonly': 'true',
        'aria-label': '笔记正文',
        spellcheck: 'true'
      }
    });
    placeholderEl = el('div', {
      className: 'rb-note-placeholder',
      text: '从左侧选择一条笔记，或点「新建笔记」开始记录'
    });

    fileInput = el('input', {
      className: 'rb-note-file',
      attrs: { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: 'true' }
    });

    const imageButton = el('button', {
      className: 'rb-note-tool rb-note-tool--wide',
      text: '图片',
      attrs: { type: 'button', title: '插入图片（也可直接粘贴）', 'aria-label': '插入图片' }
    });
    imageButton.addEventListener('mousedown', () => rememberSelection());
    imageButton.addEventListener('click', () => fileInput.click());

    toolbar = el('div', {
      className: 'rb-note-toolbar',
      attrs: { role: 'toolbar', 'aria-label': '编辑工具' }
    }, [
      toolButton('↶', '撤销（Ctrl+Z）', 'undo'),
      toolButton('↷', '重做（Ctrl+Shift+Z）', 'redo'),
      toolButton('B', '加粗', 'bold', null, 'rb-note-tool--bold'),
      toolButton('I', '斜体', 'italic', null, 'rb-note-tool--italic'),
      toolButton('U', '下划线', 'underline', null, 'rb-note-tool--underline'),
      toolButton('H', '小标题（按 Esc 恢复正文）', 'formatBlock', '<h2>'),
      toolButton('•', '无序列表', 'insertUnorderedList'),
      toolButton('1.', '有序列表', 'insertOrderedList'),
      toolButton('</>', '代码块（空行再按回车、Esc/Ctrl+Enter 或点代码块下方空白退出；Tab 缩进两格）', 'formatBlock', '<pre>', 'rb-note-tool--wide'),
      imageButton
    ]);
    toolbar.hidden = true;

    saveButton = el('button', {
      className: 'rb-btn rb-btn--primary rb-btn--sm',
      attrs: { type: 'button', title: '保存（Ctrl+S）', 'aria-label': '保存笔记' }
    }, [icon('check'), el('span', { className: 'rb-note-btn-label', text: '保存' })]);
    saveButton.addEventListener('click', () => void save());

    editButton = el('button', {
      className: 'rb-btn rb-btn--primary rb-btn--sm',
      attrs: { type: 'button', title: '编辑这条笔记', 'aria-label': '编辑这条笔记' }
    }, [icon('edit'), el('span', { className: 'rb-note-btn-label', text: '编辑' })]);
    editButton.addEventListener('click', () => startEditing());

    readButton = iconButton('eye', '完成编辑，回到阅读模式', () => void finishEditing());

    deleteButton = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--danger rb-btn--icon',
      attrs: { type: 'button', title: '删除这条笔记', 'aria-label': '删除这条笔记' }
    }, [icon('trash')]);
    deleteButton.hidden = true;
    deleteButton.addEventListener('click', () => void removeCurrent());

    exportButton = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--sm',
      attrs: {
        type: 'button',
        title: '导出笔记',
        'aria-label': '导出笔记',
        'aria-haspopup': 'menu',
        'aria-expanded': 'false'
      }
    }, [icon('download'), el('span', { className: 'rb-note-btn-label', text: '导出' })]);
    exportButton.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleExportMenu();
    });

    exportMenu = el('div', {
      className: 'rb-note-menu',
      attrs: { role: 'menu', 'aria-label': '导出格式', hidden: 'true' }
    }, [
      menuItem('导出为 TXT', '纯文本，保留换行', () => void runExport('txt')),
      menuItem('导出为 Word（.docx）', '保留标题、列表与图片', () => void runExport('docx')),
      menuItem('导出为 PDF', '在打印窗口选择“另存为 PDF”', () => void runExport('pdf'))
    ]);

    const backButton = el('button', {
      className: 'rb-btn rb-btn--ghost rb-note-back',
      text: '←',
      attrs: { type: 'button', title: '返回笔记列表', 'aria-label': '返回笔记列表' }
    });
    backButton.addEventListener('click', () => shell.classList.remove('is-detail'));

    const head = el('div', { className: 'rb-note-head' }, [
      backButton,
      titleInput,
      el('div', { className: 'rb-note-head-actions' }, [
        deleteButton,
        el('div', { className: 'rb-note-export' }, [exportButton, exportMenu]),
        readButton,
        editButton,
        saveButton,
        iconButton('close', '关闭笔记本', () => void close())
      ])
    ]);

    charsEl = el('span', { className: 'rb-note-chars', text: '0 字' });
    statusEl = el('span', { className: 'rb-note-state', text: '新笔记' });

    editorWrap = el('div', { className: 'rb-note-editor-wrap' }, [editor, placeholderEl, fileInput]);

    const main = el('section', { className: 'rb-note-main' }, [
      head,
      toolbar,
      editorWrap,
      el('div', { className: 'rb-note-status' }, [charsEl, statusEl])
    ]);

    shell = el('div', { className: 'rb-note-shell is-read' }, [sidebar, main]);
    overlay = el('div', {
      className: 'rb-note-overlay',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '笔记本', hidden: 'true' }
    }, [shell]);

    document.body.appendChild(overlay);
    bindEvents();
    setMode(false);
  }

  /* ------------------------------------------------------------------ */
  /* 事件                                                                */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    searchDebounce = debounce(() => {
      keyword = searchInput.value.trim().toLowerCase();
      renderList();
    }, 120);
    searchInput.addEventListener('input', searchDebounce);
    searchInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      searchDebounce.cancel();
      keyword = searchInput.value.trim().toLowerCase();
      renderList();
      listEl.querySelector('.rb-note-item')?.click();
    });

    titleInput.addEventListener('input', markDirty);
    editor.addEventListener('input', markDirty);
    // 代码块边界的方向键与 Ctrl+Enter 需要单独处理，否则光标会被困在代码块里
    editor.addEventListener('keydown', handleEditorKeydown);

    // 点图片就地打开查看器：缩放、旋转、同篇笔记内翻图、划词复制与翻译都在里面
    editor.addEventListener('click', (event) => {
      const target = event.target;
      const image = target instanceof Element ? target.closest('img') : null;
      if (!image || !editor.contains(image)) return;
      // 编辑模式下保留原生行为：先选中这张图，关掉查看器后按 Delete 仍可删掉它
      if (!editing) event.preventDefault();
      openNoteImage(image);
    });

    // 点击链接：编辑时按住 Ctrl / Cmd 再点才跳转，阅读模式直接打开。
    // PDF 与阅读页深链统一交给 openNoteLink，转成对照阅读而不是浏览器内置阅读器。
    editor.addEventListener('click', (event) => {
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!anchor || !editor.contains(anchor)) return;
      if (editing && !(event.ctrlKey || event.metaKey)) return;
      const href = String(anchor.getAttribute('href') || '').trim();
      if (!isReaderLink(href) && !/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      event.stopPropagation();
      openNoteLink(href);
    });

    // 点击兜底：光标落在代码块里、而点击位置在代码块下边缘以外时，主动退出去。
    // 粘贴来的代码块常被包成 <div><pre>…</pre></div>，浏览器会把落点吸附回 pre 末尾，
    // 只靠“末尾补普通段落”覆盖不到这种情况，必须在点击后按实际光标位置再判一次。
    editor.addEventListener('click', (event) => {
      if (!editing || event.clientY <= 0) return;
      const selection = window.getSelection();
      if (!selection || !selection.rangeCount) return;
      const pre = closestBlock(selection.getRangeAt(0).startContainer, new Set(['PRE']));
      if (pre) {
        if (event.clientY >= pre.getBoundingClientRect().bottom) exitCodeBlock(pre);
        return;
      }
      if (event.target !== editor) return;
      const last = editor.lastElementChild;
      if (!last) return;
      // 只处理“点在最后一个块下面”的情况，点正文上方的留白仍按浏览器默认落到开头
      if (event.clientY < last.getBoundingClientRect().bottom) return;
      const paragraph = ensureTrailingParagraph();
      if (!paragraph) return;
      // 包装层里还藏着代码块时不能按“普通段落末尾”落光标，否则又会钻进 pre
      const nestedPre = paragraph.querySelector('pre');
      if (nestedPre) {
        exitCodeBlock(nestedPre);
        return;
      }
      // 空段落把光标放在开头（末尾的占位 <br> 之后输入会多出一行空行）
      if (paragraph.textContent.trim()) placeCaretAtEnd(paragraph);
      else placeCaretIn(paragraph, true);
    });

    // 粘贴：图片优先，其次清洗后的 HTML；纯文本交给浏览器默认行为
    editor.addEventListener('paste', (event) => {
      if (!editing) return;
      const data = event.clipboardData;
      if (!data) return;

      const images = Array.from(data.files || []).filter((file) => file.type.startsWith('image/'));
      if (images.length) {
        event.preventDefault();
        const range = currentRange();
        void insertImages(images, range);
        return;
      }

      insertTransferText(event, data, currentRange());
    });

    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (!files.length) return;
      void insertImages(files, savedRange);
    });

    // 点击面板空白处收起导出菜单
    overlay.addEventListener('click', (event) => {
      if (!exportMenu.hidden && !event.target.closest('.rb-note-export')) hideExportMenu();
    });

    // 焦点离开菜单（Tab 走远或点击别处）时自动收起，避免菜单一直浮在工具栏上
    exportMenu.addEventListener('focusout', (event) => {
      if (!exportMenu.contains(event.relatedTarget)) hideExportMenu();
    });

    // 保留笔记内部的原生拖动排序，外部拖入的富文本走粘贴清洗流程。
    let internalDrag = false;
    editor.addEventListener('dragstart', () => { internalDrag = true; });
    editor.addEventListener('dragend', () => { internalDrag = false; });

    // 拖拽图片：拦住默认的文件跳转，交给编辑器插入
    editorWrap.addEventListener('dragover', (event) => {
      if (!editing || !isFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      editorWrap.classList.add('is-dragover');
    });
    editorWrap.addEventListener('dragleave', (event) => {
      if (!editorWrap.contains(event.relatedTarget)) editorWrap.classList.remove('is-dragover');
    });
    editorWrap.addEventListener('drop', (event) => {
      if (!editing || !event.dataTransfer) return;
      if (!isFileDrag(event.dataTransfer)) {
        if (internalDrag) return;
        const range = rangeFromPoint(event.clientX, event.clientY);
        insertTransferText(event, event.dataTransfer, range);
        return;
      }
      event.preventDefault();
      editorWrap.classList.remove('is-dragover');
      const files = imageFilesFrom(event.dataTransfer);
      if (!files.length) {
        toast('仅支持拖入 PNG、JPG、WEBP、GIF 图片', 'warn', 2400);
        return;
      }
      void insertImages(files, rangeFromPoint(event.clientX, event.clientY));
    });

    // 拖到面板其他位置时阻止浏览器直接打开文件
    overlay.addEventListener('dragover', (event) => {
      if (isFileDrag(event.dataTransfer)) event.preventDefault();
    });
    overlay.addEventListener('drop', (event) => {
      if (isFileDrag(event.dataTransfer)) event.preventDefault();
    });

    overlay.addEventListener('keydown', handleOverlayKeydown);

    // 弹窗随时会被浏览器关闭：失焦、切后台、卸载前都把草稿落库
    window.addEventListener('blur', flushDraft);
    window.addEventListener('pagehide', flushDraft);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushDraft();
    });

    // 实时记录编辑器内的选区：工具栏命令、粘贴、插图都依赖 savedRange，
    // 若只在进入编辑时记录一次，之后移动光标或选中文字都会失效
    document.addEventListener('selectionchange', () => {
      if (!overlay || overlay.hidden || !editing) return;
      const range = currentRange();
      if (range) savedRange = range;
      syncToolbarState();
    });
  }

  /** 外部富文本先清洗，只有普通纯文本才交给浏览器默认插入。 */
  function insertTransferText(event, data, range) {
    const html = data.getData('text/html');
    const plain = data.getData('text/plain');
    const link = html ? '' : linkifyPlainUrl(plain);
    if (!html && !link) return;
    event.preventDefault();
    const clean = html ? revealLinkAddress(sanitizeNoteHtml(html)) : link;
    // 只有远程图片、过滤掉的样式等内容时也要拦截默认行为。
    if (!clean && !plain) return;
    editor.focus();
    savedRange = range || savedRange;
    restoreSelection();
    if (clean) document.execCommand('insertHTML', false, clean);
    else document.execCommand('insertText', false, plain);
    // 粘贴到代码块时拆平列表、标题等块级结构，避免格式切换失效。
    const pre = closestBlock(window.getSelection()?.anchorNode, new Set(['PRE']));
    if (normalizeCodeBlocks(editor) && pre) placeCaretAtEnd(pre);
    ensureCodeBlockNeighbors();
    markDirty();
  }

  /** 文件拖拽判断：拖入文件时 dataTransfer.types 固定包含 Files */
  function isFileDrag(dataTransfer) {
    return Boolean(dataTransfer && Array.from(dataTransfer.types || []).includes('Files'));
  }

  function imageFilesFrom(dataTransfer) {
    return Array.from(dataTransfer?.files || []).filter((file) => ALLOWED_IMAGE_TYPES.has(file.type));
  }

  /** 拖拽落点所在的光标位置，取不到时退回上次保存的选区 */
  function rangeFromPoint(x, y) {
    let range = null;
    if (typeof document.caretRangeFromPoint === 'function') {
      range = document.caretRangeFromPoint(x, y);
    } else if (typeof document.caretPositionFromPoint === 'function') {
      const position = document.caretPositionFromPoint(x, y);
      if (position) {
        range = document.createRange();
        range.setStart(position.offsetNode, position.offset);
        range.collapse(true);
      }
    }
    if (!range || !editor.contains(range.commonAncestorContainer)) return savedRange;
    return range;
  }

  /** 面板内 Tab 循环，避免焦点跑到被遮住的主界面 */
  function trapFocus(event) {
    const focusables = Array.from(
      overlay.querySelectorAll('button, input, a[href], [contenteditable="true"], [tabindex="0"]')
    ).filter((node) => !node.disabled && node.offsetParent !== null);
    if (!focusables.length) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;

    if (!overlay.contains(active)) {
      event.preventDefault();
      first.focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function handleOverlayKeydown(event) {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();

    if (event.key === 'Tab') {
      trapFocus(event);
      return;
    }
    if (mod && key === 's') {
      event.preventDefault();
      if (editing) void save();
      return;
    }
    // Ctrl+N 被 Chrome 占用（新建窗口，会直接关闭扩展弹窗），改用 Ctrl+Alt+N
    if (mod && event.altKey && key === 'n') {
      event.preventDefault();
      void createNew();
      return;
    }
    if (mod && key === 'f') {
      event.preventDefault();
      // 详情视图下侧栏被隐藏，必须先切回列表视图，否则焦点会落到不可见的搜索框
      showDetail(false);
      searchInput.focus();
      searchInput.select();
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented) return;

    // Esc 分层：先收导出菜单，再清空搜索，最后才关闭笔记本
    if (!exportMenu.hidden) {
      event.preventDefault();
      const focusInsideMenu = exportMenu.contains(document.activeElement);
      hideExportMenu();
      if (focusInsideMenu) exportButton.focus();
      return;
    }
    if (searchInput.value) {
      event.preventDefault();
      searchDebounce?.cancel();
      searchInput.value = '';
      keyword = '';
      renderList();
      searchInput.focus();
      return;
    }
    // 编辑中先处理块级退出：代码块 / 标题里的 Esc 只退出当前格式，不离开编辑模式
    if (editing) {
      const active = document.activeElement;
      // 焦点在标题 / 搜索框时，Esc 不处理代码块，避免用旧选区误判
      const typingInInput = active && active.tagName === 'INPUT';
      if (!typingInInput) {
        const anchor = window.getSelection()?.anchorNode;
        const pre = closestBlock(anchor, new Set(['PRE']));
        if (pre) {
          event.preventDefault();
          exitCodeBlock(pre);
          return;
        }
        const heading = closestBlock(anchor, new Set(['H1', 'H2', 'H3', 'H4']));
        if (heading) {
          event.preventDefault();
          document.execCommand('formatBlock', false, '<div>');
          markDirty();
          syncToolbarState();
          return;
        }
      }
    }
    // 编辑中先退回阅读模式，再按一次才关闭面板
    if (editing) {
      event.preventDefault();
      setMode(false);
      if (!editButton.hidden) editButton.focus();
      return;
    }
    event.preventDefault();
    void close();
  }

  /* ------------------------------------------------------------------ */
  /* 打开 / 关闭 / 加载                                                  */
  /* ------------------------------------------------------------------ */

  async function open({ noteId = '' } = {}) {
    const targetId = String(noteId || '');
    build();
    if (!overlay.hidden) {
      // 面板已打开：刷新列表；带 noteId 时顺便定位到刚存入的笔记
      await refreshList();
      if (targetId) await revealNote(targetId);
      else if (editing) focusEditorEnd();
      return;
    }

    lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    requestPersistentStorage();

    overlay.hidden = false;
    requestAnimationFrame(() => overlay.classList.add('is-open'));

    await refreshList();
    await restoreDraftOrEmpty();
    if (targetId) await revealNote(targetId);
  }

  /**
   * 定位到刚从阅读页存入的笔记，给用户“存进来立刻能看到”的反馈。
   * 手上还有未保存草稿时不覆盖草稿，只刷新列表并提示；搜索过滤隐藏了目标时清掉关键词。
   */
  async function revealNote(noteId) {
    const target = notes.find((note) => note.id === noteId);
    if (!target) return;
    if (editing || dirty) {
      toast('新笔记已保存，当前草稿未覆盖', 'info', 2600);
      return;
    }
    if (keyword && !searchNotes([target], keyword).length) {
      keyword = '';
      if (searchInput) searchInput.value = '';
      renderList();
    }
    if (target.id === current.id) {
      loadNote(target);
    } else {
      await openNote(target);
    }
    showDetail(true);
    renderList();
  }

  async function close() {
    if (!overlay || overlay.hidden) return;
    if (!(await guardUnsaved())) {
      if (editing) focusEditorEnd();
      return;
    }
    flushDraft();
    hideExportMenu();
    overlay.classList.remove('is-open');
    overlay.hidden = true;

    // 关闭后把焦点还给打开笔记本的按钮，键盘用户不会丢失位置
    const target = lastFocused;
    lastFocused = null;
    if (target && document.contains(target)) target.focus();
  }

  /** 申请持久化存储，降低浏览器在空间紧张时清理笔记的概率 */
  function requestPersistentStorage() {
    if (persistTried) return;
    persistTried = true;
    try {
      navigator.storage?.persist?.().catch(() => {});
    } catch {
      // 不支持 Storage API 的浏览器直接忽略，不影响笔记读写
    }
  }

  /**
   * 打开面板时的落点：
   * 1. 有未保存草稿就恢复并进入编辑模式，避免弹窗被关闭后内容消失；
   * 2. 否则不自动打开任何笔记，只展示列表和引导文案，由用户自己选。
   */
  async function restoreDraftOrEmpty() {
    let draft = null;
    try {
      draft = await getDraft();
    } catch {
      draft = null;
    }

    const html = sanitizeNoteHtml(draft?.html || '');
    if (draft && (htmlToPlainText(html) || draft.title)) {
      const saved = draft.noteId ? notes.find((note) => note.id === draft.noteId) : null;
      // 新草稿记录开始编辑时的版本，兼容旧草稿只能按最后写入时间判断。
      const conflict = saved && (draft.baseUpdatedAt !== undefined
        ? saved.updatedAt !== draft.baseUpdatedAt
        : saved.updatedAt > draft.updatedAt);
      // 草稿与已保存内容（含标题）完全相同，说明是保存后残留，直接清掉
      const same = saved &&
        sanitizeNoteHtml(saved.html || '') === html &&
        (saved.title || '') === (draft.title || '');
      if (!same) {
        loadNote({
          id: saved && !conflict ? saved.id : '',
          title: draft.title,
          html,
          text: htmlToPlainText(html),
          createdAt: draft.createdAt || saved?.createdAt || Date.now(),
          updatedAt: saved?.updatedAt || draft.updatedAt || Date.now()
        });
        dirty = true;
        showDetail(true);
        setMode(true, { focus: false });
        toast(draft.noteId && !current.id
          ? '原笔记已更新或删除，已把草稿作为新笔记恢复'
          : '已恢复上次未保存的草稿', 'info', 2600);
        focusEditorEnd();
        return;
      }
      await clearDraftState();
    }

    loadNote(emptyNote());
    showDetail(false);
    setMode(false);
    // 有笔记时把焦点放到列表第一条，方便键盘直接打开
    const firstItem = listEl.querySelector('.rb-note-item');
    (firstItem || searchInput).focus();
  }

  async function createNew() {
    if (!(await guardUnsaved())) return;
    // 先退出编辑态再替换内容，避免可编辑节点被改写后撤销栈把上一条笔记带回新笔记
    setMode(false);
    loadNote(emptyNote());
    showDetail(true);
    setMode(true, { focus: false });
    focusEditorEnd();
  }

  async function openNote(note) {
    if (note.id && note.id === current.id && note.updatedAt === current.updatedAt) {
      showDetail(true);
      return;
    }
    if (!(await guardUnsaved())) return;
    // 先退出编辑态再替换内容，避免可编辑节点被改写后撤销栈把上一条笔记带回新笔记
    setMode(false);
    loadNote(note);
    showDetail(true);
  }

  function loadNote(note) {
    editorGeneration += 1;
    savedRange = null;
    current = {
      id: note.id || '',
      title: note.title || '',
      html: sanitizeNoteHtml(note.html || ''),
      text: note.text || '',
      createdAt: note.createdAt || 0,
      updatedAt: note.updatedAt || 0
    };

    titleInput.value = current.title;
    editor.innerHTML = current.html;
    // 历史笔记里可能残留 <pre><ul> 这类嵌套结构，先拆平再展示，
    // 否则阅读态也会被代码块边框包住列表，编辑时块级命令还会继续往 pre 里塞
    let normalized = normalizeCodeBlocks(editor);
    if (ensureCodeBlockNeighbors()) normalized = true;
    if (normalized) current.html = editor.innerHTML;
    decorateNoteLinks(editor);
    dirty = false;
    deleteButton.hidden = !current.id;
    refreshStatus();
    renderList();
    editor.scrollTop = 0;
  }

  /** 切换列表 / 详情视图（窄屏下决定显示哪一栏） */
  function showDetail(visible) {
    shell.classList.toggle('is-detail', Boolean(visible));
  }

  /** 切换阅读 / 编辑模式；默认阅读，避免键盘误操作直接改内容 */
  function setMode(next, { focus = false } = {}) {
    editing = Boolean(next);
    shell.classList.toggle('is-read', !editing);
    editor.setAttribute('contenteditable', editing ? 'true' : 'false');
    editor.setAttribute('aria-readonly', editing ? 'false' : 'true');
    titleInput.readOnly = !editing;
    titleInput.placeholder = editing ? '标题（可留空，自动取正文首行）' : '未选择笔记';
    toolbar.hidden = !editing;
    saveButton.hidden = !editing;
    readButton.hidden = !editing;
    editButton.hidden = editing || !hasContent();
    exportButton.hidden = !hasContent();
    if (!editing) editor.blur();
    if (focus && editing) focusEditorEnd();
    if (editing) syncToolbarState();
    refreshStatus();
  }

  function startEditing() {
    showDetail(true);
    setMode(true, { focus: true });
  }

  /** 完成编辑并回到阅读模式：有改动就先存下来，存不下才留在编辑模式 */
  async function finishEditing() {
    if (dirty) {
      if (hasContent()) {
        const ok = await save();
        if (!ok) return;
      } else if (current.id) {
        // 已有笔记被清空：库里仍是旧正文，不能标成“已保存”静默退出
        toast('内容为空，无法保存；如需删除请使用右上角删除', 'warn', 2800);
        return;
      } else {
        // 新建且没写任何内容：没有保存的意义，直接丢弃空草稿
        dirty = false;
        await clearDraftState();
      }
    }
    setMode(false);
    if (!editButton.hidden) editButton.focus();
  }

  function hasContent() {
    if (!editor) return false;
    return Boolean(
      (titleInput && titleInput.value.trim()) ||
      editor.textContent.trim() ||
      editor.querySelector('img')
    );
  }

  /** 空列表、代码块、标题等结构即便还没有文字，也说明用户已经开始排版，不能再显示占位符 */
  function hasBlockMarkup() {
    if (!editor) return false;
    return Boolean(editor.querySelector('ul, ol, pre, blockquote, h1, h2, h3, h4, table, hr'));
  }

  async function guardUnsaved() {
    if (saving) {
      toast('正在保存，请稍后再试', 'info', 1600);
      return false;
    }
    if (!dirty) return true;

    const result = await confirmDialog({
      title: '有未保存的修改',
      message: '可以先保存再继续，也可以放弃这次修改。',
      confirmText: '放弃修改',
      danger: true,
      extraText: '保存并继续'
    });
    if (result === false) return false;

    if (result === 'extra') {
      if (hasContent()) {
        return await save();
      }
      // 已有笔记被清空时不能当成“放弃”直接放行，否则库中旧内容与界面不一致
      if (current.id) {
        toast('内容为空，无法保存；可以选择“放弃修改”', 'warn', 2600);
        return false;
      }
      // 新建的空笔记没有可保存内容，允许直接放弃
    }

    dirty = false;
    await clearDraftState();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 保存 / 删除                                                         */
  /* ------------------------------------------------------------------ */

  function deriveTitle(text) {
    const first = String(text || '')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean);
    return truncate(first || '', 40);
  }

  async function save() {
    if (!overlay || overlay.hidden || saving) return false;

    const html = sanitizeNoteHtml(editor.innerHTML);
    const text = htmlToPlainText(html);
    const typedTitle = titleInput.value.trim();
    if (!text && !typedTitle && !editor.querySelector('img')) {
      toast('还没有内容，先写点什么吧', 'info', 1600);
      return false;
    }

    saving = true;
    const version = editVersion;
    saveButton.disabled = true;
    try {
      const now = Date.now();
      const note = {
        id: current.id || uid('note'),
        title: titleInput.value.trim() || deriveTitle(text) || '未命名笔记',
        html,
        text,
        createdAt: current.createdAt || now,
        updatedAt: now
      };

      const saved = await putNote(note, {
        expectedUpdatedAt: current.id ? current.updatedAt : undefined
      });
      current = saved;
      deleteButton.hidden = false;
      if (version === editVersion) {
        titleInput.value = saved.title;
        dirty = false;
        await clearDraftState();
      } else {
        // 保存请求发出之后的输入仍属于草稿，关联刚写入的 ID，避免下次另建一条。
        flushDraft();
      }
      await refreshList();
      refreshStatus();
      const conflict = saved.id !== note.id;
      const message = conflict ? '原笔记已变更，本次内容另存为副本' : '已保存到本机';
      toast(dirty ? message + '，后续修改尚未保存' : message, conflict || dirty ? 'info' : 'success', 2400);
      return !dirty;
    } catch (error) {
      const quota = error?.name === 'QuotaExceededError' || /quota/i.test(String(error?.message || ''));
      toast(
        quota ? '保存失败：本地空间不足，请删掉部分图片再试' : '保存失败，请稍后重试',
        'warn',
        3000
      );
      return false;
    } finally {
      saving = false;
      saveButton.disabled = false;
    }
  }

  async function removeCurrent() {
    if (!current.id || saving) return;

    const target = current;
    const version = editVersion;
    const ok = await confirmDialog({
      title: '删除这条笔记？',
      message: dirty
        ? '这条笔记还有未保存的修改，删除后同样无法恢复。'
        : '删除后无法恢复，请确认这条笔记不再需要。',
      confirmText: '删除',
      danger: true
    });
    if (!ok || current !== target || saving) return;

    try {
      if (!await deleteNote(target.id, target.updatedAt)) {
        await refreshList();
        toast('笔记已在其他窗口更新或删除，请重新打开后再操作', 'warn', 3200);
        return;
      }
    } catch {
      toast('删除失败，请稍后重试', 'warn');
      return;
    }

    notes = notes.filter((note) => note.id !== target.id);
    if (current !== target || version !== editVersion) {
      renderList();
      return;
    }
    if (dirty) await clearDraftState();
    dirty = false;
    toast('已删除', 'info', 1400);

    const next = searchNotes(notes, keyword)[0] || emptyNote();
    // 删除后同样先退出编辑态，避免撤销栈把已删除的内容带回新笔记
    setMode(false);
    loadNote(next);
    showDetail(Boolean(next.id));
    // 删除按钮随条目一起消失，焦点交还给列表或新建按钮，Esc 仍可用
    const firstItem = listEl.querySelector('.rb-note-item');
    (firstItem || searchInput).focus();
  }

  /* ------------------------------------------------------------------ */
  /* 列表                                                                */
  /* ------------------------------------------------------------------ */

  async function refreshList() {
    try {
      notes = await listNotes();
    } catch {
      notes = [];
      toast('本地笔记读取失败，请稍后重试', 'warn');
    }
    renderList();
  }

  function renderList() {
    if (!listEl) return;

    const items = searchNotes(notes, keyword);

    if (!items.length) {
      listEl.replaceChildren(el('div', { className: 'rb-note-empty' }, [
        el('div', { text: keyword ? '没有匹配的笔记' : '还没有笔记，点上方新建一条' }),
        el('div', {
          className: 'rb-note-empty-hint',
          text: keyword ? '换个关键词试试' : '笔记只存在当前浏览器，换设备前可在左下角备份'
        })
      ]));
    } else {
      listEl.replaceChildren(...items.map((note) => {
        const active = Boolean(note.id) && note.id === current.id;
        const preview = truncate(String(note.text || '').replace(/\s+/g, ' ').trim() || '暂无正文', 46);
        const button = el('button', {
          className: `rb-note-item${active ? ' is-active' : ''}`,
          attrs: { type: 'button' }
        }, [
          el('span', { className: 'rb-note-item-title', text: note.title || '未命名笔记' }),
          el('span', { className: 'rb-note-item-preview', text: preview }),
          el('span', { className: 'rb-note-item-time', text: formatTime(note.updatedAt) })
        ]);
        button.addEventListener('click', () => void openNote(note));
        return button;
      }));
    }

    countEl.textContent = keyword ? `匹配 ${items.length} / ${notes.length} 条` : `${notes.length} 条笔记`;
  }

  /* ------------------------------------------------------------------ */
  /* 状态与选区                                                          */
  /* ------------------------------------------------------------------ */

  function refreshStatus() {
    if (!editor) return;

    const raw = editor.textContent || '';
    const chars = raw.replace(/\s+/g, '').length;
    charsEl.textContent = `${chars} 字`;

    const has = hasContent();
    if (dirty) {
      statusEl.textContent = '未保存';
    } else if (current.updatedAt) {
      statusEl.textContent = `已保存 · ${formatTime(current.updatedAt)}`;
    } else {
      statusEl.textContent = '未选择笔记';
    }
    statusEl.classList.toggle('is-dirty', dirty);

    placeholderEl.hidden = has || hasBlockMarkup();
    if (!has) {
      placeholderEl.textContent = editing
        ? '在这里记录…可以直接输入、粘贴文字或图片'
        : '从左侧选择一条笔记，或点「新建笔记」开始记录';
    }

    if (editButton) editButton.hidden = editing || !has;
    if (exportButton) exportButton.hidden = !has;
  }

  function markDirty() {
    editVersion += 1;
    dirty = true;
    refreshStatus();
    scheduleDraft();
  }

  /** 组装当前草稿快照；没有改动时不写，避免每次打开都提示恢复 */
  function draftSnapshot() {
    if (!dirty) return null;
    const html = sanitizeNoteHtml(editor.innerHTML);
    const title = titleInput.value.trim();
    // 清空内容后浏览器可能残留 <div><br></div> 这类空结构，按纯文本判断才算真的没内容
    const text = htmlToPlainText(html);
    if (!text && !title) return null;
    return {
      noteId: current.id || '',
      baseUpdatedAt: current.updatedAt,
      title,
      html,
      createdAt: current.createdAt || Date.now(),
      updatedAt: Date.now()
    };
  }

  async function persistDraft() {
    const draft = draftSnapshot();
    // 有改动但内容已经被清空：清掉旧草稿，否则下次打开会把删除前的内容又恢复出来
    if (!draft) {
      if (dirty) {
        try {
          await clearDraft();
        } catch {
          // 草稿只是兜底，清不掉不影响已保存内容
        }
      }
      return;
    }
    try {
      await saveDraft(draft);
    } catch {
      // 草稿只是兜底，写失败不影响正常保存
    }
  }

  function scheduleDraft() {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      draftTimer = null;
      void persistDraft();
    }, DRAFT_DELAY);
  }

  /** 立即落一次草稿：弹窗失焦或被关闭时调用 */
  function flushDraft() {
    if (!overlay || overlay.hidden || !dirty) return;
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    void persistDraft();
  }

  async function clearDraftState() {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    try {
      await clearDraft();
    } catch {
      // 清不掉也不会影响已保存内容
    }
  }

  function currentRange() {
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return null;
    return range.cloneRange();
  }

  function rememberSelection() {
    const range = currentRange();
    if (range) savedRange = range;
  }

  function restoreSelection() {
    if (!savedRange || !editor.contains(savedRange.commonAncestorContainer)) {
      focusEditorEnd();
      return;
    }
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(savedRange);
  }

  function focusEditorEnd() {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    savedRange = range.cloneRange();
  }

  function insertNodeAt(range, node) {
    editor.focus();
    const selection = window.getSelection();
    let target = range && editor.contains(range.commonAncestorContainer) ? range : null;

    if (!target) {
      target = document.createRange();
      target.selectNodeContents(editor);
      target.collapse(false);
    }

    target.deleteContents();
    target.insertNode(node);
    target.setStartAfter(node);
    target.collapse(true);
    selection.removeAllRanges();
    selection.addRange(target);
    savedRange = target.cloneRange();
  }

  /* ------------------------------------------------------------------ */
  /* 图片                                                                */
  /* ------------------------------------------------------------------ */

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('图片解析失败'));
      image.src = src;
    });
  }

  async function imageFileToDataUrl(file) {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      throw new Error('仅支持 PNG、JPG、WEBP、GIF 图片');
    }
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error('图片超过 12MB，请先压缩后再插入');
    }

    const raw = await readAsDataUrl(file);
    if (!raw.startsWith('data:image/')) throw new Error('图片格式不正确');
    // GIF 压缩后就只剩第一帧，小体积原图直接保留
    if (file.type === 'image/gif' && file.size <= GIF_KEEP_BYTES) return raw;

    const image = await loadImage(raw);
    const scale = Math.min(
      1,
      MAX_IMAGE_WIDTH / (image.naturalWidth || image.width || 1),
      MAX_IMAGE_HEIGHT / (image.naturalHeight || image.height || 1)
    );

    if (scale === 1 && raw.length <= COMPRESS_THRESHOLD) return raw;

    const width = Math.max(1, Math.round((image.naturalWidth || image.width) * scale));
    const height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('图片压缩失败');

    // JPEG 没有透明通道，先铺白底，否则透明区域会变黑
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);

    let output = canvas.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.86);
    // PNG 截图压缩后仍过大时转 JPEG，进一步控制 IndexedDB 占用
    if (file.type === 'image/png' && output.length > COMPRESS_THRESHOLD) {
      output = canvas.toDataURL('image/jpeg', 0.86);
    }
    return output;
  }

  async function insertImages(files, range) {
    const owner = editorGeneration;
    let caret = range;
    for (const file of files) {
      try {
        const src = await imageFileToDataUrl(file);
        if (overlay.hidden || !editing || editorGeneration !== owner) {
          toast('编辑内容已切换，图片未插入', 'info', 2200);
          return;
        }
        const image = el('img', { attrs: { src, alt: '' } });
        insertNodeAt(caret, image);
        caret = savedRange;
        markDirty();
      } catch (error) {
        toast(error?.message || '图片插入失败', 'warn');
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 图片查看器                                                          */
  /* ------------------------------------------------------------------ */

  /** 收集当前笔记里的全部图片，灯箱里可以左右翻看 */
  function noteImages() {
    return [...editor.querySelectorAll('img')]
      .map((node, at) => ({
        node,
        src: node.currentSrc || node.src || '',
        label: node.alt || `第 ${at + 1} 张图片`
      }))
      .filter((item) => item.src);
  }

  function openNoteImage(image) {
    const list = noteImages();
    if (!list.length) return;
    const at = list.findIndex((item) => item.node === image);
    openImageViewer({
      items: list.map((item) => ({ src: item.src, label: item.label })),
      index: at < 0 ? 0 : at,
      // 阅读模式不提供插入：正文是只读的，插进去也留不下
      onInsert: editing
        ? (value) => {
            editor.focus({ preventScroll: true });
            restoreSelection();
            document.execCommand('insertText', false, value);
            markDirty();
            toast('已插入识别出的文字', 'success');
          }
        : null,
      onClose: () => {
        if (editing) editor.focus({ preventScroll: true });
      },
      // 标注后的图片另存为一张新图插到光标处，原图保留不动
      onInsertImage: editing
        ? async (blob) => {
            const name = `标注图-${Date.now()}.png`;
            const file = new File([blob], name, { type: blob.type || 'image/png' });
            await insertImages([file], savedRange);
          }
        : null
    });
  }

  /* ------------------------------------------------------------------ */
  /* 导出                                                                */
  /* ------------------------------------------------------------------ */

  function toggleExportMenu() {
    if (exportMenu.hidden) {
      exportMenu.hidden = false;
      exportButton.setAttribute('aria-expanded', 'true');
      // 展开后把焦点移到第一个菜单项，键盘用户可以直接选择
      exportMenu.querySelector('[role="menuitem"]')?.focus();
    } else {
      hideExportMenu();
    }
  }

  function hideExportMenu() {
    if (!exportMenu || exportMenu.hidden) return;
    exportMenu.hidden = true;
    exportButton.setAttribute('aria-expanded', 'false');
  }

  async function runExport(kind) {
    hideExportMenu();

    // 导出当前编辑中的内容，不强制先保存；整个快照同步生成，
    // 保证下面的保存对话框仍然处在用户点击手势内（自定义路径依赖这一点）
    const html = sanitizeNoteHtml(editor.innerHTML);
    const text = htmlToPlainText(html);
    const note = {
      title: titleInput.value.trim() || deriveTitle(text) || '未命名笔记',
      html,
      text
    };

    // 导出 PDF 实际走浏览器打印，先说明清楚步骤，避免用户以为没反应直接关掉窗口
    if (kind === 'pdf') {
      const ok = await confirmDialog({
        title: '导出为 PDF',
        message: '会在新标签页里打开这份笔记并直接调起打印窗口，把「目标」选为「另存为 PDF」，再点「保存」即可。扩展弹窗会因为切换标签页而关闭，这是正常的。',
        confirmText: '打开打印窗口'
      });
      if (!ok) return;
    }

    try {
      let result;
      if (kind === 'docx') result = await exportNoteAsDocx(note);
      else if (kind === 'pdf') result = await exportNoteAsPdf(note);
      else result = await exportNoteAsTxt(note);

      if (result?.status === 'saved-picker') {
        toast('已保存到所选位置', 'success');
      } else if (result?.status === 'saved-download') {
        toast('已开始下载，可在浏览器下载目录查看', 'success');
      } else if (result?.status === 'print') {
        toast('已在新标签页打开，打印窗口里把「目标」选为“另存为 PDF”即可保存', 'info', 3200);
      }
    } catch {
      toast('导出失败，请稍后重试', 'warn', 3000);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 备份 / 恢复                                                          */
  /* ------------------------------------------------------------------ */

  /** 备份快照：已保存笔记 + 当前未保存的修改，避免刚写的内容漏掉 */
  function collectBackupNotes() {
    const list = notes.map((note) => ({
      id: note.id,
      title: note.title,
      html: note.html,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt
    }));

    if (!dirty || !hasContent()) return list;

    const html = sanitizeNoteHtml(editor.innerHTML);
    const text = htmlToPlainText(html);
    const snapshot = {
      id: current.id || '',
      title: titleInput.value.trim() || deriveTitle(text) || current.title || '未命名笔记',
      html,
      createdAt: current.createdAt || Date.now(),
      updatedAt: Date.now()
    };
    const index = list.findIndex((note) => note.id === snapshot.id);
    if (index >= 0) list[index] = snapshot;
    // 新建但还没保存过的笔记也要进入备份，否则备份会漏掉刚写的内容
    else list.unshift(snapshot);
    return list;
  }

  async function backupAll() {
    const list = collectBackupNotes();
    if (!list.length) {
      toast('还没有可备份的笔记', 'info', 1800);
      return;
    }
    try {
      const result = await exportNotebookBackup(list);
      if (result?.status === 'saved-picker') toast(`已备份 ${list.length} 条笔记`, 'success');
      else if (result?.status === 'saved-download') toast('已开始下载备份文件', 'success');
    } catch (error) {
      toast(error?.message || '备份失败，请稍后重试', 'warn', 3200);
    }
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('备份文件读取失败'));
      reader.readAsText(file, 'utf-8');
    });
  }

  async function handleRestoreFile() {
    const file = restoreInput.files?.[0];
    restoreInput.value = '';
    if (!file) return;
    if (file.size > MAX_BACKUP_FILE_BYTES) {
      toast('备份文件超过 60MB，暂不支持导入', 'warn', 3200);
      return;
    }

    let parsed;
    try {
      parsed = parseNotebookBackup(await readFileText(file));
    } catch (error) {
      toast(error?.message || '备份文件无法识别', 'warn', 3200);
      return;
    }

    const skippedNote = parsed.skipped ? `；另有 ${parsed.skipped} 条内容为空或格式不符，将被跳过` : '';
    const confirmed = await confirmDialog({
      title: '导入备份',
      message: `共 ${parsed.notes.length} 条可导入笔记${skippedNote}。会作为新笔记加入列表；ID 重复的会另存为副本，不覆盖现有内容。`,
      confirmText: '开始导入'
    });
    if (!confirmed) return;
    if (!(await guardUnsaved())) return;

    const owner = editorGeneration;
    let imported = 0;

    for (const note of parsed.notes) {
      const record = {
        id: note.id || uid('note'),
        title: note.title || '未命名笔记',
        html: note.html,
        text: note.text,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt
      };
      try {
        await putNote(record);
        imported += 1;
      } catch {
        // 单条失败不阻断其余笔记，最后按成功数量提示
      }
    }

    if (!imported) {
      toast('导入失败，请检查浏览器剩余存储空间', 'warn', 3200);
      return;
    }

    await refreshList();
    // 导入大备份可能耗时，保留用户在此期间打开的笔记或输入的新内容。
    if (!dirty && !saving && owner === editorGeneration) {
      setMode(false);
      loadNote(emptyNote());
      showDetail(false);
    }
    const failed = parsed.notes.length - imported;
    if (failed > 0 || parsed.skipped > 0) {
      toast(
        `已导入 ${imported} 条，跳过 ${failed + parsed.skipped} 条（内容为空、格式不符或写入失败）`,
        'warn',
        4000
      );
    } else {
      toast(`已导入 ${imported} 条笔记`, 'success');
    }
  }

  return { open };
}
