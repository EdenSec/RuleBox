import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseProviderResponse } from '../src/core/search-providers.js';
import { getCyberSession, setCyberSession } from '../src/core/storage.js';
import {
  cleanDigests, indexShodanSamples, inventoryRows, matchList, matchSample, parseList, readLocalFile
} from '../src/core/local-match.js';

const hash = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');
const png = await readFile(new URL('../icons/icon16.png', import.meta.url));

test('本地清单忽略 BOM、重复项和空行，精确区分相似 IP、域名', async () => {
  const rows = inventoryRows([
    { ip: '192.0.2.1', url: 'https://example.test:8443/', title: '示例页面' },
    { ip: '192.0.2.10', domain: 'otherexample.test', server: 'Alpha' }
  ]);
  const input = await readLocalFile(new Blob(['\uFEFF192.0.2.1\r\n\n EXAMPLE.test \nexample.test']), 'list');
  assert.deepEqual(parseList(input), ['192.0.2.1', 'example.test']);
  for (const term of ['192.0.2.1', 'example.test', '示例']) {
    assert.deepEqual(matchList(rows, [term]), [rows[0]]);
  }
  assert.deepEqual(matchList(rows, ['alph']), [rows[1]]);
  assert.deepEqual(matchList(rows, []), []);
  assert.throws(() => parseList(Array.from({ length: 1001 }, (_, i) => i).join('\n')), /1000/);
  assert.throws(() => parseList('a'.repeat(262145)), /262144/);
});

test('已有 Shodan 数据只提取附件摘要，损坏的字段不会影响其他记录', async () => {
  const data = png.toString('base64');
  const raw = { matches: [
    { ip_str: '192.0.2.1', http: { favicon: { data }, robots: '示例\n', securitytxt: 'test' } },
    { ip_str: '192.0.2.2', http: { favicon: { data: 'invalid!' } }, opts: { screenshot: { data } } },
    { ip_str: '192.0.2.3' }
  ] };
  const { items } = parseProviderResponse('shodan', raw);
  await indexShodanSamples(items, raw.matches);
  assert.deepEqual(items[0].digests, { icon: hash(png), robots: hash('示例\n'), security: hash('test') });
  assert.deepEqual(items[1].digests, { screenshot: hash(png) });
  assert.equal(items[2].digests, undefined);
  assert.ok(!JSON.stringify(items).includes(data));
  const rows = inventoryRows(items);
  const image = await readLocalFile(new Blob([png]), 'image');
  assert.deepEqual(matchSample(rows, 'image', image).matches.map(row => row.reason), ['图标', '截图']);
  const file = await readLocalFile(new Blob(['示例\n']), 'file');
  const result = matchSample(rows, 'file', file);
  assert.equal(result.available, 1);
  assert.equal(result.matches[0].reason, 'robots.txt');
  assert.equal(matchSample(rows, 'file', image).matches.length, 0);
});

test('ZoomEye 可选图标摘要可供本地比对，缺少字段的旧结果不计入可比对数', async () => {
  const value = hash(png, 'md5').toUpperCase();
  const { items } = parseProviderResponse('zoomeye', { code: 60000, data: [
    { ip: '192.0.2.10', iconhash_md5: value }, { ip: '192.0.2.11' }
  ] });
  const sample = await readLocalFile(new Blob([png]), 'image');
  const result = matchSample(inventoryRows(items), 'image', sample);
  assert.equal(result.available, 1);
  assert.equal(result.matches[0].ip, '192.0.2.10');
  assert.equal(matchSample(inventoryRows(items), 'file', sample).available, 0);
});

test('导入 JSON 和恢复快照仅接受合法摘要，丢弃原文件及额外字段', async t => {
  let data;
  globalThis.window = { localStorage: {
    setItem: (_, value) => { data = value; }, getItem: () => data
  } };
  t.after(() => { delete globalThis.window; });
  const item = { title: 'test', digests: { file: hash('abc'), icon: 'invalid', other: 'private' }, body: 'secret' };
  const results = [{ ok: true, provider: 'shodan', items: [item] }, { ok: false, items: [item] }];
  const original = JSON.stringify({ results });
  const rows = await readLocalFile(new Blob([original]), 'json');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].digests, { file: hash('abc') });
  assert.equal(rows[0].body, undefined);
  assert.equal(cleanDigests({ icon: 'z'.repeat(64) }), null);
  assert.equal(matchSample(rows, 'file', await readLocalFile(new Blob(['abc']), 'file')).matches.length, 1);
  await setCyberSession({ providers: ['shodan'], query: 'test', results });
  assert.deepEqual((await getCyberSession()).results[0].items[0].digests, rows[0].digests);
  assert.doesNotMatch(data, /secret|invalid|private/);
});

test('拒绝空文件、伪图片、损坏的文本和超限文件', async () => {
  await assert.rejects(readLocalFile(new Blob(), 'file'), /为空/);
  await assert.rejects(readLocalFile(new Blob(['<svg/>']), 'image'), /图片/);
  await assert.rejects(readLocalFile(new Blob([Uint8Array.of(255)]), 'list'), /UTF-8/);
  await assert.rejects(readLocalFile(new Blob(['hello\0']), 'list'), /UTF-8/);
  await assert.rejects(readLocalFile(new Blob(['{']), 'json'), /JSON/);
  await assert.rejects(readLocalFile({ size: 4194305 }, 'image'), /4 MiB/);
  assert.throws(() => inventoryRows(Array(5001).fill({ ip: '192.0.2.1' })), /5000/);
  assert.deepEqual(inventoryRows([]), []);
});
