/**
 * 笔记本面板
 *
 * 定位：浏览网页时随手记知识点，内容只保存在本机 IndexedDB，不发起任何网络请求。
 * 交互：头部按钮打开覆盖层，左侧是笔记列表（搜索、切换），右侧是接近文档编辑器的写作区，
 *       支持粘贴/上传图片、格式化、Ctrl+S 保存，以及导出 TXT / Word / PDF。
 *
 * 安全约束：
 * - 正文统一走 sanitizeNoteHtml 清洗后再落库，导出与重新打开都不会带回脚本、远程图片。
 * - 图片只接受本地选择的位图，压缩后转成 data URL，不引用外部链接。
 * - 不读取、不写入任何设备、账号、路径信息；导出元数据只包含用户正文。
 */

import { el, uid, debounce, formatTime, truncate } from '../core/utils.js';
import { icon } from './icons.js';
import { toast, confirmDialog } from './components.js';
import { listNotes, putNote, deleteNote } from '../core/notebook-store.js';
import {
  sanitizeNoteHtml,
  htmlToPlainText,
  exportNoteAsTxt,
  exportNoteAsDocx,
  exportNoteAsPdf
} from '../core/notebook-export.js';

/** 上次打开的笔记 ID（纯界面偏好，只存本机 localStorage） */
const LAST_NOTE_KEY = 'rb.notebook.lastId';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_WIDTH = 1400;
const MAX_IMAGE_HEIGHT = 2000;
/** 压缩阈值：低于这个体积且无需缩放时保留原图，避免反复转码损失清晰度 */
const COMPRESS_THRESHOLD = 900 * 1024;
/** GIF 在阈值内保留原始数据，否则动画会丢失 */
const GIF_KEEP_BYTES = 1.5 * 1024 * 1024;

function emptyNote() {
  return { id: '', title: '', html: '', text: '', createdAt: 0, updatedAt: 0 };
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
  let fileInput = null;

  let notes = [];
  let current = emptyNote();
  let dirty = false;
  let saving = false;
  let keyword = '';
  let savedRange = null;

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
      attrs: { type: 'button', title, 'aria-label': title }
    });
    // 阻止默认行为，避免点击工具栏时编辑器失焦、选区丢失
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => {
      editor.focus();
      restoreSelection();
      document.execCommand(command, false, value);
      markDirty();
    });
    return button;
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
        placeholder: '搜索标题或正文…',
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

    const sidebar = el('aside', { className: 'rb-note-sidebar' }, [
      el('div', { className: 'rb-note-sidebar-head' }, [
        el('span', { className: 'rb-note-brand' }, [icon('book'), el('span', { text: '笔记本' })]),
        iconButton('close', '关闭笔记本', () => void close())
      ]),
      newButton,
      el('div', { className: 'rb-note-search' }, [icon('search'), searchInput]),
      listEl,
      el('div', { className: 'rb-note-sidebar-foot' }, [countEl])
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
        contenteditable: 'true',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': '笔记正文',
        spellcheck: 'true'
      }
    });
    placeholderEl = el('div', {
      className: 'rb-note-placeholder',
      text: '在这里记录…可以直接输入、粘贴文字或图片'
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

    const toolbar = el('div', {
      className: 'rb-note-toolbar',
      attrs: { role: 'toolbar', 'aria-label': '编辑工具' }
    }, [
      toolButton('B', '加粗', 'bold', null, 'rb-note-tool--bold'),
      toolButton('I', '斜体', 'italic', null, 'rb-note-tool--italic'),
      toolButton('U', '下划线', 'underline', null, 'rb-note-tool--underline'),
      toolButton('H', '小标题', 'formatBlock', '<h2>'),
      toolButton('•', '无序列表', 'insertUnorderedList'),
      toolButton('1.', '有序列表', 'insertOrderedList'),
      toolButton('</>', '代码块', 'formatBlock', '<pre>', 'rb-note-tool--wide'),
      imageButton
    ]);

    saveButton = el('button', {
      className: 'rb-btn rb-btn--primary rb-btn--sm',
      attrs: { type: 'button', title: '保存（Ctrl+S）' }
    }, [icon('check'), el('span', { className: 'rb-note-btn-label', text: '保存' })]);
    saveButton.addEventListener('click', () => void save());

    deleteButton = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--danger rb-btn--icon',
      attrs: { type: 'button', title: '删除这条笔记', 'aria-label': '删除这条笔记' }
    }, [icon('trash')]);
    deleteButton.hidden = true;
    deleteButton.addEventListener('click', () => void removeCurrent());

    exportButton = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--sm',
      attrs: { type: 'button', title: '导出笔记', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }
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
    backButton.addEventListener('click', () => shell.classList.remove('is-editing'));

    const head = el('div', { className: 'rb-note-head' }, [
      backButton,
      titleInput,
      el('div', { className: 'rb-note-head-actions' }, [
        deleteButton,
        el('div', { className: 'rb-note-export' }, [exportButton, exportMenu]),
        saveButton,
        iconButton('close', '关闭笔记本', () => void close())
      ])
    ]);

    charsEl = el('span', { className: 'rb-note-chars', text: '0 字' });
    statusEl = el('span', { className: 'rb-note-state', text: '新笔记' });

    const main = el('section', { className: 'rb-note-main' }, [
      head,
      toolbar,
      el('div', { className: 'rb-note-editor-wrap' }, [editor, placeholderEl, fileInput]),
      el('div', { className: 'rb-note-status' }, [charsEl, statusEl])
    ]);

    shell = el('div', { className: 'rb-note-shell is-editing' }, [sidebar, main]);
    overlay = el('div', {
      className: 'rb-note-overlay',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '笔记本', hidden: 'true' }
    }, [shell]);

    document.body.appendChild(overlay);
    bindEvents();
    refreshStatus();
  }

  /* ------------------------------------------------------------------ */
  /* 事件                                                                */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    searchInput.addEventListener('input', debounce(() => {
      keyword = searchInput.value.trim().toLowerCase();
      renderList();
    }, 120));

    titleInput.addEventListener('input', markDirty);
    editor.addEventListener('input', markDirty);

    // 粘贴：图片优先，其次清洗后的 HTML；纯文本交给浏览器默认行为
    editor.addEventListener('paste', (event) => {
      const data = event.clipboardData;
      if (!data) return;

      const images = Array.from(data.files || []).filter((file) => file.type.startsWith('image/'));
      if (images.length) {
        event.preventDefault();
        const range = currentRange();
        void insertImages(images, range);
        return;
      }

      const html = data.getData('text/html');
      if (html) {
        event.preventDefault();
        const clean = sanitizeNoteHtml(html);
        if (clean) {
          restoreSelection();
          document.execCommand('insertHTML', false, clean);
          markDirty();
        }
      }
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

    overlay.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void save();
        return;
      }
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        void close();
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* 打开 / 关闭 / 加载                                                  */
  /* ------------------------------------------------------------------ */

  async function open() {
    build();
    if (!overlay.hidden) {
      editor.focus();
      return;
    }

    overlay.hidden = false;
    requestAnimationFrame(() => overlay.classList.add('is-open'));
    shell.classList.add('is-editing');

    await refreshList();

    const lastId = readLastId();
    const last = lastId ? notes.find((note) => note.id === lastId) : null;
    const target = last || notes[0] || emptyNote();
    loadNote(target);

    setTimeout(() => editor.focus(), 30);
  }

  async function close() {
    if (!overlay || overlay.hidden) return;
    if (!(await guardUnsaved())) {
      editor.focus();
      return;
    }
    hideExportMenu();
    overlay.classList.remove('is-open');
    overlay.hidden = true;
  }

  async function createNew() {
    if (!(await guardUnsaved())) return;
    loadNote(emptyNote());
    shell.classList.add('is-editing');
    focusEditorEnd();
  }

  async function openNote(note) {
    if (note.id && note.id === current.id) {
      shell.classList.add('is-editing');
      return;
    }
    if (!(await guardUnsaved())) return;
    loadNote(note);
    shell.classList.add('is-editing');
    focusEditorEnd();
  }

  function loadNote(note) {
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
    dirty = false;
    deleteButton.hidden = !current.id;
    persistLastId(current.id);
    refreshStatus();
    renderList();
    editor.scrollTop = 0;
  }

  function guardUnsaved() {
    if (!dirty) return Promise.resolve(true);
    return confirmDialog({
      title: '放弃未保存的修改？',
      message: '当前笔记有改动尚未保存，继续操作会丢失这些内容。',
      confirmText: '放弃修改',
      danger: true
    });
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
    if (!text) {
      toast('还没有内容，先写点什么吧', 'info', 1600);
      return false;
    }

    saving = true;
    saveButton.disabled = true;
    try {
      const now = Date.now();
      const note = {
        id: current.id || uid('note'),
        title: titleInput.value.trim() || deriveTitle(text),
        html,
        text,
        createdAt: current.createdAt || now,
        updatedAt: now
      };

      await putNote(note);

      current = note;
      titleInput.value = note.title;
      dirty = false;
      deleteButton.hidden = false;
      persistLastId(note.id);
      await refreshList();
      refreshStatus();
      toast('已保存到本机', 'success', 1600);
      return true;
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
    if (!current.id) return;

    const ok = await confirmDialog({
      title: '删除这条笔记？',
      message: '删除后无法恢复，请确认这条笔记不再需要。',
      confirmText: '删除',
      danger: true
    });
    if (!ok) return;

    try {
      await deleteNote(current.id);
    } catch {
      toast('删除失败，请稍后重试', 'warn');
      return;
    }

    notes = notes.filter((note) => note.id !== current.id);
    dirty = false;
    toast('已删除', 'info', 1400);
    loadNote(notes[0] || emptyNote());
    // 删除按钮随条目一起消失，焦点会落回 body；交还给编辑器，Esc / Ctrl+S 仍可用
    focusEditorEnd();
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

    const items = keyword
      ? notes.filter((note) => `${note.title || ''}\n${note.text || ''}`.toLowerCase().includes(keyword))
      : notes;

    if (!items.length) {
      listEl.replaceChildren(el('div', {
        className: 'rb-note-empty',
        text: keyword ? '没有匹配的笔记' : '还没有笔记，点上方新建一条'
      }));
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

    countEl.textContent = `${notes.length} 条笔记`;
  }

  /* ------------------------------------------------------------------ */
  /* 状态与选区                                                          */
  /* ------------------------------------------------------------------ */

  function refreshStatus() {
    if (!editor) return;

    const raw = editor.textContent || '';
    const chars = raw.replace(/\s+/g, '').length;
    charsEl.textContent = `${chars} 字`;

    if (dirty) {
      statusEl.textContent = '未保存';
    } else if (current.updatedAt) {
      statusEl.textContent = `已保存 · ${formatTime(current.updatedAt)}`;
    } else {
      statusEl.textContent = '新笔记';
    }
    statusEl.classList.toggle('is-dirty', dirty);

    const empty = !raw.trim() && !editor.querySelector('img');
    placeholderEl.hidden = !empty;
  }

  function markDirty() {
    dirty = true;
    refreshStatus();
  }

  function persistLastId(id) {
    try {
      if (id) localStorage.setItem(LAST_NOTE_KEY, id);
      else localStorage.removeItem(LAST_NOTE_KEY);
    } catch {
      // 隐私模式或存储被禁用时忽略：只影响下次默认打开哪条笔记
    }
  }

  function readLastId() {
    try {
      return localStorage.getItem(LAST_NOTE_KEY) || '';
    } catch {
      return '';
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
    let caret = range;
    for (const file of files) {
      try {
        const src = await imageFileToDataUrl(file);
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
  /* 导出                                                                */
  /* ------------------------------------------------------------------ */

  function toggleExportMenu() {
    if (exportMenu.hidden) {
      exportMenu.hidden = false;
      exportButton.setAttribute('aria-expanded', 'true');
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
        toast('已打开打印窗口，选择“另存为 PDF”即可保存', 'info', 3200);
      }
    } catch {
      toast('导出失败，请稍后重试', 'warn', 3000);
    }
  }

  return { open };
}
