/**
 * 笔记打印页
 *
 * 笔记本「导出为 PDF」会在新标签页打开本页：从 storage.session 取一次内容，
 * 渲染完成后自动调起打印，用户在打印窗口选「另存为 PDF」即可保存。
 * 之所以不在扩展弹窗里用隐藏 iframe 打印：弹窗一旦把焦点让给打印预览窗口
 * 就会被浏览器销毁，预览还没出来页面就没了，表现为「点了没反应」。
 * 内容取走后立即删除，本页不留任何笔记副本。
 */

import { buildPrintDocument, PRINT_PAYLOAD_KEY } from '../core/notebook-export.js';

const docRoot = document.getElementById('doc');
const hint = document.getElementById('hint');

function showMessage(text) {
  docRoot.className = 'empty';
  docRoot.textContent = text;
}

/** 取出一次性内容并清空存储，避免笔记在会话存储里多留一份 */
async function takePayload() {
  const stored = await chrome.storage.session.get(PRINT_PAYLOAD_KEY);
  const payload = stored ? stored[PRINT_PAYLOAD_KEY] : null;
  if (payload) await chrome.storage.session.remove(PRINT_PAYLOAD_KEY);
  return payload || null;
}

function render(payload) {
  const { title, css, bodyHtml } = buildPrintDocument(payload);
  document.title = title;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  // bodyHtml 已经过 sanitizeNoteHtml 白名单清洗，不含脚本与事件属性
  docRoot.innerHTML = bodyHtml;
}

/** 等图片解码完成再打印，否则 PDF 里可能出现空白图位 */
function waitForImages(root) {
  const pending = Array.from(root.querySelectorAll('img'))
    .filter((image) => !image.complete)
    .map((image) => new Promise((resolve) => {
      image.addEventListener('load', resolve, { once: true });
      image.addEventListener('error', resolve, { once: true });
    }));
  return Promise.all(pending);
}

async function main() {
  let payload = null;
  try {
    payload = await takePayload();
  } catch {
    // 存储不可用时按无内容处理，页面给出明确提示而不是白屏
    payload = null;
  }

  if (!payload) {
    showMessage('没有可打印的笔记内容，请回到笔记本重新点击「导出为 PDF」。');
    return;
  }

  render(payload);
  await waitForImages(docRoot);
  // 再让出一帧，等布局稳定后调打印，避免分页按旧尺寸计算
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 60)));

  window.addEventListener('afterprint', () => {
    hint.hidden = false;
  }, { once: true });

  window.print();
}

void main();
