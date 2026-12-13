/**
 * PDF 响应识别
 *
 * 只看地址后缀不够：很多论文站点的下载地址没有 .pdf（例如 /pdf/编号 这种形式），
 * 这类地址点「翻译整页」时往页面里注入脚本，PDF 阅读器里没有可翻译文本，
 * 用户只会看到「没有找到可翻译的正文」。
 *
 * 这里给出两个不依赖浏览器 API 的判定函数，供后台在点击时探测响应类型：
 * 先看 Content-Type，其次看文件头是否为 %PDF-。
 */

/** 常见 PDF 的响应类型 */
export function isPdfContentType(value) {
  const type = String(value || '').toLowerCase();
  return /application\/(pdf|x-pdf|acrobat)/.test(type);
}

/** 文件头是否以 %PDF 开头（参数为 Uint8Array 或普通字节数组） */
export function hasPdfMagic(bytes) {
  if (!bytes || bytes.length < 4) return false;
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

/**
 * 综合判定：Content-Type 明确是 PDF，或文件头是 %PDF，都当成 PDF。
 * 部分静态站点把 PDF 当 application/octet-stream 发，这时靠文件头兜底。
 */
export function looksLikePdf({ contentType, head } = {}) {
  if (isPdfContentType(contentType)) return true;
  return hasPdfMagic(head);
}
