import { $, $$, el, debounce } from '../core/utils.js';
import { getSearchProvider } from '../core/search-providers.js';
import { inventoryRows, matchList, matchSample, parseList, readLocalFile } from '../core/local-match.js';

const MODES = {
  list: ['选择或拖入 TXT 清单', 'UTF-8 · 每行一条 · 自动去重', '.txt'],
  file: ['选择或拖入文件', 'robots.txt、security.txt 等 · 原文比对 · ≤ 4 MiB', ''],
  image: ['选择、粘贴或拖入图片', 'ICO、PNG、JPG、WebP · 原文件精确比对 · ≤ 4 MiB', '.ico,.png,.jpg,.jpeg,.webp']
};

function modeForFile(file) {
  if (/\.(ico|png|jpe?g|webp)$/i.test(file.name) || file.type.startsWith('image/')) return 'image';
  if (/\.txt$/i.test(file.name) && !/^(robots|security)\.txt$/i.test(file.name)) return 'list';
  return 'file';
}

export function bindLocalMatch(getPage) {
  const dialog = $('#cyber-match');
  const drop = $('#match-drop');
  const input = $('#match-input');
  const json = $('#match-json');
  const terms = $('#match-terms');
  const preview = $('#match-preview');
  const status = $('#match-status');
  const results = $('#match-results');
  const filename = $('#match-name');
  const scope = $('#match-scope');
  const restore = $('#match-restore');
  let mode, rows = [], sample, imported = '', revision = 0;

  function report(message, error = false) {
    results.replaceChildren();
    status.textContent = message;
    status.classList.toggle('is-error', error);
  }

  function render() {
    scope.textContent = (imported || '当前页') + ' · ' + rows.length + ' 条';
    scope.title = scope.textContent;
    restore.hidden = !imported;
    if (!rows.length) return report('没有可检索的记录，请导入资产 JSON 或使用已有查询结果。');
    let hits;
    if (mode === 'list') {
      let keys;
      try { keys = parseList(terms.value); } catch (error) { return report(error.message, true); }
      if (!keys.length) return report('IP、域名和网址完整匹配，普通关键词可部分匹配。');
      hits = matchList(rows, keys);
      report('去重后 ' + keys.length + ' 项 · 匹配 ' + hits.length + ' 条');
    } else {
      const { available, matches } = matchSample(rows, mode, sample);
      if (!available) return report('这些记录没有可比对的' + (mode === 'image' ? '图片' : '文件') + '摘要，请导入含摘要的 JSON。');
      hits = matches;
      report(available + ' 条可比对' + (sample ? ' · 匹配 ' + hits.length + ' 条' : ''));
    }
    // 导入文件可能较大，按需追加，不为所有记录同时创建 DOM。
    let offset = 0;
    function more() {
      for (const row of hits.slice(offset, offset + 50)) {
        const source = getSearchProvider(row.provider)?.name || row.provider;
        results.append(el('div', { className: 'rb-match-row' }, [
          el('strong', { text: row.title || row.domain || row.ip || row.url }),
          el('span', { text: [source, row.reason, row.url || row.domain, row.ip].filter(Boolean).join(' · ') })
        ]));
      }
      offset += 50;
      if (offset < hits.length) {
        const button = el('button', { text: '显示更多', attrs: { type: 'button' } });
        button.onclick = () => { button.remove(); more(); };
        results.append(button);
      }
    }
    more();
  }

  const refresh = debounce(render, 150);
  function clear() {
    revision++;
    refresh.cancel();
    sample = null;
    terms.value = '';
    preview.hidden = true;
    preview.removeAttribute('src');
    filename.textContent = MODES[mode][0];
    dialog.classList.remove('is-dragging');
    report('');
  }

  function usePage() {
    imported = '';
    rows = inventoryRows({ results: getPage()?.results || [] });
    render();
  }

  function open(next) {
    mode = next;
    clear();
    for (const button of $$('[data-match]', dialog)) {
      button.setAttribute('aria-pressed', String(button.dataset.match === mode));
    }
    terms.hidden = mode !== 'list';
    $('#match-help').textContent = MODES[mode][1];
    input.accept = MODES[mode][2];
    if (!dialog.open) {
      usePage();
      dialog.showModal();
    } else render();
    (terms.hidden ? drop : terms).focus();
  }

  async function load(files, kind) {
    if (!files.length) return;
    if (kind !== 'json') clear();
    const id = ++revision;
    refresh.cancel();
    if (files.length > 1) return report('请一次选择一个文件', true);
    const file = files[0];
    report('正在读取…');
    try {
      const value = await readLocalFile(file, kind);
      if (id !== revision) return;
      if (kind === 'json') {
        if (!value.length) throw new Error('文件中没有可用的资产记录');
        rows = value;
        imported = file.name;
      } else {
        if (kind === 'image') {
          const url = URL.createObjectURL(file);
          try {
            preview.src = url;
            await preview.decode();
            if (id !== revision) return;
            preview.hidden = false;
          } catch { throw new Error('图片无法解码，请检查格式'); }
          finally { URL.revokeObjectURL(url); }
        }
        filename.textContent = file.name;
        if (kind === 'list') terms.value = value;
        else sample = value;
      }
      render();
    } catch (error) {
      if (id === revision) report(error.message || '读取失败，请重新选择', true);
    }
  }

  for (const button of $$('#panel-cyber [data-match]')) {
    button.addEventListener('click', () => {
      if (!dialog.open || mode !== button.dataset.match) open(button.dataset.match);
    });
  }
  $('#match-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    // close 事件异步派发，用户可能已再次拖入文件并打开了新面板。
    if (dialog.open) return;
    clear();
    rows = [];
    imported = scope.title = scope.textContent = '';
  });
  $('#match-clear').onclick = () => { clear(); render(); };
  restore.onclick = () => { revision++; usePage(); };
  $('#match-import').onclick = () => json.click();
  drop.onclick = () => input.click();
  for (const picker of [input, json]) {
    picker.onchange = () => {
      void load([...picker.files], picker === json ? 'json' : mode);
      picker.value = '';
    };
  }
  terms.oninput = () => { revision++; refresh(); };

  for (const area of [$('#cyber-form'), dialog]) {
    const accept = files => {
      if (!dialog.open) open(modeForFile(files[0]));
      void load(files, mode);
    };
    area.addEventListener('paste', event => {
      const files = event.clipboardData?.files;
      if (!files?.length) return;
      event.preventDefault();
      accept([...files]);
    });
    area.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      area.classList.add('is-dragging');
    });
    area.addEventListener('dragleave', event => {
      if (!area.contains(event.relatedTarget)) area.classList.remove('is-dragging');
    });
    area.addEventListener('drop', event => {
      area.classList.remove('is-dragging');
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      if (event.dataTransfer.files.length) accept([...event.dataTransfer.files]);
    });
  }
  // 打开面板时可能还有查询在途，只更新当前页，保留用户导入的数据源。
  return () => {
    if (dialog.open && !imported) usePage();
  };
}
