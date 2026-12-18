/** 只投影公开目录信息。浏览器和 MCP 使用同一份已校验快照，不接收聊天记录。 */
export function guideInventory(catalog) {
  const platforms = Object.entries(catalog.platforms).map(([id, { name }]) => {
    const topics = catalog.records.filter((row) => row.platform === id).map((row) => {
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

/** 模板与资料各自计数。未加载模板时显示未知，不能把缺失的统计误报成零。 */
export function inventoryRows(inventory, templateCounts) {
  const counts = new Map((templateCounts || []).map((entry) => [entry.id, entry]));
  const rows = inventory.platforms.map(({ id, name, total, sourced, pending }) => {
    const templates = counts.get(id)?.count ?? (templateCounts ? 0 : null);
    counts.delete(id);
    return { id, name, templates, total, sourced, pending };
  });
  for (const { id, name, count } of counts.values()) {
    rows.push({ id, name, templates: count, total: 0, sourced: 0, pending: 0 });
  }
  return rows;
}
