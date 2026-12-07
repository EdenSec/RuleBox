/**
 * 更新提醒：版本号解析、远端来源与比较逻辑。
 *
 * 设计约束：
 * - 扩展以手动加载 / 手动更新为主，不依赖应用商店，因此通过读取发布仓库里的
 *   manifest.json 来获知最新版本号；只比较版本，不下载、不执行任何远端代码。
 * - 发布地址集中在本文件，修改仓库位置时只改这一处。
 * - 本文件是纯逻辑模块，不直接访问 chrome.*，方便在 Node 环境单独验证。
 */

// 后台定时检查的 alarm 名称与周期（每 6 小时一次）
export const UPDATE_ALARM_NAME = 'rb:update-check';
export const UPDATE_CHECK_INTERVAL_MINUTES = 360;

// 单次远端请求超时；超时按失败处理，静默跳过，不打扰用户
export const UPDATE_FETCH_TIMEOUT_MS = 8000;

// 面板打开时若距上次检查超过该时长，则顺手触发一次后台检查
export const UPDATE_REQUEST_STALE_MS = 24 * 60 * 60 * 1000;

// 工具栏角标
export const UPDATE_BADGE_TEXT = 'NEW';
export const UPDATE_BADGE_COLOR = '#d29922';

// 兜底跳转地址（没有记录来源时使用）
export const UPDATE_DEFAULT_PAGE = 'https://github.com/EdenSec/RuleBox';

/**
 * 发布仓库的 manifest.json 直链。
 * 国内访问 GitHub raw 可能不稳定，因此同时准备 jsDelivr 镜像、Gitee 与 GitCode，
 * 并行请求后取版本号最高的一个；任何单个来源失败都不影响其他来源。
 */
export const UPDATE_SOURCES = [
  {
    id: 'github',
    label: 'GitHub',
    manifestUrl: 'https://raw.githubusercontent.com/EdenSec/RuleBox/main/manifest.json',
    pageUrl: 'https://github.com/EdenSec/RuleBox'
  },
  {
    id: 'jsdelivr',
    label: 'jsDelivr 镜像',
    // jsDelivr 的 GitHub 镜像，国内访问通常比 raw.githubusercontent.com 稳定
    manifestUrl: 'https://cdn.jsdelivr.net/gh/EdenSec/RuleBox@main/manifest.json',
    pageUrl: 'https://github.com/EdenSec/RuleBox'
  },
  {
    id: 'gitee',
    label: 'Gitee',
    manifestUrl: 'https://gitee.com/EdenSec/RuleBox/raw/main/manifest.json',
    pageUrl: 'https://gitee.com/EdenSec/RuleBox'
  },
  {
    id: 'gitcode',
    label: 'GitCode',
    // GitCode 的网页 raw 地址会返回 HTML，原始文件要走 raw.gitcode.com
    manifestUrl: 'https://raw.gitcode.com/EdenSec/RuleBox/raw/main/manifest.json',
    pageUrl: 'https://gitcode.com/EdenSec/RuleBox'
  }
];

/**
 * 解析版本号为四段数字数组，便于逐段比较。
 * 只接受 1~4 段纯数字（如 2.4、2.4.0、2.4.0.1），其余一律视为无效，
 * 避免把分支名、日期串等异常内容当成版本。
 */
export function parseVersion(value) {
  const text = String(value ?? '').trim().replace(/^v/i, '');
  if (!/^\d+(\.\d+){0,3}$/.test(text)) return null;
  const parts = text.split('.').map(Number);
  while (parts.length < 4) parts.push(0);
  return parts;
}

/** 比较两个版本号：a>b 返回 1，a<b 返回 -1，相等或无法比较返回 0 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 4; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

/** 远端版本是否比当前版本新 */
export function isNewerVersion(latest, current) {
  return compareVersions(latest, current) > 0;
}

/**
 * 从远端 manifest.json 对象里提取可信版本号。
 * 只接受 MV3 清单，防止误把其他项目的 JSON 当成发布版本。
 */
export function readManifestVersion(data) {
  if (!data || typeof data !== 'object') return '';
  if (Number(data.manifest_version) !== 3) return '';
  const version = String(data.version ?? '').trim();
  return parseVersion(version) ? version : '';
}

/**
 * 把缓存里的更新信息换算成当前可展示状态。
 * 关键点：当前版本可能已经通过手动更新追上甚至超过缓存版本，
 * 因此每次展示都要用“真实当前版本”重算，不能直接相信缓存里的 hasUpdate。
 */
export function resolveUpdateState(info, currentVersion) {
  const latestVersion = String(info?.latestVersion || '');
  const current = String(currentVersion || '');
  const hasUpdate = Boolean(latestVersion) && isNewerVersion(latestVersion, current);
  const dismissed = Boolean(latestVersion) && String(info?.dismissedVersion || '') === latestVersion;
  // 存储理论上可被本机调试工具改写，落地链接前限定协议，避免被塞进 javascript: 等地址
  const rawPageUrl = String(info?.pageUrl || '');
  const pageUrl = /^https?:\/\//i.test(rawPageUrl) ? rawPageUrl : UPDATE_DEFAULT_PAGE;
  return {
    latestVersion,
    currentVersion: current,
    hasUpdate,
    dismissed,
    // show 表示需要在面板顶部提示；dismissed 只针对某个具体版本，出现更新版本后会重新提示
    show: hasUpdate && !dismissed,
    pageUrl,
    sourceLabel: String(info?.sourceLabel || ''),
    checkedAt: Number(info?.checkedAt) || 0
  };
}
