// 通过子项目的 npm test 单独执行。根项目的离线测试不依赖 MCP SDK。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readInventory } from './inventory.mjs';

test('通过 MCP 子进程握手，工具与全部只读资源一致，拒绝未知地址', { timeout: 15000 }, async () => {
  const client = new Client({ name: 'rulebox-guide-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
    cwd: fileURLToPath(new URL('../../', import.meta.url))
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['guide_inventory']);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    const result = await client.callTool({ name: 'guide_inventory', arguments: {} });
    const report = JSON.parse(result.content[0].text);
    assert.deepEqual(report, readInventory());
    const { resources } = await client.listResources();
    assert.equal(resources.length, report.platforms.length);
    for (const platform of report.platforms) {
      const uri = 'rulebox://guide/' + platform.id;
      assert.ok(resources.some((item) => item.uri === uri));
      const { contents } = await client.readResource({ uri });
      assert.equal(contents.length, 1);
      assert.deepEqual(JSON.parse(contents[0].text), {
        reviewedOn: report.reviewedOn, scope: report.scope, ...platform
      });
    }
    for (const uri of ['rulebox://guide/unknown', 'file:///unavailable', 'rulebox://guide/../catalog.json']) {
      await assert.rejects(client.readResource({ uri }));
    }
    console.log(`已核对 ${resources.length} 个平台和 ${report.total} 条目录记录`);
  } finally {
    await client.close();
  }
});
