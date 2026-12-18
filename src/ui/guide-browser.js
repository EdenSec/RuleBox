/** 面板与设置页共用的本地资料目录。浏览、筛选和展开不读写聊天记录。 */
import { el } from '../core/utils.js';
import { filterGuideRecords, guideLinks, validateGuide } from '../core/platform-guide.js';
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

export function openGuideBrowser(catalog, platformId = 'all') {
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
  const platforms = Object.entries(catalog.platforms).map(([id, { name }]) => ({ id, name }));
  let scope = syncFilterSelect(platform, platforms, { allLabel: '全部平台', value: platformId });
  const input = el('input', {
    className: 'rb-input',
    attrs: {
      type: 'search', placeholder: '搜平台、术语或释义', 'aria-label': '搜平台、术语或释义',
      autocomplete: 'off', spellcheck: 'false', maxlength: '128'
    }
  });
  const count = el('span', { attrs: { role: 'status', 'aria-atomic': 'true' } });
  const list = el('div', { className: 'rb-guide-results' });
  function render() {
    const rows = filterGuideRecords(catalog, scope, input.value);
    const total = new Set(rows.map((row) => row.platform)).size;
    count.textContent = `${total} 个平台 · ${rows.length} 条`;
    if (rows.length) {
      list.replaceChildren(...rows.map((row) => guideEntry(catalog, row)));
    } else {
      const reset = el('button', {
        className: 'rb-btn rb-btn--sm', text: '查看全部资料', attrs: { type: 'button' }
      });
      reset.addEventListener('click', () => {
        input.value = '';
        platform.value = scope = 'all';
        render();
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
  input.addEventListener('input', render);
  render();

  const title = '本地资料库';
  const handle = mountOverlay(el('div', {
    className: 'rb-dialog rb-dialog--wide rb-guide',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title }
  }, [
    el('div', { className: 'rb-dialog-head' }, [
      el('h2', { className: 'rb-dialog-title', text: title }),
      el('span', { text: '离线查阅，不消耗 AI 额度' }),
      close
    ]),
    el('div', { className: 'rb-guide-filters' }, [platform, input]),
    el('div', { className: 'rb-guide-meta' }, [
      count,
      el('span', { text: '快照 ' + catalog.reviewedOn })
    ]),
    list
  ]));
  close.addEventListener('click', handle.close);
  input.focus();
}
