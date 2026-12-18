/**
 * 离线发布检查。仅输出文件名、行号和命中类型，绝不输出原文。
 * 默认覆盖 Git 已跟踪文件和未被忽略的新文件。--runtime 只列出通过检查的运行文件。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PRIVATE_FILE = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|(?:cookies?|credentials|secrets)\.(?:json|txt)|rulebox-(?:config|cyber)-.*|[^/]+\.(?:pem|key|pfx|p12|kdbx|ppk|jks|har|local\.json|sqlite|db|log))$/i;
const RULES = [
  ['用户目录', /(?:\b[a-z]:[\\/]+(?:users|documents and settings|temp|rulebox)[\\/]+|\/(?:home|Users)\/[\w.-]+\/)/i],
  ['邮箱', /\b[\w.+-]+@(?!example\.(?:org|net|com)\b|[\w.-]+\.test\b)[a-z\d.-]+\.[a-z]{2,}\b/i],
  ['疑似身份证号', /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[012])(?:0[1-9]|[12]\d|3[01])\d{3}[\dx](?!\d)/i],
  ['联系电话', /(?:\+86[- ]?|(?:手机|电话|mobile|phone)["' :=：]{1,8})1[3-9]\d{9}(?!\d)/i],
  ['数据库连接凭据', /\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s]*:[^/\s]+@/i],
  ['私钥', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['服务密钥', /(?:\bsk-[\w-]{20,}|\bgh[pousr]_[a-z0-9]{20,}|\bgithub_pat_[\w]{22,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}\b|\bxox[baprs]-[\w-]{15,})/i],
  ['JWT', /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/],
  ['认证头', /\b(?:Bearer|Basic)\s+[a-z0-9+/_=-]{14,}/i],
  ['会话凭据', /\b(?:set-cookie|cookie)\s*:\s*[\w.-]+=[\w+/%=-]{12,}/i],
  ['会话字符串', /\b(?:cookie|set-cookie)["']?\s*[:=]\s*["'][\w.-]+=[\w+/%=-]{10,}/i],
  ['疑似访问密钥', /\b(?:key|accessKeyId|accessKeySecret|privateKey|sessionKey|authToken|clientSecret)["']?\s*[:=]\s*["'](?=[a-z0-9_+/=-]{16,}["'])(?=[a-z0-9_+/=-]*\d)(?=[a-z0-9_+/=-]*[a-z])/i],
  ['地址内凭据', /https?:\/\/[^\s/?#:@]+:[^\s/?#@]+@/i],
  ['疑似固定凭据', /(?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|client_secret|password|sessionid|session_key|authorization|cookie|(?:deepl|libre)ApiKey)|[?&]key)["']?\s*[:=]\s*["'][\w+.~/:=@%-]{12,}["']/i],
  ['参数凭据', /(?:[?&](?:api[-_]?key|access_token|token|key|secret|signature)|\b(?:API_KEY|ACCESS_TOKEN|CLIENT_SECRET|PASSWORD))=[\w+.%/-]{12,}/i]
];

// 已复核的固定演示文本、示例网址和翻译测试占位符。只豁免完全相同的行。
const FIXTURES = new Map([
  ['src/data/payloads/crlf.json', '514fa8a8456fa5a3b9e5dbcf0d69664168d159de182252e53ec471a151c00d33'],
  ['src/data/payloads/redirect.json', '4731c104ef50672be48137c39fd903ace63427bb019be205bd531410d0f23abf'],
  ['tests/translate-providers.test.mjs', 'cb3688dcdd5371ffb87b7e02aa77f10c2fee8d3fc144ead154d090058a9c9286']
]);

export function inspectText(text, privateMarkers = '', path = '') {
  const markers = privateMarkers.split('|').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hits = [];
  const lines = text.split(/\r\n?|\n/);
  for (const [index, line] of lines.entries()) {
    for (const [label, pattern] of RULES) {
      if (!pattern.test(line)) continue;
      if (FIXTURES.has(path) && createHash('sha256').update(line).digest('hex') === FIXTURES.get(path)) continue;
      hits.push({ line: index + 1, label });
    }
    if (markers.length && markers.some((marker) => line.toLowerCase().includes(marker))) {
      hits.push({ line: index + 1, label: '个人标识' });
    }
  }
  return hits;
}

const VENDOR = [
  'vendor/pdfjs/LICENSE', 'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs',
  'vendor/tesseract/NOTICE.txt', 'vendor/tesseract/tesseract.min.js', 'vendor/tesseract/worker.min.js',
  'vendor/tesseract/core/tesseract-core-simd-lstm.wasm', 'vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js',
  'vendor/tesseract/lang/chi_sim.traineddata.gz', 'vendor/tesseract/lang/eng.traineddata.gz'
];
const REQUIRED = ['manifest.json', 'LICENSE', ...VENDOR, 'icons/icon16.png', 'icons/icon32.png',
  'icons/icon48.png', 'icons/icon128.png', 'src/options/options.html', 'src/reader/reader.html',
  'src/popup/popup.html', 'src/offscreen/ocr.html', 'src/background/service-worker.js', 'src/data/index.json',
  'src/data/platforms.json', 'src/data/prompts.json',
  'skills/rulebox-platform-guide/references/catalog.json'];

export function isRuntimeFile(path) {
  if (PRIVATE_FILE.test(path)) return false;
  return REQUIRED.includes(path) ||
    /^src\/(?:(?:background|core|ui|content|shared|offscreen|options|popup|reader)\/[a-z0-9-]+\.(?:js|css|html)|data\/(?:(?:snippets|payloads)\/)?[a-z0-9-]+\.json)$/.test(path);
}

function readProjectFile(path) {
  let current = ROOT;
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || /[\\:\r\n]/.test(part)) throw new Error('项目路径不合法');
    current = resolve(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error('发现符号链接，已停止检查');
  }
  return readFileSync(current);
}

function projectFiles(runtime) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; existsSync(resolve(ROOT, '.git/index.lock')); i++) {
    if (i >= 3) throw new Error('Git 索引忙');
    Atomics.wait(wait, 0, 0, 5000);
  }
  const args = ['--no-pager', 'ls-files', '-z', '--cached'];
  if (!runtime) args.push('--others', '--exclude-standard');
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 30000 }).split('\0').filter(Boolean);
}

// 防止遗漏新模块：本机源码能运行，但未跟踪的依赖不会随扩展分发。
function checkReferences(path, text, release, errors) {
  const pattern = path.endsWith('.html')
    ? /<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi
    : /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["'](\.{1,2}\/[^"']+)["']/g;
  for (const [, ref] of text.matchAll(pattern)) {
    const target = posix.join(posix.dirname(path), ref.split(/[?#]/)[0]);
    if (!release.includes(target)) errors.push(path + ' 引用了未打包的依赖 ' + target);
  }
}

// 扩展清单和 JSON 数据索引不是 ES 模块。按发布清单精确匹配，避免本机文件系统
// 忽略大小写，或者未跟踪的数据只在源码目录可见。错误不回显外部路径。
export function checkPackageEntries(path, doc, release) {
  const refs = [];
  if (path === 'manifest.json') {
    refs.push(doc.action.default_popup, doc.options_ui.page, doc.side_panel.default_path,
      doc.background.service_worker, ...Object.values(doc.icons), ...Object.values(doc.action.default_icon));
    for (const script of doc.content_scripts || []) refs.push(...(script.js || []), ...(script.css || []));
  } else if (path === 'src/data/index.json') {
    for (const item of [...doc.snippets, ...doc.payloads]) refs.push('src/data/' + item.path);
  }
  return refs.flatMap((ref, index) => release.includes(ref)
    ? [] : [path + ' 的第 ' + (index + 1) + ' 处资源未打包或大小写不符']);
}

function run(runtime) {
  const files = projectFiles(runtime);
  const release = files.filter(isRuntimeFile);
  const entries = [];
  const errors = [];
  for (const path of REQUIRED) {
    if (!release.includes(path)) errors.push('缺少运行文件 ' + path);
  }
  for (const path of files) {
    if (PRIVATE_FILE.test(path)) {
      errors.push('存在受 Git 跟踪的敏感文件，请检查暂存区');
      continue;
    }
    if (/^src\//.test(path) && !isRuntimeFile(path)) {
      errors.push(path + ' 不在运行文件允许范围内');
      continue;
    }
    if (runtime && !release.includes(path)) continue;
    const bytes = readProjectFile(path);
    if (runtime) entries.push(createHash('sha256').update(bytes).digest('hex') + ' ' + path);
    if (/\.(?:png|gif|gz|wasm)$/i.test(path)) continue;
    const text = bytes.toString('utf8');
    if (path.startsWith('src/') && /\.(?:html|js)$/.test(path)) checkReferences(path, text, release, errors);
    if (path.endsWith('.json')) {
      try {
        const doc = JSON.parse(text.replace(/^\uFEFF/, ''));
        errors.push(...checkPackageEntries(path, doc, release));
      } catch { errors.push(path + ' JSON 解析失败或清单结构无效'); }
    }
    for (const hit of inspectText(text, process.env.RULEBOX_PRIVATE_MARKERS, path)) {
      errors.push(path + ':' + hit.line + ' ' + hit.label);
    }
  }
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  if (runtime) console.log(entries.join('\n'));
  else console.log('已检查 ' + files.length + ' 个项目文件。文本规则未命中，截图和二进制文件仍需独立复核。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run(process.argv.includes('--runtime'));
  } catch {
    console.error('无法完整检查项目，请确认 Git 可用且已跟踪的文件均存在。');
    process.exitCode = 1;
  }
}
