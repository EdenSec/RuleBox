/** 面板与设置页共用的本地资料目录。浏览、筛选和展开不读写聊天记录。 */
import { el } from '../core/utils.js';
import { filterGuideRecords, guideLinks, validateGuide } from '../core/platform-guide.js';
import { guideInventory, inventoryRows } from '../core/guide-inventory.js';
import { emptyState, syncFilterSelect, toast } from './components.js';
import { mountOverlay } from './form-dialog.js';
import { icon } from './icons.js';

export async function loadPlatformGuide() {
  try {
    const url = new URL('../../skills/rulebox-platform-guide/references/catalog.json', import.meta.url);
    const response = await fetch(url, { credentials: 'omit', redirect: 'error' });
    if (!response.ok) return null;
    return validateGuide(await response.json());
  } catch {
    // 缺少资料包不影响其他面板。显式查阅失败时禁止转交模型。
    return null;
  }
}

export function guideSourceLink({ url, label }, className = '') {
  return el('a', {
    className, text: label,
    attrs: { href: url, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }
  });
}

function guideEntry(catalog, row) {
  const platform = catalog.platforms[row.platform].name;
  const [source] = guideLinks(catalog, [row.id]);
  const summary = el('summary', { attrs: { tabindex: '0' } }, [
    icon('chevron'),
    el('span', { text: platform + ' · ' + row.title }),
    el('span', {
      className: row.source ? 'rb-guide-official' : 'rb-guide-pending',
      text: row.source ? '官方资料' : '摘录待复核'
    })
  ]);
  return el('details', { className: 'rb-guide-entry' }, [
    summary,
    el('p', { text: row.answer }),
    el('div', { className: 'rb-guide-source' }, [
      guideSourceLink(source),
      row.lines ? el('span', { text: '原稿 L' + row.lines }) : null
    ])
  ]);
}

function overviewContent(inventory, templateCounts, showPlatform) {
  const rows = inventoryRows(inventory, templateCounts);
  const heading = (text) => el('th', { text, attrs: { scope: 'col' } });
  const number = (value) => el('td', { text: value ?? '—' });
  const body = el('tbody');
  for (const row of rows) {
    const name = el('th', { attrs: { scope: 'row' } });
    if (row.total) {
      const open = el('button', {
        text: row.name, attrs: { type: 'button', 'aria-label': '浏览 ' + row.name + ' 的资料' }
      });
      open.addEventListener('click', () => showPlatform(row.id));
      name.append(open);
    } else {
      name.textContent = row.name;
    }
    body.append(el('tr', {}, [name, number(row.templates), number(row.total), number(row.sourced), number(row.pending)]));
  }
  const templates = templateCounts?.reduce((sum, row) => sum + row.count, 0);
  const withDocs = rows.filter((row) => row.total > 0);
  const headline = templateCounts
    ? `${rows.length} 个平台中，${withDocs.length} 个有资料，${rows.length - withDocs.length} 个仅有模板`
    : `${withDocs.length} 个平台有资料，模板统计暂不可用`;
  const table = el('table', { className: 'rb-guide-table', attrs: { 'aria-label': '各平台内置模板和资料数' } }, [
    el('thead', {}, [el('tr', {}, ['平台', '模板', '资料', '有出处', '待复核'].map(heading))]),
    body,
    el('tfoot', {}, [el('tr', {}, [
      el('th', { text: '合计', attrs: { scope: 'row' } }), number(templates),
      number(inventory.total), number(inventory.sourced), number(inventory.pending)
    ])])
  ]);
  return [
    el('div', { className: 'rb-guide-note' }, [
      el('strong', { text: headline }),
      el('span', { text: '点平台名查看释义。模板含已隐藏项，不含自定义项。资料按有无官方出处分类，数量不代表覆盖率。' })
    ]),
    table
  ];
}

export function openGuideBrowser(catalog, { platformId = 'all', templateCounts, overview = false } = {}) {
  if (!catalog) {
    toast('平台资料加载失败，请重新加载扩展。', 'warn', 3200);
    return;
  }
  const close = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--icon',
    attrs: { type: 'button', 'aria-label': '关闭资料库' }
  }, [icon('close')]);
  const platform = el('select', {
    className: 'rb-select rb-select--filter', attrs: { 'aria-label': '资料平台' }
  });
  const inventory = guideInventory(catalog);
  let scope = syncFilterSelect(platform, inventory.platforms, { allLabel: '全部平台', value: platformId });
  const source = el('select', {
    className: 'rb-select rb-select--filter', attrs: { 'aria-label': '资料来源' }
  });
  let status = syncFilterSelect(source, [
    { id: 'sourced', name: '有官方出处' }, { id: 'pending', name: '摘录待复核' }
  ], { allLabel: '全部来源', value: 'all' });
  const input = el('input', {
    className: 'rb-input',
    attrs: {
      type: 'search', placeholder: '搜平台、术语或释义', 'aria-label': '搜平台、术语或释义',
      autocomplete: 'off', spellcheck: 'false', maxlength: '128'
    }
  });
  const count = el('span', { attrs: { role: 'status', 'aria-atomic': 'true' } });
  const list = el('div', { className: 'rb-guide-results' });
  const filters = el('div', { className: 'rb-guide-filters' }, [platform, input]);
  const toggle = el('button', { className: 'rb-btn rb-btn--sm', attrs: { type: 'button' } });
  const content = overviewContent(inventory, templateCounts, (id) => {
    resetFilters(id);
    setOverview(false);
  });
  function resetFilters(id) {
    input.value = '';
    platform.value = scope = id;
    source.value = status = 'all';
    render();
  }
  function render() {
    const rows = filterGuideRecords(catalog, scope, input.value, status);
    const total = new Set(rows.map((row) => row.platform)).size;
    count.textContent = `${total} 个平台 · ${rows.length} 条`;
    if (rows.length) {
      list.replaceChildren(...rows.map((row) => guideEntry(catalog, row)));
    } else {
      const reset = el('button', {
        className: 'rb-btn rb-btn--sm', text: '查看全部资料', attrs: { type: 'button' }
      });
      reset.addEventListener('click', () => {
        resetFilters('all');
        input.focus();
      });
      list.replaceChildren(emptyState({ title: '没有匹配的资料', action: reset }));
    }
    list.scrollTop = 0;
  }
  platform.addEventListener('change', () => {
    scope = platform.value;
    render();
  });
  source.addEventListener('change', () => {
    status = source.value;
    render();
  });
  input.addEventListener('input', render);
  const stats = el('div', { className: 'rb-guide-results rb-guide-stats' }, content);
  const meta = el('div', { className: 'rb-guide-meta' }, [count, source]);
  function setOverview(active) {
    if (!active && !list.childElementCount) render();
    filters.hidden = meta.hidden = list.hidden = active;
    stats.hidden = !active;
    toggle.textContent = active ? '返回目录' : '收录概览';
    toggle.setAttribute('aria-expanded', String(active));
    if (active) toggle.focus();
    else input.focus();
  }
  toggle.addEventListener('click', () => setOverview(stats.hidden));

  const title = '本地资料库';
  const handle = mountOverlay(el('div', {
    className: 'rb-dialog rb-dialog--wide rb-guide',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title }
  }, [
    el('div', { className: 'rb-dialog-head' }, [
      el('h2', { className: 'rb-dialog-title', text: title }),
      el('span', { text: '快照 ' + catalog.reviewedOn }),
      toggle, close
    ]),
    filters, meta, list, stats
  ]));
  close.addEventListener('click', handle.close);
  setOverview(overview);
}
