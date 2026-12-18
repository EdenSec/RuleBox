import { readFileSync } from 'node:fs';
import { guideInventory } from '../../src/core/guide-inventory.js';
import { validateGuide } from '../../src/core/platform-guide.js';

const catalogUrl = new URL('../../skills/rulebox-platform-guide/references/catalog.json', import.meta.url);

/** 只发布资料标题和来源状态。不要展开原始记录，也不接受客户端传入的文件名。 */
export function readInventory() {
  const catalog = validateGuide(JSON.parse(readFileSync(catalogUrl, 'utf8')));
  return guideInventory(catalog);
}
