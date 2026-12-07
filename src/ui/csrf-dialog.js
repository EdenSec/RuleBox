/**
 * CSRF PoC 生成弹窗
 * 粘贴一条原始 HTTP 请求，解析出 action 与参数，生成与 Burp 同构的自动提交 HTML。
 * 解析与生成都在 core/csrf.js，本文件只负责交互与展示。
 */

import { el, copyText, downloadText, formatBytes } from '../core/utils.js';
import { generateCsrfPoc } from '../core/csrf.js';
import { toast } from './components.js';
import { mountOverlay } from './form-dialog.js';
import { icon } from './icons.js';

// 示例只使用保留域名，避免把真实测试目标写进代码
const SAMPLE_REQUEST = [
  'POST /profile/edit HTTP/1.1',
  'Host: target.example',
  'Content-Type: application/x-www-form-urlencoded',
  '',
  'email=attacker%40example.com&displayName=demo'
].join('\n');

const TECHNIQUE_LABELS = {
  'form-get': 'GET 表单',
  'form-post': 'POST 表单',
  'form-multipart': 'multipart 表单',
  'form-textplain': 'text/plain 表单'
};

/**
 * 打开生成弹窗
 * @param {object} [options]
 * @param {string} [options.title] 弹窗标题
 * @returns {{close: () => void}}
 */
export function openCsrfGeneratorDialog({ title = '从请求包生成 CSRF PoC' } = {}) {
  let html = '';

  const request = el('textarea', {
    className: 'rb-textarea rb-mono',
    attrs: {
      rows: '8',
      placeholder: SAMPLE_REQUEST,
      spellcheck: 'false',
      'aria-label': '原始 HTTP 请求'
    }
  });

  const autoSubmit = el('input', { attrs: { type: 'checkbox' } });
  autoSubmit.checked = true;

  const status = el('p', { className: 'rb-field-hint', text: '粘贴请求后自动生成' });
  const error = el('p', { className: 'rb-form-error', attrs: { role: 'alert' } });
  const warnings = el('ul', { className: 'rb-csrf-warnings' });
  const preview = el('pre', {
    className: 'rb-dialog-preview-code rb-dialog-preview-code--tall is-empty',
    text: '（生成结果会显示在这里）'
  });

  const sampleButton = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '填入示例',
    attrs: { type: 'button' }
  });

  const copyButton = el('button', {
    className: 'rb-btn rb-btn--primary',
    attrs: { type: 'button' }
  }, [icon('copy'), el('span', { text: '复制 HTML' })]);

  const downloadButton = el('button', {
    className: 'rb-btn rb-btn--ghost',
    attrs: { type: 'button' }
  }, [icon('download'), el('span', { text: '下载 .html' })]);

  const cancelButton = el('button', {
    className: 'rb-btn rb-btn--ghost',
    text: '取消',
    attrs: { type: 'button' }
  });

  const setActionsEnabled = (enabled) => {
    copyButton.disabled = !enabled;
    downloadButton.disabled = !enabled;
  };

  const refresh = () => {
    error.textContent = '';
    warnings.replaceChildren();
    const raw = request.value.trim();

    if (!raw) {
      html = '';
      status.textContent = '等待粘贴请求';
      preview.textContent = '（生成结果会显示在这里）';
      preview.classList.add('is-empty');
      setActionsEnabled(false);
      return;
    }

    const result = generateCsrfPoc(raw, { autoSubmit: autoSubmit.checked });
    if (!result.ok) {
      html = '';
      status.textContent = '未能生成';
      error.textContent = result.error;
      preview.textContent = '（生成失败，按上方提示修正请求）';
      preview.classList.add('is-empty');
      setActionsEnabled(false);
      // 生成失败时同样展示被忽略的请求头等警告，帮助定位真正的失败原因
      renderWarnings(result.warnings);
      return;
    }

    html = result.html;
    const label = TECHNIQUE_LABELS[result.technique] || result.technique;
    status.textContent = `${label} · ${result.fields.length} 个字段`;
    preview.textContent = html;
    preview.classList.remove('is-empty');
    setActionsEnabled(true);
    renderWarnings(result.warnings);
  };

  function renderWarnings(list) {
    for (const message of list || []) {
      warnings.append(el('li', {}, [icon('warning'), el('span', { text: message })]));
    }
  }

  request.addEventListener('input', refresh);
  autoSubmit.addEventListener('change', refresh);
  sampleButton.addEventListener('click', () => {
    request.value = SAMPLE_REQUEST;
    refresh();
    request.focus();
  });

  copyButton.addEventListener('click', async () => {
    if (!html) return;
    const ok = await copyText(html);
    toast(ok ? '已复制 CSRF PoC' : '复制失败，请检查剪贴板权限', ok ? 'success' : 'danger');
  });

  downloadButton.addEventListener('click', () => {
    if (!html) return;
    const size = downloadText('csrf-poc.html', html);
    if (!size) {
      toast('内容为空，未生成文件', 'warn');
      return;
    }
    toast(`已保存 csrf-poc.html（${formatBytes(size)}）`, 'success', 2600);
  });

  const dialog = el('div', {
    className: 'rb-dialog rb-dialog--wide',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title }
  }, [
    el('div', { className: 'rb-dialog-head' }, [
      el('h2', { className: 'rb-dialog-title', text: title }),
      el('button', {
        className: 'rb-btn rb-btn--ghost rb-btn--icon',
        attrs: { type: 'button', 'aria-label': '关闭' }
      }, [icon('close')])
    ]),
    el('div', { className: 'rb-dialog-body' }, [
      el('p', {
        className: 'rb-dialog-text',
        text: '从 Burp、浏览器开发者工具或代理日志里复制完整请求，第一行形如 GET /path HTTP/1.1，需带 Host 请求头。全部在本地解析，不会发出请求。'
      }),
      el('div', { className: 'rb-field' }, [
        el('div', { className: 'rb-field-label' }, [
          el('span', { text: '原始 HTTP 请求' }),
          sampleButton
        ]),
        request
      ]),
      el('div', { className: 'rb-csrf-status' }, [
        status,
        el('div', { className: 'rb-field-row rb-field-row--inline' }, [
          el('span', { className: 'rb-field-row-title', text: '自动提交' }),
          el('label', { className: 'rb-switch' }, [autoSubmit, el('span')])
        ])
      ]),
      warnings,
      error,
      el('div', { className: 'rb-dialog-preview' }, [
        el('span', { className: 'rb-dialog-preview-label', text: '生成的 HTML' }),
        preview
      ])
    ]),
    el('div', { className: 'rb-dialog-foot' }, [cancelButton, downloadButton, copyButton])
  ]);

  const handle = mountOverlay(dialog);
  dialog.querySelector('.rb-dialog-head button').addEventListener('click', () => handle.close());
  cancelButton.addEventListener('click', () => handle.close());

  refresh();
  request.focus();
  return handle;
}
