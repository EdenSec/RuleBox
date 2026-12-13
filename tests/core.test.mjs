/**
 * core 纯函数单元测试。
 * 只覆盖不依赖浏览器 API 的模块，用 Node 内置 node:test，不引入任何第三方依赖：
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseVersion, compareVersions, isNewerVersion, readManifestVersion, resolveUpdateState,
  UPDATE_DEFAULT_PAGE
} from '../src/core/update-check.js';
import {
  normalizeQuery, clampPage, normalizePageSize, sanitizeSearchError, describeHttpStatus,
  buildProviderRequest, parseProviderResponse, SEARCH_QUERY_MAX
} from '../src/core/search-providers.js';
import { normalizeLookupHashes, sortLookupResults, getLookupProvider } from '../src/core/hash-lookup.js';
import {
  base58Encode, base58Decode, base32Encode, base32Decode, htmlEntityEncode, htmlEntityDecode,
  caesarShift, caesarDecode, timestampToDate, dateToTimestamp, convertRadix, decodeJwt,
  bytesToBase64Url, utf8Encode
} from '../src/core/codec.js';
import { computeHash, computeHmacBytes, splitBatch, identifyHash } from '../src/core/hash.js';
import { mergeSettings, DEFAULT_SETTINGS } from '../src/core/defaults.js';
import { extractVars, applyVars, missingVars } from '../src/core/template.js';
import { searchItems } from '../src/core/search.js';
import { parseHttpRequest, buildCsrfHtml } from '../src/core/csrf.js';
import { fitImageSize } from '../src/core/notebook-export.js';
import { localDateKey } from '../src/core/utils.js';

/* ------------------------------------------------------------------ */
/* 版本比较                                                            */
/* ------------------------------------------------------------------ */

test('版本号解析与比较', () => {
  assert.deepEqual(parseVersion('v2.8.0'), [2, 8, 0, 0]);
  assert.equal(parseVersion('main'), null);
  assert.equal(compareVersions('2.8.0', '2.7.10'), 1);
  assert.equal(compareVersions('2.8', '2.8.0.0'), 0);
  assert.equal(compareVersions('2.0.0', '2.0.1'), -1);
  assert.equal(isNewerVersion('2.9.0', '2.8.0'), true);
  assert.equal(isNewerVersion('2.8.0', '2.8.0'), false);
});

test('远端清单只认 MV3 版本号', () => {
  assert.equal(readManifestVersion({ manifest_version: 3, version: '2.8.1' }), '2.8.1');
  assert.equal(readManifestVersion({ manifest_version: 2, version: '9.9' }), '');
  assert.equal(readManifestVersion({ manifest_version: 3, version: 'release' }), '');
  assert.equal(readManifestVersion(null), '');
});

test('更新横幅状态每次按真实版本重算', () => {
  const dirty = resolveUpdateState({ latestVersion: '2.9.0', pageUrl: 'javascript:alert(1)' }, '2.8.0');
  assert.equal(dirty.show, true);
  assert.equal(dirty.pageUrl, UPDATE_DEFAULT_PAGE);

  const dismissed = resolveUpdateState({ latestVersion: '2.9.0', dismissedVersion: '2.9.0' }, '2.8.0');
  assert.equal(dismissed.show, false);

  const alreadyNewer = resolveUpdateState({ latestVersion: '2.7.0' }, '2.8.0');
  assert.equal(alreadyNewer.hasUpdate, false);
});

/* ------------------------------------------------------------------ */
/* 测绘平台请求与错误处理                                              */
/* ------------------------------------------------------------------ */

test('查询参数与分页归一化', () => {
  assert.equal(normalizeQuery('x'.repeat(SEARCH_QUERY_MAX + 50)).length, SEARCH_QUERY_MAX);
  assert.equal(clampPage(-5), 1);
  assert.equal(clampPage('3'), 3);
  assert.equal(clampPage('abc'), 1);
  assert.ok([10, 20, 50].includes(normalizePageSize(999)));
});

test('错误信息脱敏与状态码文案', () => {
  const masked = sanitizeSearchError('request key=SECRET-KEY failed', 'SECRET-KEY');
  assert.equal(masked.includes('SECRET-KEY'), false);
  assert.ok(masked.includes('***'));
  assert.ok(describeHttpStatus(403).includes('鉴权'));
  assert.ok(describeHttpStatus(429).includes('频繁'));
});

test('平台请求构造：Key 不放 URL 的走请求头，厂商限制的才进查询串', () => {
  const quake = buildProviderRequest('quake', { query: 'app:"demo"', page: 1, size: 10, apiKey: 'K-1' });
  assert.equal(quake.headers['X-QuakeToken'], 'K-1');
  assert.equal(quake.url.includes('K-1'), false);

  const fofa = buildProviderRequest('fofa', { query: 'app="demo"', page: 1, size: 10, apiKey: 'K-2' });
  assert.ok(fofa.url.includes('qbase64='));
  assert.throws(() => buildProviderRequest('not-a-provider', { query: 'x', page: 1, size: 10, apiKey: '' }));
});

test('FOFA 响应解析保持字段顺序对应', () => {
  const parsed = parseProviderResponse('fofa', {
    size: 2,
    results: [['https://a.example', '192.0.2.10', '443', 'https', 'a.example', '标题', 'nginx', 'https://a.example']]
  });
  assert.equal(parsed.total, 2);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].ip, '192.0.2.10');
});

/* ------------------------------------------------------------------ */
/* 哈希反查输入与结果                                                  */
/* ------------------------------------------------------------------ */

test('反查输入归一化：小写、去重、剔除非法', () => {
  const hash = '5D41402ABC4B2A76B9719D911017C592';
  const result = normalizeLookupHashes(`${hash}\n${hash.toLowerCase()}\nnot-a-hash`);
  assert.deepEqual(result.hashes, [hash.toLowerCase()]);
  assert.equal(result.duplicates, 1);
  assert.ok(result.invalid.includes('not-a-hash'));
});

test('反查结果按用户输入顺序回填', () => {
  const first = '0cc175b9c0f1b6a831c399e269772661';
  const second = '900150983cd24fb0d6963f7d28e17f72';
  const sorted = sortLookupResults([{ hash: second, found: true, plaintext: 'abc' }], [first, second]);
  assert.equal(sorted[0].hash, first);
  assert.equal(sorted[0].found, false);
  assert.equal(sorted[1].plaintext, 'abc');
});

test('md5decrypt 单条失败与未收录要区分', () => {
  const rows = getLookupProvider('md5decrypt').parseResponse({
    success: true,
    results: [
      { hash: 'a', found: false, ok: false, error: 'quota exceeded' },
      { hash: 'b', found: false }
    ]
  });
  assert.ok(rows[0].error.includes('quota exceeded'));
  assert.equal(rows[1].error, '');
});

test('hashes.com 的 unfounds 是纯 hash 字符串数组也能对齐', () => {
  const target = '0cc175b9c0f1b6a831c399e269772661';
  const rows = getLookupProvider('hashes').parseResponse({ founds: [], unfounds: [target] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hash, target);
  assert.equal(rows[0].found, false);
  const sorted = sortLookupResults(rows, [target]);
  assert.equal(sorted[0].hash, target);
});

test('gromweb 遇到风控页时抛错而不是误报未找到', () => {
  const provider = getLookupProvider('gromweb');
  assert.throws(() => provider.parseResponse('<html>Attention Required! Cloudflare</html>', 'a'.repeat(32)), /无法识别/);
  assert.equal(provider.parseResponse('The MD5 hash could not be reversed', 'b'.repeat(32))[0].found, false);
});

test('短十六进制串也能给出哈希类型提示', () => {
  assert.equal(identifyHash('cbf43926')[0]?.name, 'CRC32 / 截断哈希');
  assert.equal(identifyHash('d41d8cd98f00b204')[0]?.name, 'MySQL 4.1 之前哈希');
});

/* ------------------------------------------------------------------ */
/* 编码解码边界                                                        */
/* ------------------------------------------------------------------ */

test('Base58 零字节边界与标准向量', () => {
  assert.equal(base58Encode('\u0000'), '1');
  assert.equal(base58Decode('1'), '\u0000');
  assert.equal(base58Encode('hello world'), 'StV1DL6CwTryKyV');
  for (const text of ['', 'abc', '\u0000abc', '中文测试']) {
    assert.equal(base58Decode(base58Encode(text)), text);
  }
});

test('Base32 往返与非法长度', () => {
  assert.equal(base32Encode('hello'), 'NBSWY3DP');
  assert.equal(base32Decode('NBSWY3DP'), 'hello');
  assert.equal(base32Decode(base32Encode('🙂')), '🙂');
  assert.throws(() => base32Decode('N'));
  assert.throws(() => base32Decode('NBS'));
});

test('HTML 实体边界与浏览器一致', () => {
  assert.equal(htmlEntityDecode('&#0;'), '\uFFFD');
  assert.equal(htmlEntityDecode('&#xD800;'), '\uFFFD');
  assert.equal(htmlEntityDecode('&#x110000;'), '\uFFFD');
  assert.equal(htmlEntityDecode(htmlEntityEncode('<a href="x">&</a>')), '<a href="x">&</a>');
});

test('Caesar 位移只接受整数', () => {
  assert.equal(caesarShift('abc', 3), 'def');
  assert.equal(caesarDecode('def', 3), 'abc');
  assert.equal(caesarShift('Hello', 13), 'Uryyb');
  assert.throws(() => caesarShift('abc', 1.5));
});

test('时间戳与日期互转口径一致', () => {
  assert.equal(timestampToDate('1704067200').iso, '2024-01-01T00:00:00.000Z');
  assert.ok(timestampToDate('17040672000').iso.startsWith('1970'));
  assert.equal(dateToTimestamp('2024-01-01'), dateToTimestamp('2024-01-01 00:00:00'));
  assert.equal(dateToTimestamp('2024-01-01', 'ms'), String(new Date(2024, 0, 1).getTime()));
});

test('任意进制转换保留符号与精度', () => {
  assert.equal(convertRadix('ff', 16, 10), '255');
  assert.equal(convertRadix('-1010', 2, 10), '-10');
  assert.equal(convertRadix('9007199254740993', 10, 16), '20000000000001');
});

test('JWT 只解码不验签', () => {
  const token = [
    bytesToBase64Url(utf8Encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))),
    bytesToBase64Url(utf8Encode(JSON.stringify({ sub: 'demo', exp: 1800000000 }))),
    'sig'
  ].join('.');
  const decoded = decodeJwt(token);
  // decodeJwt 返回的是格式化后的 JSON 文本，便于直接展示，因此这里解析后再断言
  assert.equal(JSON.parse(decoded.payload).sub, 'demo');
  assert.equal(JSON.parse(decoded.header).alg, 'HS256');
  assert.throws(() => decodeJwt('not-a-token'));
});

/* ------------------------------------------------------------------ */
/* 哈希与批量拆分                                                      */
/* ------------------------------------------------------------------ */

test('哈希算法与标准向量一致', async () => {
  assert.equal(await computeHash('md5', 'abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(
    await computeHash('sha256', 'abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
  assert.equal(await computeHash('md5', ''), 'd41d8cd98f00b204e9800998ecf8427e');
});

test('HMAC-SHA256 对齐 RFC 4231 用例', async () => {
  const digest = await computeHmacBytes('sha256', 'what do ya want for nothing?', utf8Encode('Jefe'));
  assert.equal(digest, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
});

test('HMAC 空密钥统一报错', async () => {
  for (const algo of ['md5', 'sha1', 'sha256', 'sha512']) {
    await assert.rejects(() => computeHmacBytes(algo, 'x', new Uint8Array(0)), /密钥不能为空/);
  }
});

test('批量拆分保留行内首尾空格', () => {
  assert.deepEqual(splitBatch(' abc \n\n123\r\n  '), [' abc ', '123']);
});

/* ------------------------------------------------------------------ */
/* 设置合并健壮性                                                      */
/* ------------------------------------------------------------------ */

test('导入配置里的空档案不会让合并崩溃', () => {
  const single = mergeSettings({ ai: { profiles: [null] } });
  assert.equal(single.ai.profiles.length, 1);
  assert.equal(typeof single.ai.profiles[0].id, 'string');

  const mixed = mergeSettings({ ai: { profiles: [{ providerId: 'deepseek' }, null, 'bad'] } });
  assert.equal(mixed.ai.profiles.length, 1);
  assert.equal(mixed.ai.profiles[0].providerId, 'deepseek');
  assert.equal(mixed.ai.profiles.some((item) => item.id === mixed.ai.activeProfileId), true);
});

test('空输入回落到默认设置', () => {
  assert.equal(mergeSettings(null).theme, DEFAULT_SETTINGS.theme);
  assert.equal(typeof mergeSettings({}).ai, 'object');
  assert.equal(typeof mergeSettings({}).ui, 'object');
});

test('AI 双开关归一化为同一状态', () => {
  // 历史配置只改过其中一个开关时，读取后两处必须一致
  const onlyGeneral = mergeSettings({ features: { ai: true }, ai: { enabled: false } });
  assert.equal(onlyGeneral.features.ai, false);
  const onlyAi = mergeSettings({ features: { ai: false }, ai: { enabled: true } });
  assert.equal(onlyAi.features.ai, true);
  // 非布尔值按未启用处理，避免字符串 "true" 被当成开启
  assert.equal(mergeSettings({ ai: { enabled: 'true' } }).ai.enabled, false);
});

/* ------------------------------------------------------------------ */
/* 笔记本导出图片尺寸                                                  */
/* ------------------------------------------------------------------ */

const EMU_PER_INCH = 914400;

test('长截图压到半页以内，比例保持不变', () => {
  const phone = fitImageSize(914, 2000);
  assert.ok(phone.cy <= 4.6 * EMU_PER_INCH + 1, '高度不得超过 4.6in');
  assert.ok(Math.abs(phone.cy / phone.cx - 2000 / 914) < 0.01, '缩放后比例应与原图一致');
  // 一页正文 9.69in，两张图加段间距仍放得下，不至于一张图占满一页
  assert.ok((phone.cy * 2) / EMU_PER_INCH < 9.69);
});

test('宽图只受宽度上限约束，小图不放大', () => {
  const wide = fitImageSize(1600, 900);
  assert.ok(wide.cx <= 6 * EMU_PER_INCH + 1);
  assert.ok(wide.cy < wide.cx);

  const small = fitImageSize(300, 200);
  assert.equal(Math.round(small.cx / EMU_PER_INCH * 100) / 100, 3.13);
});

test('非法尺寸返回零，不抛异常', () => {
  assert.deepEqual(fitImageSize(0, 0), { cx: 0, cy: 0 });
  assert.deepEqual(fitImageSize(-10, 20), { cx: 0, cy: 0 });
});

/* ------------------------------------------------------------------ */
/* 模板变量与 CSRF PoC                                                 */
/* ------------------------------------------------------------------ */

test('模板变量提取与替换', () => {
  assert.deepEqual(extractVars('a {{b}} {{b}} {{c}}'), ['b', 'c']);
  assert.equal(applyVars('{{a}}-{{b}}', { a: '1' }), '1-{{b}}');
  assert.deepEqual(missingVars('{{a}}-{{b}}', { a: '1' }), ['b']);
});

test('CSRF PoC 解析与转义', () => {
  const raw = [
    'POST /login HTTP/1.1',
    'Host: example.test',
    'Content-Type: application/x-www-form-urlencoded',
    '',
    'user=admin&token=a1'
  ].join('\n');
  const parsed = parseHttpRequest(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.action, 'http://example.test/login');
  assert.equal(parsed.fields.length, 2);

  const html = buildCsrfHtml({ action: 'https://example.test/x', method: 'POST', fields: [
    { name: 'q', value: '"><script>alert(1)</script>' }
  ] });
  assert.equal(html.includes('"><script>'), false);
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;'));
});

test('CSRF 解析不把请求体末尾的换行并入参数值', () => {
  const raw = [
    'POST /login HTTP/1.1',
    'Host: example.test',
    'Content-Type: application/x-www-form-urlencoded',
    '',
    'user=admin&password=123456',
    ''
  ].join('\r\n');
  const parsed = parseHttpRequest(raw);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.fields, [
    { name: 'user', value: 'admin' },
    { name: 'password', value: '123456' }
  ]);
});

test('CSRF 的 multipart 缺少 boundary 时给出准确原因', () => {
  const raw = [
    'POST /upload HTTP/1.1',
    'Host: example.test',
    'Content-Type: multipart/form-data',
    '',
    'a=1'
  ].join('\n');
  const parsed = parseHttpRequest(raw);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.error.includes('boundary'));
});

/* ------------------------------------------------------------------ */
/* 本地检索                                                            */
/* ------------------------------------------------------------------ */

test('只在说明中命中的自定义条目也能被搜到', () => {
  const base = { kind: 'snippet', platform: 'fofa', title: 'A', code: 'x', category: 'c', tags: [], group: '' };
  const builtin = { ...base, id: 'b1', desc: '说明里提到盲注' };
  const custom = { ...base, id: 'c1', custom: true, desc: '说明里提到盲注' };
  assert.equal(searchItems([builtin], '盲注').length, 1);
  assert.equal(searchItems([custom], '盲注').length, 1);
  // 完全匹配标题时仍是内置优先，降权只影响同分排序
  const ranked = searchItems([custom, builtin], 'A');
  assert.deepEqual(ranked.map((item) => item.id), ['b1', 'c1']);
});

/* ------------------------------------------------------------------ */
/* 日期键                                                              */
/* ------------------------------------------------------------------ */

test('今日用量按本地日期计，不受 UTC 偏差影响', () => {
  // 本地 2026-01-01 00:30（东八区对应 UTC 2025-12-31T16:30）
  const local = new Date(2026, 0, 1, 0, 30, 0);
  assert.equal(localDateKey(local), '2026-01-01');
  assert.equal(localDateKey(new Date(2026, 11, 9, 23, 59, 59)), '2026-12-09');
});
