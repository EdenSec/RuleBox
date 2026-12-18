/**
 * 文件本地静态特征检测（纯逻辑模块，不依赖 DOM）。
 *
 * 能力边界：浏览器扩展无法替代杀毒引擎，这里只做文件类型识别、哈希计算、
 * PE / ZIP / PDF / LNK / 脚本等结构化特征的启发式分析，并给出可解释风险评分。
 * 真正是否带毒仍需结合云端多引擎信誉与专业安全软件判断。
 */

import { md5Bytes } from './md5.js';
import { bytesToHex } from './codec.js';

/** 本地分析单个文件的读取上限（UI 读取前先校验） */
export const MAX_ANALYZE_BYTES = 64 * 1024 * 1024;
/** 可直接上传 VirusTotal 的文件大小上限（公共 API 小文件直接上传，更大的需专用上传地址） */
export const MAX_VT_UPLOAD_BYTES = 32 * 1024 * 1024;
/** 只对这些大小范围内的文件做全量字符串特征扫描，避免超大文件卡死界面 */
const MAX_STRING_SCAN_BYTES = 8 * 1024 * 1024;

const EXECUTABLE_EXTS = ['exe', 'dll', 'scr', 'com', 'pif', 'cpl', 'ocx', 'sys', 'msi', 'msp'];
const SCRIPT_EXTS = ['js', 'jse', 'vbs', 'vbe', 'wsf', 'wsh', 'ps1', 'bat', 'cmd', 'hta', 'sh', 'py', 'reg'];
const ARCHIVE_EXTS = ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'cab', 'jar'];
const DOCUMENT_EXTS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'txt', 'md', 'csv'];
const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'ico', 'svg', 'tif', 'tiff'];

const KIND_LABELS = {
  pe: 'Windows 可执行文件（PE）',
  elf: 'Linux 可执行文件（ELF）',
  macho: 'macOS 可执行文件（Mach-O）',
  ole: 'OLE 复合文档（MSI / Office 97-2003）',
  zip: 'ZIP 容器（压缩包 / Office 文档 / JAR）',
  rar: 'RAR 压缩包',
  '7z': '7-Zip 压缩包',
  gzip: 'GZIP 压缩文件',
  bzip2: 'BZIP2 压缩文件',
  pdf: 'PDF 文档',
  lnk: 'Windows 快捷方式（LNK）',
  script: '脚本文件',
  image: '图片文件',
  text: '文本文件',
  unknown: '未知类型'
};

const LEVEL_META = {
  high: { id: 'high', label: '高度可疑', tone: 'danger' },
  suspicious: { id: 'suspicious', label: '可疑', tone: 'warn' },
  low: { id: 'low', label: '低风险', tone: 'muted' },
  none: { id: 'none', label: '未发现明显特征', tone: 'muted' }
};

/** 字符串特征规则：不同类别分别累计，命中多个类别才更能说明问题 */
const STRING_RULES = [
  {
    id: 'injection-apis',
    title: '出现跨进程注入相关 API',
    category: 'behavior',
    weight: 24,
    minHits: 2,
    detail: '同时出现内存分配、写入或远程线程等 API，常见于进程注入与内存加载模块',
    terms: [
      'virtualallocex', 'virtualalloc', 'virtualprotect', 'virtualprotectex',
      'writeprocessmemory', 'createremotethread', 'ntcreatethreadex', 'queueuserapc',
      'setwindowshookex', 'ntmapviewofsection', 'zwmapviewofsection', 'ntunmapviewofsection',
      'zwunmapviewofsection', 'openprocess', 'resumethread', 'createthread'
    ]
  },
  {
    id: 'hollowing',
    title: '出现进程镂空 / 映射注入特征',
    category: 'behavior',
    weight: 22,
    minHits: 2,
    detail: '映射与取消映射节区配合写入远程进程，是典型的进程镂空（Process Hollowing）组合',
    terms: ['ntunmapviewofsection', 'zwunmapviewofsection', 'writeprocessmemory', 'ntmapviewofsection', 'setthreadcontext']
  },
  {
    id: 'defense-evasion',
    title: '包含关闭或绕过安全防护的命令特征',
    category: 'evasion',
    weight: 20,
    minHits: 1,
    detail: '出现修改安全软件排除项、关闭服务或删除卷影副本等命令，正常软件很少使用',
    terms: [
      'add-mppreference', 'set-mppreference', 'mpcmdrun', 'windefend',
      'vssadmin delete shadows', 'vssadmin delete', 'wevtutil cl', 'wevtutil clear-log',
      'attrib +s +h', 'icacls /deny', 'taskkill /f', 'sc stop windefend', 'net stop windefend',
      'shadows copy delete', 'bcdedit /set', 'netsh advfirewall set'
    ]
  },
  {
    id: 'persistence',
    title: '包含开机自启或计划任务持久化特征',
    category: 'persistence',
    weight: 14,
    minHits: 1,
    detail: '写入 Run 注册表、注册服务或创建计划任务，常被用于让程序长期驻留',
    terms: [
      'currentversion\\run', 'currentversion\\runonce', 'schtasks /create', 'schtasks.exe',
      'sc create', 'new-service', 'reg add', 'startup folder',
      'appdata\\roaming', 'programdata'
    ]
  },
  {
    id: 'download-execute',
    title: '包含远程下载并执行的链路特征',
    category: 'delivery',
    weight: 18,
    minHits: 1,
    detail: '出现从网络下载文件并交给系统解释器的组合，常见于木马投递器',
    terms: [
      'urldownloadtofile', 'winhttpopen', 'internetopenurl', 'net.webclient',
      'invoke-webrequest', 'start-bitstransfer', 'certutil -urlcache', 'certutil -decode',
      'bitsadmin /transfer', 'mshta http', 'mshta javascript', 'rundll32 javascript:',
      'regsvr32 /s /u /i', 'downloadfile(', 'downloadstring('
    ]
  },
  {
    id: 'obfuscation',
    title: '包含编码或混淆执行特征',
    category: 'evasion',
    weight: 14,
    minHits: 1,
    detail: '出现 Base64 解码执行、隐藏窗口或绕过执行策略等参数',
    terms: [
      '-encodedcommand', ' -enc ', 'frombase64string', 'invoke-expression',
      'executionpolicy bypass', 'windowstyle hidden', '-w hidden', 'bypass -nop',
      'bypass -noprofile', 'iex(', 'iex ('
    ]
  },
  {
    id: 'target-processes',
    title: '提及常被利用的系统进程',
    category: 'behavior',
    weight: 8,
    minHits: 1,
    detail: '出现常被侧加载或注入的系统进程名，单独出现不足以定性，需结合注入特征',
    terms: ['ctfmon.exe', 'sihost.exe', 'svchost.exe', 'elevation_service.exe', 'lsass.exe', 'explorer.exe']
  }
];

/** 脚本中常见的额外危险组合 */
const SCRIPT_PATTERNS = [
  { id: 'script-activex', title: '脚本使用 ActiveX / WScript 执行命令', weight: 16, pattern: /ActiveXObject|WScript\.Shell/i, detail: '脚本可创建系统对象并静默执行命令' },
  { id: 'script-encoded', title: '脚本使用编码命令绕过检测', weight: 16, pattern: /-enc(?:odedcommand)?\s+[A-Za-z0-9+/=]{20,}|FromBase64String/i, detail: '编码后的命令会隐藏真实意图' },
  { id: 'script-download', title: '脚本包含下载执行语句', weight: 14, pattern: /(?:DownloadFile|DownloadString|XMLHTTP|WinHttpRequest|Invoke-WebRequest|Start-BitsTransfer)/i, detail: '脚本可从远程获取后续载荷' },
  { id: 'script-eval', title: '脚本使用动态执行', weight: 8, pattern: /\beval\s*\(|Invoke-Expression|\bIEX\b/i, detail: '动态执行可拼接隐藏在字符串里的代码' }
];

const PE_HIGH_ENTROPY = 7.2;
const MSI_GUID_PATTERN = /_MSI/i;

function readU16(bytes, offset) {
  if (offset + 2 > bytes.length) return 0;
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32(bytes, offset) {
  if (offset + 4 > bytes.length) return 0;
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function readU32LE(bytes, offset) {
  return readU32(bytes, offset);
}

function hasBytes(bytes, offset, pattern) {
  if (offset < 0 || offset + pattern.length > bytes.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    if (bytes[offset + i] !== pattern[i]) return false;
  }
  return true;
}

function indexOfBytes(bytes, pattern, start = 0, end = bytes.length) {
  const limit = Math.min(end, bytes.length) - pattern.length;
  for (let i = Math.max(0, start); i <= limit; i += 1) {
    if (hasBytes(bytes, i, pattern)) return i;
  }
  return -1;
}

function extensionOf(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

function baseWithoutExtension(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** 按文件头识别真实类型；filename 只用于判断脚本与扩展名是否一致 */
export function detectFileType(bytes, filename = '') {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const ext = extensionOf(filename);
  const head = data.subarray(0, Math.min(data.length, 64));

  let kind = 'unknown';
  let label = KIND_LABELS.unknown;

  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) {
    kind = 'pe';
  } else if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    kind = 'elf';
  } else if (
    (head.length >= 4 &&
      ((head[0] === 0xfe && head[1] === 0xed && head[2] === 0xfa && (head[3] === 0xce || head[3] === 0xcf)) ||
        (head[0] === 0xce && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe) ||
        (head[0] === 0xcf && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe) ||
        (head[0] === 0xca && head[1] === 0xfe && head[2] === 0xba && head[3] === 0xbe)))
  ) {
    kind = 'macho';
  } else if (hasBytes(data, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    kind = 'pdf';
  } else if (
    head.length >= 4 &&
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    ((head[2] === 0x03 && head[3] === 0x04) ||
      (head[2] === 0x05 && head[3] === 0x06) ||
      (head[2] === 0x07 && head[3] === 0x08))
  ) {
    kind = 'zip';
  } else if (hasBytes(data, 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    kind = 'rar';
  } else if (hasBytes(data, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    kind = '7z';
  } else if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
    kind = 'gzip';
  } else if (head.length >= 3 && head[0] === 0x42 && head[1] === 0x5a && head[2] === 0x68) {
    kind = 'bzip2';
  } else if (hasBytes(data, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    kind = 'ole';
  } else if (hasBytes(data, 0, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46])) {
    kind = 'lnk';
  } else if (head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    kind = 'image';
  } else if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    kind = 'image';
  } else if (
    head.length >= 6 &&
    head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 &&
    head[3] === 0x38 && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61
  ) {
    kind = 'image';
  } else if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) {
    kind = 'image';
  } else if (isBmpHeader(head, data)) {
    kind = 'image';
  }

  if (kind === 'unknown') {
    if ((ext === 'svg' || !ext) && looksLikeSvg(data)) {
      kind = 'image';
    } else if (SCRIPT_EXTS.includes(ext)) {
      kind = 'script';
    } else if (ext === 'lnk') {
      kind = 'lnk';
    } else if (DOCUMENT_EXTS.includes(ext) || IMAGE_EXTS.includes(ext)) {
      // 无 NUL 字节的文档/图片扩展名按文本处理，不把伪造的 PDF 直接当成 PDF
      const sample = latin1Sample(data, 512);
      if (!sample.includes('\u0000')) kind = 'text';
    } else if (looksLikeText(data)) {
      kind = 'text';
    }
  }

  label = KIND_LABELS[kind] || KIND_LABELS.unknown;

  // 扩展名与真实类型是否明显冲突：伪装成文档/图片的程序最关键
  const expects =
    EXECUTABLE_EXTS.includes(ext) ? ['pe', 'msi', 'ole', 'script']
      : ARCHIVE_EXTS.includes(ext) ? ['zip', 'rar', '7z', 'gzip', 'bzip2', 'ole']
        : ext === 'pdf' ? ['pdf']
          : DOCUMENT_EXTS.includes(ext) ? ['zip', 'ole', 'pdf', 'text', 'unknown']
            : IMAGE_EXTS.includes(ext) ? ['image']
              : null;
  const executableKind = ['pe', 'elf', 'macho'].includes(kind);
  let mismatch = false;
  if (expects && kind !== 'unknown') {
    mismatch = !expects.includes(kind);
  }
  if (executableKind && ext && !EXECUTABLE_EXTS.includes(ext) && !['bin', 'elf', 'out'].includes(ext)) {
    mismatch = true;
  }
  if (kind === 'ole' && ARCHIVE_EXTS.includes(ext)) mismatch = false;

  return {
    kind,
    label,
    ext,
    executable: executableKind || (kind === 'ole' && EXECUTABLE_EXTS.includes(ext)),
    mismatch: Boolean(mismatch),
    mimeHint: mimeFor(kind, ext)
  };
}

function mimeFor(kind, ext) {
  switch (kind) {
    case 'pe': return 'application/vnd.microsoft.portable-executable';
    case 'elf': return 'application/x-executable';
    case 'macho': return 'application/x-mach-binary';
    case 'zip': return ext === 'apk' ? 'application/vnd.android.package-archive' : 'application/zip';
    case 'rar': return 'application/vnd.rar';
    case '7z': return 'application/x-7z-compressed';
    case 'pdf': return 'application/pdf';
    case 'ole': return ext === 'msi' ? 'application/x-msi' : 'application/x-ole-storage';
    case 'lnk': return 'application/x-ms-shortcut';
    case 'image': return ext === 'svg' ? 'image/svg+xml' : 'image/*';
    case 'script': return 'text/plain';
    case 'text': return 'text/plain';
    default: return 'application/octet-stream';
  }
}

function latin1Sample(bytes, limit = 512) {
  const end = Math.min(bytes.length, limit);
  let out = '';
  for (let i = 0; i < end; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function isBmpHeader(head, data) {
  if (head.length < 18 || head[0] !== 0x42 || head[1] !== 0x4d) return false;
  // 保留字段必须为 0，避免把以 "BM" 开头的普通文本误判为位图
  if (head[6] !== 0 || head[7] !== 0 || head[8] !== 0 || head[9] !== 0) return false;
  const dataOffset = readU32(head, 10);
  const dibSize = readU32(head, 14);
  if (![12, 40, 52, 56, 64, 108, 124].includes(dibSize)) return false;
  if (dataOffset < 14 + dibSize) return false;
  const fileSize = readU32(head, 2);
  if (fileSize > 0 && data && fileSize > data.length + 1024 * 1024) return false;
  return true;
}

function looksLikeSvg(data) {
  const sample = latin1Sample(data, 1024).replace(/^\ufeff/, '').trimStart().toLowerCase();
  if (sample.startsWith('<svg')) return true;
  if (sample.startsWith('<?xml')) return sample.includes('<svg');
  return false;
}

function looksLikeText(bytes) {
  const sample = bytes.subarray(0, Math.min(bytes.length, 512));
  if (!sample.length) return false;
  let printable = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const value = sample[i];
    if (value === 0) return false;
    if (value === 9 || value === 10 || value === 13 || (value >= 32 && value < 127)) printable += 1;
  }
  return printable / sample.length > 0.85;
}

/** 计算 MD5 / SHA-1 / SHA-256（十六进制小写） */
export async function hashFileBytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const md5 = bytesToHex(md5Bytes(data));
  const [sha1, sha256] = await Promise.all([
    crypto.subtle.digest('SHA-1', data).then((buf) => bytesToHex(new Uint8Array(buf))),
    crypto.subtle.digest('SHA-256', data).then((buf) => bytesToHex(new Uint8Array(buf)))
  ]);
  return { md5, sha1, sha256 };
}

/* ------------------------------ PE 结构分析 ------------------------------ */

function shannonEntropy(bytes) {
  if (!bytes.length) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < bytes.length; i += 1) counts[bytes[i]] += 1;
  let entropy = 0;
  const total = bytes.length;
  for (let i = 0; i < 256; i += 1) {
    if (!counts[i]) continue;
    const p = counts[i] / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** 解析 PE 头、节区与签名目录；非 PE 返回 { isPe: false } */
export function inspectPe(bytes) {
  const data = bytes;
  if (data.length < 0x40 || data[0] !== 0x4d || data[1] !== 0x5a) return { isPe: false };
  const peOffset = readU32(data, 0x3c);
  if (peOffset + 24 > data.length || !hasBytes(data, peOffset, [0x50, 0x45, 0x00, 0x00])) {
    return { isPe: false, truncated: true };
  }
  const machine = readU16(data, peOffset + 4);
  const sectionCount = readU16(data, peOffset + 6);
  const sizeOfOptional = readU16(data, peOffset + 20);
  const characteristics = readU16(data, peOffset + 22);
  const optionalOffset = peOffset + 24;
  if (optionalOffset + 2 > data.length) return { isPe: false, truncated: true };
  const magic = readU16(data, optionalOffset);
  const is64 = magic === 0x20b;
  const dataDirOffset = optionalOffset + (is64 ? 112 : 96);
  const securityEntryOffset = dataDirOffset + 4 * 8;
  const certSize = securityEntryOffset + 8 <= data.length ? readU32(data, securityEntryOffset + 4) : 0;

  const sectionOffset = optionalOffset + sizeOfOptional;
  const sections = [];
  for (let i = 0; i < Math.min(sectionCount, 64); i += 1) {
    const offset = sectionOffset + i * 40;
    if (offset + 40 > data.length) break;
    let name = '';
    for (let j = 0; j < 8; j += 1) {
      const byte = data[offset + j];
      if (!byte) break;
      name += String.fromCharCode(byte);
    }
    const virtualSize = readU32(data, offset + 8);
    const rawSize = readU32(data, offset + 16);
    const rawPointer = readU32(data, offset + 20);
    const sectionChars = readU32(data, offset + 36);
    let entropy = 0;
    if (rawPointer > 0 && rawSize > 0 && rawPointer < data.length) {
      const slice = data.subarray(rawPointer, Math.min(data.length, rawPointer + Math.min(rawSize, 1024 * 1024)));
      entropy = shannonEntropy(slice);
    }
    sections.push({ name, virtualSize, rawSize, entropy, writable: Boolean(sectionChars & 0x80000000), executable: Boolean(sectionChars & 0x20000000) });
  }

  return {
    isPe: true,
    is64,
    machine,
    sectionCount,
    characteristics,
    isDll: Boolean(characteristics & 0x2000),
    hasSignature: certSize > 0,
    sections,
    highEntropySections: sections.filter((section) => section.rawSize >= 4096 && section.entropy >= PE_HIGH_ENTROPY).map((section) => section.name || '(未命名)'),
    upxPacked: sections.some((section) => /^upx[0-9!]/i.test(section.name))
  };
}

/* ------------------------------ ZIP 中央目录解析 ------------------------------ */

function readU16LE(bytes, offset) {
  if (offset + 2 > bytes.length) return 0;
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU64LE(bytes, offset) {
  if (offset + 8 > bytes.length) return 0;
  const low = readU32(bytes, offset);
  const high = readU32(bytes, offset + 4);
  const value = low + high * 0x100000000;
  if (!Number.isSafeInteger(value)) return Infinity;
  return value;
}

/** 解析中央目录条目的 ZIP64 扩展字段（0x0001），替换 0xffffffff 占位值 */
function resolveZip64Extra(extra, entry) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = readU16LE(extra, pos);
    const size = readU16LE(extra, pos + 2);
    pos += 4;
    if (pos + size > extra.length) break;
    if (id === 0x0001) {
      let cursor = pos;
      const end = pos + size;
      if (entry.uncompressedSize === 0xffffffff && cursor + 8 <= end) {
        entry.uncompressedSize = readU64LE(extra, cursor);
        cursor += 8;
      }
      if (entry.compressedSize === 0xffffffff && cursor + 8 <= end) {
        entry.compressedSize = readU64LE(extra, cursor);
        cursor += 8;
      }
      return;
    }
    pos += size;
  }
}

function decodeZipName(bytes) {
  try {
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return Array.from(bytes, (b) => String.fromCharCode(b)).join('');
  }
}

/** 解析 ZIP 中央目录；损坏或非标准 ZIP 返回空条目列表，不抛异常 */
export function inspectZip(bytes) {
  const data = bytes;
  if (data.length < 22) return { isZip: false, entries: [] };
  const searchStart = Math.max(0, data.length - 65557);
  let eocd = -1;
  for (let i = data.length - 22; i >= searchStart; i -= 1) {
    if (hasBytes(data, i, [0x50, 0x4b, 0x05, 0x06])) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { isZip: false, entries: [] };
  let totalEntries = readU16LE(data, eocd + 10);
  let cdSize = readU32LE(data, eocd + 12);
  let cdOffset = readU32LE(data, eocd + 16);

  // ZIP64：EOCD 字段为 0xffff/0xffffffff 时从 ZIP64 EOCD 读取真实值
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator >= 0 && hasBytes(data, locator, [0x50, 0x4b, 0x06, 0x07])) {
      const z64Offset = readU64LE(data, locator + 8);
      if (Number.isFinite(z64Offset) && z64Offset + 56 <= data.length && hasBytes(data, z64Offset, [0x50, 0x4b, 0x06, 0x06])) {
        const z64Entries = readU64LE(data, z64Offset + 32);
        const z64CdSize = readU64LE(data, z64Offset + 40);
        const z64CdOffset = readU64LE(data, z64Offset + 48);
        if (Number.isFinite(z64Entries)) totalEntries = Math.min(z64Entries, 0x7fffffff);
        if (Number.isFinite(z64CdSize)) cdSize = z64CdSize;
        if (Number.isFinite(z64CdOffset)) cdOffset = z64CdOffset;
      }
    }
  }

  if (cdOffset >= data.length || cdOffset + cdSize > data.length + 22) {
    return { isZip: true, entries: [], truncated: true };
  }

  const entries = [];
  let offset = cdOffset;
  for (let i = 0; i < Math.min(totalEntries, 4000); i += 1) {
    if (offset + 46 > data.length) break;
    if (!hasBytes(data, offset, [0x50, 0x4b, 0x01, 0x02])) break;
    const flags = readU16LE(data, offset + 8);
    const method = readU16LE(data, offset + 10);
    const nameLength = readU16LE(data, offset + 28);
    const extraLength = readU16LE(data, offset + 30);
    const commentLength = readU16LE(data, offset + 32);
    const externalAttrs = readU32(data, offset + 38);
    const nameStart = offset + 46;
    if (nameStart + nameLength > data.length) break;
    const name = decodeZipName(data.subarray(nameStart, nameStart + nameLength));
    const entry = {
      name,
      flags,
      method,
      compressedSize: readU32(data, offset + 20),
      uncompressedSize: readU32(data, offset + 24),
      encrypted: Boolean(flags & 1),
      externalAttrs
    };
    const extraStart = nameStart + nameLength;
    if (extraLength > 0 && extraStart + extraLength <= data.length) {
      if (entry.compressedSize === 0xffffffff || entry.uncompressedSize === 0xffffffff) {
        resolveZip64Extra(data.subarray(extraStart, extraStart + extraLength), entry);
      }
    }
    entries.push(entry);
    offset = nameStart + nameLength + extraLength + commentLength;
  }
  return { isZip: true, entries };
}

/* ------------------------------ 字符串提取与文本分析 ------------------------------ */

const MIN_STRING_LENGTH = 5;
const MAX_STRINGS = 60000;

/** 提取 ASCII 与 UTF-16LE 可打印字符串，返回数组（已截断长度） */
export function extractStrings(bytes, limit = MAX_STRINGS) {
  const data = bytes;
  const result = [];
  let current = '';
  for (let i = 0; i < data.length && result.length < limit; i += 1) {
    const value = data[i];
    if (value >= 0x20 && value < 0x7f) {
      current += String.fromCharCode(value);
    } else {
      if (current.length >= MIN_STRING_LENGTH) result.push(current.slice(0, 200));
      current = '';
    }
  }
  if (current.length >= MIN_STRING_LENGTH && result.length < limit) result.push(current.slice(0, 200));

  // UTF-16LE：可打印 ASCII 后跟 0x00
  current = '';
  for (let i = 0; i + 1 < data.length && result.length < limit; i += 2) {
    const lo = data[i];
    const hi = data[i + 1];
    if (hi === 0 && lo >= 0x20 && lo < 0x7f) {
      current += String.fromCharCode(lo);
    } else {
      if (current.length >= MIN_STRING_LENGTH) result.push(current.slice(0, 200));
      current = '';
    }
  }
  if (current.length >= MIN_STRING_LENGTH && result.length < limit) result.push(current.slice(0, 200));
  return result;
}

function analyzeStrings(strings) {
  const hits = [];
  if (!strings.length) return hits;
  // 合并成一段小写文本后按词查找，避免数万条字符串反复执行回调
  const haystack = strings.join('\n').toLowerCase();
  const termFound = new Map();
  const containsTerm = (term) => {
    let found = termFound.get(term);
    if (found === undefined) {
      found = haystack.includes(term);
      termFound.set(term, found);
    }
    return found;
  };

  for (const rule of STRING_RULES) {
    const minHits = rule.minHits || 1;
    // 权重加成最多到 minHits + 3，命中足够多后不必继续扫描该规则其余词
    const matchCap = minHits + 3;
    const matched = [];
    for (const term of rule.terms) {
      if (containsTerm(term)) {
        matched.push(term);
        if (matched.length >= matchCap) break;
      }
    }
    if (matched.length < minHits) continue;
    const weight = rule.weight + Math.min(6, Math.max(0, matched.length - minHits) * 2);
    hits.push({
      id: rule.id,
      title: rule.title,
      weight,
      detail: `${rule.detail}（命中：${matched.slice(0, 4).join('、')}）`,
      category: rule.category
    });
  }
  return hits;
}

function analyzeTextScript(text) {
  const hits = [];
  for (const item of SCRIPT_PATTERNS) {
    if (!item.pattern.test(text)) continue;
    hits.push({ id: item.id, title: item.title, weight: item.weight, detail: item.detail, category: 'script' });
  }
  return hits;
}

function analyzePdfText(text) {
  const hits = [];
  if (/\/JavaScript|\/JS\b/.test(text)) {
    hits.push({ id: 'pdf-js', title: 'PDF 包含 JavaScript', weight: 14, detail: 'PDF 内嵌脚本可在打开时执行，常被用于投递或跳转', category: 'pdf' });
  }
  if (/\/Launch\b/.test(text)) {
    hits.push({ id: 'pdf-launch', title: 'PDF 包含 Launch 动作', weight: 30, detail: '打开 PDF 后尝试启动外部程序，这是高危特征', category: 'pdf' });
  }
  if (/\/OpenAction|\/AA\b/.test(text)) {
    hits.push({ id: 'pdf-open-action', title: 'PDF 设置打开即执行动作', weight: 10, detail: '文档打开时自动执行脚本或跳转，可能是钓鱼诱饵', category: 'pdf' });
  }
  if (/\/EmbeddedFile|\/Filespec/.test(text)) {
    hits.push({ id: 'pdf-embedded', title: 'PDF 包含内嵌文件', weight: 12, detail: '内嵌附件可能包含可执行文件或压缩包', category: 'pdf' });
  }
  return hits;
}

function analyzeZipEntries(zipInfo) {
  const hits = [];
  const entries = zipInfo.entries || [];
  if (!entries.length) return { hits, summary: { entries: 0, fileLike: [] } };

  const names = entries.map((entry) => entry.name);
  const lower = names.map((name) => name.toLowerCase());
  const fileLike = [];
  const executableNames = lower.filter((name) => /\.(exe|scr|lnk|msi|bat|cmd|ps1|vbs|vbe|js|jse|hta|com|pif)$/.test(name));
  if (executableNames.length) {
    fileLike.push(...executableNames.slice(0, 5));
    hits.push({
      id: 'zip-executable',
      title: '压缩包内含可执行或脚本文件',
      weight: 18,
      detail: `发现 ${executableNames.length} 个可执行/脚本文件：${executableNames.slice(0, 4).join('、')}`,
      category: 'archive'
    });
  }
  const macro = lower.some((name) => name.endsWith('vbaproject.bin'));
  if (macro) {
    hits.push({ id: 'zip-macro', title: '文档包含 VBA 宏', weight: 16, detail: '启用宏前务必确认来源，宏常用于投递木马', category: 'archive' });
  }
  const nested = lower.filter((name) => /\.(zip|rar|7z|iso|tar|gz)$/.test(name));
  if (nested.length) {
    hits.push({ id: 'zip-nested', title: '压缩包内嵌套压缩包', weight: 10, detail: `发现 ${nested.length} 个嵌套压缩包，可能用于层层解压绕过检测`, category: 'archive' });
  }
  if (names.some((name) => /(^|[\\/])\.\.([\\/]|$)/.test(name) || /^[\\/]/.test(name) || /^[a-zA-Z]:[\\/]/.test(name))) {
    hits.push({ id: 'zip-traversal', title: '压缩包路径存在目录穿越', weight: 16, detail: '条目名包含 ../、盘符绝对路径或 UNC 路径，解压时可能覆盖其他目录文件', category: 'archive' });
  }
  if (entries.some((entry) => entry.encrypted)) {
    hits.push({ id: 'zip-encrypted', title: '压缩包包含加密条目', weight: 6, detail: '加密压缩包常被用来绕过静态查杀，需密码才能查看内容', category: 'archive' });
  }
  const suspiciousRatio = entries.find((entry) => {
    if (entry.compressedSize > 0x7fffffff || entry.uncompressedSize > 0x7fffffff) return false;
    if (entry.compressedSize < 1024) return false;
    return entry.uncompressedSize / entry.compressedSize > 120 && entry.uncompressedSize > 10 * 1024 * 1024;
  });
  const hugeEntry = entries.find((entry) => entry.uncompressedSize > 500 * 1024 * 1024 && entry.uncompressedSize < 0xffffffff);
  if (suspiciousRatio || hugeEntry) {
    hits.push({ id: 'zip-bomb', title: '压缩比异常（疑似压缩炸弹）', weight: 20, detail: '解压后体积远大于压缩体积，解压前请谨慎', category: 'archive' });
  }
  if (names.some((name) => /\.(pdf|docx?|xlsx?|jpe?g|png|txt)\.(exe|scr|lnk|bat|cmd|ps1|vbs)$/i.test(name))) {
    hits.push({ id: 'zip-double-ext', title: '压缩包内存在双扩展名文件', weight: 22, detail: '文件名把文档或图片扩展名放在可执行扩展名之前，用于伪装', category: 'archive' });
  }
  return { hits, summary: { entries: entries.length, fileLike } };
}

function analyzeFileName(name) {
  const hits = [];
  const base = String(name || '').split(/[\\/]/).pop() || '';
  if (/[\u202a-\u202e\u200b-\u200f\u2060-\u206f\ufeff]/.test(base)) {
    hits.push({ id: 'name-rlo', title: '文件名包含方向控制或零宽字符', weight: 30, detail: '这类不可见字符会篡改文件名的显示顺序，常被用来伪装扩展名', category: 'name' });
  }
  if (/\.(pdf|docx?|xlsx?|pptx?|jpe?g|png|gif|txt|zip|rar|7z|mp4|mp3)\.(exe|scr|lnk|msi|bat|cmd|ps1|vbs|vbe|js|hta|com|pif)$/i.test(base)) {
    hits.push({ id: 'name-double-ext', title: '文件名使用双扩展名伪装', weight: 26, detail: '真实扩展名是可执行/脚本类型，前面的文档扩展名只用于欺骗', category: 'name' });
  }
  return hits;
}

function classifyFileLevel(score, external = {}) {
  const malicious = Number(external.malicious) || 0;
  const suspicious = Number(external.suspicious) || 0;
  const value = Number(score) || 0;
  if (malicious >= 2) return LEVEL_META.high;
  if (malicious === 1) return value >= 50 ? LEVEL_META.high : LEVEL_META.suspicious;
  if (suspicious >= 2) return value >= 25 ? LEVEL_META.high : LEVEL_META.suspicious;
  if (value >= 50) return LEVEL_META.high;
  if (value >= 25) return LEVEL_META.suspicious;
  if (value >= 10) return LEVEL_META.low;
  return LEVEL_META.none;
}

function buildFileAdvice(level, type) {
  if (level === 'high') {
    return [
      '不要运行或打开该文件，也不要把它加入安全软件白名单。',
      '如果已经运行，请先断网，再使用安全软件全盘查杀并修改重要账号密码。',
      '可把 SHA-256 发给可信的安全人员，或上传到 VirusTotal 查看多引擎结果。'
    ];
  }
  if (level === 'suspicious') {
    return [
      '先核对文件来源与发布者，不要从搜索广告、网盘分享或聊天群下载安装包。',
      '可以使用 VirusTotal 哈希查询交叉验证，再决定是否运行。',
      ...(type?.executable ? ['可执行文件建议确认数字签名与官网来源后再运行。'] : [])
    ];
  }
  if (level === 'low') {
    return ['发现少量低权重特征，建议确认文件来源后再打开。'];
  }
  return ['本地静态特征未发现明显问题，但新样本可能绕过规则，请保持安全软件开启并从官方渠道获取文件。'];
}

/**
 * 分析文件字节内容，返回类型、哈希、可解释发现与风险评分。
 * 调用方负责限制文件大小（MAX_ANALYZE_BYTES）。
 */
export async function analyzeFile({ name = '', bytes } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (!data.length) return { ok: false, error: '文件内容为空' };

  const fileName = String(name || '').split(/[\\/]/).pop().slice(0, 255) || '未命名文件';
  const hashes = await hashFileBytes(data);
  const type = detectFileType(data, fileName);
  const hits = [];

  function addHit(id, title, weight, detail, category) {
    if (hits.some((hit) => hit.id === id)) return;
    hits.push({ id, title, weight, detail, category });
  }

  for (const hit of analyzeFileName(fileName)) addHit(hit.id, hit.title, hit.weight, hit.detail, hit.category);

  if (type.mismatch) {
    addHit('type-mismatch', '扩展名与真实文件类型不符', 28, `扩展名为 .${type.ext || '无'}，但文件头识别为${type.label}`, 'type');
  }

  // 结构化分析
  let peInfo = null;
  let zipInfo = null;
  if (type.kind === 'pe') {
    peInfo = inspectPe(data);
    if (peInfo.isPe) {
      if (peInfo.upxPacked) {
        addHit('pe-upx', 'PE 文件使用 UPX 加壳', 18, '加壳会隐藏真实代码与导入表，安装包较少使用 UPX', 'pe');
      } else if (peInfo.highEntropySections.length) {
        addHit('pe-high-entropy', 'PE 节区熵值偏高（疑似加壳或加密）', 12, `节区 ${peInfo.highEntropySections.slice(0, 3).join('、')} 数据接近随机分布`, 'pe');
      }
      if (peInfo.hasSignature) {
        addHit('pe-signed', '存在 Authenticode 签名数据', 0, '仅表示文件带有签名数据，未验证证书有效性与签名者', 'info');
      } else {
        addHit('pe-unsigned', 'PE 文件未发现代码签名', 6, '无签名的可执行文件来源难以验证，需结合下载渠道判断', 'pe');
      }
      const suspiciousSections = peInfo.sections.filter((section) => section.writable && section.executable);
      if (suspiciousSections.length) {
        addHit('pe-rwx-section', 'PE 存在可写且可执行的节区', 10, `节区 ${suspiciousSections.slice(0, 3).map((s) => s.name || '(未命名)').join('、')} 同时具备写与执行权限`, 'pe');
      }
    }
  }

  if (type.kind === 'zip') {
    zipInfo = inspectZip(data);
    const zipResult = analyzeZipEntries(zipInfo);
    for (const hit of zipResult.hits) addHit(hit.id, hit.title, hit.weight, hit.detail, hit.category);
  }

  if (type.kind === 'ole') {
    const oleStrings = extractStrings(data.subarray(0, Math.min(data.length, 2 * 1024 * 1024)), 4000);
    const joined = oleStrings.join('\n');
    const isMsi = MSI_GUID_PATTERN.test(joined);
    if (!isMsi && /VBA|Macros|Project/i.test(joined)) {
      addHit('ole-macro', 'OLE 文档包含 VBA 宏', 16, '宏文档可能通过启用宏执行木马，请确认来源', 'document');
    }
    if (isMsi) addHit('ole-msi', '识别为 Windows 安装包（MSI）', 0, 'MSI 可执行安装脚本与自定义动作，需确认来源与签名', 'info');
  }

  if (type.kind === 'pdf') {
    const pdfText = new TextDecoder('latin1').decode(data.subarray(0, Math.min(data.length, 2 * 1024 * 1024)));
    for (const hit of analyzePdfText(pdfText)) addHit(hit.id, hit.title, hit.weight, hit.detail, hit.category);
  }

  // 字符串特征只扫描可能被执行的脚本与二进制内容；普通文本/图片里的说明文字不做行为定性
  const scanBytes = data.subarray(0, Math.min(data.length, MAX_STRING_SCAN_BYTES));
  const skipBehaviorStrings = type.kind === 'text' || type.kind === 'image';
  if (!skipBehaviorStrings) {
    const strings = extractStrings(scanBytes);
    for (const hit of analyzeStrings(strings)) addHit(hit.id, hit.title, hit.weight, hit.detail, hit.category);
  }

  let scriptAnalyzed = false;
  if (type.kind === 'script' || (type.kind === 'text' && SCRIPT_EXTS.includes(type.ext))) {
    scriptAnalyzed = true;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(scanBytes);
    for (const hit of analyzeTextScript(text)) addHit(hit.id, hit.title, hit.weight, hit.detail, hit.category);
  }

  if (type.kind === 'lnk') {
    attachLnkFindings(data, addHit);
  }

  if (data.length > MAX_STRING_SCAN_BYTES) {
    addHit('scan-truncated', '文件较大，仅截取前 8MB 做字符串特征扫描', 0, '哈希值覆盖完整文件，但字符串类特征不会覆盖后半部分', 'info');
  }

  const score = Math.max(0, Math.min(100, hits.reduce((sum, hit) => sum + Math.max(0, hit.weight), 0)));
  const level = classifyFileLevel(score);

  return {
    ok: true,
    name: fileName,
    size: data.length,
    ext: type.ext,
    type: {
      kind: type.kind,
      label: type.label,
      executable: type.executable,
      mismatch: type.mismatch,
      mimeHint: type.mimeHint
    },
    hashes,
    pe: peInfo?.isPe ? {
      is64: peInfo.is64,
      isDll: peInfo.isDll,
      hasSignature: peInfo.hasSignature,
      sections: peInfo.sections.slice(0, 16).map((s) => ({ name: s.name, rawSize: s.rawSize, entropy: Number(s.entropy.toFixed(2)) })),
      upxPacked: peInfo.upxPacked
    } : null,
    zip: zipInfo?.isZip ? { entries: (zipInfo.entries || []).slice(0, 30).map((entry) => ({
      name: entry.name.slice(0, 160),
      uncompressedSize: entry.uncompressedSize,
      encrypted: entry.encrypted
    })), total: zipInfo.entries?.length || 0 } : null,
    score,
    level: level.id,
    levelLabel: level.label,
    tone: level.tone,
    findings: hits.sort((a, b) => b.weight - a.weight),
    advice: buildFileAdvice(level.id, type),
    scriptAnalyzed
  };
}

function attachLnkFindings(data, addHit) {
  const strings = extractStrings(data.subarray(0, Math.min(data.length, 1024 * 1024)), 3000);
  const joined = strings.join(' ').toLowerCase();
  const dangerous = ['powershell', 'cmd.exe', 'mshta', 'certutil', 'bitsadmin', 'regsvr32', 'wscript', 'cscript', 'rundll32', 'schtasks'];
  const matched = dangerous.filter((word) => joined.includes(word));
  if (matched.length) {
    addHit('lnk-command', '快捷方式指向命令行或脚本解释器', 28, `目标或参数中出现 ${matched.slice(0, 4).join('、')}，极易在点击时静默执行命令`, 'lnk');
  }
  if (/(?:\.exe|\.bat|\.cmd|\.ps1|\.vbs|\.hta)(?:\s|$)/.test(joined) && matched.length) {
    addHit('lnk-dropper', '快捷方式包含二次启动参数', 12, '快捷方式把脚本解释器和参数拼在一起，常见于钓鱼压缩包内的诱饵文件', 'lnk');
  }
}

/** 合并本地评分与 VirusTotal 统计后的等级（供界面层使用） */
export function classifyFileRisk(score, externalStats = {}) {
  const level = classifyFileLevel(score, {
    malicious: externalStats.malicious || 0,
    suspicious: externalStats.suspicious || 0
  });
  return {
    level: level.id,
    levelLabel: level.label,
    tone: level.tone,
    advice: buildFileAdvice(level.id, { executable: false })
  };
}

/** 将 VirusTotal 的 last_analysis_stats 归一化，缺失字段补 0 */
export function normalizeVtStats(stats = {}) {
  const pick = (name) => Math.max(0, Number(stats?.[name]) || 0);
  return {
    malicious: pick('malicious'),
    suspicious: pick('suspicious'),
    undetected: pick('undetected'),
    harmless: pick('harmless'),
    timeout: pick('timeout'),
    failure: pick('failure'),
    'type-unsupported': pick('type-unsupported')
  };
}
