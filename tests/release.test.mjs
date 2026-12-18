import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { checkPackageEntries, inspectText, isRuntimeFile } from '../scripts/privacy-scan.mjs';

test('打包脚本只保留一个 UTF-8 BOM，兼容 Windows PowerShell 5.1', () => {
  const script = readFileSync(new URL('../scripts/pack-extension.ps1', import.meta.url), 'utf8');
  assert.match(script, /^\uFEFF(?!\uFEFF)/);
});

test('检查数据索引中的文件名大小写和漏包，不回显意外路径', () => {
  const path = 'src/data/index.json';
  const release = ['src/data/snippets/one.json', 'src/data/payloads/two.json'];
  const doc = { snippets: [{ path: 'snippets/one.json' }], payloads: [{ path: 'payloads/two.json' }] };
  assert.deepEqual(checkPackageEntries(path, doc, release), []);
  doc.snippets[0].path = 'snippets/One.json';
  doc.payloads[0].path = '../hidden.json';
  const errors = checkPackageEntries(path, doc, release);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((error) => !error.includes('hidden')));
});

test('浏览器清单引用的页面、脚本、样式和图标必须在发布清单内', () => {
  const path = 'manifest.json';
  const doc = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const release = [doc.action.default_popup, doc.options_ui.page, doc.side_panel.default_path,
    doc.background.service_worker, ...Object.values(doc.icons), ...Object.values(doc.action.default_icon),
    ...doc.content_scripts.flatMap((script) => [...script.js, ...script.css])];
  assert.deepEqual(checkPackageEntries(path, doc, release), []);
  for (const missing of new Set(release)) {
    assert.ok(checkPackageEntries(path, doc, release.filter((file) => file !== missing)).length, missing);
  }
});

test('发布检查仅报告位置与类型，不输出命中原文', () => {
  const marker = 'place.holder+private';
  const sample = 'aB7_'.repeat(9);
  const examples = [
    'Bearer ' + sample,
    'Cookie: sid=' + sample,
    'const cookie = "session=' + sample + '"',
    'const token = "' + sample + '"',
    'https://example.test/?key=' + sample,
    'sk-' + sample,
    'eyJ' + sample + '.' + sample + '.' + sample,
    '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----',
    'C:' + '/Users/' + sample,
    marker
  ];
  for (const value of examples) {
    const hits = inspectText('ok\n' + value, marker);
    assert.ok(hits.length);
    assert.ok(hits.every((hit) => hit.line === 2));
    assert.ok(!JSON.stringify(hits).includes(sample));
    assert.ok(!JSON.stringify(hits).includes(marker));
  }
  assert.deepEqual(inspectText('placeholder+private', marker), []);
  assert.deepEqual(inspectText('Authorization: Bearer ' + '$' + '{value}'), []);
});

test('打包保留全部工具及阅读依赖，拒绝配置备份和压缩包', () => {
  for (const path of [
    'src/ui/cookie-view.js', 'src/core/ip-lookup.js', 'src/core/update-check.js',
    'vendor/pdfjs/pdf.worker.min.mjs', 'vendor/tesseract/lang/eng.traineddata.gz'
  ]) assert.equal(isRuntimeFile(path), true, path);
  for (const path of [
    '.env', 'src/.env.local', 'src/data/cookies.json', 'src/data/rulebox-config-old.json',
    'src/core/debug.log', 'src/core/backup.zip', 'src/ui/.hidden.js', 'src/../a.js',
    'src/data/settings.local.json', 'vendor/tesseract/debug.js', '.uploads/demo.png'
  ]) assert.equal(isRuntimeFile(path), false, path);
});
