import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readInventory } from './inventory.mjs';

async function start() {
  // 整个会话使用同一快照，防止工具与资源返回不同版本。
  const inventory = readInventory();
  const server = new McpServer({ name: 'rulebox-guide', version: '0.1.0' });

  server.registerTool('guide_inventory', {
    title: '查看 RuleBox 资料目录',
    description: '只读。列出已收录的文档主题、快照日期与出处复核状态。不提供语法正文，无法证明平台完整支持范围。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async () => ({
    content: [{ type: 'text', text: JSON.stringify(inventory) }]
  }));

  // 仅公布固定资源，不把客户端提交的 URI 解析为文件路径或网页地址。
  for (const platform of inventory.platforms) {
    const uri = 'rulebox://guide/' + platform.id;
    const mimeType = 'application/json';
    const text = JSON.stringify({ reviewedOn: inventory.reviewedOn, scope: inventory.scope, ...platform });
    server.registerResource('guide-' + platform.id, uri, {
      title: platform.name + ' · 资料目录',
      description: '收录 ' + platform.total + ' 条，待复核 ' + platform.pending + ' 条',
      mimeType
    }, async () => ({ contents: [{ uri, mimeType, text }] }));
  }

  await server.connect(new StdioServerTransport());
}

start().catch(() => {
  // 标准输出只传协议消息，错误不打印本机路径或资料内容。
  console.error('无法启动资料目录服务，请检查资料包和依赖。');
  process.exitCode = 1;
});
