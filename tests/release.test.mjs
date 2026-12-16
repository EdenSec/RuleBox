import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectText, isRuntimeFile } from '../scripts/privacy-scan.mjs';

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
