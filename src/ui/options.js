/**
 * RuleBox 设置页逻辑
 * 设计原则：
 * - 所有控件“变更即自动保存”，通过 patchSettings 局部更新；
 * - 任何用户输入都通过 el()/textContent 渲染，不使用 innerHTML 写入动态内容；
 * - API Key 只读写 #opt-ai-key，不打印到控制台、不写入导出文件；
 * - 自定义平台 / 条目统一走 storage.setCustom + data.invalidateCache，避免重复造轮子。
 */

import { $, $$, el, uid, clamp, safeParse, debounce, formatBytes, trimTrailingSlash, isAllowedEndpoint, isMacPlatform, downloadText, localDateKey } from '../core/utils.js';
import { STORAGE_KEYS, DEFAULT_SETTINGS } from '../core/defaults.js';
import {
  getSettings,
  getItems,
  patchSettings,
  getCustom,
  setCustom,
  getHidden,
  setHidden,
  getUsage,
  setAiHistory,
  setRecents,
  setVariables,
  setFavorites,
  exportConfig,
  validateConfig,
  applyConfig,
  resetAll,
  onStorageChanged
} from '../core/storage.js';
import { PROVIDERS, getProvider, getProviderModels } from '../core/providers.js';
import { SEARCH_PROVIDERS, SEARCH_PAGE_SIZES } from '../core/search-providers.js';
import { LOOKUP_PROVIDERS } from '../core/hash-lookup.js';
import { resolveUpdateState } from '../core/update-check.js';
import { sanitizeTrustedHosts } from '../core/tab-guard.js';
import { testConnection, hasEndpointPermission, DEFAULT_SYSTEM_PROMPT, endpointOrigin, isOfficialEndpoint, needsEndpointConfirmation } from '../core/ai-client.js';
import { loadAll, invalidateCache } from '../core/data.js';
import { applyTheme, nextTheme, themeMeta } from './theme.js';
import { toast, confirmDialog, badge, itemKey } from './components.js';
import { icon } from './icons.js';
import { openFormDialog, openInfoDialog } from './form-dialog.js';
import { loadPlatformGuide, openGuideBrowser } from './guide-browser.js';
import { guideInventory } from '../core/guide-inventory.js';
import { openItemDialog } from './item-dialog.js';

const hasChrome = typeof chrome !== 'undefined';
const SECTIONS = ['general', 'cyber', 'tools', 'security', 'translate', 'ai', 'data', 'builtin', 'import', 'about'];

const PLATFORM_ID_PATTERN = /^[a-zA-Z0-9_-]{2,32}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{3,8}$/;
const URL_PATTERN = /^https?:\/\/\S+$/i;

const state = {
  settings: null,
  data: null,
  custom: { platforms: [], items: [] },
  // 内置条目隐藏名单（kind:id），只是不在面板展示
  hidden: []
};

let statusTimer = null;
let profileTimer = null;
let replacingSettings = false;
let ignoreCustomUntil = 0;
let initialized = false;
let currentSection = 'general';

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

/** 数字输入空值保护：'' / 非法值都返回 fallback，避免 Number('') === 0 的坑 */
function numberOr(raw, fallback) {
  const str = String(raw ?? '').trim();
  if (!str) return fallback;
  const num = Number(str);
  return Number.isFinite(num) ? num : fallback;
}

/** 顶部保存状态提示；sticky 为 true 时错误常驻，不自动消失 */
function setStatus(text, type = '', { sticky = false } = {}) {
  const node = $('#save-status');
  if (!node) return;
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = null;
  node.textContent = text;
  node.classList.toggle('is-saved', type === 'saved');
  node.classList.toggle('is-error', type === 'error');
  if (type && !sticky) {
    statusTimer = setTimeout(() => {
      statusTimer = null;
      node.textContent = '修改会自动保存';
      node.classList.remove('is-saved', 'is-error');
    }, 1800);
  }
}

/**
 * 扩展被更新 / 重新加载后，旧页面里的 chrome API 会失效（chrome.runtime.id 变空），
 * 此时任何写入都会抛错。需要单独提示用户刷新页面，而不是笼统的“保存失败”。
 */
function isExtensionContextAlive() {
  if (!hasChrome) return true;
  try {
    return Boolean(chrome.runtime && chrome.runtime.id);
  } catch {
    return false;
  }
}

/** 局部更新设置并同步到 state（updater 修改的是克隆对象，不会污染 state） */
async function updateSettings(mutator, { silent = false } = {}) {
  if (replacingSettings) return null;
  try {
    const saved = await patchSettings((draft) => {
      mutator(draft);
      return draft;
    });
    state.settings = saved;
    if (!silent) setStatus('已保存', 'saved');
    return saved;
  } catch (err) {
    console.error('[RuleBox] 保存设置失败', err);
    // 自动保存（silent）失败同样必须让用户看见，否则会以为已经存好
    const offline = !isExtensionContextAlive();
    setStatus(
      offline
        ? '扩展已更新或重新加载，本页已失效：请刷新页面（F5）后重新填写'
        : '保存失败，请重试',
      'error',
      { sticky: offline }
    );
    return null;
  }
}

/** 通知后台 Service Worker 重新同步右键菜单 / 侧边栏 */
function notifyBackground() {
  if (!hasChrome || !chrome.runtime?.sendMessage) return;
  try {
    chrome.runtime.sendMessage({ type: 'rb:sync' }, () => { void chrome.runtime.lastError; });
  } catch {
    /* 扩展环境外忽略 */
  }
}

/**
 * 向后台发送消息并等待响应，统一返回 { ok, ... } 结构。
 * 后台未就绪 / 端口提前关闭 / 超时都会转成可读错误，
 * 避免用户只能看到笼统的“后台无响应”而无从排查。
 */
function sendToBackground(message, timeoutMs = 25000) {
  const failed = (error) => ({ ok: false, error });
  if (!hasChrome || !chrome.runtime?.sendMessage) {
    return Promise.resolve(failed('当前环境不支持扩展消息，请在扩展管理页重新加载后重试'));
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => finish(failed('后台响应超时，请稍后重试')), timeoutMs);
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          const reason = String(chrome.runtime.lastError.message || '');
          finish(failed(
            /receiving end does not exist|message port closed/i.test(reason)
              ? '后台服务未就绪，请在扩展管理页重新加载扩展后再试'
              : `后台无响应：${reason}`
          ));
          return;
        }
        finish(response ?? failed('后台未返回结果，请重试'));
      });
    } catch (error) {
      finish(failed(`消息发送失败：${error?.message || ''}`));
    }
  });
}

/* 弹窗与表单统一由 ./form-dialog.js 提供，设置页只负责业务字段与提交逻辑 */

/* ------------------------------------------------------------------ */
/* 文本解析辅助（自定义平台表单专用）                                    */
/* ------------------------------------------------------------------ */

function splitLines(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 40);
}

/** 每行“key | 说明”解析为对象数组（说明可空，上限 60 条） */
function parsePairs(text, keyField = 'key') {
  const result = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (result.length >= 60) break;
    const pos = trimmed.indexOf('|');
    if (pos === -1) {
      result.push({ [keyField]: trimmed, desc: '' });
    } else {
      const key = trimmed.slice(0, pos).trim();
      const desc = trimmed.slice(pos + 1).trim();
      if (key) result.push({ [keyField]: key, desc });
    }
  }
  return result;
}

/** 对象数组还原为“key | 说明”文本 */
function formatPairs(list, keyField = 'key') {
  return (list || [])
    .filter((item) => item && item[keyField])
    .map((item) => (item.desc ? `${item[keyField]} | ${item.desc}` : String(item[keyField])))
    .join('\n');
}

/* ------------------------------------------------------------------ */
/* AI 测试结果                                                          */
/* ------------------------------------------------------------------ */

function showTestResult(type, message) {
  const node = $('#ai-test-result');
  if (!node) return;
  node.classList.remove('is-ok', 'is-error');
  if (type === 'ok') node.classList.add('is-ok');
  if (type === 'error') node.classList.add('is-error');
  node.textContent = message || '';
}

/* ------------------------------------------------------------------ */
/* AI 档案管理                                                          */
/* ------------------------------------------------------------------ */

function currentProfile() {
  const ai = state.settings?.ai;
  if (!ai?.profiles?.length) return null;
  return ai.profiles.find((profile) => profile.id === ai.activeProfileId) || ai.profiles[0];
}

function renderProviderOptions() {
  const select = $('#opt-ai-provider');
  select.replaceChildren();
  for (const provider of PROVIDERS) {
    select.append(el('option', { attrs: { value: provider.id }, text: provider.name }));
  }
}

function renderProfileOptions() {
  const select = $('#opt-ai-profile');
  const profiles = state.settings?.ai?.profiles || [];
  select.replaceChildren();
  for (const profile of profiles) {
    select.append(el('option', { attrs: { value: profile.id }, text: profile.name || '未命名档案' }));
  }
  select.value = state.settings?.ai?.activeProfileId || profiles[0]?.id || '';
  $('#btn-ai-profile-del').disabled = profiles.length <= 1;
}

function renderModels(providerId) {
  const datalist = $('#opt-ai-models');
  datalist.replaceChildren();
  for (const model of getProviderModels(providerId)) {
    datalist.append(el('option', { attrs: { value: model } }));
  }
}

/** 展示供应商的 API Key 获取入口；自定义端点与 Ollama 无需跳转 */
function renderProviderLinks(providerId) {
  const link = $('#opt-ai-key-link');
  if (!link) return;
  const provider = getProvider(providerId);
  if (provider.keyUrl) {
    link.href = provider.keyUrl;
    link.hidden = false;
  } else {
    link.removeAttribute('href');
    link.hidden = true;
  }
}

/**
 * 渲染供应商专有的思考模式选项
 * - 有 options 的供应商（通义 / 智谱 / OpenAI）显示下拉；
 * - 只有 hint 的供应商（DeepSeek / Kimi）只显示说明，提示改用对应模型；
 * - 无该能力的供应商（Ollama / 自定义）整块隐藏。
 */
function renderThinking(providerId, value = '') {
  const field = $('#opt-ai-thinking-field');
  const select = $('#opt-ai-thinking');
  const note = $('#opt-ai-thinking-note');
  if (!field || !select) return;

  const descriptor = getProvider(providerId)?.thinking || null;
  const options = Array.isArray(descriptor?.options) ? descriptor.options : [];

  if (note) {
    const hint = String(descriptor?.hint || '').trim();
    note.hidden = !hint;
    note.textContent = hint;
  }

  if (!options.length) {
    field.hidden = true;
    select.replaceChildren();
    return;
  }

  select.replaceChildren();
  select.append(el('option', { attrs: { value: '' }, text: '不设置（默认）' }));
  for (const option of options) {
    select.append(el('option', { attrs: { value: option.value }, text: option.label }));
  }
  const matched = options.some((option) => option.value === value);
  select.value = matched ? value : '';
  field.hidden = false;
}

function changeKeyVisibility(show) {
  const input = $('#opt-ai-key');
  const button = $('#btn-ai-key-toggle');
  input.type = show ? 'text' : 'password';
  button.textContent = show ? '隐藏' : '显示';
}

/** 非内置域名时显示“端点确认”，地址改动后需要重新勾选 */
function updateEndpointField() {
  const field = $('#opt-ai-endpoint-field');
  const check = $('#opt-ai-endpoint-confirm');
  const hint = $('#opt-ai-endpoint-hint');
  if (!field || !check || !hint) return;

  const providerId = $('#opt-ai-provider').value || 'custom';
  const baseUrl = trimTrailingSlash(String($('#opt-ai-baseurl').value || '').trim());
  const origin = endpointOrigin(baseUrl);
  // 官方域名（含 Ollama 默认地址）无需确认；地址为空时也不打扰用户
  if (!origin || isOfficialEndpoint(baseUrl, providerId)) {
    field.hidden = true;
    check.checked = false;
    return;
  }

  field.hidden = false;
  hint.textContent = `该地址不是内置供应商域名，提问、平台上下文与整页翻译正文都会发送到 ${origin}，请确认这是你信任的服务。`;
}

/** 把表单当前值收集为档案对象 */
function collectProfileForm(current) {
  const baseUrl = trimTrailingSlash(String($('#opt-ai-baseurl').value || '').trim());
  const providerId = $('#opt-ai-provider').value || 'custom';
  const confirmed = Boolean($('#opt-ai-endpoint-confirm')?.checked);
  return {
    id: current?.id || uid('profile'),
    name: String($('#opt-ai-name').value || '').trim() || '未命名档案',
    providerId,
    baseUrl,
    model: String($('#opt-ai-model').value || '').trim(),
    apiKey: String($('#opt-ai-key').value || ''),
    temperature: Math.round(clamp(numberOr($('#opt-ai-temperature').value, 0.2), 0, 2) * 10) / 10,
    maxTokens: Math.round(clamp(numberOr($('#opt-ai-max-tokens').value, DEFAULT_SETTINGS.ai.profiles[0].maxTokens), 128, 8192)),
    timeoutMs: Math.round(clamp(numberOr($('#opt-ai-timeout').value, 60000), 5000, 180000)),
    thinking: String($('#opt-ai-thinking')?.value || ''),
    extraBody: String($('#opt-ai-extra-body').value || '').trim(),
    // 官方域名不需要确认；自定义 / 代理地址只有在勾选后才记录 origin
    endpointConfirmed: !isOfficialEndpoint(baseUrl, providerId) && confirmed ? endpointOrigin(baseUrl) : ''
  };
}

/** 额外请求参数必须是 JSON 对象，避免把数组或裸值并入请求体 */
function parseExtraBody(text) {
  if (!text) return { ok: true, value: null };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, value: null };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: null };
  }
}

/** 校验档案，返回中文错误串；通过返回 '' */
function validateProfile(profile, { requireKey = true } = {}) {
  if (!String(profile.name || '').trim()) return '请填写档案名称';
  if (!String(profile.baseUrl || '').trim()) return '请填写 Base URL';
  if (!isAllowedEndpoint(profile.baseUrl)) return 'Base URL 必须是 https 地址，或本机 http://localhost / 127.0.0.1';
  if (!String(profile.model || '').trim()) return '请填写模型名称';
  if (requireKey && profile.providerId !== 'ollama' && !String(profile.apiKey || '').trim()) {
    return '请填写 API Key（使用 Ollama 可留空）';
  }
  if (!parseExtraBody(profile.extraBody).ok) {
    return '额外请求参数必须是合法的 JSON 对象，例如 {"top_p": 0.9}';
  }
  if (needsEndpointConfirmation(profile)) {
    return '该 Base URL 不是内置供应商域名，请先勾选「确认向该地址发送对话内容」';
  }
  return '';
}

/** 按档案 ID 写回设置，并将其设为当前档案 */
async function persistProfile(profile) {
  const saved = await updateSettings((draft) => {
    const index = draft.ai.profiles.findIndex((item) => item.id === profile.id);
    if (index >= 0) draft.ai.profiles[index] = profile;
    else draft.ai.profiles.push(profile);
    draft.ai.activeProfileId = profile.id;
  }, { silent: true });
  return Boolean(saved);
}

function scheduleProfileSave() {
  if (profileTimer) clearTimeout(profileTimer);
  profileTimer = setTimeout(() => {
    profileTimer = null;
    void saveProfileNow();
  }, 700);
}

async function saveProfileNow() {
  // 立即保存时取消待执行的防抖任务，避免稍后重复写一次
  if (profileTimer) {
    clearTimeout(profileTimer);
    profileTimer = null;
  }
  const profile = collectProfileForm(currentProfile());
  const error = validateProfile(profile, { requireKey: false });
  if (error) {
    // 名称、地址、模型与额外参数只要有一项不合法就不落库，并明确告知原因
    setStatus(error, 'error');
    return false;
  }
  const ok = await persistProfile(profile);
  if (ok) {
    // 档案改名后同步下拉选项，否则左侧仍显示旧名称
    renderProfileOptions();
    setStatus('已保存', 'saved');
  }
  return ok;
}

/** 立即落盘表单中未保存的档案值（切分区 / 切档案 / 导出前调用） */
async function flushProfileForm() {
  if (!profileTimer || replacingSettings) return;
  clearTimeout(profileTimer);
  profileTimer = null;
  const current = currentProfile();
  if (!current) return;
  const profile = collectProfileForm(current);
  const error = validateProfile(profile, { requireKey: false });
  if (error) {
    // 不合法时不能静默丢弃：表单里还是用户刚输入的内容，必须说明为什么没保存
    toast(error, 'warn');
    return;
  }
  await persistProfile(profile);
}

function fillProfileForm() {
  const profile = currentProfile();
  if (!profile) return;
  $('#opt-ai-name').value = profile.name || '';
  const providerId = PROVIDERS.some((item) => item.id === profile.providerId) ? profile.providerId : 'custom';
  const providerSelect = $('#opt-ai-provider');
  providerSelect.value = providerId;
  providerSelect.dataset.previous = providerId;
  $('#opt-ai-baseurl').value = profile.baseUrl || '';
  const confirmBox = $('#opt-ai-endpoint-confirm');
  if (confirmBox) {
    const origin = endpointOrigin(profile.baseUrl || '');
    confirmBox.checked = Boolean(origin && profile.endpointConfirmed === origin);
  }
  $('#opt-ai-model').value = profile.model || '';
  $('#opt-ai-key').value = profile.apiKey || '';
  $('#opt-ai-temperature').value = String(profile.temperature ?? 0.2);
  $('#opt-ai-max-tokens').value = String(profile.maxTokens ?? DEFAULT_SETTINGS.ai.profiles[0].maxTokens);
  $('#opt-ai-timeout').value = String(profile.timeoutMs ?? 60000);
  $('#opt-ai-extra-body').value = profile.extraBody || '';
  renderModels(providerId);
  renderProviderLinks(providerId);
  renderThinking(providerId, profile.thinking || '');
  updateEndpointField();
  changeKeyVisibility(false);
  showTestResult('', '');
}

/** 双开关同步：features.ai 控制界面，ai.enabled 控制请求 */
function syncAiSwitches() {
  $('#opt-ai-feature').checked = Boolean(state.settings?.features?.ai);
  $('#opt-ai-enabled').checked = Boolean(state.settings?.ai?.enabled);
}

async function switchProfile(profileId) {
  const current = currentProfile();
  if (!current || current.id === profileId) return;
  if (profileTimer) {
    clearTimeout(profileTimer);
    profileTimer = null;
  }
  // 先把旧档案的表单值写回，再切换激活档案（同一次写入，避免竞态）
  const captured = collectProfileForm(current);
  const error = validateProfile(captured, { requireKey: false });
  if (error) {
    // 旧档案内容不合法时直接切换会丢失输入且把错误配置写进存储，先让用户修正
    toast(error, 'warn');
    renderProfileOptions();
    return;
  }
  const saved = await updateSettings((draft) => {
    const index = draft.ai.profiles.findIndex((item) => item.id === captured.id);
    if (index >= 0) draft.ai.profiles[index] = captured;
    draft.ai.activeProfileId = profileId;
  });
  if (!saved) {
    toast('切换档案失败，请重试', 'danger');
    return;
  }
  renderProfileOptions();
  fillProfileForm();
}

async function addProfile() {
  if (profileTimer) {
    clearTimeout(profileTimer);
    profileTimer = null;
  }
  const captured = collectProfileForm(currentProfile());
  const error = validateProfile(captured, { requireKey: false });
  if (error) {
    toast(error, 'warn');
    return;
  }
  const id = uid('profile');
  const names = new Set(state.settings.ai.profiles.map((profile) => profile.name));
  let index = state.settings.ai.profiles.length + 1;
  let name = `档案 ${index}`;
  while (names.has(name)) {
    index += 1;
    name = `档案 ${index}`;
  }
  const preset = getProvider('deepseek');
  const saved = await updateSettings((draft) => {
    const pos = draft.ai.profiles.findIndex((item) => item.id === captured.id);
    if (pos >= 0) draft.ai.profiles[pos] = captured;
    draft.ai.profiles.push({
      id,
      name,
      providerId: preset.id,
      baseUrl: preset.baseUrl || '',
      model: (preset.models || [])[0] || '',
      apiKey: '',
      temperature: 0.2,
      maxTokens: DEFAULT_SETTINGS.ai.profiles[0].maxTokens,
      timeoutMs: 60000,
      thinking: '',
      extraBody: '',
      endpointConfirmed: ''
    });
    draft.ai.activeProfileId = id;
  });
  if (!saved) {
    toast('新增档案失败，请重试', 'danger');
    return;
  }
  renderProfileOptions();
  fillProfileForm();
  setStatus('已新增档案', 'saved');
  const nameInput = $('#opt-ai-name');
  nameInput.focus();
  nameInput.select();
}

async function deleteProfile() {
  const profiles = state.settings.ai.profiles;
  if (profiles.length <= 1) {
    toast('至少保留一个档案', 'warn');
    return;
  }
  if (profileTimer) {
    clearTimeout(profileTimer);
    profileTimer = null;
  }
  const current = currentProfile();
  const ok = await confirmDialog({
    title: '删除档案',
    message: `确定删除档案「${current?.name || ''}」吗？该档案的 API Key 会一并删除，操作不可撤销。`,
    confirmText: '删除',
    danger: true
  });
  if (!ok) return;
  const removedId = current?.id || state.settings.ai.activeProfileId;
  const saved = await updateSettings((draft) => {
    const rest = draft.ai.profiles.filter((item) => item.id !== removedId);
    draft.ai.profiles = rest;
    if (!rest.some((item) => item.id === draft.ai.activeProfileId)) {
      draft.ai.activeProfileId = rest[0]?.id || 'default';
    }
  });
  if (!saved) {
    toast('删除档案失败，请重试', 'danger');
    return;
  }
  renderProfileOptions();
  fillProfileForm();
  toast('档案已删除', 'success');
}

/** 切换供应商预设：只在用户未自定义时替换 Base URL / 模型 */
function applyProviderPreset(providerId) {
  const select = $('#opt-ai-provider');
  const previousId = select.dataset.previous || '';
  const prevProvider = getProvider(previousId);
  const nextProvider = getProvider(providerId);

  const baseUrlInput = $('#opt-ai-baseurl');
  const currentBaseUrl = trimTrailingSlash(String(baseUrlInput.value || '').trim());
  if (!currentBaseUrl || currentBaseUrl === trimTrailingSlash(prevProvider.baseUrl)) {
    baseUrlInput.value = nextProvider.baseUrl || '';
  }

  const modelInput = $('#opt-ai-model');
  const currentModel = String(modelInput.value || '').trim();
  if (!currentModel || getProviderModels(previousId).includes(currentModel)) {
    modelInput.value = (nextProvider.models || [])[0] || '';
  }

  select.dataset.previous = providerId;
  renderModels(providerId);
  renderProviderLinks(providerId);
  renderThinking(providerId, '');
  scheduleProfileSave();
}

/** 保存档案（全站 host 权限已在安装时授予，无需再逐域名申请） */
async function handleAuthorize() {
  const profile = collectProfileForm(currentProfile());
  const error = validateProfile(profile, { requireKey: true });
  if (error) {
    showTestResult('error', error);
    return;
  }

  try {
    new URL(profile.baseUrl);
  } catch {
    showTestResult('error', 'Base URL 无效');
    return;
  }

  const saved = await persistProfile(profile);
  if (!saved) {
    showTestResult('error', '保存失败，请重试');
    return;
  }

  showTestResult('ok', '档案已保存');
}

async function handleTest() {
  const profile = collectProfileForm(currentProfile());
  const error = validateProfile(profile, { requireKey: true });
  if (error) {
    showTestResult('error', error);
    return;
  }
  if (!state.settings.ai.enabled) {
    showTestResult('error', '请先打开上方的「启用 AI 助手」开关');
    return;
  }

  const saved = await persistProfile(profile);
  if (!saved) {
    showTestResult('error', '保存失败，请重试');
    return;
  }

  // 全站 host 权限正常授予时这里恒为 true；为 false 说明扩展权限异常
  if (hasChrome && chrome.permissions && !(await hasEndpointPermission(profile.baseUrl))) {
    showTestResult('error', '当前无法访问该域名，请重新加载扩展后重试');
    return;
  }

  const button = $('#btn-ai-test');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '测试中…';
  try {
    // testConnection 内部 preflight 校验失败会直接抛 AIError，需要 catch
    const result = await testConnection(state.settings);
    showTestResult(result.ok ? 'ok' : 'error', result.message);
  } catch (err) {
    showTestResult('error', err?.message || '测试失败：未知错误');
  } finally {
    button.disabled = false;
    button.textContent = original;
    await renderUsage();
  }
}

/* ------------------------------------------------------------------ */
/* 用量                                                                 */
/* ------------------------------------------------------------------ */

async function renderUsage() {
  const node = $('#ai-usage');
  if (!node) return;
  const usage = await getUsage();
  const limit = Number(state.settings?.ai?.dailyRequestLimit) || 0;
  const today = localDateKey();
  const count = usage.date === today ? usage.count : 0;
  node.textContent = limit > 0 ? `今日 ${count} / ${limit} 次` : `今日 ${count} 次（不限）`;
  node.classList.toggle('rb-badge--danger', limit > 0 && count >= limit);
}

/* ------------------------------------------------------------------ */
/* 导入导出与重置                                                       */
/* ------------------------------------------------------------------ */

async function handleExport() {
  try {
    // 导出前把提示词、追加要求与档案表单里未落盘的内容全部写入，避免导出旧值
    await flushAiDrafts();

    const config = await exportConfig();
    const json = JSON.stringify(config, null, 2);
    const date = new Date().toISOString().slice(0, 10);
    // 与卡片「存为文件」共用同一套 Blob + 锚点下载，避免各写一份
    const size = downloadText(`rulebox-config-${date}.json`, json, 'application/json;charset=utf-8');
    if (!size) {
      toast('配置内容为空，未生成文件', 'warn');
      return;
    }
    toast(`配置已导出（${formatBytes(size)}），分享前请检查自定义内容`, 'success', 3200);
  } catch (err) {
    console.error('[RuleBox] 导出失败', err);
    toast(`导出失败：${err?.message || '未知错误'}`, 'danger');
  }
}

// 只在用户确认后丢弃尚未提交的旧表单任务，防止离开页面时写回已被替换的设置。
function beginSettingsReplacement() {
  replacingSettings = true;
  document.body.inert = true;
  clearTimeout(profileTimer);
  profileTimer = null;
  saveSystemPrompt.cancel();
  saveSystemAppend.cancel();
  for (const timers of [cyberKeyTimers, toolsKeyTimers, translateFieldTimers]) {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }
  if (securityKeyTimer) {
    clearTimeout(securityKeyTimer);
    securityKeyTimer = null;
  }
}

function endSettingsReplacement() {
  document.body.inert = false;
  replacingSettings = false;
}

async function handleImport(file) {
  const maxBytes = Number(state.settings?.limits?.maxImportBytes) || 512000;
  if (file.size > maxBytes) {
    toast(`文件过大（上限 ${formatBytes(maxBytes)}）`, 'danger');
    return;
  }

  let payload = null;
  try {
    payload = safeParse(await file.text());
  } catch {
    payload = null;
  }
  const check = validateConfig(payload);
  if (!check.ok) {
    toast(check.message, 'danger');
    return;
  }

  const ok = await confirmDialog({
    title: '导入配置',
    message: '导入会覆盖当前设置、自定义平台与条目、收藏与变量记忆；API Key 需要重新填写。确定继续吗？',
    confirmText: '导入',
    danger: true
  });
  if (!ok) return;

  beginSettingsReplacement();
  try {
    await applyConfig(payload);
    state.settings = await getSettings();
    state.custom = await getCustom();
    applyTheme(state.settings.theme);
    fillAll();
    invalidateCache();
    await refreshData();
    // 导入的是一份全新数据，沿用旧的搜索词 / 只看已隐藏 / 翻页会让人误以为条目丢失
    builtinQuery = '';
    builtinOnlyHidden = false;
    builtinLimit = BUILTIN_PAGE;
    const builtinSearchInput = $('#builtin-search');
    if (builtinSearchInput) builtinSearchInput.value = '';
    const onlyHiddenBox = $('#builtin-only-hidden');
    if (onlyHiddenBox) onlyHiddenBox.checked = false;
    renderBuiltinList();
    renderPlatformList();
    renderItemList();
    renderSources();
    await renderUsage();
    notifyBackground();
    toast('配置已导入', 'success');
  } catch (err) {
    console.error('[RuleBox] 导入失败', err);
    toast(`导入失败：${err?.message || '未知错误'}`, 'danger');
  } finally {
    endSettingsReplacement();
  }
}

async function handleReset() {
  const ok = await confirmDialog({
    title: '重置设置和面板数据',
    message: '将删除设置、API Key、收藏、变量、自定义数据、AI 对话和查询记录等面板数据。笔记和 PDF 阅读数据会保留。操作不可撤销，确定继续吗？',
    confirmText: '重置',
    danger: true
  });
  if (!ok) return;
  beginSettingsReplacement();
  try {
    await resetAll();
    notifyBackground();
    toast('已重置，即将刷新页面…', 'success');
    setTimeout(() => location.reload(), 600);
  } catch (err) {
    endSettingsReplacement();
    console.error('[RuleBox] 重置失败', err);
    toast(`重置失败：${err?.message || '未知错误'}`, 'danger');
  }
}

/* ------------------------------------------------------------------ */
/* 自定义数据（平台 / 条目）                                             */
/* ------------------------------------------------------------------ */

async function refreshData() {
  try {
    const [data, hidden] = await Promise.all([loadAll(true), getHidden()]);
    state.data = data;
    state.hidden = hidden;
    renderBuiltinList();
  } catch (err) {
    console.error('[RuleBox] 加载内置数据失败', err);
    toast('加载内置数据失败，请刷新页面重试', 'danger');
  }
}

/** 统一提交自定义数据：写存储 → 刷缓存 → 重渲染 → 通知后台 */
async function commitCustom(next) {
  try {
    ignoreCustomUntil = Date.now() + 800;
    const saved = await setCustom(next);
    state.custom = saved;
    invalidateCache();
    await refreshData();
    renderPlatformList();
    renderItemList();
    renderSources();
    setStatus('已保存', 'saved');
    notifyBackground();
    return true;
  } catch (err) {
    console.error('[RuleBox] 保存自定义数据失败', err);
    setStatus('保存失败，请重试', 'error');
    toast('保存自定义数据失败', 'danger');
    return false;
  }
}

/** 新增平台时由名称生成候选 ID；中文等非 ASCII 名称回落到时间戳 ID */
function autoPlatformId(name, fallback) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug.length >= 2 ? slug : fallback;
}

function openPlatformDialog(platform) {
  if (!state.data) {
    toast('内置数据尚未加载完成，请稍后再试', 'warn');
    return;
  }
  const builtinIds = new Set((state.data.platforms || []).filter((item) => !item.custom).map((item) => item.id));
  const customIds = new Set(state.custom.platforms.map((item) => item.id));
  // 新增时名称一变就同步生成 ID；用户手动改过 ID 后不再覆盖
  let idTouched = Boolean(platform);
  const idFallback = `custom-${Date.now().toString(36)}`;

  openFormDialog({
    title: platform ? '编辑自定义平台' : '新增自定义平台',
    description: '平台会出现在语法库的平台筛选中，其字段与运算符也会提供给 AI 作为上下文。',
    submitText: platform ? '保存修改' : '新增',
    values: {
      id: platform?.id || '',
      name: platform?.name || '',
      vendor: platform?.vendor || '',
      color: platform?.color || '#3fb950',
      docUrl: platform?.docUrl || '',
      syntax: platform?.syntax || '',
      summary: platform?.summary || '',
      operators: formatPairs(platform?.operators || [], 'op'),
      fields: formatPairs(platform?.fields || [], 'key'),
      tips: (platform?.tips || []).join('\n')
    },
    fields: [
      {
        name: 'name', label: '平台名称', type: 'text', required: true, maxlength: 40,
        placeholder: '例如：内部态势感知',
        onValueChange: (value) => (idTouched ? null : { id: autoPlatformId(value, idFallback) })
      },
      {
        name: 'id', label: '平台 ID', type: 'text', mono: true, required: true, maxlength: 32,
        placeholder: '例如 internal-soc', disabled: Boolean(platform),
        hint: '唯一标识，保存后不可修改',
        onValueChange: () => {
          idTouched = true;
          return null;
        }
      },
      { name: 'vendor', label: '厂商 / 来源', type: 'text', maxlength: 40, placeholder: '可留空' },
      {
        name: 'syntax', label: '语法风格', type: 'text', mono: true, wide: true,
        placeholder: '例如：key=="value" AND key2 in ["a","b"]', hint: '会提供给 AI 作为上下文'
      },
      { name: 'summary', label: '平台简介', type: 'textarea', rows: 3, wide: true, placeholder: '这个平台是做什么用的' },
      {
        name: 'color', label: '标识色', type: 'text', mono: true, advanced: true, maxlength: 9,
        placeholder: '#3fb950', hint: '仅作界面标识，留空用默认色'
      },
      {
        name: 'docUrl', label: '官方文档地址', type: 'text', mono: true, advanced: true,
        placeholder: 'https://…（可留空）'
      },
      {
        name: 'operators', label: '运算符列表', type: 'textarea', rows: 4, advanced: true, mono: true,
        placeholder: '== | 精确匹配\n!= | 排除\nin | 集合匹配', hint: '每行一条：运算符 | 说明'
      },
      {
        name: 'fields', label: '字段列表', type: 'textarea', rows: 4, advanced: true, mono: true,
        placeholder: 'srcIP | 源 IP\ndestAddress | 目的地址', hint: '每行一条：字段 | 说明'
      },
      {
        name: 'tips', label: '使用提示', type: 'textarea', rows: 3, advanced: true,
        placeholder: '每行一条，显示在平台详情中'
      }
    ],
    onSubmit: async (form) => {
      const id = String(form.id || '').trim();
      const color = String(form.color || '').trim();
      const docUrl = String(form.docUrl || '').trim();
      if (!PLATFORM_ID_PATTERN.test(id)) return 'ID 只能包含字母、数字、下划线与短横线，长度 2 - 32';
      if (color && !COLOR_PATTERN.test(color)) return '请填写形如 #3fb950 的颜色值';
      if (docUrl && !URL_PATTERN.test(docUrl)) return '请填写 http(s) 开头的文档地址';
      if (builtinIds.has(id)) return '该 ID 与内置平台冲突，请换一个';
      if (customIds.has(id) && (!platform || platform.id !== id)) return '已存在相同 ID 的自定义平台';

      const next = {
        id,
        name: form.name.trim(),
        vendor: form.vendor.trim() || '自定义',
        kind: 'custom',
        color: form.color.trim() || '#3fb950',
        docUrl: form.docUrl.trim(),
        syntax: form.syntax.trim(),
        summary: form.summary.trim() || '用户自定义平台',
        operators: parsePairs(form.operators, 'op'),
        fields: parsePairs(form.fields, 'key'),
        tips: splitLines(form.tips)
      };

      const platforms = platform
        ? state.custom.platforms.map((item) => (item.id === platform.id ? next : item))
        : [...state.custom.platforms, next];
      // 编辑时改了 ID 的情况不会发生（ID 输入框被禁用），此处保持防御
      const items = state.custom.items;

      const ok = await commitCustom({ platforms, items });
      if (!ok) return '保存失败，请重试';
      toast(platform ? '平台已更新' : '平台已新增', 'success');
      return '';
    }
  });
}

/** 设置页打开条目表单：内置数据、自定义列表、设置与提交函数都由这里注入 */
function editItem(item = null, defaultKind = 'snippet') {
  openItemDialog({
    item,
    data: state.data,
    custom: state.custom.items,
    customPlatforms: state.custom.platforms,
    settings: state.settings,
    commit: commitCustom,
    defaultKind
  });
}

function renderPlatformList() {
  const list = $('#custom-platform-list');
  if (!list) return;
  list.replaceChildren();

  const platforms = state.custom.platforms || [];
  if (!platforms.length) {
    list.append(el('p', { className: 'rb-data-empty', text: '还没有自定义平台。点击右上角「新增平台」创建一个。' }));
    return;
  }

  for (const platform of platforms) {
    const count = state.data?.snippetGroups?.find((group) => group.platformId === platform.id)?.count || 0;
    const main = el('div', { className: 'rb-data-item-main' }, [
      el('span', { className: 'rb-data-item-title', text: platform.name }),
      el('code', { className: 'rb-data-item-code', text: platform.syntax || platform.summary || '' }),
      el('div', { className: 'rb-data-item-meta' }, [
        badge(platform.id, 'accent'),
        badge(`${count} 条语法`, 'info')
      ])
    ]);
    const editBtn = el('button', { className: 'rb-btn rb-btn--ghost rb-btn--sm', text: '编辑', attrs: { type: 'button' } });
    const delBtn = el('button', { className: 'rb-btn rb-btn--danger rb-btn--sm', text: '删除', attrs: { type: 'button' } });
    editBtn.addEventListener('click', () => openPlatformDialog(platform));
    delBtn.addEventListener('click', () => { void deletePlatform(platform); });
    list.append(el('div', { className: 'rb-data-item' }, [
      main,
      el('div', { className: 'rb-data-item-actions' }, [editBtn, delBtn])
    ]));
  }
}

function renderItemList() {
  const list = $('#custom-item-list');
  if (!list) return;
  list.replaceChildren();

  const items = state.custom.items || [];
  if (!items.length) {
    list.append(el('p', { className: 'rb-data-empty', text: '还没有自定义条目。点击右上角「新增条目」添加。' }));
    return;
  }

  for (const item of items) {
    const platformName = state.data?.platformMap?.get(item.platform)?.name || item.platform;
    const meta = el('div', { className: 'rb-data-item-meta' });
    if (item.kind === 'payload') {
      meta.append(badge('Payload', 'danger'));
      if (item.group) meta.append(badge(item.group, 'accent'));
      meta.append(riskBadge(item.risk));
    } else {
      meta.append(badge('语法', 'info'));
      if (platformName) meta.append(badge(platformName, 'accent'));
    }
    for (const tag of (item.tags || []).slice(0, 3)) meta.append(badge(`#${tag}`));

    const main = el('div', { className: 'rb-data-item-main' }, [
      el('span', { className: 'rb-data-item-title', text: item.title }),
      el('code', { className: 'rb-data-item-code', text: item.code }),
      meta
    ]);
    const editBtn = el('button', { className: 'rb-btn rb-btn--ghost rb-btn--sm', text: '编辑', attrs: { type: 'button' } });
    const delBtn = el('button', { className: 'rb-btn rb-btn--danger rb-btn--sm', text: '删除', attrs: { type: 'button' } });
    editBtn.addEventListener('click', () => editItem(item));
    delBtn.addEventListener('click', () => { void deleteItem(item); });
    list.append(el('div', { className: 'rb-data-item' }, [
      main,
      el('div', { className: 'rb-data-item-actions' }, [editBtn, delBtn])
    ]));
  }
}

async function deletePlatform(platform) {
  const related = state.custom.items
    .filter((item) => item.kind === 'snippet' && item.platform === platform.id).length;
  const ok = await confirmDialog({
    title: '删除平台',
    message: `确定删除自定义平台「${platform.name}」吗？${related ? `其下 ${related} 条自定义语法也会一并删除。` : ''}操作不可撤销。`,
    confirmText: '删除',
    danger: true
  });
  if (!ok) return;
  const platforms = state.custom.platforms.filter((item) => item.id !== platform.id);
  const items = state.custom.items.filter((item) => !(item.kind === 'snippet' && item.platform === platform.id));
  if (await commitCustom({ platforms, items })) toast('平台已删除', 'success');
}

async function deleteItem(item) {
  const ok = await confirmDialog({
    title: '删除条目',
    message: `确定删除「${item.title}」吗？操作不可撤销。`,
    confirmText: '删除',
    danger: true
  });
  if (!ok) return;
  const items = state.custom.items.filter((entry) => !(entry.id === item.id && entry.kind === item.kind));
  if (await commitCustom({ platforms: state.custom.platforms, items })) toast('条目已删除', 'success');
}

/* ------------------------------------------------------------------ */
/* 内置条目显示（隐藏 / 恢复）                                          */
/* 只维护 rb.hidden 名单，内置 JSON 与自定义数据都不会被改动。            */
/* ------------------------------------------------------------------ */

const BUILTIN_PAGE = 40;
let builtinQuery = '';
let builtinOnlyHidden = false;
let builtinLimit = BUILTIN_PAGE;

/**
 * 把内置语法与 Payload 合成一份可搜索的列表。
 * 自定义条目归「自定义条目」卡片管理（编辑 / 删除），不进入这里，
 * 避免同一份数据出现两套操作入口。
 */
function builtinEntries() {
  if (!state.data) return [];
  return [
    ...(state.data.snippets || []).filter((item) => !item.custom).map((item) => ({ item, kindLabel: '语法', tone: 'info' })),
    ...(state.data.payloads || []).filter((item) => !item.custom).map((item) => ({ item, kindLabel: 'Payload', tone: 'danger' }))
  ];
}

function matchBuiltinEntry(item, query) {
  if (!query) return true;
  const platformName = state.data?.platformMap?.get(item.platform)?.name || item.platform || '';
  return [item.title, item.code, item.desc, platformName, item.group, ...(item.tags || [])]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
    .includes(query);
}

function renderBuiltinList() {
  const list = $('#builtin-item-list');
  if (!list) return;
  list.replaceChildren();

  const hiddenSet = new Set(state.hidden);
  const countNode = $('#builtin-hidden-count');
  if (countNode) countNode.textContent = `已隐藏 ${hiddenSet.size} 条`;

  const query = builtinQuery.trim().toLowerCase();
  let entries = builtinEntries();
  if (builtinOnlyHidden) entries = entries.filter((entry) => hiddenSet.has(itemKey(entry.item)));
  if (query) entries = entries.filter((entry) => matchBuiltinEntry(entry.item, query));
  entries.sort((a, b) => String(a.item.title).localeCompare(String(b.item.title), 'zh-Hans-CN'));

  const moreBtn = $('#btn-builtin-more');
  if (!entries.length) {
    const text = query
      ? (builtinOnlyHidden
        ? '已隐藏的条目中没有匹配结果，换个关键词或取消“只看已隐藏”试试。'
        : '没有匹配的条目，换个关键词试试。')
      : (builtinOnlyHidden ? '还没有隐藏任何条目。' : '内置数据尚未加载完成。');
    list.append(el('p', { className: 'rb-data-empty', text }));
    if (moreBtn) moreBtn.hidden = true;
    return;
  }

  const shown = entries.slice(0, builtinLimit);
  for (const entry of shown) {
    const item = entry.item;
    const key = itemKey(item);
    const isHidden = hiddenSet.has(key);
    const meta = el('div', { className: 'rb-data-item-meta' }, [badge(entry.kindLabel, entry.tone)]);
    if (item.kind === 'snippet') {
      const platformName = state.data?.platformMap?.get(item.platform)?.name || item.platform;
      if (platformName) meta.append(badge(platformName, 'accent'));
    } else if (item.group) {
      meta.append(badge(item.group, 'accent'));
    }
    if (isHidden) meta.append(badge('已隐藏', 'warn'));

    const main = el('div', { className: 'rb-data-item-main' }, [
      el('span', { className: 'rb-data-item-title', text: item.title }),
      el('code', { className: 'rb-data-item-code', text: item.code || item.desc || '' }),
      meta
    ]);
    const action = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--sm',
      text: isHidden ? '恢复显示' : '隐藏',
      attrs: { type: 'button' }
    });
    action.addEventListener('click', () => { void toggleHiddenItem(item); });

    list.append(el('div', {
      className: isHidden ? 'rb-data-item is-hidden' : 'rb-data-item'
    }, [main, el('div', { className: 'rb-data-item-actions' }, [action])]));
  }

  if (moreBtn) {
    const rest = entries.length - shown.length;
    moreBtn.hidden = rest <= 0;
    moreBtn.textContent = `显示更多（剩余 ${rest} 条）`;
  }
}

async function toggleHiddenItem(item) {
  const key = itemKey(item);
  const next = new Set(state.hidden);
  const willHide = !next.has(key);
  if (willHide) next.add(key);
  else next.delete(key);
  try {
    state.hidden = await setHidden([...next]);
  } catch (err) {
    console.error('[RuleBox] 保存隐藏状态失败', err);
    toast('保存隐藏状态失败，请重试', 'danger');
    return;
  }
  renderBuiltinList();
  toast(willHide ? '已隐藏，面板中不再显示' : '已恢复显示', 'success');
}

async function restoreAllHidden() {
  if (!state.hidden.length) {
    toast('当前没有隐藏的条目', 'warn');
    return;
  }
  const ok = await confirmDialog({
    title: '恢复全部显示',
    message: `确定恢复全部 ${state.hidden.length} 条被隐藏的内置条目吗？`,
    confirmText: '全部恢复'
  });
  if (!ok) return;
  try {
    state.hidden = await setHidden([]);
  } catch (err) {
    console.error('[RuleBox] 恢复内置条目失败', err);
    toast('恢复失败，请重试', 'danger');
    return;
  }
  renderBuiltinList();
  toast('已恢复全部内置条目', 'success');
}

/* ------------------------------------------------------------------ */
/* 关于页                                                               */
/* ------------------------------------------------------------------ */

function currentVersion() {
  if (hasChrome && chrome.runtime?.getManifest) {
    try {
      return chrome.runtime.getManifest().version || '';
    } catch {
      /* 忽略 */
    }
  }
  return '';
}

function renderAboutVersion() {
  const node = $('#about-version');
  if (!node) return;
  node.textContent = `v${currentVersion() || '1.0.0'}`;
}

/** 检查时间显示为本地时间，精确到分钟即可 */
function formatCheckedAt(timestamp) {
  const time = Number(timestamp) || 0;
  if (!time) return '';
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 渲染“上次检查 / 发现新版本”状态，供设置页与手动检查复用 */
async function renderUpdateStatus() {
  const node = $('#update-check-status');
  if (!node) return;
  const stored = await getItems(STORAGE_KEYS.updateInfo);
  const info = resolveUpdateState(stored[STORAGE_KEYS.updateInfo], currentVersion());
  if (!info.checkedAt) {
    node.textContent = '尚未检查';
    return;
  }
  const time = formatCheckedAt(info.checkedAt);
  if (info.hasUpdate) {
    node.textContent = `发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}）· 检查于 ${time}`;
    return;
  }
  node.textContent = `已是最新版本 v${info.currentVersion} · 检查于 ${time}`;
}

function renderSources() {
  const list = $('#about-sources');
  if (!list) return;
  list.replaceChildren();

  const platforms = state.data?.platforms || [];
  const seen = new Set();
  const sources = [];
  for (const platform of platforms) {
    const url = String(platform.docUrl || '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    sources.push({ url, vendor: platform.vendor || platform.name });
  }

  if (!sources.length) {
    list.append(el('p', { className: 'rb-data-empty', text: '暂无数据来源。' }));
    return;
  }
  for (const source of sources) {
    list.append(el('div', { className: 'rb-source-item' }, [
      el('a', {
        className: 'rb-source-name',
        text: source.url,
        attrs: { href: source.url, target: '_blank', rel: 'noopener noreferrer' }
      }),
      el('span', { text: source.vendor })
    ]));
  }
}

/* ------------------------------------------------------------------ */
/* 分区导航                                                            */
/* ------------------------------------------------------------------ */

function showSection(section) {
  if (!SECTIONS.includes(section)) section = 'general';
  const previous = currentSection;
  currentSection = section;

  if (previous === 'ai' && section !== 'ai') {
    void flushProfileForm();
  }

  for (const nav of $$('#opt-nav .rb-opt-nav-item')) {
    const active = nav.dataset.section === section;
    nav.classList.toggle('is-active', active);
    if (active) nav.setAttribute('aria-current', 'true');
    else nav.removeAttribute('aria-current');
  }
  for (const node of $$('.rb-opt-section')) {
    node.hidden = node.dataset.section !== section;
  }
  try {
    history.replaceState(null, '', `#${section}`);
  } catch {
    /* 忽略 */
  }
}

function bindNav() {
  $('#opt-nav').addEventListener('click', (event) => {
    const nav = event.target.closest('.rb-opt-nav-item');
    if (!nav) return;
    showSection(nav.dataset.section);
  });
  window.addEventListener('hashchange', () => {
    showSection((location.hash || '').replace(/^#/, '') || 'general');
  });
}

/* ------------------------------------------------------------------ */
/* 快捷键说明弹窗                                                      */
/* ------------------------------------------------------------------ */

function openShortcutsDialog() {
  // 与 popup 共用 isMacPlatform，避免两处平台判断正则不一致
  const modKey = isMacPlatform() ? '⌘' : 'Ctrl';
  const list = el('div', { className: 'rb-shortcut-list' });
  const rows = [
    [`${modKey} + Shift + Y`, '打开 / 收起 RuleBox 面板'],
    // 面板内的切换快捷键统一用 Alt：Ctrl/Cmd+数字与 Ctrl/Cmd+K 被浏览器
    // 用于切标签页和聚焦地址栏，页面收不到这些按键，写了也不会生效
    ['Alt + K', '聚焦搜索框'],
    ['Alt + 1', '切换到语法库'],
    ['Alt + 2', '切换到 Payload'],
    ['Alt + 3', '切换到聚合查询'],
    ['Alt + 4', '切换到 AI 助手'],
    ['Alt + 5', '切换到翻译'],
    ['Alt + 6', '切换到工具'],
    ['Alt + 7', '切换到安全检测'],
    [`${modKey} + Enter`, '在 AI 输入框中发送消息'],
    ['Esc', '关闭弹窗 / 清空搜索框']
  ];
  for (const [keys, label] of rows) {
    const keyNodes = keys.split(' + ').map((key) => el('kbd', { className: 'rb-kbd', text: key }));
    list.append(el('div', { className: 'rb-shortcut-row' }, [
      el('span', { className: 'rb-shortcut-label', text: label }),
      el('span', { className: 'rb-shortcut-keys' }, keyNodes)
    ]));
  }
  openInfoDialog('快捷键', list);
}

/* ------------------------------------------------------------------ */
/* 表单填充与绑定                                                      */
/* ------------------------------------------------------------------ */

function updateThemeButton() {
  const button = $('#btn-theme');
  if (!button) return;
  const meta = themeMeta(state.settings?.theme || 'auto');
  button.replaceChildren(icon(meta.icon));
  const label = `切换主题（当前：${meta.label}）`;
  button.setAttribute('aria-label', label);
  button.title = label;
}

/** 系统提示词状态徽标：空字符串即使用内置默认 */
function updateSystemPromptState() {
  const node = $('#ai-system-prompt-state');
  if (!node) return;
  const custom = String(state.settings?.ai?.systemPrompt || '').trim();
  node.textContent = custom ? '自定义' : '内置默认';
  node.title = custom
    ? '当前使用你编辑的提示词；点击“恢复默认”可回到内置版本'
    : '当前使用内置提示词';
}

function fillAll() {
  const settings = state.settings;
  $('#opt-theme').value = settings.theme;
  $('#opt-default-tab').value = settings.ui.openMode === 'fixed' ? settings.ui.defaultTab : 'last';
  $('#opt-copy-format').value = settings.ui.copyFormat;
  $('#opt-recents-limit').value = String(settings.ui.recentsLimit);
  $('#opt-frequent-first').checked = settings.ui.frequentFirst !== false;
  $('#opt-close-after-copy').checked = Boolean(settings.ui.closeAfterCopy);
  $('#opt-show-desc').checked = Boolean(settings.ui.showDesc);
  $('#opt-show-risk').checked = Boolean(settings.ui.showRiskBadges);
  $('#opt-side-panel').checked = Boolean(settings.features.sidePanel);
  $('#opt-context-menu').checked = Boolean(settings.features.contextMenu);
  $('#opt-github-image-preview').checked = settings.features.githubImagePreview !== false;
  $('#opt-ai-feature').checked = Boolean(settings.features.ai);
  $('#opt-update-check').checked = settings.features.updateCheck !== false;
  const autoPhishGuard = $('#opt-auto-phish-guard');
  if (autoPhishGuard) autoPhishGuard.checked = settings.features.autoPhishGuard !== false;

  $('#opt-cyber-enabled').checked = settings.search.enabled !== false;
  $('#opt-cyber-prompt').checked = settings.search.promptAfterCopy !== false;
  $('#opt-cyber-dedupe').checked = settings.search.dedupeExport !== false;
  $('#opt-cyber-page-size').value = String(settings.search.pageSize);
  for (const provider of SEARCH_PROVIDERS) {
    const input = $(`#opt-cyber-key-${provider.id}`);
    if (input) input.value = settings.search.providers?.[provider.id]?.apiKey || '';
  }

  $('#opt-tools-lookup-enabled').checked = Boolean(settings.tools?.lookup?.enabled);
  $('#opt-tools-lookup-provider').value = settings.tools?.lookup?.provider || 'gromweb';
  for (const provider of LOOKUP_PROVIDERS) {
    const input = $(`#opt-tools-key-${provider.id}`);
    if (input) input.value = settings.tools?.lookup?.providers?.[provider.id]?.apiKey || '';
  }
  const translate = settings.translate || {};
  $('#opt-translate-deepl-key').value = translate.deeplApiKey || '';
  $('#opt-translate-libre-url').value = translate.libreUrl || '';
  $('#opt-translate-libre-key').value = translate.libreApiKey || '';
  const securityVtKey = $('#opt-security-vt-key');
  if (securityVtKey) securityVtKey.value = settings.security?.virustotalApiKey || '';
  const trustedHostsArea = $('#opt-phish-trusted-hosts');
  if (trustedHostsArea) trustedHostsArea.value = (settings.security?.trustedHosts || []).join('\n');

  syncAiSwitches();
  renderProviderOptions();
  renderProfileOptions();
  fillProfileForm();
  $('#opt-ai-history-limit').value = String(settings.ai.historyLimit);
  $('#opt-ai-min-interval').value = String(settings.ai.minIntervalMs);
  $('#opt-ai-daily-limit').value = String(settings.ai.dailyRequestLimit);
  $('#opt-ai-stream').checked = Boolean(settings.ai.stream);
  $('#opt-ai-context').checked = Boolean(settings.ai.includePlatformContext);
  $('#opt-ai-library').checked = Boolean(settings.ai.includeLibraryExamples);
  // 空字符串代表使用内置默认，设置页直接展示生效内容，避免用户只看到空白
  $('#opt-ai-system-prompt').value = settings.ai.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  $('#opt-ai-system-append').value = settings.ai.systemPromptAppend || '';
  updateSystemPromptState();

  updateThemeButton();
}

function bindCheckbox(selector, mutator, after) {
  const node = $(selector);
  node.addEventListener('change', async () => {
    const checked = node.checked;
    const saved = await updateSettings((draft) => { mutator(draft, checked); });
    if (!saved) {
      // 保存失败时把勾选框退回原状态，避免界面显示已开启但实际没生效
      node.checked = !checked;
      toast('保存失败，请重试', 'danger');
      return;
    }
    if (after) after(saved);
  });
}

function bindHeader() {
  $('#btn-shortcuts').addEventListener('click', openShortcutsDialog);
  $('#btn-theme').addEventListener('click', async () => {
    const saved = await updateSettings((draft) => { draft.theme = nextTheme(draft.theme); });
    if (saved) {
      applyTheme(saved.theme);
      updateThemeButton();
    }
  });
}

function bindGeneral() {
  $('#opt-theme').addEventListener('change', async () => {
    const saved = await updateSettings((draft) => { draft.theme = $('#opt-theme').value; });
    if (saved) {
      applyTheme(saved.theme);
      updateThemeButton();
    }
  });

  $('#opt-default-tab').addEventListener('change', () => {
    const value = $('#opt-default-tab').value;
    void updateSettings((draft) => {
      if (value === 'last') {
        draft.ui.openMode = 'last';
      } else {
        draft.ui.openMode = 'fixed';
        draft.ui.defaultTab = value;
      }
    });
  });

  $('#opt-copy-format').addEventListener('change', () => {
    void updateSettings((draft) => { draft.ui.copyFormat = $('#opt-copy-format').value; });
  });

  $('#opt-recents-limit').addEventListener('change', async () => {
    const saved = await updateSettings((draft) => {
      draft.ui.recentsLimit = Math.round(clamp(numberOr($('#opt-recents-limit').value, 20), 5, 100));
    });
    if (saved) $('#opt-recents-limit').value = String(saved.ui.recentsLimit);
  });

  bindCheckbox('#opt-close-after-copy', (draft, checked) => { draft.ui.closeAfterCopy = checked; });
  bindCheckbox('#opt-frequent-first', (draft, checked) => { draft.ui.frequentFirst = checked; });
  bindCheckbox('#opt-show-desc', (draft, checked) => { draft.ui.showDesc = checked; });
  bindCheckbox('#opt-show-risk', (draft, checked) => { draft.ui.showRiskBadges = checked; });
  bindCheckbox('#opt-side-panel', (draft, checked) => { draft.features.sidePanel = checked; }, () => notifyBackground());
  bindCheckbox('#opt-context-menu', (draft, checked) => { draft.features.contextMenu = checked; }, () => notifyBackground());
  bindCheckbox('#opt-auto-phish-guard', (draft, checked) => { draft.features.autoPhishGuard = checked; }, () => notifyBackground());
  // 内容脚本监听 storage 变化，切换后已打开的 GitHub 标签页立即生效
  bindCheckbox('#opt-github-image-preview', (draft, checked) => { draft.features.githubImagePreview = checked; });
  // 双开关：features.ai 控制界面展示，ai.enabled 控制是否发起请求，两者保持同步
  bindCheckbox('#opt-ai-feature', (draft, checked) => {
    draft.features.ai = checked;
    draft.ai.enabled = checked;
  }, () => syncAiSwitches());
}

/** 更新提醒：开关只控制自动检查，手动检查按钮始终保持可用 */
function bindUpdate() {
  bindCheckbox('#opt-update-check', (draft, checked) => {
    draft.features.updateCheck = checked;
  }, () => notifyBackground());

  const button = $('#btn-check-update');
  if (!button) return;
  button.addEventListener('click', async () => {
    const status = $('#update-check-status');
    button.disabled = true;
    button.textContent = '检查中…';
    if (status) status.textContent = '正在读取发布仓库的版本号…';

    const result = await sendToBackground({ type: 'rb:check-update', manual: true }, 20000);
    button.disabled = false;
    button.textContent = '立即检查';

    if (!result.ok) {
      const message = result.error || '检查失败，请稍后重试';
      if (status) status.textContent = message;
      toast(message, 'danger');
      return;
    }
    await renderUpdateStatus();
    toast(result.hasUpdate ? `发现新版本 v${result.latestVersion}` : '已是最新版本', 'success');
  });
}

/* ------------------------------------------------------------------ */
/* 测绘平台 API Key                                                     */
/* ------------------------------------------------------------------ */

/** 每个平台的 Key 保存定时器：输入即存（防抖），避免“填完直接关页面”丢配置 */
const cyberKeyTimers = new Map();

function saveCyberKey(providerId, value, { silent = true } = {}) {
  const trimmed = String(value || '').trim();
  return updateSettings((draft) => {
    draft.search.providers[providerId] = {
      ...(draft.search.providers[providerId] || {}),
      apiKey: trimmed
    };
  }, { silent });
}

function queueCyberKeySave(providerId, value) {
  const timer = cyberKeyTimers.get(providerId);
  if (timer) clearTimeout(timer);
  cyberKeyTimers.set(providerId, setTimeout(() => {
    cyberKeyTimers.delete(providerId);
    void saveCyberKey(providerId, value);
  }, 500));
}

/** 立即落盘所有待保存的 Key（页面隐藏 / 关闭前调用） */
function flushCyberKeySaves() {
  if (!cyberKeyTimers.size) return;
  for (const [providerId, timer] of cyberKeyTimers) {
    clearTimeout(timer);
    const input = $(`#opt-cyber-key-${providerId}`);
    void saveCyberKey(providerId, input?.value || '');
  }
  cyberKeyTimers.clear();
}

/** 清掉某平台的待保存定时器，返回输入框当前值（测试连接前调用） */
function takeCyberKey(providerId) {
  const timer = cyberKeyTimers.get(providerId);
  if (timer) clearTimeout(timer);
  cyberKeyTimers.delete(providerId);
  return String($(`#opt-cyber-key-${providerId}`)?.value || '').trim();
}

function showCyberTestResult(node, type, message) {
  node.classList.remove('is-ok', 'is-error');
  if (type === 'ok') node.classList.add('is-ok');
  if (type === 'error') node.classList.add('is-error');
  node.textContent = message || '';
}

/** 测试连接：先把当前输入落盘，再让后台用本地 Key 发起一次校验 */
async function runCyberTest(provider, button, resultNode) {
  const value = takeCyberKey(provider.id);
  if (!value) {
    showCyberTestResult(resultNode, 'error', '请先填写 API Key');
    return;
  }

  button.disabled = true;
  button.textContent = '测试中…';
  showCyberTestResult(resultNode, '', '');
  try {
    const saved = await saveCyberKey(provider.id, value, { silent: true });
    if (!saved) throw new Error('API Key 保存失败，请重试');

    const response = await sendToBackground({ type: 'rb:cyber-test', provider: provider.id });
    if (response.ok) {
      showCyberTestResult(
        resultNode,
        'ok',
        response.mode === 'account'
          ? '连接成功 · Key 有效（未消耗查询额度）'
          : `连接成功 · 命中 ${Number(response.total) || 0} 条（探测 ${Number(response.size) || 1} 条）`
      );
    } else {
      showCyberTestResult(resultNode, 'error', response.error || '连接失败');
    }
  } catch (error) {
    showCyberTestResult(resultNode, 'error', error?.message || '测试失败');
  } finally {
    button.disabled = false;
    button.textContent = '测试连接';
  }
}

/** 渲染测绘平台密钥输入行（平台定义来自 core/search-providers.js，避免两处维护） */
function renderCyberProviders() {
  const holder = $('#opt-cyber-providers');
  if (!holder || holder.dataset.ready === '1') return;
  holder.dataset.ready = '1';

  holder.replaceChildren(...SEARCH_PROVIDERS.map((provider) => {
    const input = el('input', {
      className: 'rb-input rb-cyber-key',
      attrs: {
        type: 'password',
        id: `opt-cyber-key-${provider.id}`,
        placeholder: '粘贴 API Key',
        autocomplete: 'off',
        spellcheck: 'false'
      },
      dataset: { provider: provider.id }
    });
    // 输入即保存：change 事件只在失焦时触发，粘贴后直接打开面板会来不及落盘
    input.addEventListener('input', () => { queueCyberKeySave(provider.id, input.value); });
    input.addEventListener('change', () => {
      const timer = cyberKeyTimers.get(provider.id);
      if (timer) clearTimeout(timer);
      cyberKeyTimers.delete(provider.id);
      void saveCyberKey(provider.id, input.value, { silent: false });
    });

    const testButton = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--sm rb-cyber-test-btn',
      text: '测试连接',
      attrs: {
        type: 'button',
        title: '使用本地保存的 Key 校验连通性；无账号接口的平台会发起一次最小查询'
      }
    });
    const testResult = el('span', {
      className: 'rb-cyber-test-result',
      attrs: { role: 'status', 'aria-live': 'polite' }
    });
    testButton.addEventListener('click', () => { void runCyberTest(provider, testButton, testResult); });

    const link = el('a', {
      className: 'rb-field-link',
      text: '获取 Key',
      attrs: { href: provider.keyUrl, target: '_blank', rel: 'noopener noreferrer' }
    });

    return el('div', { className: 'rb-opt-row' }, [
      el('div', { className: 'rb-opt-row-main' }, [
        el('span', { className: 'rb-opt-row-title' }, [
          el('span', { className: 'rb-cyber-key-name' }, [
            el('span', { text: provider.name }),
            badge(provider.vendor)
          ])
        ]),
        el('span', { className: 'rb-opt-row-desc' }, [
          `${provider.keyHint} · `,
          link
        ])
      ]),
      el('div', { className: 'rb-opt-control rb-cyber-key-control' }, [
        el('div', { className: 'rb-cyber-key-inline' }, [input, testButton]),
        testResult
      ])
    ]);
  }));
}

function bindCyber() {
  renderCyberProviders();

  bindCheckbox('#opt-cyber-enabled', (draft, checked) => { draft.search.enabled = checked; });
  bindCheckbox('#opt-cyber-prompt', (draft, checked) => { draft.search.promptAfterCopy = checked; });
  bindCheckbox('#opt-cyber-dedupe', (draft, checked) => { draft.search.dedupeExport = checked; });

  $('#opt-cyber-page-size').addEventListener('change', () => {
    const size = SEARCH_PAGE_SIZES.includes(Number($('#opt-cyber-page-size').value))
      ? Number($('#opt-cyber-page-size').value)
      : 20;
    void updateSettings((draft) => { draft.search.pageSize = size; });
  });

  // 关闭页面 / 切到后台时补存一次，避免防抖窗口内的输入丢失
  window.addEventListener('pagehide', flushCyberKeySaves);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushCyberKeySaves();
  });
}

/* ------------------------------------------------------------------ */
/* 工具 - 哈希反查                                                      */
/* ------------------------------------------------------------------ */

/** 反查平台 Key 的防抖保存定时器 */
const toolsKeyTimers = new Map();

function saveToolsKey(providerId, value, { silent = true } = {}) {
  const trimmed = String(value || '').trim();
  return updateSettings((draft) => {
    draft.tools.lookup.providers[providerId] = {
      ...(draft.tools.lookup.providers[providerId] || {}),
      apiKey: trimmed
    };
  }, { silent });
}

function queueToolsKeySave(providerId, value) {
  const timer = toolsKeyTimers.get(providerId);
  if (timer) clearTimeout(timer);
  toolsKeyTimers.set(providerId, setTimeout(() => {
    toolsKeyTimers.delete(providerId);
    void saveToolsKey(providerId, value);
  }, 500));
}

function flushToolsKeySaves() {
  if (!toolsKeyTimers.size) return;
  for (const [providerId, timer] of toolsKeyTimers) {
    clearTimeout(timer);
    const input = $(`#opt-tools-key-${providerId}`);
    void saveToolsKey(providerId, input?.value || '');
  }
  toolsKeyTimers.clear();
}

/** 反查平台域名由安装时的全站 host 权限覆盖，这里只做一次可用性确认 */
async function requestLookupPermission(provider) {
  if (!hasChrome || !chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [`${provider.origin}/*`] });
  } catch {
    return false;
  }
}

function bindTools() {
  bindCheckbox('#opt-tools-lookup-enabled', (draft, checked) => { draft.tools.lookup.enabled = checked; });

  $('#opt-tools-lookup-provider').addEventListener('change', () => {
    const value = $('#opt-tools-lookup-provider').value;
    if (!LOOKUP_PROVIDERS.some((provider) => provider.id === value)) return;
    void updateSettings((draft) => { draft.tools.lookup.provider = value; });
  });

  for (const provider of LOOKUP_PROVIDERS) {
    const input = $(`#opt-tools-key-${provider.id}`);
    const button = $(`#btn-tools-auth-${provider.id}`);
    const status = $(`#tools-key-status-${provider.id}`);
    if (!input || !button || !status) continue;

    input.addEventListener('input', () => queueToolsKeySave(provider.id, input.value));
    button.addEventListener('click', async () => {
      button.disabled = true;
      const original = button.textContent;
      button.textContent = '检查中…';
      try {
        const granted = await requestLookupPermission(provider);
        await saveToolsKey(provider.id, input.value, { silent: true });
        if (!granted) {
          showCyberTestResult(status, 'error', '未获得该平台域名访问权限，请重新加载扩展后重试');
        } else if (!input.value.trim()) {
          showCyberTestResult(status, 'error', '请先填写 API Key，再检查是否已保存');
        } else {
          showCyberTestResult(status, 'ok', '已保存');
        }
      } catch (error) {
        showCyberTestResult(status, 'error', error?.message || '保存失败');
      } finally {
        button.disabled = false;
        button.textContent = original;
      }
    });
  }

  window.addEventListener('pagehide', flushToolsKeySaves);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushToolsKeySaves();
  });
}

/* ------------------------------------------------------------------ */
/* 安全检测 - VirusTotal API Key                                        */
/* ------------------------------------------------------------------ */

let securityKeyTimer = null;

function saveSecurityVtKey(value, { silent = true } = {}) {
  const trimmed = String(value || '').trim();
  return updateSettings((draft) => {
    if (!draft.security) draft.security = {};
    draft.security.virustotalApiKey = trimmed;
  }, { silent });
}

function queueSecurityVtKeySave(value) {
  if (securityKeyTimer) clearTimeout(securityKeyTimer);
  securityKeyTimer = setTimeout(() => {
    securityKeyTimer = null;
    void saveSecurityVtKey(value);
  }, 500);
}

/** 检查前取走输入框当前值，并取消尚未落盘的防抖任务 */
function takeSecurityVtKey() {
  if (securityKeyTimer) {
    clearTimeout(securityKeyTimer);
    securityKeyTimer = null;
  }
  return String($('#opt-security-vt-key')?.value || '').trim();
}

function flushSecurityVtKeySave() {
  if (!securityKeyTimer) return;
  clearTimeout(securityKeyTimer);
  securityKeyTimer = null;
  void saveSecurityVtKey($('#opt-security-vt-key')?.value || '');
}

/** 后台错误统一转成脱敏提示，不回显任何 Key 内容 */
function describeSecurityVtError(response) {
  if (response?.needKey) return '请先填写 VirusTotal API Key';
  if (response?.invalidKey) return 'Key 无效或无权限，请检查后重试';
  if (response?.rateLimited) {
    const wait = Number(response.retryAfter) > 0 ? `，请 ${response.retryAfter} 秒后再试` : '，请稍后再试';
    return `请求过于频繁（免费额度受限）${wait}`;
  }
  return response?.error || '检查失败，请稍后重试';
}

function bindPhishTrustedHosts() {
  const area = $('#opt-phish-trusted-hosts');
  const saveBtn = $('#btn-phish-trusted-save');
  const status = $('#phish-trusted-status');
  if (!area || !saveBtn || !status) return;
  saveBtn.addEventListener('click', async () => {
    const rawLines = String(area.value || '').split(/[\r\n,;]+/).map((line) => line.trim()).filter(Boolean);
    const cleaned = sanitizeTrustedHosts(rawLines);
    const dropped = rawLines.length - cleaned.length;
    saveBtn.disabled = true;
    try {
      const saved = await updateSettings((draft) => {
        draft.security = { ...(draft.security || {}), trustedHosts: cleaned };
      }, { silent: true });
      if (!saved) {
        status.textContent = '保存失败，请重试';
        return;
      }
      const stored = saved.security?.trustedHosts || [];
      area.value = stored.join('\n');
      status.textContent = dropped > 0
        ? `已保存 ${stored.length} 条，忽略 ${dropped} 条重复或无效项`
        : `已保存 ${stored.length} 条可信站点`;
      notifyBackground();
    } finally {
      saveBtn.disabled = false;
    }
  });
}

function bindSecurity() {
  bindPhishTrustedHosts();
  const input = $('#opt-security-vt-key');
  const button = $('#btn-security-vt-check');
  const status = $('#security-vt-key-status');
  if (!input || !button || !status) return;

  input.addEventListener('input', () => queueSecurityVtKeySave(input.value));
  input.addEventListener('change', async () => {
    if (securityKeyTimer) {
      clearTimeout(securityKeyTimer);
      securityKeyTimer = null;
    }
    await saveSecurityVtKey(input.value);
  });

  button.addEventListener('click', async () => {
    const value = takeSecurityVtKey();
    if (!value) {
      showCyberTestResult(status, 'error', '请先填写 VirusTotal API Key');
      return;
    }
    button.disabled = true;
    const original = button.textContent;
    button.textContent = '检查中…';
    showCyberTestResult(status, '', '');
    try {
      const saved = await saveSecurityVtKey(value, { silent: true });
      if (!saved) throw new Error('API Key 保存失败，请重试');
      const response = await sendToBackground({ type: 'rb:vt-check-key' });
      if (response?.ok) {
        showCyberTestResult(status, 'ok', 'Key 有效，可以使用云端查询');
      } else {
        showCyberTestResult(status, 'error', describeSecurityVtError(response));
      }
    } catch (error) {
      showCyberTestResult(status, 'error', error?.message || '检查失败');
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  });

  window.addEventListener('pagehide', flushSecurityVtKeySave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSecurityVtKeySave();
  });
}

/* ------------------------------------------------------------------ */
/* 翻译引擎                                                            */
/* ------------------------------------------------------------------ */

/** 翻译引擎配置字段：输入防抖保存，失焦立即保存 */
const TRANSLATE_FIELDS = [
  { selector: '#opt-translate-deepl-key', key: 'deeplApiKey' },
  { selector: '#opt-translate-libre-url', key: 'libreUrl' },
  { selector: '#opt-translate-libre-key', key: 'libreApiKey' }
];
const translateFieldTimers = new Map();

function saveTranslateField(key, value, { silent = true } = {}) {
  const trimmed = String(value || '').trim();
  return updateSettings((draft) => { draft.translate[key] = trimmed; }, { silent });
}

function queueTranslateFieldSave(key, value) {
  const timer = translateFieldTimers.get(key);
  if (timer) clearTimeout(timer);
  translateFieldTimers.set(key, setTimeout(() => {
    translateFieldTimers.delete(key);
    void saveTranslateField(key, value);
  }, 500));
}

function flushTranslateFieldSaves() {
  if (!translateFieldTimers.size) return;
  for (const [key, timer] of translateFieldTimers) {
    clearTimeout(timer);
    const field = TRANSLATE_FIELDS.find((item) => item.key === key);
    const input = field ? $(field.selector) : null;
    void saveTranslateField(key, input?.value || '');
  }
  translateFieldTimers.clear();
}

function bindTranslate() {
  for (const field of TRANSLATE_FIELDS) {
    const input = $(field.selector);
    if (!input) continue;
    input.addEventListener('input', () => queueTranslateFieldSave(field.key, input.value));
    input.addEventListener('change', async () => {
      const typed = input.value.trim();
      const saved = await saveTranslateField(field.key, input.value);
      if (!saved) return;
      const normalized = saved.translate?.[field.key] || '';
      // 保存时做了去空格/地址校验，失焦后把输入框回填成真正落库的值，避免看到假状态
      if (typed !== normalized) {
        input.value = normalized;
        if (field.key === 'libreUrl' && typed) {
          setStatus('LibreTranslate 地址需以 http:// 或 https:// 开头，已忽略', 'error');
        }
      }
    });
  }
  window.addEventListener('pagehide', flushTranslateFieldSaves);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushTranslateFieldSaves();
  });
}

/** 提示词与追加要求的防抖写入；导出与离页前需要先取消并立即落盘 */
const saveSystemPrompt = debounce(() => {
  const value = $('#opt-ai-system-prompt').value;
  const normalized = value.trim();
  // 与内置文本完全一致时不落库，未来扩展升级默认提示词才能自动生效
  const useDefault = !normalized || normalized === DEFAULT_SYSTEM_PROMPT.trim();
  updateSettings((draft) => {
    draft.ai.systemPrompt = useDefault ? '' : value;
  }).then((saved) => {
    if (saved) updateSystemPromptState();
  });
}, 400);

const saveSystemAppend = debounce(() => {
  void updateSettings((draft) => { draft.ai.systemPromptAppend = $('#opt-ai-system-append').value; });
}, 400);

/** 离开页面或导出前把提示词、追加要求与当前档案立即落盘，避免防抖窗口内的输入丢失 */
async function flushAiDrafts() {
  if (replacingSettings) return;
  saveSystemPrompt.cancel();
  saveSystemAppend.cancel();
  const promptInput = $('#opt-ai-system-prompt');
  const appendInput = $('#opt-ai-system-append');
  if (promptInput) {
    const normalized = promptInput.value.trim();
    const useDefault = !normalized || normalized === DEFAULT_SYSTEM_PROMPT.trim();
    const next = useDefault ? '' : promptInput.value;
    if (next !== (state.settings?.ai?.systemPrompt || '')) {
      await updateSettings((draft) => { draft.ai.systemPrompt = next; });
    }
  }
  if (appendInput && appendInput.value !== (state.settings?.ai?.systemPromptAppend || '')) {
    await updateSettings((draft) => { draft.ai.systemPromptAppend = appendInput.value; });
  }
  await flushProfileForm();
}

async function bindGuideBrowser() {
  const catalog = await loadPlatformGuide();
  const summary = $('#ai-guide-summary');
  if (!catalog) {
    summary.textContent = '平台资料加载失败，请重新加载扩展。普通对话仍可使用。';
    return;
  }
  const { total, platforms, sourced, pending } = guideInventory(catalog);
  summary.textContent = `快照 ${catalog.reviewedOn} · ${platforms.length} 个平台 · ${total} 条资料（${sourced} 条有官方出处，${pending} 条摘录待复核）`;
  const button = $('#btn-ai-guide');
  button.disabled = false;
  button.addEventListener('click', () => openGuideBrowser(catalog, {
    templateCounts: state.data?.builtinTemplateCounts
  }));
}

function bindAi() {
  void bindGuideBrowser();
  $('#opt-ai-enabled').addEventListener('change', async () => {
    const checked = $('#opt-ai-enabled').checked;
    const saved = await updateSettings((draft) => {
      draft.features.ai = checked;
      draft.ai.enabled = checked;
    });
    if (!saved) {
      // 与通用页开关保持同一口径：写失败必须回滚勾选，否则界面显示已启用但实际没落盘
      $('#opt-ai-enabled').checked = !checked;
      toast('保存失败，请重试', 'danger');
      return;
    }
    syncAiSwitches();
  });

  $('#opt-ai-profile').addEventListener('change', () => { void switchProfile($('#opt-ai-profile').value); });
  $('#btn-ai-profile-add').addEventListener('click', () => { void addProfile(); });
  $('#btn-ai-profile-del').addEventListener('click', () => { void deleteProfile(); });

  $('#opt-ai-provider').addEventListener('change', () => {
    applyProviderPreset($('#opt-ai-provider').value);
    updateEndpointField();
  });

  for (const selector of ['#opt-ai-name', '#opt-ai-baseurl', '#opt-ai-model', '#opt-ai-key',
    '#opt-ai-temperature', '#opt-ai-max-tokens', '#opt-ai-timeout', '#opt-ai-extra-body']) {
    $(selector).addEventListener('input', scheduleProfileSave);
  }
  // Base URL 改动会改变是否需要端点确认，先刷新提示再走防抖保存
  $('#opt-ai-baseurl').addEventListener('input', updateEndpointField);
  $('#opt-ai-endpoint-confirm').addEventListener('change', scheduleProfileSave);
  $('#opt-ai-thinking').addEventListener('change', scheduleProfileSave);

  // API Key 只靠 700ms 防抖保存时，用户填完立刻关页 / 切窗口容易丢：
  // 失焦（change）与粘贴后立即落盘，两条路径都走同一套校验与写入
  const aiKeyInput = $('#opt-ai-key');
  aiKeyInput.addEventListener('change', () => { void saveProfileNow(); });
  aiKeyInput.addEventListener('paste', () => {
    setTimeout(() => { void saveProfileNow(); }, 0);
  });

  $('#btn-ai-key-toggle').addEventListener('click', () => {
    changeKeyVisibility($('#opt-ai-key').type !== 'text');
  });

  $('#btn-ai-authorize').addEventListener('click', () => { void handleAuthorize(); });
  $('#btn-ai-test').addEventListener('click', () => { void handleTest(); });

  $('#opt-ai-history-limit').addEventListener('change', async () => {
    const saved = await updateSettings((draft) => {
      draft.ai.historyLimit = Math.round(clamp(numberOr($('#opt-ai-history-limit').value, 6), 0, 20));
    });
    if (saved) $('#opt-ai-history-limit').value = String(saved.ai.historyLimit);
  });

  $('#opt-ai-min-interval').addEventListener('change', async () => {
    const saved = await updateSettings((draft) => {
      draft.ai.minIntervalMs = Math.round(clamp(numberOr($('#opt-ai-min-interval').value, 1500), 0, 60000));
    });
    if (saved) $('#opt-ai-min-interval').value = String(saved.ai.minIntervalMs);
  });

  $('#opt-ai-daily-limit').addEventListener('change', async () => {
    const saved = await updateSettings((draft) => {
      draft.ai.dailyRequestLimit = Math.round(clamp(numberOr($('#opt-ai-daily-limit').value, 200), 0, 100000));
    });
    if (saved) {
      $('#opt-ai-daily-limit').value = String(saved.ai.dailyRequestLimit);
      // 上限变化会直接影响“今日 x / y”的展示与超限提醒
      void renderUsage();
    }
  });

  bindCheckbox('#opt-ai-stream', (draft, checked) => { draft.ai.stream = checked; });
  bindCheckbox('#opt-ai-context', (draft, checked) => { draft.ai.includePlatformContext = checked; });
  bindCheckbox('#opt-ai-library', (draft, checked) => { draft.ai.includeLibraryExamples = checked; });

  $('#opt-ai-system-append').addEventListener('input', () => { saveSystemAppend(); });

  $('#opt-ai-system-prompt').addEventListener('input', () => { saveSystemPrompt(); });

  // 清空后失焦自动回填默认文本，避免用户以为提示词被删没了
  $('#opt-ai-system-prompt').addEventListener('blur', () => {
    if ($('#opt-ai-system-prompt').value.trim()) return;
    $('#opt-ai-system-prompt').value = DEFAULT_SYSTEM_PROMPT;
  });

  $('#btn-ai-system-reset').addEventListener('click', async () => {
    const saved = await updateSettings((draft) => { draft.ai.systemPrompt = ''; });
    if (!saved) return;
    $('#opt-ai-system-prompt').value = DEFAULT_SYSTEM_PROMPT;
    updateSystemPromptState();
    toast('已恢复内置系统提示词', 'success');
  });

  $('#btn-ai-clear-history').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空 AI 对话历史',
      message: '确定清空全部 AI 对话历史吗？操作不可撤销。',
      confirmText: '清空',
      danger: true
    });
    if (!ok) return;
    await clearStored(() => setAiHistory([]), 'AI 对话历史已清空');
  });

  window.addEventListener('pagehide', () => { void flushAiDrafts(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushAiDrafts();
  });
}

/** 清空类操作统一入口：写入失败时必须给出可见提示，不能出现“界面说清空了、实际没删” */
async function clearStored(action, okText) {
  try {
    await action();
    toast(okText, 'success');
  } catch (error) {
    console.error('[RuleBox] 清空失败', error);
    toast('清空失败，请刷新页面后重试', 'danger');
  }
}

function bindData() {
  $('#btn-platform-add').addEventListener('click', () => openPlatformDialog(null));
  $('#btn-item-add').addEventListener('click', () => editItem(null));

  const builtinSearch = $('#builtin-search');
  builtinSearch?.addEventListener('input', debounce(() => {
    builtinQuery = builtinSearch.value;
    builtinLimit = BUILTIN_PAGE;
    renderBuiltinList();
  }, 150));

  $('#builtin-only-hidden')?.addEventListener('change', (event) => {
    builtinOnlyHidden = Boolean(event.target.checked);
    builtinLimit = BUILTIN_PAGE;
    renderBuiltinList();
  });

  $('#btn-hidden-restore-all')?.addEventListener('click', () => { void restoreAllHidden(); });

  $('#btn-builtin-more')?.addEventListener('click', () => {
    builtinLimit += BUILTIN_PAGE;
    renderBuiltinList();
  });

  $('#btn-clear-recents').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空最近使用',
      message: '确定清空最近使用记录吗？',
      confirmText: '清空',
      danger: true
    });
    if (!ok) return;
    await clearStored(() => setRecents([]), '最近使用已清空');
  });

  $('#btn-clear-variables').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空变量记忆',
      message: '确定清空所有已记忆的变量值吗？',
      confirmText: '清空',
      danger: true
    });
    if (!ok) return;
    await clearStored(() => setVariables({}), '变量记忆已清空');
  });

  $('#btn-clear-favorites').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空收藏',
      message: '确定清空全部收藏吗？',
      confirmText: '清空',
      danger: true
    });
    if (!ok) return;
    await clearStored(() => setFavorites([]), '收藏已清空');
  });
}

function bindImport() {
  $('#btn-export').addEventListener('click', () => { void handleExport(); });

  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = ''; // 允许连续导入同一文件
    if (file) await handleImport(file);
  });

  $('#btn-reset').addEventListener('click', () => { void handleReset(); });
}

/* ------------------------------------------------------------------ */
/* storage 同步（只响应 custom / usage，不响应 settings，                  */
/* 避免其他页面改设置时覆盖正在编辑的表单）                              */
/* ------------------------------------------------------------------ */

function handleStorageChange(changes) {
  if (changes[STORAGE_KEYS.hidden]) {
    void (async () => {
      state.hidden = await getHidden();
      renderBuiltinList();
    })();
  }
  if (changes[STORAGE_KEYS.custom]) {
    if (Date.now() < ignoreCustomUntil) return;
    void (async () => {
      state.custom = await getCustom();
      invalidateCache();
      await refreshData();
      renderPlatformList();
      renderItemList();
      renderSources();
    })();
    return;
  }
  if (changes[STORAGE_KEYS.usage]) {
    void renderUsage();
  }
  if (changes[STORAGE_KEYS.updateInfo]) {
    void renderUpdateStatus();
  }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  if (initialized) return;
  initialized = true;

  state.settings = await getSettings();
  state.custom = await getCustom();
  applyTheme(state.settings.theme);
  updateThemeButton();

  bindHeader();
  bindNav();
  bindGeneral();
  bindUpdate();
  bindCyber();
  bindTools();
  bindSecurity();
  bindTranslate();
  bindAi();
  bindData();
  bindImport();

  fillAll();
  renderAboutVersion();
  void renderUpdateStatus();

  // 从面板“已隐藏 N 条 · 恢复”跳转过来时默认只看已隐藏，
  // 避免用户落在一整份内置条目列表里还要自己找勾选框
  if (new URLSearchParams(location.search).get('onlyHidden') === '1') {
    builtinOnlyHidden = true;
    const onlyHidden = $('#builtin-only-hidden');
    if (onlyHidden) onlyHidden.checked = true;
  }

  await refreshData();
  renderPlatformList();
  renderItemList();
  renderSources();
  await renderUsage();

  onStorageChanged(handleStorageChange);

  const hash = (location.hash || '').replace(/^#/, '');
  showSection(SECTIONS.includes(hash) ? hash : 'general');

  notifyBackground();
}

function handleInitError(err) {
  console.error('[RuleBox] 设置页初始化失败', err);
  setStatus('初始化失败，请刷新页面重试', 'error');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { init().catch(handleInitError); });
} else {
  init().catch(handleInitError);
}
