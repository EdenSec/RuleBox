/**
 * CSRF PoC 生成
 * 输入一段原始 HTTP 请求，解析请求行、Host、Content-Type 与 body，
 * 输出与 Burp 生成器同构的 HTML 表单。纯本地处理，不发送任何数据。
 */

const TOKEN_FIELD = /(csrf|xsrf|token|authenticity|nonce|_wpnonce)/i;

/** 安全解码 URL 编码，非法编码时返回原值 */
function decodeComponent(value) {
  try {
    return decodeURIComponent(String(value).replace(/\+/g, ' '));
  } catch {
    return String(value);
  }
}

/** HTML 属性转义，换行转成字符引用，避免破坏生成的标记结构 */
function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;');
}

/** 解析 application/x-www-form-urlencoded 或 URL query */
function parsePairs(text) {
  const fields = [];
  for (const pair of String(text).split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    fields.push({
      name: decodeComponent(eq >= 0 ? pair.slice(0, eq) : pair),
      value: eq >= 0 ? decodeComponent(pair.slice(eq + 1)) : ''
    });
  }
  return fields;
}

/** 解析 multipart/form-data，文件字段只保留字段名 */
function parseMultipart(body, boundary) {
  const fields = [];
  const chunks = String(body).split(`--${boundary}`);
  for (const chunk of chunks) {
    const part = chunk.replace(/^\n+/, '');
    if (!part || part.startsWith('--')) continue;
    const sep = part.indexOf('\n\n');
    const headText = sep >= 0 ? part.slice(0, sep) : part;
    const value = sep >= 0 ? part.slice(sep + 2).replace(/\n+$/, '') : '';

    const disposition = headText
      .split('\n')
      .find((line) => /^content-disposition:/i.test(line.trim()));
    if (!disposition) continue;

    const nameMatch = disposition.match(/name="([^"]*)"/i) || disposition.match(/name=([^;]+)/i);
    if (!nameMatch) continue;
    const filenameMatch = disposition.match(/filename\*?=(?:"([^"]*)"|([^;]+))/i);
    const name = nameMatch[1] || nameMatch[2] || '';

    if (filenameMatch) {
      fields.push({ name, value: '', file: true });
    } else {
      fields.push({ name, value });
    }
  }
  return fields;
}

/** 提取 Content-Type 与参数 */
function parseContentType(header) {
  const [type, ...rest] = String(header || '').split(';');
  const params = {};
  for (const item of rest) {
    const eq = item.indexOf('=');
    if (eq < 0) continue;
    const key = item.slice(0, eq).trim().toLowerCase();
    let value = item.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    params[key] = value;
  }
  return { type: type.trim().toLowerCase(), params };
}

/**
 * 解析原始 HTTP 请求
 * @param {string} raw 形如 "POST /path HTTP/1.1\nHost: ...\n\nbody"
 * @returns {{ok: boolean, error?: string, warnings: string[], method?: string, action?: string, technique?: string, fields?: Array}}
 */
export function parseHttpRequest(raw) {
  const warnings = [];
  const text = String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  if (index >= lines.length) return { ok: false, error: '请求内容为空', warnings };

  const requestLine = lines[index].trim();
  const match = requestLine.match(/^([A-Za-z]+)\s+(\S+)\s+HTTP\/\d(?:\.\d)?$/);
  if (!match) {
    return { ok: false, error: '第一行不是合法的 HTTP 请求行，应形如 GET /path HTTP/1.1', warnings };
  }

  const method = match[1].toUpperCase();
  const target = match[2];
  index += 1;

  const headers = {};
  for (; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      break;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      warnings.push(`忽略无法解析的请求头：${line.trim()}`);
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  // 抓包工具复制的请求普遍以 CRLF 结尾，尾随换行会被并入最后一个参数值，
  // 导致生成的 PoC 实际提交的参数与被测请求不一致，这里先统一去掉
  const body = lines.slice(index).join('\n').replace(/[\r\n]+$/, '');

  if (method !== 'GET' && method !== 'POST') {
    return {
      ok: false,
      error: `当前只支持 GET 与 POST 表单方式，${method} 请求请用 fetch 或手工构造`,
      warnings
    };
  }

  let url;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    url = target;
  } else {
    const host = headers.host;
    if (!host) return { ok: false, error: '缺少 Host 请求头，无法拼出目标地址', warnings };
    const isHttps = /:443$/i.test(host);
    url = `${isHttps ? 'https' : 'http'}://${host}${target.startsWith('/') ? '' : '/'}${target}`;
    // 原始请求行不带协议，抓包工具才知道连接是否加密；这里只能按端口猜
    if (!isHttps) {
      warnings.push('请求行没有写协议，已按 http:// 拼接目标地址；如果目标是 HTTPS，请把第一行改成完整 URL（如 POST https://target.example/path HTTP/1.1）。');
    }
  }

  const queryIndex = url.indexOf('?');
  const base = queryIndex >= 0 ? url.slice(0, queryIndex) : url;
  const query = queryIndex >= 0 ? url.slice(queryIndex + 1) : '';

  let action;
  let technique;
  let fields = [];

  if (method === 'GET') {
    if (body.trim()) warnings.push('GET 请求带有 body，浏览器表单无法发送，已忽略。');
    action = base;
    technique = 'form-get';
    fields = query ? parsePairs(query) : [];
  } else {
    action = url;
    const { type, params } = parseContentType(headers['content-type']);

    if (type === 'multipart/form-data' && !params.boundary) {
      return {
        ok: false,
        error: 'Content-Type 是 multipart/form-data 但缺少 boundary 参数，无法拆分字段。请从抓包工具复制完整的 Content-Type 请求头。',
        warnings
      };
    }

    if (type === 'multipart/form-data' && params.boundary) {
      technique = 'form-multipart';
      fields = parseMultipart(body, params.boundary);
    } else if (type === 'application/x-www-form-urlencoded' || !type) {
      technique = 'form-post';
      const bodyFields = body ? parsePairs(body) : [];
      // 表单提交会保留 action 的 query，POST 下只把 body 作为字段
      fields = bodyFields;
      if (query) warnings.push('action 中的 query 会保留，body 参数单独放进隐藏字段。');
    } else {
      const eq = body.indexOf('=');
      if (eq < 0) {
        return {
          ok: false,
          error: '该 Content-Type 只能用纯文本表单模拟，但 body 中没有等号。可在不影响语义的位置插入一个 =，或改用 fetch 手工构造。',
          warnings
        };
      }
      technique = 'form-textplain';
      fields = [{ name: body.slice(0, eq), value: body.slice(eq + 1) }];
      warnings.push('使用 text/plain 表单模拟，浏览器实际发送的 Content-Type 会变成 text/plain，且 body 末尾会多一个换行。');
    }
  }

  const fileFields = fields.filter((field) => field.file).map((field) => field.name);
  if (fileFields.length) {
    warnings.push(`包含文件字段 ${fileFields.join('、')}，浏览器无法自动选择文件，打开 PoC 后需手动选取。`);
  }

  const tokenFields = fields.filter((field) => TOKEN_FIELD.test(field.name)).map((field) => field.name);
  if (tokenFields.length) {
    warnings.push(`包含疑似 Token 字段 ${tokenFields.join('、')}，PoC 携带的是当前会话值，换会话通常会失效。`);
  }

  if (fields.length === 0) warnings.push('没有解析到任何参数，生成的表单不会带字段。');
  warnings.push('从本地文件直接打开属于跨站请求，若目标 Cookie 为 SameSite=Lax 或 Strict，浏览器不会携带，PoC 可能无效。');

  return { ok: true, method, action, technique, fields, warnings };
}

/**
 * 根据解析结果生成 HTML
 * @param {object} parsed parseHttpRequest 的返回值
 * @param {object} options { autoSubmit }
 */
export function buildCsrfHtml(parsed, { autoSubmit = true } = {}) {
  const formAttrs = [`action="${escapeAttr(parsed.action)}"`];
  if (parsed.method === 'POST') formAttrs.push('method="POST"');
  if (parsed.technique === 'form-multipart') formAttrs.push('enctype="multipart/form-data"');
  if (parsed.technique === 'form-textplain') formAttrs.push('enctype="text/plain"');

  const lines = [
    '<html>',
    '  <head>',
    '    <meta charset="utf-8" />',
    '  </head>',
    '  <!-- CSRF PoC - generated by RuleBox -->',
    '  <body>',
    `    <form ${formAttrs.join(' ')}>`
  ];

  for (const field of parsed.fields) {
    if (field.file) {
      lines.push(`      <input type="file" name="${escapeAttr(field.name)}" />`);
    } else {
      lines.push(`      <input type="hidden" name="${escapeAttr(field.name)}" value="${escapeAttr(field.value)}" />`);
    }
  }

  lines.push('      <input type="submit" value="Submit request" />');
  lines.push('    </form>');
  if (autoSubmit) {
    lines.push('    <script>');
    lines.push("      history.pushState('', '', '/');");
    lines.push('      document.forms[0].submit();');
    lines.push('    </script>');
  }
  lines.push('  </body>');
  lines.push('</html>');
  return lines.join('\n');
}

/**
 * 一步生成 PoC
 * @returns {{ok: boolean, error?: string, warnings: string[], html?: string, technique?: string, fields?: Array}}
 */
export function generateCsrfPoc(raw, options = {}) {
  const parsed = parseHttpRequest(raw);
  if (!parsed.ok) return parsed;
  return { ...parsed, html: buildCsrfHtml(parsed, options) };
}
