import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeUrl,
  analyzePageFeatures,
  analyzeSearchResults,
  classifyRedirect,
  classifyRisk,
  cleanUrlInput,
  decodeBase64Url,
  extractBingTarget,
  summarizeResults,
  unwrapNestedUrl
} from '../src/core/phish-detect.js';

test('classifyRisk 按阈值和外部命中划分等级', () => {
  assert.equal(classifyRisk(0).id, 'none');
  assert.equal(classifyRisk(12).id, 'low');
  assert.equal(classifyRisk(30).id, 'suspicious');
  assert.equal(classifyRisk(55).id, 'high');
  assert.equal(classifyRisk(10, { externalMalicious: 1 }).id, 'suspicious');
  assert.equal(classifyRisk(10, { externalMalicious: 2 }).id, 'high');
});

test('cleanUrlInput 补全协议并清理首尾标点', () => {
  assert.equal(cleanUrlInput('wps.example.test/download'), 'https://wps.example.test/download');
  assert.equal(cleanUrlInput('  https://example.test/a。 '), 'https://example.test/a');
  assert.equal(cleanUrlInput('//example.test/x'), 'https://example.test/x');
});

test('解码 Bing ck/a 跳转并识别搜索跳转类型', () => {
  const target = 'https://wps.example.test/setup.exe?from=ad';
  const encoded = Buffer.from(target, 'utf8').toString('base64url');
  const bing = `https://www.bing.com/ck/a?!&&p=abc123&u=a1${encoded}&ntb=1`;
  assert.equal(decodeBase64Url(encoded), target);
  assert.equal(extractBingTarget(bing), target);
  const classified = classifyRedirect(bing);
  assert.equal(classified.provider, 'bing');
  assert.equal(classified.needsExpand, false);
  assert.equal(classified.target, target);

  // 没有可解码目标时标记为需要联网展开，不做本地猜测
  assert.equal(extractBingTarget('https://www.bing.com/ck/a?u=bad'), '');
  assert.equal(classifyRedirect('https://www.bing.com/ck/a?u=bad').needsExpand, true);

  const baidu = classifyRedirect('https://www.baidu.com/link?url=abc');
  assert.equal(baidu.provider, 'baidu');
  assert.equal(baidu.needsExpand, true);
  assert.equal(classifyRedirect('https://example.test/'), null);
});

test('识别参数中包裹的真实链接', () => {
  assert.equal(
    unwrapNestedUrl('https://jump.example.test/go?url=https%3A%2F%2Fwps.example.test%2Fa'),
    'https://wps.example.test/a'
  );
});

test('官方域名只给低风险，不误判品牌仿冒', () => {
  const result = analyzeUrl('https://www.wps.cn/download/');
  assert.equal(result.ok, true);
  assert.equal(result.officialHost, true);
  assert.equal(result.hits.some((hit) => hit.id.startsWith('brand-')), false);
  assert.ok(result.score < 30);
});

test('非官方域名的品牌 + 下载 + 可执行文件组合判为高危', () => {
  const result = analyzeUrl('https://wps-cn.hl.cn/download/setup.exe');
  assert.equal(result.ok, true);
  assert.equal(result.level, 'high');
  const ids = result.hits.map((hit) => hit.id);
  assert.ok(ids.includes('brand-wps'));
  assert.ok(ids.includes('tld-hl.cn'));
  assert.ok(ids.includes('executable-link'));
  assert.ok(ids.includes('brand-exec-combo'));
  assert.ok(result.advice.length > 0);
});

test('识别混淆拼写、IP 主机、零宽字符与端口异常', () => {
  const typo = analyzeUrl('https://chr0me.example.test/');
  assert.ok(typo.hits.some((hit) => hit.id === 'typo-chrome'));

  const ip = analyzeUrl('http://192.0.2.10:8080/setup.exe');
  const ipIds = ip.hits.map((hit) => hit.id);
  assert.ok(ipIds.includes('ip-host'));
  assert.ok(ipIds.includes('nonstandard-port'));

  const zeroWidth = analyzeUrl('https://exam\u200bple.test/');
  assert.ok(zeroWidth.hits.some((hit) => hit.id === 'zero-width'));

  const punycode = analyzeUrl('https://xn--bcher-kva.example.test/');
  assert.ok(punycode.hits.some((hit) => hit.id === 'punycode'));
});

test('Bing 跳转链接会分析解码后的真实地址', () => {
  const target = 'https://wps-cn.hl.cn/download/setup.exe';
  const encoded = Buffer.from(target, 'utf8').toString('base64url');
  const result = analyzeUrl(`https://www.bing.com/ck/a?u=a1${encoded}`);
  assert.equal(result.url, target);
  assert.equal(result.level, 'high');
  assert.ok(result.resolvedFrom.includes('bing.com'));
});

test('页面特征扫描：品牌冒充、诱导话术与文件下载链接', () => {
  const result = analyzePageFeatures({
    url: 'https://wps-download.example.test/',
    title: 'WPS Office 官方网站 - 免费下载',
    text: '绿色版安装包，解压密码 1234，安装前请退出360并关闭杀毒软件。',
    links: [
      { href: 'https://wps-download.example.test/files/wps-setup.exe', text: '立即下载' },
      { href: 'https://wps-download.example.test/help', text: '帮助' }
    ],
    scripts: ['https://s.example.test/51.la.js'],
    metaRefresh: ['https://wps-download.example.test/files/wps-setup.exe']
  });
  assert.equal(result.ok, true);
  assert.equal(result.level, 'high');
  const ids = result.hits.map((hit) => hit.id);
  assert.ok(ids.includes('page-brand'));
  assert.ok(ids.includes('page-official-claim'));
  assert.ok(ids.includes('page-file-links'));
  assert.ok(ids.includes('page-auto-download'));
  assert.ok(ids.some((id) => id.startsWith('lure-')));
  assert.ok(result.counts.fileLinks === 1);
});

test('批量分析搜索结果并汇总等级', () => {
  const results = analyzeSearchResults([
    { title: 'WPS 官方下载', href: 'https://wps-cn.hl.cn/download/setup.exe' },
    { title: 'WPS 官网', href: 'https://www.wps.cn/' },
    { title: '缺少链接' }
  ]);
  assert.equal(results.length, 3);
  assert.equal(results[0].level, 'high');
  assert.ok(results[1].score < 30);
  assert.equal(results[2].ok, false);
  const summary = summarizeResults(results);
  assert.equal(summary.total, 3);
  assert.equal(summary.high, 1);
  assert.equal(summary.invalid, 1);
});

test('非法或非 http 输入返回明确错误', () => {
  assert.equal(analyzeUrl('').ok, false);
  assert.equal(analyzeUrl('javascript:alert(1)').ok, false);
  assert.equal(analyzeUrl('ftp://example.test/').ok, false);
});

test('回归：普通 www 与泛词子域不误报品牌或 fake-www', () => {
  const official = analyzeUrl('https://www.wps.cn/download/');
  assert.equal(official.hits.some((hit) => hit.id === 'fake-www'), false);
  assert.ok(official.score < 30);
  for (const host of ['company.example.test', 'meeting.example.test', 'edge.example.test', 'pan.example.test']) {
    const result = analyzeUrl(`https://${host}/`);
    assert.equal(result.ok, true);
    assert.equal(result.brands.length, 0, `${host} 不应命中品牌`);
    assert.ok(result.score < 12, `${host} 不应达到低风险阈值`);
  }
});

test('回归：弱品牌上下文与拼接域名识别', () => {
  const joined = analyzeUrl('https://wpscn.example.test/');
  assert.equal(joined.level, 'suspicious');
  assert.ok(joined.hits.some((hit) => hit.id === 'brand-wps'));
  const second = analyzeUrl('https://wpsdownload.example.test/');
  assert.ok(second.hits.some((hit) => hit.id === 'brand-wps'));
  const typo = analyzeUrl('https://chr0me-update.example.test/');
  assert.ok(typo.hits.some((hit) => hit.id === 'typo-chrome'));
  const sf = analyzeUrl('https://sf-express.example.test/');
  assert.ok(sf.hits.some((hit) => hit.id === 'brand-sf'));
  const userinfo = analyzeUrl('https://www.wps.cn@evil.example.test/');
  assert.ok(userinfo.score >= 30);
  assert.ok(userinfo.hits.some((hit) => hit.id === 'userinfo'));
});

test('回归：畸形跳转与未知参数解包保持健壮', () => {
  const encoded = Buffer.from('https://', 'utf8').toString('base64url');
  const malformed = `https://www.bing.com/ck/a?u=a1${encoded}&ntb=1`;
  assert.equal(extractBingTarget(malformed), '');
  assert.equal(extractBingTarget('https://www.bing.com/ck/a?u=' + Buffer.from('https://', 'utf8').toString('base64url')), '');
  assert.doesNotThrow(() => analyzeUrl(malformed));
  const result = analyzeUrl(malformed);
  assert.equal(result.ok, true);
  assert.equal(
    unwrapNestedUrl('https://jump.example.test/go?x=https%3A%2F%2Fevil.example.test%2F'),
    'https://evil.example.test/'
  );
});

test('回归：页面特征不因普通英文词误报品牌', () => {
  const benign = analyzePageFeatures({
    url: 'https://blog.example.test/post/1',
    title: 'Company profile and office tips',
    text: 'We have 360 employees and study browser edge cases and JD adjust tools.',
    links: [{ href: 'https://blog.example.test/files/handbook.zip', text: 'handbook' }],
    scripts: [],
    metaRefresh: []
  });
  assert.equal(benign.hits.some((hit) => hit.id === 'page-brand'), false);
  assert.ok(benign.score < 30);
});
