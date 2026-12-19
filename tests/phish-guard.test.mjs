import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeUrl,
  analyzePageFeatures,
  decodePunycodeHost,
  decodePunycodeLabel,
  foldConfusables,
  hasMixedScript,
  siteOfHost
} from '../src/core/phish-detect.js';
import {
  MAX_TRUSTED_HOSTS,
  normalizeTrustedHost,
  sanitizeTrustedHosts,
  matchTrustedHost,
  addTrustedHost,
  removeTrustedHost,
  sanitizePageFeatures,
  buildGuardVerdict,
  shouldWarnVerdict,
  badgeForVerdict
} from '../src/core/tab-guard.js';
import { mergeSettings } from '../src/core/defaults.js';

const hitIds = (result) => (result.hits || []).map((hit) => hit.id);
const findHit = (result, id) => (result.hits || []).find((hit) => hit.id === id);

test('punycode 解码与同形字折叠可识别伪装的品牌域名', () => {
  assert.equal(decodePunycodeLabel('xn--ws-lmc'), 'wрs');
  assert.equal(decodePunycodeLabel('not-punycode'), '');
  assert.equal(decodePunycodeHost('xn--ws-lmc.example.test'), 'wрs.example.test');
  assert.equal(foldConfusables('wрs'), 'wps');
  assert.equal(hasMixedScript('wрs.example.test'), true);
  assert.equal(hasMixedScript('wps.example.test'), false);
  assert.equal(siteOfHost('login.example.com.cn'), 'example.com.cn');
  assert.equal(siteOfHost('a.b.example.test'), 'example.test');
});

test('Punycode 同形字仿冒域名会同时命中转码、混用脚本与品牌仿冒', () => {
  const result = analyzeUrl('https://xn--ws-lmc.example.test/login');
  const ids = hitIds(result);
  assert.equal(result.ok, true);
  assert.ok(ids.includes('punycode'));
  assert.ok(ids.includes('mixed-script'));
  assert.ok(ids.includes('homoglyph-wps'));
  assert.equal(result.level, 'high');
  assert.ok(result.brands.some((brand) => brand.id === 'wps' && brand.official === false));
  assert.equal(findHit(result, 'homoglyph-wps').weight, 32);
});

test('直接输入西里尔字母域名也会被规范化后识别', () => {
  const result = analyzeUrl('https://wрs.example.test/');
  assert.ok(hitIds(result).includes('homoglyph-wps'));
  assert.equal(result.level, 'high');
});

test('同形字折叠后与官方域名一致时按官方域名仿冒加权', () => {
  const result = analyzeUrl('https://gοοgle.com/');
  const hit = findHit(result, 'homoglyph-chrome') || findHit(result, 'homoglyph-edge');
  assert.ok(hit);
  if (hit.id === 'homoglyph-chrome') assert.equal(hit.weight, 36);
  assert.equal(result.officialHost, false);
});

test('长品牌词允许相差两个字符，短词不误伤', () => {
  const typo = analyzeUrl('https://aliyundirve.example.test/');
  const hit = findHit(typo, 'typo-aliyun');
  assert.ok(hit);
  assert.equal(hit.weight, 18);
  assert.equal(analyzeUrl('https://www.wps.cn/').officialHost, true);
  // 普通英文短词不应被当成品牌拼写错误
  const normal = analyzeUrl('https://notes.example.test/');
  assert.equal(hitIds(normal).some((id) => id.startsWith('typo-')), false);
});

test('普通 HTTPS 登录页与官网登录页不触发凭据风险命中', () => {
  const plain = analyzePageFeatures({
    url: 'https://app.example.test/login',
    title: 'Sign in to Example Workspace',
    text: 'Use your work email to sign in.',
    forms: [{ action: '/session', method: 'post', hasPassword: true, hasUsername: true }],
    passwordFieldCount: 1
  });
  assert.equal(plain.score, 0);
  assert.equal(plain.level, 'none');

  const official = analyzePageFeatures({
    url: 'https://www.wps.cn/login',
    title: 'WPS Office 登录',
    text: '登录 WPS 账号',
    forms: [{ action: 'https://account.wps.cn/login', method: 'post', hasPassword: true, hasUsername: true }],
    passwordFieldCount: 1
  });
  assert.equal(official.officialHost, true);
  assert.equal(official.level, 'none');
});

test('明文 HTTP 与异常提交地址的密码表单会被标记', () => {
  const httpPage = analyzePageFeatures({
    url: 'http://login.example.test/',
    title: '账号登录',
    forms: [{ action: 'https://login.example.test/login', method: 'post', hasPassword: true }],
    passwordFieldCount: 1
  });
  assert.ok(hitIds(httpPage).includes('page-password-on-http'));

  const jsAction = analyzePageFeatures({
    url: 'https://login.example.test/',
    title: '账号登录',
    forms: [{ action: 'javascript:void(0)', method: 'post', hasPassword: true }],
    passwordFieldCount: 1
  });
  assert.ok(hitIds(jsAction).includes('page-credential-bad-action'));

  const downgrade = analyzePageFeatures({
    url: 'https://login.example.test/',
    title: '账号登录',
    forms: [{ action: 'http://login.example.test/login', method: 'post', hasPassword: true }],
    passwordFieldCount: 1
  });
  assert.ok(hitIds(downgrade).includes('page-credential-bad-action'));
});

test('非官方品牌页面收集密码、跨站提交与隐藏 iframe 会叠加风险', () => {
  const result = analyzePageFeatures({
    url: 'https://wps-login.example.test/',
    title: 'WPS Office 登录',
    text: '请输入账号密码登录 WPS',
    forms: [{ action: 'https://collect.example.xyz/steal', method: 'post', hasPassword: true, hasUsername: true }],
    passwordFieldCount: 1,
    frames: [{ src: 'https://ads.example.test/banner.html', hidden: true, crossOrigin: true }]
  });
  const ids = hitIds(result);
  assert.ok(ids.includes('brand-wps'));
  assert.ok(ids.includes('page-brand'));
  assert.ok(ids.includes('page-credential-cross-origin'));
  assert.ok(ids.includes('page-brand-credential'));
  assert.ok(ids.includes('page-hidden-cross-frame'));
  assert.equal(findHit(result, 'page-credential-cross-origin').weight, 26);
  assert.equal(result.level, 'high');
  assert.equal(result.counts.passwordForms, 1);
  assert.equal(result.counts.frames, 1);
});

test('品牌语境下密码表单提交到普通第三方站点也会提示', () => {
  const result = analyzePageFeatures({
    url: 'https://wps-login.example.test/',
    title: 'WPS Office',
    forms: [{ action: 'https://forms.other.test/collect', method: 'post', hasPassword: true }],
    passwordFieldCount: 1
  });
  const hit = findHit(result, 'page-credential-cross-origin');
  assert.ok(hit);
  assert.equal(hit.weight, 22);
  assert.equal(hitIds(result).includes('page-hidden-cross-frame'), false);
});

test('iframe 指向可执行文件或压缩包会触发自动下载提示', () => {
  const result = analyzePageFeatures({
    url: 'https://download.example.test/',
    title: '下载中心',
    frames: [{ src: 'https://cdn.example.test/setup.exe', hidden: false, crossOrigin: true }]
  });
  const hit = findHit(result, 'page-frame-download');
  assert.ok(hit);
  assert.equal(hit.weight, 22);
});

test('可信主机规范化只接受合法域名', () => {
  assert.equal(normalizeTrustedHost('HTTPS://Example.TEST./Path'), 'example.test');
  assert.equal(normalizeTrustedHost('Example.TEST.'), 'example.test');
  assert.equal(normalizeTrustedHost(''), '');
  assert.equal(normalizeTrustedHost('localhost'), '');
  assert.equal(normalizeTrustedHost('example.test:8080'), '');
  assert.equal(normalizeTrustedHost('-bad.example.test'), '');
  assert.equal(normalizeTrustedHost('bad-.example.test'), '');
  assert.equal(normalizeTrustedHost('example..test'), '');
  assert.equal(normalizeTrustedHost('a b.example.test'), '');
  assert.equal(normalizeTrustedHost(`https://user@example.test/`), 'example.test');
});

test('可信主机列表清洗、匹配、新增与删除', () => {
  const cleaned = sanitizeTrustedHosts(['Example.test', 'example.test.', 'bad host', 'a.b.example.test', 'x.test']);
  assert.deepEqual(cleaned, ['example.test', 'a.b.example.test', 'x.test']);

  const many = Array.from({ length: MAX_TRUSTED_HOSTS + 12 }, (_, index) => `h${index}.example.test`);
  assert.equal(sanitizeTrustedHosts(many).length, MAX_TRUSTED_HOSTS);

  assert.equal(matchTrustedHost('login.example.test', ['example.test']), 'example.test');
  assert.equal(matchTrustedHost('notexample.test', ['example.test']), '');
  assert.equal(matchTrustedHost('example.test', ['login.example.test']), '');
  assert.equal(matchTrustedHost('bad host', ['example.test']), '');

  assert.deepEqual(addTrustedHost([], 'Example.TEST.'), ['example.test']);
  assert.deepEqual(addTrustedHost(['example.test'], 'login.example.test'), ['example.test']);
  assert.equal(addTrustedHost(sanitizeTrustedHosts(many), 'new.example.test').length, MAX_TRUSTED_HOSTS);
  assert.deepEqual(removeTrustedHost(['example.test', 'a.example.test'], 'example.test'), ['a.example.test']);
});

test('页面特征裁剪只保留固定字段并限制长度与数量', () => {
  const input = {
    url: 'javascript:alert(1)',
    title: 'A'.repeat(400),
    text: 'B'.repeat(25000),
    links: Array.from({ length: 205 }, (_, index) => ({
      href: `https://example.test/${index}`,
      text: 'C'.repeat(300)
    })),
    forms: Array.from({ length: 35 }, () => ({
      action: 'https://example.test/login',
      method: 'POST',
      hasPassword: true,
      hasUsername: true,
      extra: 'should-drop'
    })),
    passwordFieldCount: 999,
    frames: Array.from({ length: 45 }, () => ({
      src: 'https://frame.example.test/',
      hidden: true,
      crossOrigin: false,
      extra: 'should-drop'
    })),
    scripts: ['https://cdn.example.test/a.js'],
    metaRefresh: ['0;url=https://example.test/a'],
    scriptText: 'D'.repeat(90000),
    cookies: 'secret=1',
    inputValue: 'typed-password'
  };
  const result = sanitizePageFeatures(input, 'https://fallback.example.test/');
  assert.equal(result.url, 'https://fallback.example.test/');
  assert.equal(result.title.length, 300);
  assert.equal(result.text.length, 20000);
  assert.equal(result.links.length, 200);
  assert.equal(result.links[0].text.length, 200);
  assert.equal(result.forms.length, 30);
  assert.equal(result.forms[0].method, 'post');
  assert.equal('extra' in result.forms[0], false);
  assert.equal(result.passwordFieldCount, 100);
  assert.equal(result.frames.length, 40);
  assert.equal('extra' in result.frames[0], false);
  assert.equal(result.scriptText.length, 80000);
  assert.equal('cookies' in result, false);
  assert.equal('inputValue' in result, false);

  const invalid = sanitizePageFeatures({
    url: 'https://ok.example.test/',
    links: [{ href: 'javascript:alert(1)', text: 'x' }, { href: 'https://example.test/a', text: 'ok' }],
    frames: [{ src: 'data:text/html,x', hidden: true }],
    passwordFieldCount: 'bad'
  });
  assert.equal(invalid.url, 'https://ok.example.test/');
  assert.equal(invalid.links.length, 1);
  assert.equal(invalid.frames.length, 0);
  assert.equal(invalid.passwordFieldCount, 0);
});

test('判定结果裁剪、告警等级与角标映射', () => {
  assert.equal(buildGuardVerdict(null), null);
  assert.equal(buildGuardVerdict({ ok: false, error: '无效地址' }), null);

  const analysis = analyzePageFeatures({
    url: 'https://wps-login.example.test/',
    title: 'WPS Office 登录',
    text: '请输入账号密码登录 WPS',
    forms: [{ action: 'https://collect.example.xyz/steal', method: 'post', hasPassword: true }],
    passwordFieldCount: 1,
    frames: [{ src: 'https://ads.example.test/banner.html', hidden: true, crossOrigin: true }]
  });
  const verdict = buildGuardVerdict(analysis, { host: 'wps-login.example.test' });
  assert.ok(verdict);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.host, 'wps-login.example.test');
  assert.equal(verdict.pageScan, true);
  assert.equal(verdict.host, analysis.host);
  assert.ok(verdict.hits.length <= 8);
  assert.ok(verdict.brands.some((brand) => brand.id === 'wps'));
  assert.equal(typeof verdict.at, 'number');
  assert.equal(shouldWarnVerdict(verdict), true);
  assert.deepEqual(badgeForVerdict(verdict), { text: '!', color: '#b3261e' });

  const suspicious = { ok: true, level: 'suspicious' };
  assert.equal(shouldWarnVerdict(suspicious), true);
  assert.deepEqual(badgeForVerdict(suspicious), { text: '?', color: '#8a5a00' });
  assert.equal(shouldWarnVerdict({ ok: true, level: 'low' }), false);
  assert.deepEqual(badgeForVerdict({ ok: true, level: 'low' }), { text: '', color: '' });
  assert.equal(shouldWarnVerdict(null), false);
});

test('仿冒远程控制软件官网：根路径与官方下载页均判高危', () => {
  const root = analyzeUrl('https://mobile-oray.example.test/');
  assert.equal(root.ok, true);
  assert.ok(hitIds(root).includes('brand-sunlogin'));
  assert.ok(hitIds(root).includes('decorated-sunlogin'));
  assert.equal(root.level, 'high');
  const brand = root.brands.find((item) => item.id === 'sunlogin');
  assert.ok(brand);
  assert.equal(brand.official, false);
  assert.ok(brand.officialSites.includes('sunlogin.oray.com'));

  const page = analyzePageFeatures({
    url: 'https://mobile-oray.example.test/',
    title: '向日葵客户端_官方下载',
    text: '向日葵远程控制客户端官方下载，支持远程协助、文件传输。'
  });
  const ids = hitIds(page);
  assert.ok(ids.includes('page-brand'));
  assert.ok(ids.includes('page-official-claim'));
  assert.ok(ids.includes('page-brand-official-sunlogin'));
  assert.equal(findHit(page, 'page-brand-official-sunlogin').weight, 30);
  assert.equal(page.level, 'high');

  const verdict = buildGuardVerdict(page, { host: 'mobile-oray.example.test' });
  const sunlogin = verdict.brands.find((item) => item.id === 'sunlogin');
  assert.deepEqual(sunlogin.officialSites, ['sunlogin.oray.com', 'oray.com']);
  assert.equal(shouldWarnVerdict(verdict), true);
});

test('搜索结果页与正文顺带提及品牌不误报', () => {
  const search = analyzePageFeatures({
    url: 'https://cn.bing.com/search?q=%E5%90%91%E6%97%A5%E8%91%B5%E8%BF%9C%E7%A8%8B&qs=n&form=QBRE&sp=-1&lq=0&pq=sunlogin&sc=10-8&cvid=abcdef0123456789',
    title: '向日葵远程 - 搜索',
    text: '向日葵远程控制官网下载 向日葵客户端 免费版',
    links: [{ href: 'https://example.test/files/setup.exe', text: '下载' }],
    scriptText: 'eval(function(p,a,c,k,e,d){return p})' + ';var x=1'.repeat(120)
  });
  assert.equal(search.ok, true);
  assert.equal(search.pageScan, false);
  assert.equal(hitIds(search).includes('page-brand'), false);
  assert.equal(hitIds(search).includes('page-obfuscated-script'), false);
  assert.equal(hitIds(search).includes('page-file-links'), false);
  assert.ok(search.score < 30, `搜索页不应触发告警，实际 ${search.score}`);

  const mention = analyzePageFeatures({
    url: 'https://www.example.top/tool',
    title: '初茶AI小助手',
    text: '支持微信登录与分享，学生认证可享优惠。'
  });
  assert.equal(findHit(mention, 'page-brand').weight, 10);
  assert.equal(mention.level, 'low');
  assert.ok(mention.score < 30);

  const titleBrand = analyzePageFeatures({
    url: 'https://example.test/',
    title: '微信电脑版官方下载',
    text: ''
  });
  assert.equal(findHit(titleBrand, 'page-brand').weight, 22);
});

test('官方域名与内容平台教程不被判为仿冒官网', () => {
  const official = analyzePageFeatures({
    url: 'https://sunlogin.oray.com/download',
    title: '向日葵客户端_官方下载',
    text: '向日葵远程控制官方下载页面'
  });
  assert.equal(official.officialHost, true);
  assert.ok(official.score < 30);
  assert.equal(analyzeUrl('https://www.oray.com/').score, 0);

  const article = analyzePageFeatures({
    url: 'https://zhuanlan.zhihu.com/p/12345',
    title: '向日葵远程控制官方下载安装教程',
    text: '本文介绍从官网下载安装向日葵客户端的步骤。'
  });
  assert.equal(article.level, 'none');
  assert.equal(hitIds(article).includes('page-brand-official-sunlogin'), false);

  const blog = analyzePageFeatures({
    url: 'https://blog.example.test/post/1',
    title: '向日葵远程控制官方下载安装教程',
    text: '从官网下载后按提示安装即可。'
  });
  assert.equal(blog.level, 'none');
});

test('设置默认开启自动检测并清洗可信站点白名单', () => {
  const defaults = mergeSettings({});
  assert.equal(defaults.features.autoPhishGuard, true);
  assert.deepEqual(defaults.security.trustedHosts, []);

  const disabled = mergeSettings({ features: { autoPhishGuard: false } });
  assert.equal(disabled.features.autoPhishGuard, false);

  const cleaned = mergeSettings({
    security: {
      virustotalApiKey: 'test-placeholder',
      trustedHosts: ['Example.test', 'bad host', 'example.test', 'safe.example.test']
    }
  });
  assert.equal(cleaned.security.virustotalApiKey, 'test-placeholder');
  assert.deepEqual(cleaned.security.trustedHosts, ['example.test', 'safe.example.test']);
});
