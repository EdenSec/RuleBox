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
  readLocalFile,
  retainedRows
} from '../core/local-match.js';

const ICON_FETCH_BATCH = 8;

function hasIconDigest(row) {
  return Boolean(row?.digests?.icon || row?.digests?.iconMd5 || row?.digests?.iconMmh3);
}

function needsIconDigest(row) {
  return !hasIconDigest(row) && /^https?:\/\//i.test(String(row?.url || ''));
}

const MODES = {
  fields: [],
  list: ['选择或拖入 TXT 清单', 'UTF-8 · 每行一条 · 自动去重', '.txt'],
  file: ['选择或拖入文件', 'robots.txt、security.txt 等 · 原文比对 · ≤ 4 MiB', ''],
  image: ['选择、粘贴或拖入图片', 'ICO、PNG、JPG、WebP · 按原文件或站点图标指纹比对 · ≤ 4 MiB', '.ico,.png,.jpg,.jpeg,.webp']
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

  function newRule(field) {
    return { field: field.key, op: field.presence ? 'present' : field.choices ? 'equals' : 'contains', value: '' };
  }

  function paintRules() {
    rulesBox.replaceChildren();
    addRuleBtn.disabled = !fieldOptions.length;
    if (!fieldOptions.length) return;
    if (!fieldRules.length) fieldRules.push(newRule(fieldOptions[0]));

    for (const rule of fieldRules) {
      const fieldSelect = el('select', { className: 'rb-input rb-match-rule-field', attrs: { 'aria-label': '条件字段' } });
      for (const def of fieldOptions) fieldSelect.append(new Option(`${def.label} (${def.count})`, def.key));
      fieldSelect.value = rule.field;
      const opSelect = el('select', { className: 'rb-input rb-match-rule-op', attrs: { 'aria-label': '条件关系' } });
      const removeBtn = el('button', {
        className: 'rb-match-rule-remove', text: '×',
        attrs: { type: 'button', 'aria-label': '删除条件', title: '删除条件' }
      });
      const line = el('div', { className: 'rb-match-rule' }, [fieldSelect, opSelect, removeBtn]);

      function syncValue() {
        const def = fieldOptions.find(item => item.key === rule.field);
        const ops = OPS.filter(([op, , needs]) => !needs || (!def.presence &&
          (!def.choices || ['equals', 'differs'].includes(op))));
        opSelect.replaceChildren(...ops.map(([op, label]) => new Option(label, op)));
        opSelect.value = rule.op;

        line.querySelector('.rb-match-rule-value')?.remove();
        const needs = OP_NEEDS_VALUE[rule.op];
        line.classList.toggle('no-value', !needs);
        if (!needs) return;
        const input = el(def.choices ? 'select' : 'input', {
          className: 'rb-input rb-match-rule-value',
          attrs: { autocomplete: 'off', spellcheck: 'false', 'aria-label': '条件值' }
        });
        if (def.choices) {
          input.append(new Option('请选择', ''));
          for (const [key, count] of def.choices) {
            const name = rule.field === 'provider' ? getSearchProvider(key)?.name || key : key;
            input.append(new Option(`${name} · ${count} 条`, key));
          }
          if (!def.choices.has(rule.value)) rule.value = '';
        } else input.placeholder = '输入' + def.label;
        input.value = rule.value;
        input.oninput = () => {
          rule.value = input.value;
          if (def.choices) render();
          else refresh();
        };
        line.insertBefore(input, removeBtn);
      }
      syncValue();
      fieldSelect.onchange = () => {
        Object.assign(rule, newRule(fieldOptions.find(item => item.key === fieldSelect.value)));
        syncValue();
        render();
      };
      opSelect.onchange = () => {
        rule.op = opSelect.value;
        syncValue();
        render();
      };
      removeBtn.onclick = () => {
        fieldRules = fieldRules.filter(item => item !== rule);
        paintRules();
        render();
      };
      rulesBox.append(line);
    }
  }

  function ensureFields() {
    fieldOptions = availableFields(rows);
    fieldRules = fieldRules.filter(rule => fieldOptions.some(item => item.key === rule.field));
    paintRules();
  }

  function compute(sampleResult) {
    const action = actionMode();
    const withAction = (matchedRows, summary) => {
      const keptRows = retainedRows(rows, matchedRows, action);
      const detail = action === 'exclude'
        ? `${summary} · 排除 ${matchedRows.length} 条 · 保留 ${keptRows.length} 条`
        : `${summary} · 匹配 ${matchedRows.length} 条`;
      return { ready: true, keptRows, message: detail };
    };

    if (mode === 'fields') {
      if (!fieldOptions.length) return { ready: false, message: '当前记录没有可筛选字段。', matchedRows: [], keptRows: [] };
      const active = fieldRules.filter(rule => rule.field
        && (OP_NEEDS_VALUE[rule.op] ? String(rule.value || '').trim() !== '' : true));
      if (!active.length || active.length !== fieldRules.length) return { ready: false, message: '请补全条件或移除空白行。' };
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
    const { available, matches } = sampleResult || matchSample(rows, mode, sample);
    const skipped = rows.length - available;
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
      return { ready: false, message: '可切换到「按条件」或「按清单」筛选。' };
    }
    if (!sample) return { ready: false, message: `请选择要匹配的${label}。` };
    const outcome = withAction(matches, `可判断 ${available} 条`);
    if (skipped) outcome.message += action === 'exclude' ? '（保留信息不足的记录）' : '（略过信息不足的记录）';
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
    $('#match-intro').textContent = imported
      ? '只预览导入的记录，不影响查询结果。关闭后清除导入内容。'
      : '只筛选当前页，翻页或重新查询会清除筛选。文件不会上传。';
    applyBtn.hidden = Boolean(imported);
    const isSample = mode === 'image' || mode === 'file';
    const sampleResult = isSample ? matchSample(rows, mode, sample) : null;
    const unavailable = isSample && !sampleResult.available;
    // 即使当前页没有平台返回的图标摘要，也保留选图入口，选图后会自动补算站点图标
    drop.hidden = mode === 'fields' || !rows.length;
    fieldsBox.hidden = mode !== 'fields' || !rows.length;
    terms.hidden = mode !== 'list' || !rows.length;
    $('#match-action').hidden = unavailable || !rows.length;
    info.textContent = '';
    if (!rows.length) {
      setApply(false, '没有可筛选的记录');
      return report('请先查询，或导入已有的 JSON 结果。');
    }
    const outcome = compute(sampleResult);
    if (isSample) {
      const what = mode === 'image' ? '图标或截图' : '文件';
      const count = sampleResult.available;
      if (count) {
        info.textContent = `${rows.length} 条中有 ${count} 条可判断。按${what}的原文件匹配，${mode === 'image' ? '相似图片、截图裁剪后可能不匹配。' : '更改编码或换行可能影响结果。'}`;
      } else if (mode === 'image' && !imported && canFetchIcons && sample) {
        info.textContent = outcome.fetching ? outcome.message : '已尝试获取当前页站点图标。';
      } else if (mode === 'image' && !imported && canFetchIcons) {
        info.textContent = '当前页结果没有平台返回的图标摘要；选择或拖入图片后会自动读取站点图标进行比对。';
      } else {
        info.textContent = `这 ${rows.length} 条结果都缺少${what}信息，无法判断是否匹配。`;
      }
    } else if (mode === 'fields') {
      info.textContent = '选项旁的数量按全部记录统计。下方预览筛选后会保留的结果。';
    }

    if (outcome.error) {
      setApply(false, '请检查筛选输入');
      return report(outcome.error, true);
    }
    info.title = info.textContent;
    setApply(outcome.ready && !outcome.fetching, outcome.fetching ? '正在获取站点图标，请稍候' : outcome.message);
    report(outcome.message || '', Boolean(outcome.error));
    if (outcome.keptRows?.length) paintResults(outcome.keptRows);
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

  // 平台未返回图标摘要时，选图后按结果页地址补算站点图标指纹（仅针对当前页）
  async function ensureIconDigests() {
    if (!canFetchIcons || imported) return;
    const sourceRows = rows;
    const targets = sourceRows.filter(needsIconDigest);
    if (!targets.length) return;
    if (digestInfo.rows === sourceRows && digestInfo.status === 'running') return;

    const run = ++digestRun;
    digestInfo = { rows: sourceRows, status: 'running', done: 0, total: targets.length };
    render();

    for (let i = 0; i < targets.length; i += ICON_FETCH_BATCH) {
      if (run !== digestRun || sourceRows !== rows) return;
      const batch = targets.slice(i, i + ICON_FETCH_BATCH);
      let digests = {};
      try {
        digests = await handlers.loadIconDigests(batch.map(row => ({ url: row.url }))) || {};
      } catch { /* 单个站点异常不影响其他记录 */ }
      if (run !== digestRun || sourceRows !== rows) return;

      for (const row of batch) {
        const next = cleanDigests(digests[row.url]);
        if (!next) continue;
        row.digests = cleanDigests({ ...(row.digests || {}), ...next });
      }
      digestInfo = {
        rows: sourceRows,
        status: 'running',
        done: Math.min(i + batch.length, targets.length),
        total: targets.length
      };
      handlers.onDigestsUpdated?.();
      render();
    }

    if (run !== digestRun || sourceRows !== rows) return;
    digestInfo = { rows: sourceRows, status: 'done', done: targets.length, total: targets.length };
    render();
  }

  function usePage() {
    imported = '';
    resetDigestInfo();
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
    dropHelp.textContent = MODES[mode][1] || '';
    input.accept = MODES[mode][2] || '';
    if (!dialog.open) {
      $('input[value="keep"]', dialog).checked = true;
      if (mode === 'fields') {
        const previous = handlers.getRules?.();
        if (previous) {
          fieldRules = previous.rules.map(rule => ({ ...rule }));
          $('input[value="' + previous.action + '"]', dialog).checked = true;
        }
      }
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
    setApply(false);
    if (files.length > 1) return report('请一次选择一个文件', true);
    const file = files[0];
    report('正在读取…');
    try {
      const value = await readLocalFile(file, kind);
      if (id !== revision) return;
      if (kind === 'json') {
        if (!value.length) throw new Error('文件中没有可用的资产记录');

        resetDigestInfo();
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
    if (only && /\.json$/i.test(files[0].name) && !(dialog.open && mode === 'file')) {
      if (!dialog.open) open(mode);
      void load(files, 'json');
      return;
    }
    const target = dialog.open && mode === 'file' ? 'file' : modeForFile(files[0]);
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
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    // close 事件异步派发，用户可能已再次拖入文件并打开了新面板。
    if (dialog.open) return;

    clear();
    resetDigestInfo();
    rows = [];
    imported = '';
    scope.title = scope.textContent = '';
  });
  clearBtn.onclick = () => {
    clear();
    $('input[value="keep"]', dialog).checked = true;
    if (mode === 'fields') ensureFields();
    render();
  };
  restore.onclick = () => { revision++; usePage(); };
  $('#match-import').onclick = () => jsonInput.click();
  drop.onclick = () => input.click();
  addRuleBtn.onclick = () => {
    if (!fieldOptions.length) return;
    fieldRules.push(newRule(fieldOptions[0]));
    paintRules();
    render();
    rulesBox.querySelector('.rb-match-rule:last-child .rb-match-rule-field')?.focus();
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
    const visible = new Set(outcome.keptRows.map(row => row.source));
    const action = actionMode();
    dialog.close();
    handlers.onApply?.(visible, action, mode === 'fields' ? fieldRules.map(rule => ({ ...rule })) : null);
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
