import { readFileSync } from 'node:fs';
import { validateGuide } from '../../src/core/platform-guide.js';

const catalogUrl = new URL('../../skills/rulebox-platform-guide/references/catalog.json', import.meta.url);

/** 只发布资料标题和来源状态。不要展开原始记录，也不接受客户端传入的文件名。 */
export function readInventory() {
  const catalog = validateGuide(JSON.parse(readFileSync(catalogUrl, 'utf8')));
  const platforms = Object.entries(catalog.platforms).map(([id, { name }]) => {
    if (!/^[a-z][a-z0-9-]*$/.test(id) || typeof name !== 'string') {
      throw new Error('平台标识或名称无效');
    }
    const topics = catalog.records.filter((row) => row.platform === id).map((row) => {
      if (typeof row.title !== 'string') throw new Error('资料标题无效');
      return { title: row.title, hasOfficialSource: Boolean(row.source) };
    });
    const sourced = topics.filter((topic) => topic.hasOfficialSource).length;
    return { id, name, total: topics.length, sourced, pending: topics.length - sourced, topics };
  });
  const total = catalog.records.length;
  const sourced = platforms.reduce((sum, platform) => sum + platform.sourced, 0);
  return {
    reviewedOn: catalog.reviewedOn,
    scope: '仅列出当前离线快照收录的文档主题。无官方出处的摘录待复核，未收录不代表平台不支持。无法据此推断完整覆盖率。',
    total, sourced, pending: total - sourced, platforms
  };
}
