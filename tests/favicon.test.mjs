import assert from 'node:assert/strict';
import test from 'node:test';
import { extractHtmlIconUrls, looksLikeImageBytes } from '../src/core/favicon.js';

test('从页面 HTML 提取图标候选并按优先级解析相对地址', () => {
  const html = `<!doctype html><html><head>
    <base href="https://static.example.test/app/">
    <link href="/assets/logo.png" rel="shortcut icon" type="image/png">
    <link rel="apple-touch-icon" href="touch.png">
    <link rel="stylesheet" href="/style.css">
    <link rel="icon" href="data:image/png;base64,AAAA">
    <link rel="icon" href="//cdn.example.test/icon.ico?v=1&amp;x=2">
    <link rel="icon" href="http://127.0.0.1/icon.ico">
  </head></html>`;
  assert.deepEqual(extractHtmlIconUrls(html, 'https://site.example.test/'), [
    'https://static.example.test/assets/logo.png',
    'https://cdn.example.test/icon.ico?v=1&x=2',
    'https://static.example.test/app/touch.png',
    'https://site.example.test/favicon.ico'
  ]);
});

test('图标解析支持单引号、大小写、属性换序并跳过非 http 地址', () => {
  const html = `<LINK TYPE='image/x-icon' HREF='/cdn/logo.png' REL='ICON'>
    <link rel="mask-icon" href="javascript:alert(1)">
    <link rel="icon" href="http://localhost/icon.ico">
    <link rel="mask-icon" href="https://site.example.test/vector.svg">`;
  assert.deepEqual(extractHtmlIconUrls(html, 'https://site.example.test/'), [
    'https://site.example.test/cdn/logo.png',
    'https://site.example.test/vector.svg',
    'https://site.example.test/favicon.ico'
  ]);
});

test('站点图标解析拒绝非 http 页面地址，候选去重且不超过上限', () => {
  assert.deepEqual(extractHtmlIconUrls('<link rel="icon" href="/a.ico">', 'javascript:alert(1)'), []);
  assert.deepEqual(extractHtmlIconUrls('<link rel="icon" href="/a.ico">', 'file:///tmp/a.html'), []);
  const html = Array.from({ length: 12 }, (_, index) => (
    `<link rel="icon" href="/icon-${index}.png">`
  )).join('');
  const urls = extractHtmlIconUrls(html, 'https://site.example.test/');
  assert.equal(urls.length, 6);
  assert.equal(urls[0], 'https://site.example.test/icon-0.png');
  assert.equal(urls[5], 'https://site.example.test/icon-5.png');
  assert.equal(urls.includes('https://site.example.test/favicon.ico'), false);
});

test('图片文件头识别拒绝 HTML 假 200 页面与空内容', () => {
  assert.equal(looksLikeImageBytes(Uint8Array.from([0, 0, 1, 0, 1, 0])), true);
  assert.equal(looksLikeImageBytes(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0])), true);
  assert.equal(looksLikeImageBytes(Uint8Array.from([255, 216, 255, 224])), true);
  assert.equal(looksLikeImageBytes(new TextEncoder().encode('GIF89a')), true);
  assert.equal(looksLikeImageBytes(new TextEncoder().encode('RIFF0000WEBP')), true);
  assert.equal(looksLikeImageBytes(new TextEncoder().encode('<!doctype html><title>404</title>')), false);
  assert.equal(looksLikeImageBytes(new TextEncoder().encode('<html>')), false);
  assert.equal(looksLikeImageBytes(new Uint8Array(0)), false);
  assert.equal(looksLikeImageBytes(null), false);
});
