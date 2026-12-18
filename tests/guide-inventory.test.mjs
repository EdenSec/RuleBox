import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { readInventory } from '../tools/guide-mcp/inventory.mjs';
import { guideInventory, inventoryRows } from '../src/core/guide-inventory.js';
import { filterGuideRecords, isInventoryQuestion, validateGuide } from '../src/core/platform-guide.js';
import { isRuntimeFile } from '../scripts/privacy-scan.mjs';

const path = 'skills/rulebox-platform-guide/references/catalog.json';
const catalog = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));

test('浏览器和 MCP 的标题与出处统计完全一致，模板数只在本地合并', () => {
  const inventory = guideInventory(validateGuide(catalog));
  assert.deepEqual(inventory, readInventory());
  const first = inventory.platforms[0];
  const rows = inventoryRows(inventory, [
    { id: first.id, name: '同一平台别名', count: 8 },
    { id: 'offline', name: '仅有模板', count: 4 }
  ]);
  assert.equal(rows.length, inventory.platforms.length + 1);
  assert.equal(rows[0].templates, 8);
  assert.equal(rows[0].name, first.name);
  assert.equal(rows[1].templates, 0);
  assert.equal(rows.reduce((sum, row) => sum + row.templates, 0), 12);
  assert.deepEqual(rows.at(-1), {
    id: 'offline', name: '仅有模板', templates: 4, total: 0, sourced: 0, pending: 0
  });
  assert.ok(inventoryRows(inventory).every((row) => row.templates === null));
  assert.deepEqual(inventory, readInventory());
});

test('概览命令与独立的资料库统计提问只在本地处理，避免拦截普通对话', () => {
  for (const q of ['/docs stats', ' ／ＤＯＣＳ：ＳＴＡＴＳ ', '资料库收录了哪些平台？',
    '请问知识库有多少个平台', '帮我看看本地资料库的收录情况', '资料库有多少条资料？']) {
    assert.ok(isInventoryQuestion(q), q);
  }
  for (const q of ['', 'stats', '/docs', '/docs 百度', '/docs stats and details',
    '把资料库收录了哪些平台翻译成英文', '请介绍知识库的原理', '资料库包含哪些平台，顺便写一篇文章']) {
    assert.equal(isInventoryQuestion(q), false, q);
  }
});

test('浏览器和 MCP 在展示前拒绝保留平台名、非文本元数据和破损的出处', () => {
  for (const change of [
    (c) => { c.reviewedOn = '2026-02-30'; },
    (c) => { c.reviewedOn = ['2026-01-01']; },
    (c) => { c.platforms.all = c.platforms.baidu; },
    (c) => { c.platforms.baidu.name = ['name']; },
    (c) => { c.records[0].title = { title: 'invalid' }; },
    (c) => { c.records[0].answer = '  '; },
    (c) => { c.records[0].source = [Object.keys(c.sources)[0]]; },
    (c) => { c.sources[Object.keys(c.sources)[0]][0] = {}; }
  ]) {
    const copy = structuredClone(catalog);
    change(copy);
    assert.throws(() => validateGuide(copy));
  }
});

test('来源筛选与平台和关键词叠加，结果数和目录逐项一致', () => {
  const inventory = readInventory();
  for (const p of [{ ...inventory, id: 'all' }, ...inventory.platforms]) {
    for (const status of ['sourced', 'pending']) {
      const rows = filterGuideRecords(catalog, p.id, '', status);
      assert.equal(rows.length, p[status]);
      assert.ok(rows.every((row) => Boolean(row.source) === (status === 'sourced')));
    }
  }
  assert.equal(filterGuideRecords(catalog, 'google', '日期范围', 'pending').length, 0);
  assert.equal(filterGuideRecords(catalog, 'google', '日期范围', 'sourced').length, 1);
});

test('资料目录按平台统计，保留全部标题且逐项标明依据，不把摘录算成官方资料', () => {
  const report = readInventory();
  assert.equal(report.reviewedOn, catalog.reviewedOn);
  assert.equal(report.total, catalog.records.length);
  assert.equal(report.sourced, catalog.records.filter((row) => row.source).length);
  assert.equal(report.pending, report.total - report.sourced);
  assert.deepEqual(report.platforms.map((p) => p.id), Object.keys(catalog.platforms));
  for (const p of report.platforms) {
    const rows = catalog.records.filter((row) => row.platform === p.id);
    assert.equal(p.name, catalog.platforms[p.id].name);
    assert.equal(p.total, rows.length);
    assert.equal(p.pending, rows.filter((row) => !row.source).length);
    assert.equal(p.sourced + p.pending, p.total);
    assert.deepEqual(p.topics, rows.map((row) => ({
      title: row.title, hasOfficialSource: Boolean(row.source)
    })));
  }
});

test('目录只公开规定的元数据，不泄漏正文、链接、原稿位置或本机路径', () => {
  const report = readInventory();
  assert.deepEqual(Object.keys(report).sort(), ['pending', 'platforms', 'reviewedOn', 'scope', 'sourced', 'total']);
  for (const platform of report.platforms) {
    assert.deepEqual(Object.keys(platform).sort(), ['id', 'name', 'pending', 'sourced', 'topics', 'total']);
  }
  assert.doesNotMatch(JSON.stringify(report), /https?:\/\/|file:\/\/|[a-z]:\\|\/Users\//i);
});

test('可选的 MCP 服务及依赖不进浏览器发布包', () => {
  const dir = 'tools/guide-mcp/';
  const files = readdirSync(new URL('../' + dir, import.meta.url));
  assert.ok(files.includes('server.mjs'));
  for (const name of [...files, 'node_modules/@modelcontextprotocol/sdk/package.json']) {
    assert.equal(isRuntimeFile(dir + name), false);
  }
  assert.equal(isRuntimeFile(path), true);
});
