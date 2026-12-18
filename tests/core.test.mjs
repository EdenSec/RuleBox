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
  buildProviderRequest, parseProviderResponse, providerPageSize, base64UrlUtf8, SEARCH_QUERY_MAX
} from '../src/core/search-providers.js';
import { normalizeLookupHashes, sortLookupResults, getLookupProvider } from '../src/core/hash-lookup.js';
import {
  base58Encode, base58Decode, base32Encode, base32Decode, htmlEntityEncode, htmlEntityDecode,
  caesarShift, caesarDecode, timestampToDate, dateToTimestamp, convertRadix, decodeJwt, detectCodec,
  bytesToBase64Url, utf8Encode
} from '../src/core/codec.js';
import { computeHash, computeHmacBytes, splitBatch, identifyHash } from '../src/core/hash.js';
import { mergeSettings, DEFAULT_SETTINGS } from '../src/core/defaults.js';
import { extractVars, applyVars, missingVars } from '../src/core/template.js';
import { searchItems, searchNotes } from '../src/core/search.js';
import { parseHttpRequest, buildCsrfHtml } from '../src/core/csrf.js';
import { fitImageSize, isAllowedNoteLink } from '../src/core/notebook-export.js';
import { localDateKey } from '../src/core/utils.js';
import { isPdfContentType, hasPdfMagic, looksLikePdf } from '../src/core/pdf-detect.js';
import { isPrivateHostname, isPrivateUrl } from '../src/core/net-guard.js';
import { needsEndpointConfirmation } from '../src/core/ai-client.js';
import { mask } from '../src/core/logger.js';
import {
  toLines, detectColumnStart, splitReadingOrder, mergeParagraphs, isTranslatable, groupPageText, groupPageBlocks
} from '../src/core/pdf-text.js';
import {
  planTextBatches, AI_BATCH_CHARS, BATCH_SEPARATOR, buildBatchTranslateSystemPrompt, mathDensity,
  splitMathSegments, joinMathSegments, placeholdersIntact, hasTranslatableLetters,
  protectGlossary, restoreGlossary, looksUntranslated, resolveBatchPart, prewarmLocalTranslator,
  protectMath, restoreMath, translateLocal, polishChineseTranslation,
  glossaryMarkersIntact, looksLikeAcademic, resolveTranslationGlossary, polishAcademicChinese,
  buildTranslateSystemPrompt
} from '../src/core/translate.js';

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
  const fofaParams = new URL(fofa.url).searchParams;
  // icon_hash 需要商业版权限，写入字段会让低权限账号整次查询失败
  assert.equal(fofaParams.get('fields'), 'host,ip,port,protocol,domain,title,server,link');
  assert.equal(fofa.url.includes('icon_hash'), false);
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

test('Hunter 查询语句使用 Base64URL 并保留填充', () => {
  assert.equal(base64UrlUtf8('???'), 'Pz8_');
  assert.equal(base64UrlUtf8('~~~'), 'fn5-');
  assert.equal(base64UrlUtf8('a'), 'YQ==');

  const query = 'web.title="测试???"';
  const request = buildProviderRequest('hunter', { query, page: 2, size: 10, apiKey: 'K-HUNTER' });
  const params = new URL(request.url).searchParams;
  assert.equal(params.get('search'), base64UrlUtf8(query));
  assert.equal(params.get('search').includes('+'), false);
  assert.equal(params.get('search').includes('/'), false);
  assert.equal(params.get('page'), '2');
  assert.equal(params.get('page_size'), '10');
  assert.equal(params.get('api-key'), 'K-HUNTER');
});

test('Quake 请求不再携带受限 include 字段', () => {
  const request = buildProviderRequest('quake', { query: 'title:"后台"', page: 2, size: 20, apiKey: 'K-QUAKE' });
  const body = JSON.parse(request.body);
  assert.equal(body.query, 'title:"后台"');
  assert.equal(body.start, 20);
  assert.equal(body.size, 20);
  assert.equal(body.include, undefined);
  assert.equal(request.headers['X-QuakeToken'], 'K-QUAKE');
});

test('ZoomEye 请求显式声明可用返回字段', () => {
  const request = buildProviderRequest('zoomeye', { query: 'title="cisco"', page: 1, size: 20, apiKey: 'K-ZOOM' });
  const body = JSON.parse(request.body);
  assert.equal(body.sub_type, 'all');
  assert.equal(body.page, 1);
  assert.equal(body.pagesize, 20);
  const fields = body.fields.split(',');
  for (const field of ['ip', 'port', 'domain', 'url', 'title', 'service', 'product', 'hostname', 'header.server.name', 'country.name', 'province.name', 'city.name', 'update_time']) {
    assert.ok(fields.includes(field), `缺少返回字段 ${field}`);
  }
  // 专业版字段不放进请求，避免低权限账号整次查询失败
  assert.equal(fields.includes('iconhash_md5'), false);
});

test('ZoomEye 响应解析兼容扁平地区字段与标题数组', () => {
  const parsed = parseProviderResponse('zoomeye', {
    code: 60000,
    total: 1,
    data: [{
      ip: '192.0.2.20',
      port: 443,
      url: 'https://z.example',
      title: ['示例站点'],
      service: 'https',
      product: 'nginx',
      'header.server.name': 'nginx/1.24',
      'country.name': '中国',
      'province.name': '浙江',
      'city.name': '杭州',
      update_time: '2026-01-02T03:04:05',
      iconhash_md5: 'A'.repeat(32)
    }]
  });
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, '示例站点');
  assert.equal(parsed.items[0].server, 'nginx');
  assert.equal(parsed.items[0].location, '中国 · 浙江 · 杭州');
  assert.equal(parsed.items[0].digests.iconMd5, 'a'.repeat(32));
});

test('DayDayMap 与 0.zone 响应解析原生图标 MD5', () => {
  const daydaymap = parseProviderResponse('daydaymap', {
    code: 200,
    data: { total: 1, list: [{ title: '地图站点', url: 'https://d.example', icon_md5: 'B'.repeat(32), time_stamp: '2026-01-02' }] }
  });
  assert.equal(daydaymap.items[0].digests.iconMd5, 'b'.repeat(32));

  const zerozone = parseProviderResponse('zerozone', {
    code: 0,
    total: 1,
    data: [{
      title: '零零示例',
      url: 'https://z.example',
      icon_md5_base64: [
        { md5: 'C'.repeat(32), base64: 'https://img.example/icon.png' },
        { md5: '', base64: 'https://img.example/' + 'd'.repeat(32) + '.ico' }
      ]
    }]
  });
  assert.equal(zerozone.items[0].digests.iconMd5.length, 2);
  assert.ok(zerozone.items[0].digests.iconMd5.includes('c'.repeat(32)));
  assert.ok(zerozone.items[0].digests.iconMd5.includes('d'.repeat(32)));
});

test('0.zone 查询类型识别覆盖 app 与 code 官方语法', () => {
  const typeOf = query => {
    const request = buildProviderRequest('zerozone', { query, page: 1, size: 10, apiKey: 'K-ZONE' });
    return JSON.parse(request.body).query_type;
  };
  assert.equal(typeOf('type==微信公众号'), 'app');
  assert.equal(typeOf('msg.iconUrl==https://img.example/a.png'), 'app');
  assert.equal(typeOf('tags=配置文件'), 'code');
  assert.equal(typeOf('email==@example.com'), 'email');
  assert.equal(typeOf('root_domain==example.com'), 'domain');
  assert.equal(typeOf('零零信安'), 'site');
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

test('自动识别只认能解出可读文本的候选', () => {
  // 已编码的内容：识别成对应的解码方向
  assert.deepEqual(detectCodec('aGVsbG8gd29ybGQ='), { id: 'base64', direction: 'decode' });
  assert.deepEqual(detectCodec('68656c6c6f'), { id: 'hex', direction: 'decode' });
  assert.deepEqual(detectCodec('%E4%B8%AD%E6%96%87'), { id: 'url', direction: 'decode' });
  assert.deepEqual(detectCodec('&#x4e2d;&#x6587;'), { id: 'html', direction: 'decode' });
  assert.equal(detectCodec('1700000000').id, 'timestamp');
  assert.equal(detectCodec('JBSWY3DPEBLW64TMMQ======').id, 'base32');

  // 原文：不能因为字符恰好都在字母表里就被当成 Base64 / Hex 解出乱码
  assert.equal(detectCodec('hello'), null);
  assert.equal(detectCodec('abcd'), null);
  assert.equal(detectCodec('deadbeef'), null);
  assert.equal(detectCodec('这是一段待编码的中文'), null);
  assert.equal(detectCodec('select * from users'), null);
  assert.equal(detectCodec('   '), null);

  // 结构像 JWT 但解不开时不能直接当成 JWT
  assert.equal(detectCodec('a.b.c'), null);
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
/* 笔记本检索、链接与导出                                              */
/* ------------------------------------------------------------------ */

test('笔记按多个关键词跨标题和正文搜索，保留原顺序且不会误搜 HTML', () => {
  const notes = [
    { title: 'Planning', text: '下午开会' },
    { title: '下午', text: 'PLAN' },
    { title: '下午', html: '<b>plan</b>' },
    { text: 'Plan' }
  ];
  assert.deepEqual(searchNotes(notes, '  下午\tplan  '), notes.slice(0, 2));
  assert.deepEqual(searchNotes(notes, 'Plan 晚上'), []);
  assert.equal(searchNotes(notes, ' '), notes);
});

test('笔记仅保留可解析的网页链接，过滤夹带用户信息和控制字符的地址', () => {
  assert.equal(isAllowedNoteLink('https://'), false);
  assert.equal(isAllowedNoteLink('http:invalid'), false);
  assert.equal(isAllowedNoteLink('https://name@example.test/a'), false);
  assert.equal(isAllowedNoteLink('https://exam\nple.test'), false);
  assert.equal(isAllowedNoteLink('https://example.test/path?ref=doc#page=1'), true);
});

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

/* ------------------------------------------------------------------ */
/* PDF 段落重建                                                        */
/* ------------------------------------------------------------------ */

/** 造一条 PDF.js 文字条目：transform 为 [a, b, c, d, x, y]，width 按字符数估算 */
function pdfChunk(str, x, y, size = 10) {
  return {
    str,
    transform: [size, 0, 0, size, x, y],
    width: str.length * size * 0.5,
    height: size
  };
}

/** 造一条竖排文字（旋转 90 度，如页面侧边的印章） */
function pdfRotatedChunk(str, x, y, size = 10) {
  return { str, transform: [0, size, -size, 0, x, y], width: size, height: size };
}

test('PDF 分行：同基线相邻文字合并，含语法空隙时补空格', () => {
  const lines = toLines([pdfChunk('Deep', 50, 700), pdfChunk('networks', 75, 700)]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'Deep networks');
});

test('PDF 分行：保留 PDF 里的独立空白条目，避免单词粘连', () => {
  const size = 11;
  const space = {
    str: ' ',
    transform: [size, 0, 0, size, 88.5, 700],
    width: 2.4,
    height: 0
  };
  const lines = toLines([pdfChunk('Theorem', 50, 700, size), space, pdfChunk('68.', 90.9, 700, size)]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'Theorem 68.');
});

test('PDF 分行：同一基线上跨栏留白的两块文字必须切成两行', () => {
  const lines = toLines([pdfChunk('left column text', 50, 700), pdfChunk('right column text', 320, 700)]);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => line.text).sort(), ['left column text', 'right column text']);
});

test('PDF 分行：后一条文字落在当前行左侧时不能并进同一行', () => {
  // 图注比正文低 2pt 且位于右侧，先被排序取到；它不能把左侧正文吞进去
  const lines = toLines([pdfChunk('Figure 1. caption text', 320, 702), pdfChunk('body text here', 50, 700)]);
  assert.equal(lines.length, 2);
});

test('PDF 分行：与正文朝向不同的竖排印章不计入正文', () => {
  const items = [pdfChunk('body line one', 50, 700), pdfRotatedChunk('arXiv:0000.00000', 30, 700)];
  const lines = toLines(items);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'body line one');
});

test('PDF 分栏：双栏版式能算出栏间切分点，单栏返回 null', () => {
  const twoColumn = [];
  for (let index = 0; index < 10; index += 1) {
    const y = 700 - index * 20;
    twoColumn.push({ text: 'left', x0: 50, x1: 286, y, size: 10 });
    twoColumn.push({ text: 'right', x0: 310, x1: 545, y, size: 10 });
  }
  const split = detectColumnStart(twoColumn, 612);
  assert.ok(split > 286 && split < 320, `分栏点应落在栏间留白内，实际 ${split}`);

  const singleColumn = [];
  for (let index = 0; index < 10; index += 1) {
    singleColumn.push({ text: 'line', x0: 72, x1: 540, y: 700 - index * 20, size: 10 });
  }
  assert.equal(detectColumnStart(singleColumn, 612), null);
});

test('PDF 阅读顺序：通栏内容在前，然后左栏、右栏', () => {
  const lines = [
    { text: 'left-1', x0: 50, x1: 286, y: 600, size: 10 },
    { text: 'title', x0: 100, x1: 500, y: 700, size: 16 },
    { text: 'right-1', x0: 310, x1: 545, y: 600, size: 10 }
  ];
  const streams = splitReadingOrder(lines, 300);
  assert.equal(streams.length, 3);
  assert.deepEqual(streams[0].map((line) => line.text), ['title']);
  assert.deepEqual(streams[1].map((line) => line.text), ['left-1']);
  assert.deepEqual(streams[2].map((line) => line.text), ['right-1']);
});

test('PDF 段落：正常行距合并成一段，末行偏短处收段', () => {
  const lines = [
    { text: 'first line of the paragraph reaches the right edge', x0: 50, x1: 545, y: 700, size: 10 },
    { text: 'second line also reaches the right edge of the column', x0: 50, x1: 545, y: 688, size: 10 },
    { text: 'short tail', x0: 50, x1: 200, y: 676, size: 10 },
    { text: 'next paragraph starts at the margin and is long enough', x0: 50, x1: 545, y: 664, size: 10 }
  ];
  const paragraphs = mergeParagraphs(lines);
  assert.equal(paragraphs.length, 2);
  assert.match(paragraphs[0].text, /short tail$/);
  assert.match(paragraphs[1].text, /^next paragraph/);
});

test('PDF 段落：行中公式之后的短续写不算段落结尾', () => {
  const lines = [
    { text: 'the encoder maps the input sequence to a', x0: 50, x1: 545, y: 700, size: 10 },
    { text: 'and the input for position t. This inherently', x0: 300, x1: 545, y: 688, size: 10 },
    { text: 'sequential nature precludes parallelization', x0: 50, x1: 300, y: 676, size: 10 }
  ];
  const paragraphs = mergeParagraphs(lines);
  assert.equal(paragraphs.length, 1);
});

test('PDF 段落：行末连字符换行拼回原词', () => {
  const lines = [
    { text: 'we explicitly reformulate the layers as learn-', x0: 50, x1: 545, y: 700, size: 10 },
    { text: 'ing residual functions instead of unreferenced ones', x0: 50, x1: 545, y: 688, size: 10 }
  ];
  const paragraphs = mergeParagraphs(lines);
  assert.equal(paragraphs.length, 1);
  assert.match(paragraphs[0].text, /as learning residual/);
});

test('PDF 段落：页码与纯符号行被丢弃', () => {
  const paragraphs = mergeParagraphs([
    { text: '12', x0: 300, x1: 310, y: 40, size: 10 },
    { text: '----', x0: 50, x1: 80, y: 60, size: 10 }
  ]);
  assert.equal(paragraphs.length, 0);
});

test('PDF 段落：公式与表格碎片不参与翻译', () => {
  assert.equal(isTranslatable('3×3, 64'), false);
  assert.equal(isTranslatable('1×1, 1024'), false);
  assert.equal(isTranslatable('12'), false);
  assert.equal(isTranslatable('+ = < >'), false);
  assert.equal(isTranslatable('Deep residual learning framework'), true);
});

test('PDF 整页：条目按双栏阅读顺序还原成段落', () => {
  const items = [pdfChunk('A Two Column Paper', 150, 740, 16)];
  for (let index = 0; index < 6; index += 1) {
    const y = 700 - index * 12;
    items.push(pdfChunk(`left column body line ${index}`, 50, y));
    items.push(pdfChunk(`right column body line ${index}`, 310, y));
  }
  const paragraphs = groupPageText(items, { width: 612, height: 792 });
  const texts = paragraphs.map((paragraph) => paragraph.text);
  assert.equal(texts[0], 'A Two Column Paper');
  const leftIndex = texts.findIndex((text) => text.startsWith('left column body line'));
  const rightIndex = texts.findIndex((text) => text.startsWith('right column body line'));
  assert.ok(leftIndex > -1 && rightIndex > -1);
  // 左栏必须整体排在右栏之前，不能交错
  assert.ok(leftIndex < rightIndex);
  assert.match(texts[leftIndex], /left column body line 5$/);
  assert.match(texts[rightIndex], /right column body line 5$/);
});

test('PDF 分栏：单栏页里居中的公式不能被判成右栏', () => {
  // 复刻真实单栏论文：正文通栏，公式与短续写散落在页面中部
  const lines = [];
  for (let index = 0; index < 20; index += 1) {
    lines.push({ text: 'body line that spans the full column width', x0: 71, x1: 524, y: 700 - index * 14, size: 11 });
  }
  for (let index = 0; index < 8; index += 1) {
    lines.push({ text: 'formula fragment', x0: 268, x1: 320, y: 660 - index * 70, size: 11 });
  }
  assert.equal(detectColumnStart(lines, 595), null);
});

test('PDF 分栏：两栏纵向不并排时（图注堆在右下角）不算双栏', () => {
  const lines = [];
  for (let index = 0; index < 12; index += 1) {
    lines.push({ text: 'left column full width line', x0: 50, x1: 286, y: 700 - index * 14, size: 10 });
  }
  for (let index = 0; index < 10; index += 1) {
    lines.push({ text: 'right caption line', x0: 310, x1: 545, y: 200 - index * 12, size: 10 });
  }
  assert.equal(detectColumnStart(lines, 612), null);
});

test('PDF 目录：连续点号被收掉，目录行可以翻译', () => {
  const lines = toLines([pdfChunk('1. Introduction.......... 4', 70, 700)]);
  assert.equal(lines[0].text, '1. Introduction 4');
  assert.equal(isTranslatable('1. Introduction.......... 4'), true);
  // 编号与小数点不受影响
  assert.equal(isTranslatable('Section 1.2.1 explains the idea'), true);
  assert.equal(isTranslatable('...........'), false);
});

test('PDF 目录：多级编号压低了字母占比也不能被当成公式碎片', () => {
  // 章节号与页码把字母占比压到门槛以下，但这一行是正文，必须照常翻译
  assert.equal(isTranslatable('4.3.4. Progress 49'), true);
  assert.equal(isTranslatable('4.3.5. Experiments and Results 51'), true);
  assert.equal(isTranslatable('B.2 Proof sketch 63'), true);
  // 公式碎片不能因为去掉数字就变成正文
  assert.equal(isTranslatable('max(0, x)'), false);
  assert.equal(isTranslatable('∑ x_i = 12.5'), false);
  assert.equal(isTranslatable('0.85 0.91 0.77'), false);
});

test('PDF 段落：角标并回正文，不把一句话切成三段', () => {
  // 复刻真实论文的文字层：正文 11pt，角标 7.7pt，紧贴上一行且落在行内
  const lines = [
    { text: 'the second membership being at the episode of m that t lies in, so that m', x0: 71, x1: 524, y: 749.2, size: 11 },
    { text: 'j+1', x0: 385, x1: 399, y: 746.5, size: 7.7 },
    { text: 'j', x0: 509, x1: 512, y: 746.5, size: 7.7 },
    { text: 'm . Moreover the target is not the root of the tree', x0: 71, x1: 520, y: 735.5, size: 11 }
  ];
  const paragraphs = mergeParagraphs(lines);
  assert.equal(paragraphs.length, 1);
  assert.match(paragraphs[0].text, /j\+1/);
  assert.match(paragraphs[0].text, /Moreover/);
});

test('PDF 段落：真正的行间公式与独立小字不并进正文', () => {
  const lines = [
    { text: 'Some body text that explains the rule in a sentence', x0: 71, x1: 520, y: 700, size: 11 },
    // 字号与正文相同、且离开上一行较远：是行间公式，不能并进正文
    { text: 'max(0, x)', x0: 200, x1: 380, y: 676, size: 11 },
    // 字号小但距离远：同样不并入
    { text: 'i+1', x0: 71, x1: 90, y: 660, size: 7.7 }
  ];
  const paragraphs = mergeParagraphs(lines);
  assert.ok(paragraphs.length >= 2);
  assert.equal(paragraphs[0].text.includes('max(0, x)'), false);
});

test('PDF 整页：角标不再单独成为公式块', () => {
  const items = [];
  for (let index = 0; index < 6; index += 1) {
    const y = 700 - index * 14;
    items.push(pdfChunk('a body line of a dense paper with symbols', 71, y, 11));
    items.push(pdfChunk('n+1', 300, y - 2.7, 7.7));
  }
  const blocks = groupPageBlocks(items, { width: 595 });
  assert.equal(blocks.filter((block) => block.type === 'formula').length, 0);
});

test('PDF 整页：目录行进入段落而不是公式块', () => {
  const items = [
    pdfChunk('4.3.4. Progress 49', 60, 700, 10),
    pdfChunk('4.3.5. Experiments 51', 60, 686, 10),
    pdfChunk('4.3.6. Ablation study 52', 60, 672, 10),
    pdfChunk('5. Conclusion and future work 63', 60, 658, 10)
  ];
  const blocks = groupPageBlocks(items, { width: 595 });
  assert.equal(blocks.filter((block) => block.type === 'formula').length, 0);
  const text = blocks.map((block) => block.text).join('\n');
  assert.match(text, /Progress 49/);
  assert.match(text, /Conclusion and future work 63/);
});

test('批量翻译：按字符预算分组，序号对应原文', () => {
  const texts = ['a'.repeat(1000), 'b'.repeat(1000), 'c'.repeat(1000), 'd'.repeat(100)];
  const batches = planTextBatches(texts, 2200);
  assert.deepEqual(batches, [[0, 1], [2, 3]]);

  // 单段超预算时也要单独成批，不能被跳过
  const big = planTextBatches(['x'.repeat(AI_BATCH_CHARS + 10), 'short'], AI_BATCH_CHARS);
  assert.deepEqual(big, [[0], [1]]);

  assert.deepEqual(planTextBatches([]), []);
});

test('批量翻译：提示词要求原样保留分段标记与段数', () => {
  const prompt = buildBatchTranslateSystemPrompt({ source: 'en', target: 'zh' }, 3);
  assert.match(prompt, /3 段/);
  assert.ok(prompt.includes(BATCH_SEPARATOR));
  assert.match(prompt, /数量与顺序必须与原文完全一致/);
});

test('公式片段：按数学片段切分，正文与符号顺序不变', () => {
  const text = 'the second component is Ψ(γ) where γ ∈ Σ, so x_i grows';
  const parts = splitMathSegments(text);
  const math = parts.filter((part) => part.math).map((part) => part.text);
  assert.ok(math.length >= 2);
  assert.ok(math.includes('Ψ'));
  // 拼回时符号原样保留，正文按顺序替换
  const translations = parts.filter((part) => !part.math && part.text.trim()).map((part) => '中');
  const joined = joinMathSegments(parts, translations);
  assert.match(joined, /Ψ/);
  assert.match(joined, /γ/);
  assert.equal(joined.includes('the second component'), false);
  // 没有公式的普通段落只有一段正文
  assert.deepEqual(splitMathSegments('plain english sentence'), [{ math: false, text: 'plain english sentence' }]);
});

test('公式片段：拼回时保留正文片段两侧空白，避免译文与符号粘连', () => {
  const parts = splitMathSegments('计算 α + β 的值');
  const pieces = parts.filter((part) => !part.math && part.text.trim()).map((part) => part.text.trim());
  const joined = joinMathSegments(parts, pieces.map((piece) => `T(${piece})`));
  assert.equal(joined, 'T(计算) α T(+) β T(的值)');
  assert.equal(hasTranslatableLetters(' + '), false);
  assert.equal(hasTranslatableLetters('计算'), true);
});

test('公式片段：占位符丢失或错位时判定为需要重翻', () => {
  assert.equal(placeholdersIntact('译文 ⟦M1⟧ 与 ⟦M2⟧ 都保留', 2), true);
  assert.equal(placeholdersIntact('译文【M1】与【M2】都保留', 2), true);
  // 丢一个
  assert.equal(placeholdersIntact('译文 ⟦M1⟧ 只剩一个', 2), false);
  // 顺序被调换
  assert.equal(placeholdersIntact('译文 ⟦M2⟧ 在前 ⟦M1⟧ 在后', 2), false);
  // 重复
  assert.equal(placeholdersIntact('译文 ⟦M1⟧ 与 ⟦M1⟧', 2), false);
  // 没有公式的段落不参与校验
  assert.equal(placeholdersIntact('普通译文', 0), true);
});

test('版面分块：两列对齐的短单元格识别成表格', () => {
  const items = [];
  // 表头 + 5 行两列表格，左列是代号，右列是短说明
  const rows = [
    ['rule', 'effect'],
    ['O-Insert', 'context created'],
    ['O-Retire', 'context removed'],
    ['O-Remove', 'field dropped'],
    ['L-Begin', 'fiber started'],
    ['L-Leave', 'fiber stopped']
  ];
  rows.forEach((row, index) => {
    const y = 700 - index * 16;
    items.push(pdfChunk(row[0], 60, y, 9));
    items.push(pdfChunk(row[1], 300, y, 9));
  });
  const blocks = groupPageBlocks(items, { width: 612 });
  const tables = blocks.filter((block) => block.type === 'table');
  assert.equal(tables.length, 1);
  assert.equal(tables[0].columns, 2);
  assert.equal(tables[0].rows.length, rows.length);
  assert.equal(tables[0].rows[1][0].text, 'O-Insert');
  // 代号列不翻译，说明列才是可译单元
  assert.equal(tables[0].rows[1][0].translatable, false);
  assert.equal(tables[0].rows[1][1].translatable, true);
});

test('版面分块：双栏正文不会被误判成表格', () => {
  const items = [];
  for (let index = 0; index < 8; index += 1) {
    const y = 700 - index * 12;
    // 两栏都是长句，且下一行接着上一行写（续行）
    items.push(pdfChunk('the quick brown fox jumps over', 50, y, 9));
    items.push(pdfChunk('lazy dogs while the program', 310, y, 9));
  }
  const blocks = groupPageBlocks(items, { width: 612 });
  assert.equal(blocks.filter((block) => block.type === 'table').length, 0);
  assert.ok(blocks.filter((block) => block.type === 'paragraph').length >= 2);
});

test('版面分块：连续公式碎片合并成一块，纯符号噪声被丢弃', () => {
  const items = [
    pdfChunk('Some body text that explains the rule in a full sentence.', 60, 700, 10),
    pdfChunk('Γ ⊢ t : T', 200, 676, 10),
    pdfChunk('↑ ↑ ↑', 250, 660, 10),
    pdfChunk('σ ∈ Σ', 210, 644, 10)
  ];
  const blocks = groupPageBlocks(items, { width: 595 });
  const formulas = blocks.filter((block) => block.type === 'formula');
  assert.equal(formulas.length, 1);
  assert.match(formulas[0].text, /Γ ⊢ t : T/);
  assert.match(formulas[0].text, /σ ∈ Σ/);
  assert.ok(!formulas[0].text.includes('↑'));
});

test('公式占比：数学符号密度用于提示机翻可靠性', () => {
  assert.ok(mathDensity('𝛾 = edit(Ψ(𝛾))') > 0.2);
  assert.ok(mathDensity('This section explains the design in plain English.') < 0.02);
});

test('PDF 识别：内容类型与文件头都能判定，HTML 不会误判', () => {
  assert.equal(isPdfContentType('application/pdf'), true);
  assert.equal(isPdfContentType('application/pdf; charset=binary'), true);
  assert.equal(isPdfContentType('application/x-pdf'), true);
  assert.equal(isPdfContentType('text/html; charset=utf-8'), false);
  assert.equal(isPdfContentType(''), false);

  const pdfHead = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
  const htmlHead = new Uint8Array([0x3c, 0x21, 0x44, 0x4f, 0x43]);
  assert.equal(hasPdfMagic(pdfHead), true);
  assert.equal(hasPdfMagic(htmlHead), false);
  assert.equal(hasPdfMagic(new Uint8Array([0x25, 0x50])), false);
  assert.equal(hasPdfMagic(null), false);

  // 无后缀地址常见两种情况：类型明确，或类型是 octet-stream 但文件头是 %PDF
  assert.equal(looksLikePdf({ contentType: 'application/pdf', head: null }), true);
  assert.equal(looksLikePdf({ contentType: 'application/octet-stream', head: pdfHead }), true);
  assert.equal(looksLikePdf({ contentType: 'text/html', head: htmlHead }), false);
  assert.equal(looksLikePdf({ contentType: '', head: null }), false);
});

test('术语占位保护：术语替换为占位符，还原时容忍空格与大小写差异', () => {
  const glossary = [
    { term: 'Transformer', target: '变换器' },
    { term: 'attention head', target: '注意力头' }
  ];
  const guard = protectGlossary('The Transformer uses an Attention Head and Ψ ⟦M1⟧', glossary);
  assert.equal(guard.text, 'The ⟦G1⟧ uses an ⟦G2⟧ and Ψ ⟦M1⟧');
  // 长术语优先且不拆单词：transformerless 不应被替换
  const partial = protectGlossary('A Transformer works; transformerless too', [{ term: 'transformer', target: '变换器' }]);
  assert.equal(partial.text, 'A ⟦G1⟧ works; transformerless too');
  // 模型可能加空格、改大小写或换括号，仍应还原
  assert.equal(restoreGlossary('这是 ⟦ G 1 ⟧ 与 【g2】', guard.tokens), '这是 变换器 与 注意力头');
  assert.equal(restoreGlossary('无占位符', guard.tokens), '无占位符');
  assert.deepEqual(protectGlossary('没有术语', []), { text: '没有术语', tokens: [] });
});

test('AI 批量结果校验：空译文与占位符缺失都判失败，才回退重翻', () => {
  assert.equal(resolveBatchPart('', [], []).ok, false);
  assert.equal(resolveBatchPart('   ', [], []).ok, false);
  assert.equal(resolveBatchPart('译文丢了公式', ['α'], []).ok, false);
  const ok = resolveBatchPart('译文 ⟦M1⟧ 与 ⟦ g 1 ⟧', ['α'], ['术语']);
  assert.equal(ok.ok, true);
  assert.equal(ok.text, '译文 α 与 术语');
  assert.equal(resolveBatchPart('普通译文', [], []).ok, true);
});

test('未翻译检测：只有较长且与原文完全一致时才提示', () => {
  const long = 'This is a deliberately long paragraph kept unchanged by the model for testing.';
  assert.equal(looksUntranslated(long, long), true);
  assert.equal(looksUntranslated('short', 'short'), false);
  assert.equal(looksUntranslated(long, '这是一段正常的中文译文'), false);
  assert.equal(looksUntranslated('', ''), false);
});

test('本地翻译占位符：标签式占位符可被内置模型完整保留并还原', () => {
  const guard = protectMath('Let α and β be open', 'tag');
  assert.equal(guard.text, 'Let <x id="1"/> and <x id="2"/> be open');
  assert.equal(placeholdersIntact('让 <x id="1"/> 并且 <x id="2"/> 在', guard.tokens.length), true);
  assert.equal(placeholdersIntact('让 <x id="2"/> 并且 <x id="1"/> 在', guard.tokens.length), false);
  assert.equal(restoreMath('让 <x id="1"/> 与 【M2】 在', guard.tokens), '让 α 与 β 在');
  // 模型偶尔会把标签写得稍松散，仍应识别
  assert.equal(restoreMath('让 < x id = "1" /> 与 <x id="2">', guard.tokens), '让 α 与 β');
});

test('本地翻译：内置模型写坏括号占位符时不再逐片段退化翻译', async () => {
  const original = globalThis.Translator;
  let calls = 0;
  globalThis.Translator = {
    create: async () => ({
      async translate(input) {
        calls += 1;
        // 模拟 Chrome 内置模型：标签占位符原样保留，括号占位符会被写坏
        if (input.includes('⟦')) return input.replace(/⟦/g, '≦');
        return `译文 ${input.replace(/Let/g, '让')}`;
      }
    })
  };
  try {
    const result = await translateLocal('Let α and β be open');
    assert.equal(calls, 1);
    assert.ok(result.text.includes('α') && result.text.includes('β'));
    assert.equal(result.text.includes('<x'), false);
    assert.equal(result.text.includes('≦'), false);
  } finally {
    if (original === undefined) delete globalThis.Translator;
    else globalThis.Translator = original;
  }
});

test('本地翻译排版：汉字与公式/英文之间补空格并统一中文标点', () => {
  const raw = '复精确度。让𝑛在𝑏处打开,让𝑢 ≥ 𝑏位于其中,并设𝑡1 < ⋯ < 𝑡𝑙是[𝑏, 𝑢)中作用纤维不是𝑛的.';
  assert.equal(
    polishChineseTranslation(raw),
    '复精确度。让 𝑛 在 𝑏 处打开，让 𝑢 ≥ 𝑏 位于其中，并设 𝑡1 < ⋯ < 𝑡𝑙 是 [𝑏, 𝑢) 中作用纤维不是 𝑛 的。'
  );
  assert.equal(polishChineseTranslation('使用pdf.js解析'), '使用 pdf.js 解析');
  // 不误伤 URL、数字、已有空格，也不吞掉换行
  assert.equal(
    polishChineseTranslation('访问 https://example.com/a?b=1, 2.5 版本\n第二行'),
    '访问 https://example.com/a?b=1, 2.5 版本\n第二行'
  );
  assert.equal(polishChineseTranslation('第一行.\n让𝑛打开'), '第一行。\n让 𝑛 打开');
});

test('本地翻译器缓存：限制容量，超出后淘汰最早的方向', async () => {
  const original = globalThis.Translator;
  let created = 0;
  globalThis.Translator = { create: async () => ((created += 1), { id: created }) };
  try {
    const directions = ['ja', 'ko', 'fr', 'de', 'es'].map((target) => ({ source: 'en', target }));
    for (const direction of directions) await prewarmLocalTranslator(direction);
    assert.equal(created, 5);
    // 最近一个方向仍在缓存里，不重复创建
    await prewarmLocalTranslator(directions[4]);
    assert.equal(created, 5);
    // 最早的方向已被淘汰，需要重新创建
    await prewarmLocalTranslator(directions[0]);
    assert.equal(created, 6);
  } finally {
    if (original === undefined) delete globalThis.Translator;
    else globalThis.Translator = original;
  }
});

test('学术术语占位：标签形态还原指定译名，术语占位校验允许语序调整', () => {
  const glossary = [
    { term: 'episode', target: '片段' },
    { term: 'fiber', target: '纤维' },
    { term: 'index set', target: '指标集' }
  ];
  const guard = protectGlossary('A fiber over an index set Ψ ⟦M1⟧ and an episode', glossary, { style: 'tag' });
  assert.equal(guard.text, 'A <g id="2"/> over an <g id="3"/> Ψ ⟦M1⟧ and an <g id="1"/>');
  assert.equal(
    restoreGlossary('一个< g id = "2" />在 <g id="3"> Ψ ⟦M1⟧ 上的 <g id="1"/>', guard.tokens),
    '一个纤维在 指标集 Ψ ⟦M1⟧ 上的 片段'
  );
  assert.equal(glossaryMarkersIntact(guard.text, '一个 <g id="3"/> 上的 <g id="2"/> 与 <g id="1"/>'), true);
  assert.equal(glossaryMarkersIntact(guard.text, '一个 <g id="3"/> 与 <g id="1"/>'), false);
  assert.equal(glossaryMarkersIntact(guard.text, '<g id="1"/> <g id="2"/> <g id="3"/> <g id="2"/>'), false);
});

test('学术模式判定：论文信号才启用，自定义术语优先于内置术语表', () => {
  const paper = 'Theorem 68 (Recovery exactness). In this paper the fiber functor over an index set is a map.';
  assert.equal(looksLikeAcademic(paper), true);
  assert.equal(looksLikeAcademic('Please check the login form and reset the password.'), false);

  const resolved = resolveTranslationGlossary(paper, [{ term: 'fiber', target: '纤维丛' }], true);
  assert.equal(resolved.academic, true);
  assert.equal(resolved.glossary.find((item) => item.term === 'fiber').target, '纤维丛');
  assert.ok(resolved.glossary.some((item) => item.term === 'episode' && item.target === '片段'));

  const plain = resolveTranslationGlossary('reset the password', [], false);
  assert.equal(plain.academic, false);
  assert.equal(plain.glossary.some((item) => item.term === 'episode'), false);
});

test('学术润色：句首 Let 直译的“让”改成“设”，不碰日常词', () => {
  assert.equal(polishAcademicChinese('让 𝛼 在 𝑏 处打开。让 𝛽 属于 𝐵。'), '设 𝛼 在 𝑏 处打开。设 𝛽 属于 𝐵。');
  assert.equal(polishAcademicChinese('Theorem 1. 让 f: A ⟶ B.'), 'Theorem 1. 设 f: A ⟶ B.');
  assert.equal(polishAcademicChinese('让步是一种策略。'), '让步是一种策略。');
  assert.equal(polishAcademicChinese('让位给别的步骤。'), '让位给别的步骤。');
});

test('学术提示词：切换论文翻译角色并附带术语表，默认仍是安全领域角色', () => {
  const glossary = [{ term: 'episode', target: '片段' }];
  const academic = buildTranslateSystemPrompt({ source: 'en', target: 'zh' }, glossary, { academic: true });
  assert.ok(academic.includes('学术翻译'));
  assert.ok(academic.includes('- episode → 片段'));
  assert.ok(academic.includes('⟦G1⟧'));
  assert.ok(academic.includes('设'));

  const plain = buildTranslateSystemPrompt({ source: 'en', target: 'zh' }, glossary);
  assert.ok(plain.includes('网络安全'));
  assert.equal(plain.includes('学术翻译'), false);

  const batch = buildBatchTranslateSystemPrompt({ source: 'en', target: 'zh' }, 2, glossary, { academic: true });
  assert.ok(batch.includes('学术'));
  assert.ok(batch.includes('<<<SEG>>>'));
  assert.ok(batch.includes('- episode → 片段'));
});

test('批量结果还原：术语占位符丢失或重复时判失败', () => {
  const math = protectMath('A fiber over 𝑏', 'bracket');
  const terms = protectGlossary(math.text, [{ term: 'fiber', target: '纤维' }], { style: 'bracket' });
  assert.equal(terms.text, 'A ⟦G1⟧ over ⟦M1⟧');
  assert.equal(
    resolveBatchPart('一个 ⟦G1⟧ 在 ⟦M1⟧ 上', math.tokens, terms.tokens, terms.text).text,
    '一个 纤维 在 𝑏 上'
  );
  assert.equal(resolveBatchPart('一个 纤维 在 ⟦M1⟧ 上', math.tokens, terms.tokens, terms.text).ok, false);
  assert.equal(
    resolveBatchPart('一个 ⟦G1⟧ ⟦G1⟧ 在 ⟦M1⟧ 上', math.tokens, terms.tokens, terms.text).ok,
    false
  );
});

test('本地学术翻译：术语占位保护后还原指定译名并润色 Let', async () => {
  const original = globalThis.Translator;
  globalThis.Translator = {
    availability: async () => 'available',
    create: async () => ({
      translate: async (input) => input
        .replace(/episode/g, '剧集')
        .replace(/fiber/g, '光纤')
        .replace(/Let/g, '让')
    })
  };
  try {
    const input = 'Theorem 68 (Recovery exactness). Let f: X ⟶ Y be a fiber over an index set. An episode is a map.';
    const result = await translateLocal(input, {
      academic: true,
      glossary: [{ term: 'map', target: '映射表' }]
    });
    assert.equal(result.direction.source, 'en');
    assert.ok(result.text.includes('恢复精确性'));
    assert.ok(result.text.includes('设 '));
    assert.ok(result.text.includes('片段'));
    assert.ok(result.text.includes('纤维'));
    assert.ok(result.text.includes('指标集'));
    assert.ok(result.text.includes('映射表'));
    assert.equal(/剧集|光纤|地图|让步/.test(result.text), false);
  } finally {
    if (original === undefined) delete globalThis.Translator;
    else globalThis.Translator = original;
  }
});

test('网络地址守卫：识别本机与内网地址', () => {
  for (const host of [
    'localhost', '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.0.1', '172.31.255.254',
    '192.168.1.1', '169.254.169.254', '::1', '[::1]', 'fe80::1', 'fc00::1', 'printer.local', 'svc.internal',
    '127.0.0.1.', '2130706433', '0x7f000001', '::ffff:127.0.0.1'
  ]) {
    assert.equal(isPrivateHostname(host), true, host);
  }
  for (const host of ['example.com', '8.8.8.8', '172.32.0.1', 'api.example.com', '1.1.1.1']) {
    assert.equal(isPrivateHostname(host), false, host);
  }
  assert.equal(isPrivateUrl('http://127.0.0.1:8080/a.pdf'), true);
  assert.equal(isPrivateUrl('https://example.com/a.pdf'), false);
  assert.equal(isPrivateUrl('file:///etc/passwd'), false);
});

test('日志脱敏：覆盖 URL Key、Authorization 与 Cookie', () => {
  assert.equal(mask('https://fofa.info/api?key=abc123&q=x'), 'https://fofa.info/api?key=[已隐藏]&q=x');
  assert.equal(mask('Authorization: Bearer abc123def'), 'Authorization: Bearer [已隐藏]');
  assert.equal(mask('X-Api-Key: 0123456789abcdef'), 'X-Api-Key: [已隐藏]');
  assert.match(mask('Cookie: session=abc123'), /Cookie: \[已隐藏\]/);
  assert.equal(mask('普通日志 host=example.com'), '普通日志 host=example.com');
});

test('分页条数：Shodan 固定 100 条，其他平台沿用请求值', () => {
  assert.equal(providerPageSize('shodan', 10), 100);
  assert.equal(providerPageSize('fofa', 10), 10);
});

test('自定义 AI 端点：非官方域名必须显式确认，地址改动后失效', () => {
  assert.equal(needsEndpointConfirmation({ providerId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }), false);
  assert.equal(needsEndpointConfirmation({ providerId: 'custom', baseUrl: 'https://ai.example.com/v1' }), true);
  assert.equal(needsEndpointConfirmation({
    providerId: 'custom', baseUrl: 'https://ai.example.com/v1', endpointConfirmed: 'https://ai.example.com'
  }), false);
  assert.equal(needsEndpointConfirmation({
    providerId: 'custom', baseUrl: 'https://ai2.example.com/v1', endpointConfirmed: 'https://ai.example.com'
  }), true);
});

