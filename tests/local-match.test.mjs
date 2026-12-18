/**
 * 聚合查询本地筛选的单元测试。
 * 覆盖：字段可用性、保留 / 排除组合、批量条件去重与匹配、图标 MD5 比对、本地 JSON 导入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FILTER_FIELDS,
  collectFacets,
  parseBatchText,
  parseConditionValues,
  filterItems,
  importLocalItems,
  normalizeIconHash,
  matchAddress
} from '../src/core/local-match.js';

const ICON_A = 'a'.repeat(32);
const ICON_B = 'b'.repeat(32);

function sampleItems() {
  return [
    {
      title: 'Example 管理后台',
      url: 'https://admin.example.com/login',
      ip: '203.0.113.10',
      port: 443,
      protocol: 'https',
      domain: 'admin.example.com',
      server: 'nginx',
      location: '中国 · 北京',
      updatedAt: '2026-01-02',
      status: 200,
      iconHash: ICON_A
    },
    {
      title: 'Example API',
      url: 'http://api.example.com:8080/v1',
      ip: '203.0.113.11',
      port: 8080,
      protocol: 'http',
      domain: 'api.example.com',
      server: 'tomcat',
      location: '',
      updatedAt: '',
      status: 403,
      iconHash: ''
    },
    {
      title: '无关站点',
      url: '',
      ip: '198.51.100.7',
      port: 3306,
      protocol: 'mysql',
      domain: '',
      server: '',
      location: '',
      updatedAt: '',
      status: 0,
      iconHash: ''
    }
  ];
}

test('collectFacets 只返回当前数据里真实存在的字段', () => {
  const facets = collectFacets(sampleItems());
  const keys = facets.map((facet) => facet.key);

  assert.ok(keys.includes('title'));
  assert.ok(keys.includes('domain'));
  assert.ok(keys.includes('location'), '部分条目为空但仍有一条有值，应保留');
  assert.equal(facets.find((facet) => facet.key === 'domain').distinct, 2);
  assert.deepEqual(
    facets.find((facet) => facet.key === 'port').values.map((entry) => entry.value),
    ['3306', '443', '8080']
  );

  // 整批都没有的字段必须直接消失，而不是显示成“可用但筛不出结果”
  const withoutServer = sampleItems().map((item) => ({ ...item, server: '' }));
  const serverFacet = collectFacets(withoutServer).find((facet) => facet.key === 'server');
  assert.equal(serverFacet, undefined);
});

test('collectFacets 不把缺失的端口 / 状态码当成 0', () => {
  const facets = collectFacets([{ title: 'a', port: 0, status: 0, domain: 'a.test' }]);
  const keys = facets.map((facet) => facet.key);
  assert.ok(!keys.includes('port'));
  assert.ok(!keys.includes('status'));
});

test('parseConditionValues 支持分行、逗号并自动去重', () => {
  assert.deepEqual(
    parseConditionValues('example.com, Example.COM\napi.test；api.test'),
    ['example.com', 'api.test']
  );
});

test('filterItems 支持保留与排除组合', () => {
  const result = filterItems(sampleItems(), {
    conditions: [
      { field: 'domain', mode: 'keep', values: ['example.com'] },
      { field: 'port', mode: 'exclude', values: ['443'] }
    ]
  });
  assert.equal(result.total, 3);
  assert.equal(result.matched, 1, '保留 example.com 后只剩 8080 那条');
  assert.equal(result.conditionCount, 2);
  assert.equal(result.items[0].port, 8080);
});

test('空条件不改变结果，也不虚报已筛选', () => {
  const result = filterItems(sampleItems(), {
    conditions: [{ field: 'title', mode: 'keep', values: '   ' }],
    batch: { mode: 'keep', text: '\n\n# 注释\n' }
  });
  assert.equal(result.matched, 3);
  assert.equal(result.applied, false);
  assert.equal(result.conditionCount, 0);
});

test('parseBatchText 忽略空行与注释并去重', () => {
  assert.deepEqual(
    parseBatchText('admin.example.com\n\n https://admin.example.com/path \n# comment\nAPI.example.com\n'),
    ['admin.example.com', 'API.example.com']
  );
});

test('matchAddress 支持子域与主机端口，避免误命中相似域名', () => {
  const [admin, api] = sampleItems();
  assert.equal(matchAddress(admin, 'example.com'), true);
  assert.equal(matchAddress(admin, 'ADMIN.example.com'), true);
  assert.equal(matchAddress(admin, 'notexample.com'), false);
  assert.equal(matchAddress(api, 'api.example.com:8080'), true);
  assert.equal(matchAddress(api, 'https://api.example.com:8080/v1'), true);
  assert.equal(matchAddress(api, '203.0.113.11'), true);
});

test('批量条件支持保留与排除', () => {
  const keep = filterItems(sampleItems(), {
    batch: { mode: 'keep', values: parseBatchText('admin.example.com\n198.51.100.7') }
  });
  assert.equal(keep.matched, 2);
  assert.equal(keep.conditionCount, 1);

  const exclude = filterItems(sampleItems(), {
    batch: { mode: 'exclude', values: ['admin.example.com'] }
  });
  assert.equal(exclude.matched, 2);
});

test('批量导出 JSON 的地址字段可直接作为条件', () => {
  const keep = filterItems(sampleItems(), {
    batch: { mode: 'keep', values: ['https://admin.example.com/login'] }
  });
  assert.equal(keep.matched, 1);
  assert.equal(keep.items[0].title, 'Example 管理后台');
});

test('整批缺少图标信息时不应用图片条件，并给出可比对标记', () => {
  const items = sampleItems().map((item) => ({ ...item, iconHash: '' }));
  const result = filterItems(items, { imageHashes: [ICON_A] });
  assert.equal(result.image.requested, true);
  assert.equal(result.image.comparable, false);
  assert.equal(result.image.applied, false);
  assert.equal(result.matched, items.length, '不能因为缺少信息就把结果筛空');
  assert.equal(result.applied, false);
});

test('有图标信息时按 MD5 精确匹配', () => {
  const result = filterItems(sampleItems(), { imageHashes: [ICON_A] });
  assert.equal(result.image.comparable, true);
  assert.equal(result.matched, 1);
  assert.equal(result.items[0].domain, 'admin.example.com');

  const none = filterItems(sampleItems(), { imageHashes: [ICON_B] });
  assert.equal(none.matched, 0);
});

test('normalizeIconHash 只接受 MD5 十六进制', () => {
  assert.equal(normalizeIconHash(ICON_A.toUpperCase()), ICON_A);
  assert.equal(normalizeIconHash({ md5: ICON_B }), ICON_B);
  assert.equal(normalizeIconHash('md5:' + ICON_A), ICON_A);
  assert.equal(normalizeIconHash(-1234567), '', '整数哈希不是 MD5，必须丢弃');
  assert.equal(normalizeIconHash('not-a-hash'), '');
  assert.equal(normalizeIconHash(''), '');
});

test('importLocalItems 兼容条目数组、items 包装与导出结果结构', () => {
  const plain = importLocalItems([{ title: 'a', domain: 'a.test', status_code: 200 }]);
  assert.equal(plain.length, 1);
  assert.equal(plain[0].domain, 'a.test');
  assert.equal(plain[0].status, 200);

  const wrapped = importLocalItems({ items: [{ url: 'https://b.test', icon_hash: ICON_A }] });
  assert.equal(wrapped[0].url, 'https://b.test');
  assert.equal(wrapped[0].iconHash, ICON_A);

  const exported = importLocalItems({
    generator: 'RuleBox',
    results: [
      { provider: 'fofa', providerName: 'FOFA', ok: true, items: [{ title: 'c', domain: 'c.test' }] },
      { provider: 'quake', ok: false, error: '失败', items: [] }
    ]
  });
  assert.equal(exported.length, 1);
  assert.equal(exported[0].provider, 'FOFA');
});

test('importLocalItems 对无法识别的结构报错而不是静默返回空', () => {
  assert.throws(() => importLocalItems({ foo: 'bar' }), /JSON 结构无法识别/);
  assert.throws(() => importLocalItems([{ note: '无地址字段' }]), /没有可识别的结果条目/);
});

test('FILTER_FIELDS 覆盖需求里点名的字段', () => {
  const keys = FILTER_FIELDS.map((field) => field.key);
  for (const key of ['title', 'domain', 'port', 'status']) {
    assert.ok(keys.includes(key), `缺少字段 ${key}`);
  }
});
