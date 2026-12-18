import { $, $$, el, debounce } from '../core/utils.js';
import { getSearchProvider } from '../core/search-providers.js';
import {
  availableFields,
  cleanDigests,
  filterRows,
  inventoryRows,
  matchList,
  matchSample,
  parseList,
  readLocalFile
} from '../core/local-match.js';

const ICON_FETCH_BATCH = 8;

function hasIconDigest(row) {
  return Boolean(row?.digests?.icon || row?.digests?.iconMd5 || row?.digests?.iconMmh3);
}

function needsIconDigest(row) {
  return !hasIconDigest(row) && /^https?:\/\//i.test(String(row?.url || ''));
}

const MODES = {
  fields: ['按条件筛选当前页', '选择字段与条件 · 同时满足所有条件 · 仅筛选当前页', ''],
  list: ['选择或拖入 TXT 清单', 'UTF-8 · 每行一条 · 自动去重', '.txt'],
  file: ['选择或拖入文件', 'robots.txt、security.txt 等 · 原文比对 · ≤ 4 MiB', ''],
  image: ['选择、粘贴或拖入图片', 'ICO、PNG、JPG、WebP · 按原文件与图标指纹比对 · ≤ 4 MiB', '.ico,.png,.jpg,.jpeg,.webp']
};

const OPS = [
  ['contains', '包含', true],
  ['excludes', '不包含', true],
  ['equals', '等于', true],
  ['differs', '不等于', true],
  ['present', '有值', false],
  ['missing', '无值', false]
];
const OP_NEEDS_VALUE = Object.fromEntries(OPS.map(([value, , needs]) => [value, needs]));

let ruleSeq = 0;

function modeForFile(file) {
  if (/\.(ico|png|jpe?g|webp)$/i.test(file.name) || file.type.startsWith('image/')) return 'image';
  if (/\.txt$/i.test(file.name) && !/^(robots|security)\.txt$/i.test(file.name)) return 'list';
  return 'file';
}

export function bindLocalMatch(getPage, handlers = {}) {
  const dialog = $('#cyber-match');
  const drop = $('#match-drop');
  const input = $('#match-input');
  const jsonInput = $('#match-json');
  const terms = $('#match-terms');
  const preview = $('#match-preview');
  const status = $('#match-status');
  const results = $('#match-results');
  const filename = $('#match-name');
  const scope = $('#match-scope');
  const restore = $('#match-restore');
  const fieldsBox = $('#match-fields');
  const rulesBox = $('#match-rules');
  const addRuleBtn = $('#match-add');
  const info = $('#match-info');
  const dropHelp = $('#match-help');
  const applyBtn = $('#match-apply');
  const clearBtn = $('#match-clear');
  const openBtn = $('#match-open');

  let mode = 'fields';
  let rows = [];
  let sample = null;
  let imported = '';
  let revision = 0;
  let fieldOptions = [];
  let fieldRules = [];
  // 站点图标摘要补算状态：绑定到当前 rows 引用，换页或导入后自动失效
  let digestInfo = { rows: null, status: 'idle', done: 0, total: 0 };
  let digestRun = 0;
  const canFetchIcons = typeof handlers.loadIconDigests === 'function';

  function resetDigestInfo() {
    digestRun += 1;
    digestInfo = { rows: null, status: 'idle', done: 0, total: 0 };
  }

  // 必须读取选中项，querySelector 默认拿到第一个保留项，会忽略用户切到排除项
  const actionMode = () => $('input[name="match-action"]:checked', dialog)?.value || 'keep';

  function report(message, error = false) {
    results.replaceChildren();
    status.textContent = message;
    status.classList.toggle('is-error', error);
  }

  function setApply(ready, reason) {
    const blocked = Boolean(imported) || !ready;
    applyBtn.disabled = blocked;
    applyBtn.title = imported
      ? '导入的 JSON 仅用于本地预览，返回当前页后再应用筛选'
      : !ready ? (reason || '请先设置筛选条件或选择文件') : '';
  }

  function paintResults(items) {
    let offset = 0;
    function more() {
      for (const row of items.slice(offset, offset + 50)) {
        const source = getSearchProvider(row.provider)?.name || row.provider;
        results.append(el('div', { className: 'rb-match-row' }, [
          el('strong', { text: row.title || row.domain || row.ip || row.url }),
          el('span', { text: [source, row.reason, row.url || row.domain, row.ip].filter(Boolean).join(' · ') })
        ]));
      }
      offset += 50;
      if (offset < items.length) {
        const button = el('button', { text: '显示更多', attrs: { type: 'button' } });
        button.onclick = () => { button.remove(); more(); };
        results.append(button);
      }
    }
    more();
  }

  function fillValueList(list, key) {
    const def = fieldOptions.find(item => item.key === key);
    const choices = def?.choices instanceof Map ? [...def.choices.keys()] : [];
    list.replaceChildren(...choices.slice(0, 100).map(choice => new Option(String(choice), String(choice))));
  }

  function paintRules() {
    rulesBox.replaceChildren();
    if (!fieldOptions.length) {
      rulesBox.append(el('p', { className: 'rb-match-empty', text: '当前记录没有可筛选字段。' }));
      return;
    }
    if (!fieldRules.length) fieldRules.push({ field: fieldOptions[0].key, op: 'contains', value: '' });

    for (const rule of fieldRules) {
      const fieldSelect = el('select', { className: 'rb-input rb-match-rule-field', attrs: { 'aria-label': '条件字段' } });
      for (const def of fieldOptions) fieldSelect.append(new Option(`${def.label} (${def.count})`, def.key));
      fieldSelect.value = rule.field;

      const opSelect = el('select', { className: 'rb-input rb-match-rule-op', attrs: { 'aria-label': '条件关系' } });
      for (const [value, label] of OPS) opSelect.append(new Option(label, value));
      opSelect.value = rule.op;

      const valueInput = el('input', {
        className: 'rb-input rb-match-rule-value',
        attrs: { type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': '条件值' }
      });
      valueInput.value = rule.value || '';

      const listId = `match-values-${++ruleSeq}`;
      const dataList = el('datalist', { attrs: { id: listId } });
      valueInput.setAttribute('list', listId);

      const removeBtn = el('button', {
        className: 'rb-match-rule-remove',
        text: '×',
        attrs: { type: 'button', 'aria-label': '删除条件', title: '删除条件' }
      });

      const syncValue = () => {
        const needs = OP_NEEDS_VALUE[rule.op] !== false;
        valueInput.disabled = !needs;
        valueInput.placeholder = needs ? '输入值' : '无需填写';
        if (needs) fillValueList(dataList, rule.field);
        else dataList.replaceChildren();
      };
      syncValue();

      fieldSelect.onchange = () => {
        rule.field = fieldSelect.value;
        syncValue();
        refresh();
      };
      opSelect.onchange = () => {
        rule.op = opSelect.value;
        syncValue();
        refresh();
      };
      valueInput.oninput = () => {
        rule.value = valueInput.value;
        refresh();
      };
      removeBtn.onclick = () => {
        fieldRules = fieldRules.filter(item => item !== rule);
        paintRules();
        render();
      };

      rulesBox.append(el('div', { className: 'rb-match-rule' }, [
        fieldSelect,
        opSelect,
        valueInput,
        dataList,
        removeBtn
      ]));
    }
  }

  function ensureFields() {
    fieldOptions = availableFields(rows);
    const available = new Set(fieldOptions.map(item => item.key));
    for (const rule of fieldRules) {
      if (!available.has(rule.field)) rule.field = fieldOptions[0]?.key || '';
    }
    paintRules();
  }

  function compute() {
    const action = actionMode();
    // 匹配结果可能是带 reason 的副本，用 source 映射回当前行，排除模式才能准确筛掉命中项
    const rowKey = row => row?.source || row;
    const withAction = (matchedRows, summary) => {
      const matched = new Set(matchedRows.map(rowKey));
      const keptRows = action === 'exclude' ? rows.filter(row => !matched.has(rowKey(row))) : matchedRows;
      const detail = action === 'exclude'
        ? `${summary} · 排除 ${matchedRows.length} 条 · 保留 ${keptRows.length} 条`
        : `${summary} · 匹配 ${matchedRows.length} 条`;
      return { ready: true, matchedRows, keptRows, message: detail };
    };

    if (mode === 'fields') {
      if (!fieldOptions.length) return { ready: false, message: '当前记录没有可筛选字段。', matchedRows: [], keptRows: [] };
      const active = fieldRules.filter(rule => rule.field
        && (OP_NEEDS_VALUE[rule.op] ? String(rule.value || '').trim() !== '' : true));
      if (!active.length) return { ready: false, message: '请填写至少一条有效条件。', matchedRows: [], keptRows: [] };
      const matchedRows = filterRows(rows, active.map(rule => ({
        field: rule.field,
        op: rule.op,
        value: String(rule.value || '')
      })));
      return withAction(matchedRows, `${active.length} 个条件`);
    }

    if (mode === 'list') {
      let keys;
      try { keys = parseList(terms.value); } catch (error) {
        return { ready: false, error: error.message, matchedRows: [], keptRows: [] };
      }
      if (!keys.length) {
        return {
          ready: false,
          message: 'IP、域名和网址完整匹配，普通关键词可部分匹配。',
          matchedRows: [],
          keptRows: []
        };
      }
      return withAction(matchList(rows, keys), `去重后 ${keys.length} 项`);
    }

    const label = mode === 'image' ? '图片' : '文件';
    const { available, matches } = matchSample(rows, mode, sample);
    const iconState = mode === 'image' && digestInfo.rows === rows ? digestInfo : null;
    const fetching = iconState?.status === 'running';
    const progress = fetching && iconState.total ? `（${iconState.done}/${iconState.total}）` : '';
    if (!available) {
      if (mode === 'image' && !imported && canFetchIcons) {
        if (fetching) {
          return {
            ready: false,
            fetching: true,
            message: `正在获取当前页站点图标并计算指纹…${progress}`,
            matchedRows: [],
            keptRows: []
          };
        }
        if (!sample) {
          return {
            ready: false,
            message: '当前页结果没有平台返回的图标摘要；选择或拖入图片后会自动读取站点图标进行比对。',
            matchedRows: [],
            keptRows: []
          };
        }
        if (iconState?.status === 'done') {
          return {
            ready: false,
            message: '已尝试获取当前页站点图标，仍没有可比对的图片摘要，可导入含摘要的 JSON。',
            matchedRows: [],
            keptRows: []
          };
        }
        return {
          ready: false,
          message: '正在准备获取当前页站点图标…',
          matchedRows: [],
          keptRows: []
        };
      }
      return {
        ready: false,
        message: `这些记录没有可比对的${label}摘要，请导入含摘要的 JSON。`,
        matchedRows: [],
        keptRows: []
      };
    }
    if (!sample) {
      return {
        ready: false,
        message: `${available} 条可比对，请选择${mode === 'image' ? '图片' : '文件'}。`,
        matchedRows: [],
        keptRows: []
      };
    }
    const outcome = withAction(matches, `${available} 条可比对`);
    if (fetching) {
      outcome.fetching = true;
      outcome.message += ` · 正在获取其余站点图标${progress}`;
    }
    return outcome;
  }

  function render() {
    scope.textContent = (imported || '当前页') + ' · ' + rows.length + ' 条';
    scope.title = scope.textContent;
    restore.hidden = !imported;
    if (mode === 'fields') {
      info.textContent = fieldOptions.length
        ? '可用字段：' + fieldOptions.map(item => item.label).join('、')
        : '';
    } else {
      info.textContent = '';
    }
    if (!rows.length) {
      setApply(false, '没有可筛选的记录');
      return report('没有可检索的记录，请导入资产 JSON 或使用已有查询结果。');
    }

    const outcome = compute();
    if (outcome.error) {
      setApply(false, '请检查筛选输入');
      return report(outcome.error, true);
    }
    info.title = info.textContent;
    setApply(outcome.ready && !outcome.fetching, outcome.fetching ? '正在获取站点图标，请稍候' : outcome.message);
    report(outcome.message || '', Boolean(outcome.error));
    if (outcome.keptRows?.length) paintResults(outcome.keptRows);
  }

  /** 用户选择图片后，为缺少摘要的当前页记录自动读取站点图标并计算指纹 */
  async function ensureIconDigests() {
    if (mode !== 'image' || imported || !sample || !canFetchIcons) return;
    const sourceRows = rows;
    const targets = sourceRows.filter(needsIconDigest);
    if (!targets.length) return;
    if (digestInfo.rows === sourceRows && digestInfo.status === 'running') return;

    const run = ++digestRun;
    const urls = [...new Set(targets.map(row => row.url))];
    digestInfo = { rows: sourceRows, status: 'running', done: 0, total: urls.length };
    render();

    let done = 0;
    try {
      for (let offset = 0; offset < urls.length; offset += ICON_FETCH_BATCH) {
        if (run !== digestRun || sourceRows !== rows) return;
        const batch = urls.slice(offset, offset + ICON_FETCH_BATCH);
        let response = null;
        try {
          response = await handlers.loadIconDigests(batch);
        } catch {
          response = null;
        }
        if (run !== digestRun || sourceRows !== rows || imported || mode !== 'image' || !dialog.open) return;

        const found = new Map();
        if (response?.ok !== false && Array.isArray(response?.items)) {
          for (const entry of response.items) {
            if (typeof entry?.url !== 'string') continue;
            const digests = cleanDigests(entry.digests);
            if (digests) found.set(entry.url, digests);
          }
        }

        let changed = false;
        for (const row of sourceRows) {
          const digests = found.get(row.url);
          if (!digests) continue;
          const merged = cleanDigests({ ...(row.digests || {}), ...digests });
          if (!merged) continue;
          row.digests = merged;
          if (row.source && typeof row.source === 'object') {
            row.source.digests = cleanDigests({ ...(row.source.digests || {}), ...digests });
          }
          changed = true;
        }

        done += batch.length;
        digestInfo = { rows: sourceRows, status: 'running', done, total: urls.length };
        if (changed) handlers.onDigestsUpdated?.();
        render();
      }
    } finally {
      if (run === digestRun && sourceRows === rows) {
        digestInfo = { rows: sourceRows, status: 'done', done, total: urls.length };
        render();
      }
    }
  }

  const refresh = debounce(render, 150);

  function clear() {
    revision++;
    refresh.cancel();
    sample = null;
    terms.value = '';
    preview.hidden = true;
    preview.removeAttribute('src');
    filename.textContent = MODES[mode]?.[0] || '';
    fieldRules = [];
    rulesBox.replaceChildren();
    fieldOptions = [];
    info.textContent = '';
    dialog.classList.remove('is-dragging');
    report('');
    setApply(false);
  }

  function usePage() {
    resetDigestInfo();
    imported = '';
    rows = inventoryRows({ results: getPage()?.results || [] }, { keepSource: true });
    if (mode === 'fields') ensureFields();
    render();
  }

  function open(next) {
    if (!MODES[next]) next = 'fields';
    mode = next;
    clear();
    for (const button of $$('[data-match]', dialog)) {
      button.setAttribute('aria-pressed', String(button.dataset.match === mode));
    }
    fieldsBox.hidden = mode !== 'fields';
    terms.hidden = mode !== 'list';
    drop.hidden = !['file', 'image'].includes(mode);
    dropHelp.textContent = MODES[mode][1];
    input.accept = MODES[mode][2];
    if (!dialog.open) {
      usePage();
      dialog.showModal();
    } else if (!imported) {
      usePage();
    } else {
      if (mode === 'fields') ensureFields();
      render();
    }
    if (mode === 'fields') (rulesBox.querySelector('select, input') || addRuleBtn)?.focus();
    else if (mode === 'list') terms.focus();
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
        resetDigestInfo();
        // 导入行没有原始结果引用，用自身作为 source，保证排除预览与命中集合一致
        for (const row of value) row.source = row;
        rows = value;
        imported = file.name;
        if (mode === 'fields') ensureFields();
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
      if (kind === 'image') void ensureIconDigests();
    } catch (error) {
      if (id === revision) report(error.message || '读取失败，请重新选择', true);
    }
  }

  function acceptFiles(files) {
    if (!files.length) return;
    const only = files.length === 1;
    if (only && /\.json$/i.test(files[0].name)) {
      if (!dialog.open) open(mode);
      void load(files, 'json');
      return;
    }
    const target = modeForFile(files[0]);
    if (!dialog.open || mode !== target) open(target);
    void load(files, target);
  }

  for (const button of $$('#panel-cyber [data-match]')) {
    button.addEventListener('click', () => {
      if (!dialog.open || mode !== button.dataset.match) open(button.dataset.match);
    });
  }
  openBtn.onclick = () => open('fields');
  $('#match-close').onclick = () => dialog.close();
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    // close 事件异步派发，用户可能已再次拖入文件并打开了新面板。
    if (dialog.open) return;
    resetDigestInfo();
    clear();
    rows = [];
    imported = '';
    scope.title = scope.textContent = '';
  });
  clearBtn.onclick = () => {
    clear();
    if (mode === 'fields') ensureFields();
    render();
  };
  restore.onclick = () => { revision++; usePage(); };
  $('#match-import').onclick = () => jsonInput.click();
  drop.onclick = () => input.click();
  addRuleBtn.onclick = () => {
    if (!fieldOptions.length) return;
    fieldRules.push({ field: fieldOptions[0].key, op: 'contains', value: '' });
    paintRules();
    rulesBox.querySelector('.rb-match-rule:last-child .rb-match-rule-value')?.focus();
  };
  for (const radio of $$('input[name="match-action"]', dialog)) {
    radio.onchange = () => render();
  }
  for (const picker of [input, jsonInput]) {
    picker.onchange = () => {
      const files = [...picker.files];
      picker.value = '';
      if (!files.length) return;
      if (picker === jsonInput) {
        if (!dialog.open) open(mode);
        void load(files, 'json');
      } else {
        void load(files, mode);
      }
    };
  }
  terms.oninput = () => { revision++; refresh(); };
  applyBtn.onclick = () => {
    const outcome = compute();
    if (!outcome.ready || outcome.fetching || imported) return;
    const matched = new Set();
    for (const row of outcome.matchedRows) matched.add(row.source || row);
    const action = actionMode();
    dialog.close();
    handlers.onApply?.(matched, action);
  };

  for (const area of [$('#cyber-form'), dialog]) {
    area.addEventListener('paste', event => {
      const files = event.clipboardData?.files;
      if (!files?.length) return;
      event.preventDefault();
      acceptFiles([...files]);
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
      if (event.dataTransfer.files.length) acceptFiles([...event.dataTransfer.files]);
    });
  }

  // 打开面板时可能还有查询在途，只更新当前页，保留用户导入的数据源。
  return () => {
    if (dialog.open && !imported) usePage();
  };
}
