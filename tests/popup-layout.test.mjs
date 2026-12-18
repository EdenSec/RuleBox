import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/popup/popup.css', import.meta.url), 'utf8');

test('主导航位于搜索栏之前，切换标签时导航栏不会上下跳动', () => {
  const navIndex = html.indexOf('<nav class="rb-tabs"');
  const searchIndex = html.indexOf('id="searchbar"');
  assert.ok(navIndex > -1, '缺少主导航');
  assert.ok(searchIndex > -1, '缺少搜索栏');
  assert.ok(navIndex < searchIndex, '搜索栏必须位于主导航之后');
  assert.ok(html.indexOf('</nav>', navIndex) < searchIndex, '搜索栏必须在主导航容器之外');
});

test('主导航与工具子导航固定高度、居中且不换行', () => {
  assert.match(css, /\.rb-tabs\s*\{[^}]*\bheight:\s*36px;/s);
  assert.match(css, /\.rb-tab\s*\{[^}]*display:\s*inline-flex;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.rb-tool-nav\s*\{[^}]*\bheight:\s*30px;/s);
  assert.match(css, /\.rb-tool-tab\s*\{[^}]*display:\s*inline-flex;[^}]*white-space:\s*nowrap;/s);
});

test('安全检测标签与面板已接入，主导航保持七列布局', () => {
  const tabs = html.match(/class="rb-tab(?:\s|")/g) || [];
  assert.equal(tabs.length, 7, '主导航应包含 7 个标签');
  assert.match(html, /id="tab-security"[^>]*data-tab="security"/s);
  assert.match(html, /id="panel-security"[^>]*data-panel="security"/s);
  assert.match(html, /id="security-root"/);
  assert.match(css, /\.rb-tabs\s*\{[^}]*grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*1fr\)\)/s);
});
