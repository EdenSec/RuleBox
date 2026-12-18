import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { parseProviderResponse } from '../src/core/search-providers.js';
import { getCyberSession, setCyberSession } from '../src/core/storage.js';
import {
  availableFields, cleanDigests, filterRows, imageDigests, indexQuakeSamples, indexShodanSamples, inventoryRows,
  matchList, matchSample, normalizeIconHash, normalizeIconMmh3, parseList, readLocalFile, retainedRows
} from '../src/core/local-match.js';
import { faviconHash, murmur3_32 } from '../src/core/mmh3.js';

const hash = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');
const png = await readFile(new URL('../icons/icon16.png', import.meta.url));

test('同名条目按来源分别筛选，预览所用记录能直接映射回原始分组', () => {
  const items = [{ title: '同名', port: 80 }, { title: '同名', port: 8080 }, { title: '同名', port: 80 }];
  const results = [
    { provider: 'fofa', ok: true, items: items.slice(0, 2) },
    { provider: 'hunter', ok: true, items: items.slice(2) },
    { provider: 'shodan', ok: false, items: [items[0]] }
  ];
  const rows = inventoryRows({ results }, { keepSource: true });
  const matches = filterRows(rows, [
    { field: 'provider', op: 'equals', value: 'fofa' },
    { field: 'port', op: 'equals', value: '80' }
  ]);
  assert.equal(retainedRows(rows, matches, 'keep')[0].source, items[0]);
  const rest = retainedRows(rows, matches, 'exclude');
  assert.equal(rest.length, 2);
  assert.equal(rest[1].source, items[2]);
  assert.equal(results[0].items.length, 2);
});

test('区分有图标信息与图标匹配，导入和当前页排除时均保留信息不足的记录', () => {
  const data = [
    { title: '相同', digests: { icon: hash(png) } },
    { title: '不同', digests: { icon: hash('other') } },
    { title: '未提供' }
  ];
  for (const keepSource of [true, false]) {
    const rows = inventoryRows(data, { keepSource });
    const present = filterRows(rows, [{ field: 'icon', op: 'present' }]);
    assert.equal(present.length, 2);
    const { available, matches } = matchSample(rows, 'image', { sha256: hash(png) });
    assert.equal(available, 2);
    assert.equal(matches.length, 1);
    assert.deepEqual(retainedRows(rows, matches, 'exclude'), rows.slice(1));
    assert.doesNotThrow(() => JSON.stringify(matches));
  }
});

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

test('图标哈希统一为小写 MD5，拒绝 SHA-256 和非法值', () => {
  const md5 = hash(png, 'md5');
  assert.equal(normalizeIconHash(`  ${md5.toUpperCase()}  `), md5);
  assert.equal(normalizeIconHash(hash(png)), '');
  assert.equal(normalizeIconHash('z'.repeat(32)), '');
  assert.equal(normalizeIconHash(''), '');
  assert.equal(normalizeIconHash(null), '');
  assert.deepEqual(cleanDigests({ iconHash: md5.toUpperCase() }), { iconMd5: md5 });
  assert.deepEqual(cleanDigests({ icon_hash: md5 }), { iconMd5: md5 });
  assert.deepEqual(cleanDigests({ iconMd5: md5, iconHash: 'f'.repeat(32) }), { iconMd5: md5 });
  assert.deepEqual(cleanDigests({ icon: hash(png), iconHash: 'bad' }), { icon: hash(png) });
});

test('图标 MurmurHash3 指纹可归一化并与本地图片比对', async () => {
  const mmh3 = faviconHash(png);
  assert.equal(murmur3_32('foo'), -156908512);
  assert.equal(mmh3, '182438644');
  assert.equal(normalizeIconMmh3(` ${mmh3} `), mmh3);
  assert.equal(normalizeIconMmh3(4294967296 - 156908512), '-156908512');
  assert.equal(normalizeIconMmh3('not-a-hash'), '');
  assert.equal(normalizeIconMmh3('2147483648.5'), '');
  assert.equal(normalizeIconMmh3(4294967296), '');
  assert.deepEqual(cleanDigests({ iconHash: Number(mmh3) }), { iconMmh3: mmh3 });
  assert.deepEqual(cleanDigests({ icon_hash: mmh3 }), { iconMmh3: mmh3 });
  assert.deepEqual(cleanDigests({ iconHash: '-247388890', iconMd5: hash(png, 'md5') }), {
    iconMd5: hash(png, 'md5'), iconMmh3: '-247388890'
  });
});

test('FOFA 整数 icon_hash 可参与本地图片筛选', async () => {
  const mmh3 = faviconHash(png);
  const { items } = parseProviderResponse('fofa', {
    results: [
      ['https://match.example.test', '192.0.2.1', '443', 'https', 'match.example.test', '匹配站点', 'nginx',
        'https://match.example.test', Number(mmh3)],
      ['https://other.example.test', '192.0.2.2', '443', 'https', 'other.example.test', '其他站点', 'nginx',
        'https://other.example.test', -247388890]
    ],
    total: 2
  });
  assert.deepEqual(items[0].digests, { iconMmh3: mmh3 });
  assert.deepEqual(items[1].digests, { iconMmh3: '-247388890' });
  const rows = inventoryRows(items);
  const sample = await readLocalFile(new Blob([png]), 'image');
  assert.equal(sample.mmh3, mmh3);
  const matched = matchSample(rows, 'image', sample);
  assert.equal(matched.available, 2);
  assert.deepEqual(matched.matches.map(row => row.title), ['匹配站点']);
  assert.equal(matched.matches[0].reason, '图标 (MMH3)');
  const excluded = matchSample(rows, 'image', sample, true);
  assert.deepEqual(excluded.matches.map(row => row.title), ['其他站点']);
  assert.equal((await readLocalFile(new Blob([png]), 'file')).mmh3, '');
});

test('图片摘要函数与本地选图结果一致，供站点图标补算复用', async () => {
  assert.deepEqual(await imageDigests(png), {
    icon: hash(png),
    iconMd5: hash(png, 'md5'),
    iconMmh3: faviconHash(png)
  });
  assert.equal(await imageDigests(new Uint8Array(0)), null);
});

test('Shodan 整数图标指纹与文件摘要共存', async () => {
  const data = png.toString('base64');
  const mmh3 = faviconHash(png);
  const md5 = hash(png, 'md5');
  const raw = { matches: [{ ip_str: '192.0.2.5', http: { favicon: { data, hash: Number(mmh3), md5 } } }] };
  const { items } = parseProviderResponse('shodan', raw);
  await indexShodanSamples(items, raw.matches);
  assert.deepEqual(items[0].digests, { iconMd5: md5, iconMmh3: mmh3, icon: hash(png) });
  const sample = await readLocalFile(new Blob([png]), 'image');
  const result = matchSample(inventoryRows(items), 'image', sample);
  assert.equal(result.available, 1);
  assert.equal(result.matches[0].reason, '图标');
});

test('Quake favicon.data 可补齐图标三种摘要并参与本地图片比对', async () => {
  const data = png.toString('base64');
  const raw = { data: [{ service: { http: { favicon: { data, hash: hash(png, 'md5') } } } }] };
  const { items } = parseProviderResponse('quake', {
    meta: { pagination: { total: 1 } },
    data: raw.data
  });
  assert.deepEqual(items[0].digests, { iconMd5: hash(png, 'md5') });
  await indexQuakeSamples(items, raw.data);
  assert.deepEqual(items[0].digests, {
    icon: hash(png), iconMd5: hash(png, 'md5'), iconMmh3: faviconHash(png)
  });
  assert.ok(!JSON.stringify(items).includes(data));
  const sample = await readLocalFile(new Blob([png]), 'image');
  const result = matchSample(inventoryRows(items), 'image', sample);
  assert.equal(result.available, 1);
  assert.equal(result.matches[0].reason, '图标');
});

test('0.zone 多图标 MD5 可与本地图片任一命中', async () => {
  const md5 = hash(png, 'md5');
  const { items } = parseProviderResponse('zerozone', {
    code: 0,
    total: 2,
    data: [
      { title: '多图标站点', url: 'https://multi.example.test', icon_md5_base64: [
        { md5: 'e'.repeat(32), base64: 'https://img.example.test/a.png' },
        { md5, base64: 'https://img.example.test/b.png' }
      ] },
      { title: '其他站点', url: 'https://other.example.test', icon_md5_base64: [{ md5: 'e'.repeat(32) }] }
    ]
  });
  assert.deepEqual(items[0].digests, { iconMd5: ['e'.repeat(32), md5] });
  assert.deepEqual(items[1].digests, { iconMd5: 'e'.repeat(32) });
  const rows = inventoryRows(items);
  const sample = await readLocalFile(new Blob([png]), 'image');
  const result = matchSample(rows, 'image', sample);
  assert.equal(result.available, 2);
  assert.deepEqual(result.matches.map(row => row.title), ['多图标站点']);
  assert.ok(availableFields(rows).some(field => field.key === 'icon' && field.count === 2));
});

test('FOFA 解析与查询快照保留合法 icon_hash，不保留额外私有字段', async t => {
  const md5 = hash(png, 'md5');
  const { items } = parseProviderResponse('fofa', {
    results: [
      ['https://example.test', '192.0.2.1', '443', 'https', 'example.test', '示例站点', 'nginx',
        'https://example.test', md5.toUpperCase()],
      ['https://bad.example.test', '192.0.2.2', '80', 'http', 'bad.example.test', '异常图标', 'nginx',
        'https://bad.example.test', 'not-a-hash']
    ],
    total: 2
  });
  assert.deepEqual(items[0].digests, { iconMd5: md5 });
  assert.equal(items[1].digests, undefined);

  let data;
  globalThis.window = { localStorage: {
    setItem: (_, value) => { data = value; }, getItem: () => data
  } };
  t.after(() => { delete globalThis.window; });
  const snapshotItem = {
    title: '含图标', ip: '192.0.2.9',
    iconHash: md5.toUpperCase(), icon_hash: 'f'.repeat(32),
    digests: { extra: 'private-field', icon: 'invalid' }
  };
  await setCyberSession({ providers: ['fofa'], query: 'icon_hash=1', results: [
    { ok: true, provider: 'fofa', items: [snapshotItem] }
  ] });
  const session = await getCyberSession();
  assert.deepEqual(session.results[0].items[0].digests, { iconMd5: md5 });
  assert.doesNotMatch(data, /private-field|invalid/);
});

test('字段筛选支持多条件、大小写忽略，缺失值不算命中', () => {
  const rows = inventoryRows([
    { title: 'Alpha 门户', provider: 'shodan', ip: '192.0.2.1', port: 443, status: 200, server: 'nginx' },
    { title: 'Beta 管理台', provider: 'fofa', ip: '192.0.2.2', port: '8080' },
    { title: 'Gamma', provider: 'fofa', ip: '192.0.2.3' }
  ]);
  assert.deepEqual(filterRows(rows, [{ field: 'title', op: 'contains', value: '管理' }]), [rows[1]]);
  assert.deepEqual(filterRows(rows, [{ field: 'server', op: 'equals', value: ' NGINX ' }]), [rows[0]]);
  assert.deepEqual(filterRows(rows, [{ field: 'port', op: 'equals', value: '443' }]), [rows[0]]);
  assert.deepEqual(filterRows(rows, [{ field: 'provider', op: 'differs', value: 'fofa' }]), [rows[0]]);
  // 缺失值对 equals/differs/contains/excludes 都不算命中，只有 missing 才匹配缺失
  assert.deepEqual(filterRows(rows, [{ field: 'server', op: 'differs', value: 'nginx' }]), []);
  assert.deepEqual(filterRows(rows, [{ field: 'server', op: 'excludes', value: 'ng' }]), []);
  assert.deepEqual(filterRows(rows, [{ field: 'server', op: 'missing' }]), [rows[1], rows[2]]);
  assert.deepEqual(filterRows(rows, [{ field: 'server', op: 'present' }]), [rows[0]]);
  assert.deepEqual(filterRows(rows, [
    { field: 'provider', op: 'equals', value: 'fofa' },
    { field: 'port', op: 'missing' }
  ]), [rows[2]]);
  assert.deepEqual(filterRows(rows, [{ field: 'title', op: 'unknown', value: 'A' }]), []);
});

test('字段选项统计出现次数与可选值，图标哈希兼容顶层字段', async () => {
  const md5 = hash(png, 'md5');
  const rows = inventoryRows({ results: [{
    ok: true,
    provider: 'fofa',
    items: [
      { title: 'Alpha 门户', url: 'https://alpha.example.test/', ip: '192.0.2.1', port: 443, status: 200,
        iconHash: md5.toUpperCase() },
      { title: 'Beta 管理台', domain: 'beta.example.test', ip: '192.0.2.2', port: '8080', icon_hash: md5 },
      { title: 'Gamma', ip: '192.0.2.3', digests: { iconMd5: hash('other', 'md5') } }
    ]
  }] });
  const fields = Object.fromEntries(availableFields(rows).map(item => [item.key, item]));
  assert.equal(fields.title.count, 3);
  assert.equal(fields.provider.choices.get('fofa'), 3);
  assert.equal(fields.port.choices.get('443'), 1);
  assert.equal(fields.port.choices.get('8080'), 1);
  assert.equal(fields.status.choices.get('200'), 1);
  assert.equal(fields.icon.count, 3);
  assert.equal(fields.domain.count, 1);
  assert.equal(fields.server, undefined);
  assert.equal(rows[0].digests.iconMd5, md5);
  assert.equal(rows[1].digests.iconMd5, md5);
  const image = await readLocalFile(new Blob([png]), 'image');
  const matched = matchSample(rows, 'image', image);
  assert.equal(matched.available, 3);
  assert.deepEqual(matched.matches.map(row => row.title), ['Alpha 门户', 'Beta 管理台']);
  assert.deepEqual(matched.matches.map(row => row.reason), ['图标 (MD5)', '图标 (MD5)']);
  assert.deepEqual(filterRows(rows, [{ field: 'file', op: 'missing' }]), rows);
  assert.deepEqual(filterRows(rows, [{ field: 'icon', op: 'contains', value: md5.slice(0, 8) }]), [rows[0], rows[1]]);
});

test('缺少图标摘要时仍保留选图入口，并自动补算当前页站点图标', () => {
  const source = readFileSync(new URL('../src/ui/local-match.js', import.meta.url), 'utf8');
  assert.match(source, /drop\.hidden = mode === 'fields' \|\| !rows\.length/);
  assert.doesNotMatch(source, /kind === 'image' \|\| kind === 'file'\) && !matchSample/);
  assert.match(source, /ensureIconDigests\(\)/);
  assert.match(source, /loadIconDigests\(batch\.map/);
  assert.match(source, /正在获取当前页站点图标并计算指纹/);
  const app = readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  assert.match(app, /rb:favicon-digests/);
  assert.match(app, /onDigestsUpdated/);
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
