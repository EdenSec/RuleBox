import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { readInventory } from '../tools/guide-mcp/inventory.mjs';
import { isRuntimeFile } from '../scripts/privacy-scan.mjs';

const path = 'skills/rulebox-platform-guide/references/catalog.json';
const catalog = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));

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
