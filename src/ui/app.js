/**
 * RuleBox 主界面逻辑（popup 与 side panel 共用）
 * 设计原则：
 * - 数据全部来自 JSON，界面不硬编码条目；
 * - 所有外部文本用 textContent 渲染；
 * - 复制走统一流程（变量填充 → 格式化 → 剪贴板）。
 */

import { $, $$, el, debounce, copyText, downloadText, isMacPlatform } from '../core/utils.js';
import { loadAll } from '../core/data.js';
import { searchItems, filterByCategory, countCategories } from '../core/search.js';
import { STORAGE_KEYS } from '../core/defaults.js';
import {
  getSettings,
  patchSettings,
  getFavorites,
  setFavorites,
  getRecents,
  setRecents,
  normalizeRecents,
  compareRecents,
  getVariables,
  setVariables,
  getAiHistory,
  setAiHistory,
  onStorageChanged,
  getItems,
  setItems,
  removeItems,
  getCyberSession,
  setCyberSession,
  getCustom,
  setCustom,
  getHidden,
  setHidden
} from '../core/storage.js';
import { requestAI, AIError, getActiveProfile, needsEndpointConfirmation } from '../core/ai-client.js';
import {
  MAX_INPUT_CHARS,
  detectDirection,
  localAvailability,
  prewarmLocalTranslator,
  translateLocal,
  translateAI
} from '../core/translate.js';
import {
  ONLINE_PROVIDER_IDS,
  getOnlineProvider,
  checkProviderReady,
  translateOnline
} from '../core/translate-providers.js';
import { retrieveExamples } from '../core/retrieve.js';
import { getProvider } from '../core/providers.js';
import { applyVars } from '../core/template.js';
import {
  SEARCH_PROVIDERS,
  SEARCH_PAGE_SIZES,
  getSearchProvider
} from '../core/search-providers.js';
import { icon } from './icons.js';
import { openItemDialog } from './item-dialog.js';
import { openCsrfGeneratorDialog } from './csrf-dialog.js';
import { applyTheme, nextTheme, themeMeta } from './theme.js';
import {
  itemCard,
  itemKey,
  syncFilterSelect,
  emptyState,
  badge,
  toast,
  confirmDialog,
  copyWithVariables,
  downloadWithVariables,
  manageDialogFocus
} from './components.js';
import {
  collectFacets,
  filterItems,
  importLocalItems,
  itemIconHash,
  parseBatchText,
  parseConditionValues
} from '../core/local-match.js';
import { md5Hex } from '../core/md5.js';
import { createToolsPanel } from './tools-panel.js';
import { createNotebook } from './notebook.js';
import {
  NOTEBOOK_UPDATED_MESSAGE,
  consumePendingNotebookRequest
} from '../core/notebook-bridge.js';
import { LOOKUP_PROVIDERS } from '../core/hash-lookup.js';
import { UPDATE_REQUEST_STALE_MS, resolveUpdateState } from '../core/update-check.js';

const hasChrome = typeof chrome !== 'undefined';

/**
 * 面板内快捷键文案。
 * 搜索统一用 Alt+K：在标签页与侧边栏里 Ctrl/Cmd+K 是浏览器“地址栏搜索”，
 * 页面根本收不到，写出来只会误导用户；真实 popup 里仍额外兼容 Ctrl+K。
 * 平台判定统一走 core/utils.js 的 isMacPlatform，设置页的快捷键弹窗复用同一实现。
 */
const IS_MAC = isMacPlatform();
// 面板的六个标签页，初始化与切换共用同一份白名单
const TAB_IDS = ['snippets', 'payloads', 'cyber', 'ai', 'translate', 'tools'];
// 工具面板的子工具白名单，用于恢复上次选择
const TOOL_IDS = ['codec', 'hash', 'crypto', 'wechat', 'ip', 'cookie'];
const SHORTCUT = {
  search: 'Alt+K',
  searchKbd: 'Alt K',
  send: IS_MAC ? '⌘Enter' : 'Ctrl+Enter'
};

const state = {
  settings: null,
  data: null,
  // 当前隐藏名单，仅用于页脚提示数量，不参与过滤逻辑
  hidden: [],
  favorites: new Set(),
  variables: {},
  recents: [],
  tab: 'snippets',
  platform: 'all',
  snippetCategory: 'all',
  payloadGroup: 'all',
  payloadCategory: 'all',
  query: '',
  favoritesOnly: false,
  limit: 60,
  // 当前页面所处的扩展上下文：'' | 'POPUP' | 'SIDE_PANEL' | 'TAB'
  contextType: '',
  isPopup: false,
  ai: {
    messages: [],
    busy: false,
    controller: null,
    platform: 'all',
    promptGroup: ''
  },
  cyber: {
    providers: [],
    // false = 单选下拉；true = 多选复选框面板
    multi: false,
    query: '',
    page: 1,
    pageSize: 20,
    loading: false,
    results: null,
    pickerOpen: false,
    guideTimer: null,
    // 结果区「筛选结果」：只在本地筛选已加载的结果与导入的 JSON，不发起任何请求
    filter: {
      active: false,
      conditions: [],
      batch: { mode: 'keep', text: '' },
      imageMode: 'keep',
      images: []
    },
    // 本地导入的结果条目，参与筛选与展示，但不写入查询快照
    localItems: [],
    localSource: '',
    // 结果来自上次会话快照时为 true，状态栏会标注“上次查询”，避免误以为是刚查的
    restored: false,
    savedAt: 0
  },
  translate: {
    // auto = 内置优先、不可用时自动降级 AI；local = 只用内置；ai = 只用 AI
    engine: 'auto',
    // 内置语言模型状态：checking / available / downloadable / downloading / unavailable / unsupported
    localState: 'checking',
    busy: false,
    controller: null,
    // 每次翻译递增，用于丢弃过期请求的流式回调
    runId: 0,
    // 预热状态：首次下载模型耗时较长，提前在用户操作时触发，避免粘贴后干等
    prewarmed: false,
    prewarmFailed: false
  },
  tools: {
    // 工具面板当前子工具：codec / hash / crypto / wechat / ip / cookie
    activeTool: 'codec',
    // 哈希页内的模式：计算（false）/ 反查（true）
    hashLookup: false,
    // 哈希反查平台：gromweb（免费）/ md5decrypt / hashes
    lookupProvider: 'gromweb'
  }
};

// 工具面板实例在初始化时创建，头部 Cookie 按钮与标签切换都通过它操作
let toolsPanel = null;
let notebook = null;
// 阅读页广播到来时面板可能还没创建好，先记下 noteId 等初始化完成再打开
let pendingNotebookNoteId = '';

// 必须在模块求值时同步注册：侧边栏刚加载时也能接住阅读页发来的保存通知
if (hasChrome && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!message || message.type !== NOTEBOOK_UPDATED_MESSAGE) return;
    // 只信任本扩展自己的页面（阅读页、侧边栏等）
    if (sender?.id && sender.id !== chrome.runtime.id) return;
    const noteId = String(message.noteId || '');
    if (!noteId) return;
    // 弹窗里不自动弹出笔记，避免打断用户当前操作；其他上下文直接定位到新笔记
    if (state.contextType === 'POPUP') return;
    if (!notebook) {
      pendingNotebookNoteId = noteId;
      return;
    }
    void consumePendingNotebookRequest();
    void notebook.open({ noteId });
  });
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

/**
 * 套用“隐藏名单”。
 * 隐藏只影响面板展示：内置 JSON、自定义数据、收藏记录都不改动，
 * 因此过滤必须集中在数据入口处做一次，搜索 / 分类计数 / 最近常用
 * 都从同一份过滤后的数据推导，避免出现“搜得到但列表里看不到”的错位。
 */
function applyHidden(data, hidden) {
  if (!data || !hidden?.length) return data;
  const hiddenSet = new Set(hidden);
  const snippets = data.snippets.filter((item) => !hiddenSet.has(itemKey(item)));
  const payloads = data.payloads.filter((item) => !hiddenSet.has(itemKey(item)));
  if (snippets.length === data.snippets.length && payloads.length === data.payloads.length) return data;

  return {
    ...data,
    snippets,
    payloads,
    snippetGroups: data.snippetGroups.map((group) => ({
      ...group,
      count: snippets.filter((item) => item.platform === group.platformId).length
    })),
    payloadGroups: data.payloadGroups.map((group) => ({
      ...group,
      count: payloads.filter((item) => item.group === group.group).length
    }))
  };
}

async function loadPanelData(force = false) {
  const [data, hidden] = await Promise.all([loadAll(force), getHidden()]);
  state.hidden = hidden;
  return applyHidden(data, hidden);
}

async function init() {
  // 先判定扩展上下文：popup 需要保持固定尺寸，侧边栏/标签页需要铺满
  state.contextType = await detectContextType();
  state.isPopup = state.contextType === 'POPUP';
  applyContextLayout();
  // 侧边栏刚打开时自身上下文可能还没登记，首次判定为空，需要稍后重试
  if (!state.contextType) watchContextType();

  state.settings = await getSettings();
  applyTheme(state.settings.theme);
  updateThemeButton();

  const [data, favorites, variables, recents, history] = await Promise.all([
    loadPanelData(),
    getFavorites(),
    getVariables(),
    getRecents(),
    getAiHistory()
  ]);

  state.data = data;
  state.favorites = new Set(favorites.map((entry) => (typeof entry === 'string' ? entry : entry.key)).filter(Boolean));
  state.variables = variables;
  state.recents = normalizeRecents(recents);
  state.ai.messages = Array.isArray(history) ? history.slice(-40) : [];
  // 默认打开方式：跟随上次使用（默认）或固定某个标签页；
  // 独立的 rb.lastTab 键不会触发设置变更监听，避免切换标签就整页重绘
  const lastTab = (await getItems(STORAGE_KEYS.lastTab))[STORAGE_KEYS.lastTab];
  const wantedTab = state.settings.ui.openMode === 'fixed' ? state.settings.ui.defaultTab : lastTab;
  state.tab = TAB_IDS.includes(wantedTab)
    ? wantedTab
    : TAB_IDS.includes(state.settings.ui.defaultTab)
      ? state.settings.ui.defaultTab
      : 'snippets';

  // 平台默认值优先级：上次使用的平台 → 已配置 Key 的平台 → 第一个平台（FOFA）
  const savedCyberProviders = (state.settings.search.lastProviders || [])
    .filter((id) => SEARCH_PROVIDERS.some((provider) => provider.id === id));
  const firstConfigured = SEARCH_PROVIDERS.find((provider) => cyberProviderConfigured(provider.id));
  state.cyber.providers = savedCyberProviders.length
    ? savedCyberProviders
    : [firstConfigured?.id || SEARCH_PROVIDERS[0].id];
  state.cyber.multi = state.cyber.providers.length > 1;
  state.cyber.pageSize = state.settings.search.pageSize;

  // 恢复上次查询会话：语法、平台、页码与结果一并回来，
  // 免得用户点击结果跳转后重开面板还要再查一遍、白耗额度
  const cyberSession = await getCyberSession();
  if (cyberSession) applyCyberSession(cyberSession);

  // 恢复上次的筛选条件与阅读位置：类型、分类、只看收藏、加载进度、各标签滚动位置
  restoreUiState((await getItems(STORAGE_KEYS.uiState))[STORAGE_KEYS.uiState]);

  toolsPanel = createToolsPanel({
    root: $('#tools-root'),
    activeTool: state.tools.activeTool,
    hashLookup: state.tools.hashLookup,
    lookupProvider: state.tools.lookupProvider,
    onChange: (patch) => {
      Object.assign(state.tools, patch);
      scheduleUiSave();
    },
    onOpenSettings: (section) => openOptions(section || 'tools')
  });

  notebook = createNotebook();

  bindHeader();
  bindSearch();
  bindSnippetFilters();
  bindTabs();
  bindPayloads();
  bindCyber();
  bindAi();
  bindTranslate();
  renderPromptLibrary();
  renderAiProfileSelect();
  updateAiStatus();
  renderAiMessages();
  void initTranslateStatus();

  renderAll();
  switchTab(state.tab, { silent: true });
  // 默认打开翻译标签时也尝试预热：popup 由用户点击图标打开，可能带有激活状态；
  // 没有手势时会被浏览器拒绝，静默跳过，等用户点击面板再重试
  if (state.tab === 'translate') prewarmTranslate();
  if (state.tab === 'translate') void refreshPageEntry();
  await consumePendingSearch();
  await openPendingNotebook();
  // 监听放在初始化渲染之后：初始化期间的滚动恢复不应反过来覆盖已保存的位置
  bindUiPersistence();
  void initUpdateBanner();

  // 设置页修改后同步到当前界面
  onStorageChanged((changes) => {
    if (changes[STORAGE_KEYS.settings]) {
      getSettings().then((settings) => {
        const themeChanged = settings.theme !== state.settings.theme;
        state.settings = settings;
        state.cyber.pageSize = settings.search.pageSize;
        if (themeChanged) {
          applyTheme(settings.theme);
          updateThemeButton();
        }
        updateSidePanelButton();
        renderAiProfileSelect();
        updateAiStatus();
        refreshTranslateStatus();
        if (toolsPanel) toolsPanel.refreshLookupStatus();
        renderAll();
      });
    }
    if (changes[STORAGE_KEYS.custom]) {
      loadPanelData(true).then((data) => {
        state.data = data;
        renderAll();
      });
    }
    // 设置页恢复 / 隐藏条目后，面板同步刷新
    if (changes[STORAGE_KEYS.hidden]) {
      loadPanelData().then((data) => {
        state.data = data;
        renderAll();
      });
    }
    if (changes[STORAGE_KEYS.favorites]) {
      getFavorites().then((list) => {
        state.favorites = new Set(list.map((entry) => (typeof entry === 'string' ? entry : entry.key)));
        renderAll();
      });
    }
    if (changes[STORAGE_KEYS.pendingSearch]) {
      void consumePendingSearch();
    }
    // 后台检查完成或用户忽略后，顶部提醒实时刷新
    if (changes[STORAGE_KEYS.updateInfo]) {
      void renderUpdateBanner();
    }
  });
}

/**
 * 打开笔记本的待处理请求：
 * - 阅读页保存笔记时会先尝试打开侧边栏，并写入一次性待处理请求；
 * - 兜底标签页用 popup.html#notebook 直达笔记本，消费后清掉 hash；
 * - 用户正在用独立弹窗时不自动弹出，避免打断输入。
 */
async function openPendingNotebook() {
  const fromHash = window.location.hash === '#notebook';
  if (fromHash) {
    try {
      history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    } catch {
      // 忽略
    }
  }
  if (!notebook) return;
  // 独立弹窗不抢着消费待处理请求，留给侧边栏或用户稍后手动打开
  if (state.contextType === 'POPUP' && !fromHash) {
    pendingNotebookNoteId = '';
    return;
  }
  let noteId = pendingNotebookNoteId;
  pendingNotebookNoteId = '';
  try {
    const request = await consumePendingNotebookRequest();
    if (request?.noteId) noteId = request.noteId;
  } catch {
    // 待处理请求读取失败不影响正常使用
  }
  if (!noteId && !fromHash) return;
  await notebook.open({ noteId });
}

/**
 * 消费右键菜单传入的待搜索关键词（rb.pendingSearch）：
 * - 面板刚打开时在 init 中读取；
 * - 侧边栏已打开时由 storage 监听触发。
 * 读取后立即删除该键，保证一次性语义。
 */
async function consumePendingSearch() {
  let value = '';
  try {
    const data = await getItems(STORAGE_KEYS.pendingSearch);
    value = data[STORAGE_KEYS.pendingSearch];
  } catch {
    return;
  }
  if (typeof value !== 'string' || !value.trim()) return;
  await removeItems(STORAGE_KEYS.pendingSearch);

  switchTab('snippets', { silent: true });
  const input = $('#search-input');
  input.value = value;
  state.query = value;
  state.limit = 60;
  // 外部（右键菜单）发起的搜索是全新意图：必须清掉旧的平台/类型/收藏筛选，
  // 否则关键词会被上一轮残留的窄范围静默过滤成 0 条，用户以为是没数据
  state.platform = 'all';
  state.payloadGroup = 'all';
  state.snippetCategory = 'all';
  state.payloadCategory = 'all';
  setFavoritesOnly(false, { render: false });
  $('#search-clear').hidden = false;
  resetContentScroll();
  renderAll();
  persistUiState();
  input.focus();
  input.select();
}

/**
 * 检测当前页面所处的扩展上下文（POPUP / SIDE_PANEL / TAB）。
 * 用 documentUrl 与自身地址（去掉 query）比对，避免多个上下文互相误判。
 * 降级：getContexts 不可用时返回 ''。
 */
async function detectContextType() {
  if (!hasChrome || !chrome.runtime?.getContexts) return '';
  try {
    const base = window.location.href.split('?')[0];
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['TAB', 'POPUP', 'SIDE_PANEL']
    });
    const hits = contexts.filter(
      (context) => String(context.documentUrl || '').split('?')[0] === base
    );
    if (!hits.length) return '';
    const has = (type) => hits.some((context) => context.contextType === type);
    // 侧边栏与 popup 指向同一个 HTML：从 popup 点“在侧边栏打开”时两个上下文会短暂并存，
    // 按数组顺序取第一个会把侧边栏误判成 popup（面板只剩 420×580，右侧被裁、高度也不足）。
    // popup 是无边框独立小窗，outerWidth 与 innerWidth 只差一圈阴影；侧边栏依附在主窗口里，
    // outerWidth 是整个浏览器窗口的宽度，据此排除“自己就是 popup”的误判。
    const frameless = window.outerWidth - window.innerWidth < 120;
    if (!frameless && has('SIDE_PANEL')) return 'SIDE_PANEL';
    if (!frameless && has('TAB')) return 'TAB';
    if (has('POPUP')) return 'POPUP';
    return hits[0].contextType;
  } catch {
    return '';
  }
}

/**
 * 兜底重试：侧边栏页面刚打开时，自身上下文可能还没被 getContexts 登记，
 * 首次判定会得到空结果（面板保持 420×580、右侧被裁）。这里短轮询补齐，
 * 一旦拿到结果就停止；确实是 popup 时也会把多余的状态改回去。
 */
function watchContextType() {
  let tries = 0;
  const timer = setInterval(async () => {
    tries += 1;
    const type = await detectContextType();
    if (type) {
      clearInterval(timer);
      state.contextType = type;
      state.isPopup = type === 'POPUP';
      applyContextLayout();
      return;
    }
    if (tries >= 10) clearInterval(timer);
  }, 200);
}

/**
 * 按上下文切换页面尺寸策略：
 * - POPUP：使用 CSS 默认固定尺寸（420×580）
 * - SIDE_PANEL / TAB：添加 .is-fluid 让 body 铺满可视区域
 * 不能用纯 CSS 媒体查询判断，否则会干扰 Chrome 对 popup 的初始内容测量。
 */
function applyContextLayout() {
  const fluid = state.contextType === 'SIDE_PANEL' || state.contextType === 'TAB';
  document.body.classList.toggle('is-fluid', fluid);
}

/* ------------------------------------------------------------------ */
/* 版本更新提醒                                                        */
/* ------------------------------------------------------------------ */

/** 当前扩展版本；普通网页预览没有扩展清单，返回空串避免误提示 */
function getCurrentVersion() {
  if (!hasChrome) return '';
  try {
    return chrome.runtime?.getManifest?.().version || '';
  } catch {
    return '';
  }
}

/** 按“缓存版本 vs 真实当前版本”渲染顶部提醒 */
async function renderUpdateBanner() {
  const banner = $('#update-banner');
  if (!banner) return;
  const stored = await getItems(STORAGE_KEYS.updateInfo);
  const updateState = resolveUpdateState(stored[STORAGE_KEYS.updateInfo], getCurrentVersion());
  if (!updateState.show) {
    banner.hidden = true;
    return;
  }
  const text = $('#update-banner-text');
  const link = $('#update-banner-link');
  if (text) {
    text.textContent = `发现新版本 v${updateState.latestVersion}，当前 v${updateState.currentVersion}`;
  }
  if (link) link.href = updateState.pageUrl;
  banner.hidden = false;
}

/** 忽略当前提示的版本；后台记录该版本后，面板不再显示横幅 */
async function dismissUpdateBanner() {
  const banner = $('#update-banner');
  const stored = await getItems(STORAGE_KEYS.updateInfo);
  const info = stored[STORAGE_KEYS.updateInfo];
  const latest = String(info?.latestVersion || '');
  if (!latest) {
    if (banner) banner.hidden = true;
    return;
  }
  if (hasChrome && chrome.runtime?.sendMessage) {
    try {
      chrome.runtime.sendMessage(
        { type: 'rb:dismiss-update', version: latest },
        () => void chrome.runtime.lastError
      );
    } catch {
      await setItems({ [STORAGE_KEYS.updateInfo]: { ...info, dismissedVersion: latest } });
    }
  } else {
    await setItems({ [STORAGE_KEYS.updateInfo]: { ...info, dismissedVersion: latest } });
  }
  if (banner) banner.hidden = true;
}

/**
 * 面板打开时顺手补一次检查：
 * 后台 alarm 每 6 小时跑一次，浏览器长期不关时也能覆盖；
 * 这里只在缓存过期且自动检查开启时触发，避免每次打开都发请求。
 */
async function maybeRequestUpdateCheck() {
  if (!hasChrome || !chrome.runtime?.sendMessage) return;
  if (state.settings?.features?.updateCheck === false) return;
  const stored = await getItems(STORAGE_KEYS.updateInfo);
  const checkedAt = Number(stored[STORAGE_KEYS.updateInfo]?.checkedAt) || 0;
  if (Date.now() - checkedAt < UPDATE_REQUEST_STALE_MS) return;
  try {
    chrome.runtime.sendMessage({ type: 'rb:check-update' }, () => void chrome.runtime.lastError);
  } catch {
    /* 后台尚未就绪时静默忽略，下一次打开再试 */
  }
}

async function initUpdateBanner() {
  if (!$('#update-banner')) return;
  $('#update-banner-dismiss')?.addEventListener('click', () => void dismissUpdateBanner());
  await renderUpdateBanner();
  void maybeRequestUpdateCheck();
}

/* ------------------------------------------------------------------ */
/* 头部操作                                                            */
/* ------------------------------------------------------------------ */

function bindHeader() {
  // 必须包一层：直接传 openOptions 会把事件对象当成 section 传进去，
  // 结果打开的是带 #<事件对象> 锚点的新标签页，而不是复用设置页
  $('#btn-options').addEventListener('click', () => openOptions());

  // 笔记本入口：覆盖在面板上方，不打断当前标签页的筛选与滚动位置
  const notebookButton = $('#btn-notebook');
  if (notebookButton && notebook) {
    notebookButton.replaceChildren(icon('book'));
    notebookButton.addEventListener('click', () => void notebook.open());
  }

  // Cookie 快捷按钮：切到工具标签并直接打开 Cookie 子工具读取当前站点
  const cookieButton = $('#btn-cookie');
  if (cookieButton) {
    cookieButton.addEventListener('click', () => {
      switchTab('tools');
      if (toolsPanel) toolsPanel.showCookie();
    });
  }

  $('#btn-theme').addEventListener('click', async () => {
    const next = nextTheme(state.settings.theme);
    state.settings = await patchSettings((settings) => ({ ...settings, theme: next }));
    applyTheme(next);
    updateThemeButton();
    toast(`主题：${themeMeta(next).label}`, 'info', 1200);
  });

  const sideButton = $('#btn-sidepanel');
  updateSidePanelButton();
  // 监听器必须无条件绑定：hidden 只控制可见性。
  // 若把绑定放进 if (!hidden) 里，用户在设置页重新开启“侧边栏”开关后，
  // 按钮虽然重新显示了却点不动（初始化时恰好关闭过就会踩中）
  sideButton.addEventListener('click', async () => {
    try {
      const win = await chrome.windows.getCurrent();
      await chrome.sidePanel.open({ windowId: win.id });
      window.close();
    } catch {
      toast('侧边栏打开失败，请确认 Chrome 版本 ≥ 116', 'warn');
    }
  });

  const favButton = $('#btn-favorites');
  favButton.addEventListener('click', () => setFavoritesOnly(!state.favoritesOnly));
  // HTML 中该按钮是空节点，图标与文案必须由这里注入，
  // 否则头部会出现一个看不见却可点击的空白按钮（历史遗漏）
  setFavoritesOnly(state.favoritesOnly, { render: false, resetLimit: false });

  // 页脚“已隐藏 N 条 · 恢复”直达设置页的内置条目显示分区
  const hiddenLink = $('#footer-hidden');
  if (hiddenLink) hiddenLink.addEventListener('click', () => openOptions('builtin', { onlyHidden: true }));
}

/**
 * 统一设置“只看收藏”状态。
 * 图标的空心/实心星、aria-pressed、title 必须一起变，
 * 任何入口（头部按钮、空状态里的“在全部条目中搜索”）都走这里，
 * 避免出现“状态已关闭但按钮还是高亮”的两套实现。
 */
function setFavoritesOnly(value, { render = true, resetLimit = true } = {}) {
  state.favoritesOnly = Boolean(value);
  // 初始化恢复状态时不能重置已加载条数，否则用户“加载更多”之后重新打开又退回 60 条
  if (resetLimit) state.limit = 60;

  const button = $('#btn-favorites');
  if (button) {
    button.classList.toggle('is-active', state.favoritesOnly);
    button.setAttribute('aria-pressed', String(state.favoritesOnly));
    button.replaceChildren(icon(state.favoritesOnly ? 'starFilled' : 'star'));
    button.title = state.favoritesOnly ? '取消只看收藏' : '只看收藏';
    button.setAttribute('aria-label', button.title);
  }

  if (render) {
    resetContentScroll();
    renderAll();
    persistUiState();
  }
}

function updateThemeButton() {
  const button = $('#btn-theme');
  const meta = themeMeta(state.settings.theme);
  button.replaceChildren(icon(meta.icon));
  button.title = `主题：${meta.label}（点击切换）`;
  button.setAttribute('aria-label', button.title);
}

/** 设置页切换“侧边栏”开关后同步按钮可见性 */
function updateSidePanelButton() {
  const button = $('#btn-sidepanel');
  if (!button) return;
  const sidePanelAvailable = hasChrome && Boolean(chrome.sidePanel?.open);
  // 已经在侧边栏内时不再显示“打开侧边栏”按钮
  const inSidePanel = state.contextType === 'SIDE_PANEL';
  button.hidden = !sidePanelAvailable || inSidePanel || state.settings.features.sidePanel === false;
}

/**
 * 打开设置页。
 * @param {string} section 可选分区（general / cyber / ai / data / builtin / import / about）。
 *   openOptionsPage 不支持锚点，需要定位到具体分区时必须直接打开带 hash 的地址，
 *   否则用户会被丢到设置首页，还要自己再找一遍。
 */
/**
 * 打开设置页
 * @param {string} section 可选分区（general / ai / data / builtin / import / about）。
 * @param {object} [options]
 * @param {boolean} [options.onlyHidden] 进入「内置条目显示」时默认勾选“只看已隐藏”，
 *   这样从面板“已隐藏 N 条 · 恢复”跳过来就能直接看到可恢复的条目，而不是全量列表。
 */
function openOptions(section = '', { onlyHidden = false } = {}) {
  const query = onlyHidden ? '?onlyHidden=1' : '';
  if (hasChrome && chrome.runtime?.getURL) {
    const url = `${chrome.runtime.getURL('src/options/options.html')}${query}${section ? `#${section}` : ''}`;
    if (section && chrome.tabs?.create) {
      chrome.tabs.create({ url })
        .catch(() => window.open(url, '_blank', 'noopener'));
      return;
    }
    if (chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
      return;
    }
    window.open(url, '_blank', 'noopener');
    return;
  }
  window.open(`../options/options.html${query}${section ? `#${section}` : ''}`, '_blank', 'noopener');
}

/* ------------------------------------------------------------------ */
/* 搜索                                                                */
/* ------------------------------------------------------------------ */

function bindSearch() {
  const input = $('#search-input');
  const clear = $('#search-clear');

  // 快捷键徽标随平台显示（macOS 为 ⌘ K）
  const kbd = $('.rb-search .rb-kbd');
  if (kbd) kbd.textContent = SHORTCUT.searchKbd;

  const applySearch = (value) => {
    // 只在“从无搜索词变为有搜索词”时重置分类：
    // 用户已经选好平台/类型后再继续输入，不应被逐字清空
    const enteringSearch = !state.query.trim() && Boolean(value.trim());
    state.query = value;
    state.limit = 60;
    if (enteringSearch) {
      // 进入全局搜索时重置分类，避免“搜索无结果”的误解
      state.snippetCategory = 'all';
      state.payloadCategory = 'all';
    }
    resetContentScroll();
    renderAll();
    persistUiState();
  };
  const run = debounce(applySearch, 160);

  input.addEventListener('input', (event) => {
    // 清空按钮即时显隐：等 160ms 防抖再显示的话，
    // 输入完立刻想点清空会点到尚未出现的按钮，反馈明显滞后
    clear.hidden = !event.target.value;
    run(event.target.value);
  });
  input.addEventListener('keydown', (event) => {
    // 中文输入法组词时按 Esc 是“取消这次输入”，此时不应把整个搜索框清空
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      // 边输边搜有 160ms 防抖，回车应当立刻出结果，不再让用户等一拍
      event.preventDefault();
      run.cancel();
      applySearch(input.value);
      return;
    }
    if (event.key === 'Escape') {
      input.value = '';
      clear.hidden = true;
      // 必须先取消待执行防抖，否则刚清空又会被旧关键词覆盖回 state
      run.cancel();
      applySearch('');
      input.blur();
    }
  });

  clear.hidden = true;
  clear.addEventListener('click', () => {
    input.value = '';
    clear.hidden = true;
    run.cancel();
    applySearch('');
    input.focus();
  });
}

/* ------------------------------------------------------------------ */
/* 标签切换                                                            */
/* ------------------------------------------------------------------ */

function bindTabs() {
  for (const button of $$('.rb-tab')) {
    button.addEventListener('click', () => switchTab(button.dataset.tab));
  }

  // ARIA 标签页约定：焦点在标签条内时，左右方向键直接切换标签，
  // 不必先用 Tab 走出内容区再点回来。
  const tablist = $('.rb-tabs');
  tablist.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = $$('.rb-tab');
    const index = tabs.indexOf(document.activeElement);
    if (index === -1 || tabs.length < 2) return;
    event.preventDefault();

    let next = index;
    if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else next = tabs.length - 1;

    switchTab(tabs[next].dataset.tab);
    tabs[next].focus();
  });

  document.addEventListener('keydown', (event) => {
    // 弹窗/抽屉/笔记本面板打开时（条目编辑、CSRF、AI 档案表单、笔记本等）不响应全局切换快捷键，
    // 否则会在遮罩后面切换标签并夺走弹窗内的焦点。
    if (document.querySelector('.rb-overlay, .rb-note-overlay')) return;
    const mod = event.ctrlKey || event.metaKey;
    const alt = event.altKey && !mod;
    // Alt+K 是面板自己的组合；Ctrl/Cmd+K 只在真实 popup 里兼容，
    // 因为标签页 / 侧边栏中它属于浏览器的地址栏搜索，页面收不到也不该抢占
    if (event.key.toLowerCase() === 'k' && (alt || (mod && state.contextType === 'POPUP'))) {
      event.preventDefault();
      // AI / 聚合查询 / 翻译 / 工具标签下搜索栏是隐藏的，直接 focus 会静默失败；先切回语法库
      if (state.tab === 'ai' || state.tab === 'cyber' || state.tab === 'translate' || state.tab === 'tools') switchTab('snippets');
      $('#search-input').focus();
      $('#search-input').select();
    }
    // 标签切换同样改用 Alt+数字：Ctrl/Cmd+1..8 被浏览器用于切换标签页，
    // 面板里写 Ctrl+1..6 会让用户按下去时切走整个浏览器标签
    if (alt && ['1', '2', '3', '4', '5', '6'].includes(event.key)) {
      event.preventDefault();
      switchTab(['snippets', 'payloads', 'cyber', 'ai', 'translate', 'tools'][Number(event.key) - 1]);
    }
  });
}

/**
 * 每个标签各自的内容区滚动位置。
 * 三个标签共用同一个 `.rb-content` 滚动容器，切换标签时若不记录，
 * 用户从“语法库”滚动到中段、去 Payload 看一眼再回来，位置就丢了，
 * 需要重新滚动查找——与筛选导航条丢失滚动位置是同一类“操作不连续”问题。
 */
const tabScroll = { snippets: 0, payloads: 0, cyber: 0, ai: 0, translate: 0, tools: 0 };

/**
 * AI 会话区的内部滚动位置。
 * 该面板切走后会变成 display:none，浏览器会把内部容器的滚动位置归零；
 * null 表示还没测量过，首次进入时直接贴底展示最新消息。
 */
let aiScroll = null;

function switchTab(tab, { silent = false } = {}) {
  if (!TAB_IDS.includes(tab)) return;
  const content = $('.rb-content');
  const aiMessages = $('#ai-messages');

  // 用户主动切换标签时收起“复制后去查询”的提示，避免它跨页面停留
  if (state.tab !== tab && !silent) dismissCopyGuide();

  // 先记录离开标签时的纵向位置（隐藏面板后容器内容会变短，位置会被浏览器收敛）
  // 初始渲染时 state.tab 与目标一致，不属于“离开”，记录会把首次贴底覆盖成 0
  if (state.tab !== tab) {
    if (content) tabScroll[state.tab] = content.scrollTop;
    if (state.tab === 'ai' && aiMessages) aiScroll = aiMessages.scrollTop;
  }

  state.tab = tab;

  // 记住用户最后停留的标签页，供“跟随上次使用”在下次打开时恢复。
  // 初始化时的静默切换不写入，避免把恢复结果又当成用户选择。
  if (!silent) void setItems({ [STORAGE_KEYS.lastTab]: tab }).catch(() => {});

  for (const button of $$('.rb-tab')) {
    const active = button.dataset.tab === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
  }
  for (const panel of $$('.rb-panel')) {
    panel.hidden = panel.dataset.panel !== tab;
  }

  $('#searchbar').hidden = tab === 'ai' || tab === 'cyber' || tab === 'translate' || tab === 'tools';

  // 切回标签时恢复该标签上次的阅读位置（首次进入为 0）
  if (content) content.scrollTop = tabScroll[tab] || 0;
  // AI 会话区是独立滚动容器，同样需要恢复；首次进入贴底看最新回复
  if (tab === 'ai' && aiMessages) {
    aiMessages.scrollTop = aiScroll ?? aiMessages.scrollHeight;
  }
  if (tab === 'cyber') renderCyber();
  if (!silent && tab === 'ai') $('#ai-input').focus();
  if (!silent && tab === 'cyber') $('#cyber-query').focus();
  if (!silent && tab === 'translate') {
    $('#translate-input').focus();
    // 点击标签本身就是用户手势，顺手把语言模型的下载提前做掉
    prewarmTranslate();
    // 每次切进来都重新判断当前标签是否为 PDF（结果有缓存，不会重复请求）
    void refreshPageEntry();
  }
  renderFooter();
  // 切换完成后才落盘：此时滚动位置已经恢复，记录的是新标签的真实位置
  if (!silent) persistUiState();
}

/**
 * 把内容区（列表）滚回顶部。
 * 用于筛选条件变化、搜索、切换收藏过滤等“换了一批结果”的场景；
 * 翻页加载更多、切换标签时不要调用，否则会打断阅读位置。
 */
function resetContentScroll() {
  const content = $('.rb-content');
  if (content) content.scrollTop = 0;
  if (tabScroll[state.tab] !== undefined) tabScroll[state.tab] = 0;
}

/* ------------------------------------------------------------------ */
/* 面板状态持久化                                                      */
/* ------------------------------------------------------------------ */

/**
 * 需要跨面板开关保留的状态：下拉筛选、只看收藏与各标签阅读位置。
 * 搜索关键词刻意不保存——重开面板后只剩几条结果、搜索框却是空的，
 * 用户很难理解发生了什么，反而增加困惑。
 * “加载更多”的条数同样不保存：它只是本次浏览的临时进度，存下来会让每次重开面板
 * 都一次性渲染上千张卡片（数据量越大越慢），需要时再点一次“加载更多”即可。
 */
const UI_SAVE_DELAY = 120;
let uiSaveTimer = null;

function uiStateSnapshot() {
  const content = $('.rb-content');
  if (content && TAB_IDS.includes(state.tab)) tabScroll[state.tab] = content.scrollTop;
  if (state.tab === 'ai') {
    const aiMessages = $('#ai-messages');
    if (aiMessages) aiScroll = aiMessages.scrollTop;
  }
  return {
    platform: state.platform,
    snippetCategory: state.snippetCategory,
    payloadGroup: state.payloadGroup,
    payloadCategory: state.payloadCategory,
    favoritesOnly: state.favoritesOnly,
    translateEngine: state.translate.engine,
    tools: {
      activeTool: state.tools.activeTool,
      hashLookup: state.tools.hashLookup,
      lookupProvider: state.tools.lookupProvider
    },
    scroll: { ...tabScroll },
    aiScroll
  };
}

function persistUiState() {
  if (uiSaveTimer) {
    clearTimeout(uiSaveTimer);
    uiSaveTimer = null;
  }
  void setItems({ [STORAGE_KEYS.uiState]: uiStateSnapshot() }).catch(() => {});
}

function scheduleUiSave() {
  if (uiSaveTimer) clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(persistUiState, UI_SAVE_DELAY);
}

/**
 * 恢复上一次的面板状态。
 * 失效值（例如条目被隐藏后类型已不存在）不在这里判断，交给渲染时的
 * syncFilterSelect 回落，保证“下拉显示什么、筛选就用什么”。
 */
function restoreUiState(saved) {
  if (!saved || typeof saved !== 'object') return;
  const text = (value, fallback) => (typeof value === 'string' && value ? value : fallback);
  state.platform = text(saved.platform, state.platform);
  state.snippetCategory = text(saved.snippetCategory, state.snippetCategory);
  state.payloadGroup = text(saved.payloadGroup, state.payloadGroup);
  state.payloadCategory = text(saved.payloadCategory, state.payloadCategory);
  state.favoritesOnly = Boolean(saved.favoritesOnly);
  if (TRANSLATE_ENGINES.includes(saved.translateEngine)) {
    state.translate.engine = saved.translateEngine;
  }
  if (saved.tools && typeof saved.tools === 'object') {
    // 旧版本把哈希反查作为独立标签保存，这里迁移到哈希页的反查模式
    if (saved.tools.activeTool === 'lookup') {
      state.tools.activeTool = 'hash';
      state.tools.hashLookup = true;
    } else if (TOOL_IDS.includes(saved.tools.activeTool)) {
      state.tools.activeTool = saved.tools.activeTool;
      if (saved.tools.activeTool === 'hash') state.tools.hashLookup = saved.tools.hashLookup === true;
    }
    if (LOOKUP_PROVIDERS.some((provider) => provider.id === saved.tools.lookupProvider)) {
      state.tools.lookupProvider = saved.tools.lookupProvider;
    }
  }
  // 旧版本把“加载更多”的条数存进 uiState，重开面板会一次渲染上千张卡片；
  // 这里不再恢复该值（state.limit 保持默认 60），历史数据自然被忽略
  if (saved.scroll && typeof saved.scroll === 'object') {
    for (const tab of TAB_IDS) {
      const y = Number(saved.scroll[tab]);
      if (Number.isFinite(y) && y > 0) tabScroll[tab] = y;
    }
  }
  if (Number.isFinite(saved.aiScroll) && saved.aiScroll > 0) aiScroll = saved.aiScroll;
}

/**
 * 滚动时防抖保存，面板关闭或切到后台时立即落盘，
 * 避免最后一次滚动还没写入就随 popup 一起销毁。
 */
function bindUiPersistence() {
  const content = $('.rb-content');
  if (content) {
    content.addEventListener('scroll', scheduleUiSave, { passive: true });
    // scrollend 在滚动停止的那一刻补一次即时保存，比等防抖更稳
    content.addEventListener('scrollend', persistUiState, { passive: true });
  }

  const aiMessages = $('#ai-messages');
  if (aiMessages) {
    aiMessages.addEventListener('scroll', () => {
      if (state.tab !== 'ai') return;
      aiScroll = aiMessages.scrollTop;
      scheduleUiSave();
    }, { passive: true });
    aiMessages.addEventListener('scrollend', () => {
      if (state.tab === 'ai') persistUiState();
    }, { passive: true });
  }

  window.addEventListener('pagehide', persistUiState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistUiState();
  });
}

/* ------------------------------------------------------------------ */
/* 语法库                                                              */
/* ------------------------------------------------------------------ */

/**
 * 平台下拉选项数据。
 * @param {Array|null} hits 有搜索词时传入“命中项”，此时括号内改为各平台的命中数，
 *   避免“搜索有 3 条结果、下拉里仍显示 128”的错位。
 * @param {Array} pool 当前检索池（已叠加“只看收藏”），无搜索词时各平台计数从
 *   这里统计，保证下拉数字与列表条数、页脚条数三个口径完全一致。
 */
function platformOptions(hits, pool) {
  const poolKeys = state.favoritesOnly ? new Set(pool.map(itemKey)) : null;
  const recents = recentItems('snippet')
    .filter((item) => !poolKeys || poolKeys.has(itemKey(item)));
  const recentKeys = new Set(recents.map(itemKey));
  const groups = state.data.snippetGroups.map((group) => ({
    id: group.platformId,
    name: group.name,
    count: (hits || pool).filter((item) => item.platform === group.platformId).length
  }));
  // “全部平台”由 syncFilterSelect 按 allLabel 内置生成，这里只返回其后的条目
  return [
    {
      id: '__recent',
      name: '最近常用',
      count: hits ? hits.filter((item) => recentKeys.has(itemKey(item))).length : recents.length
    },
    ...groups
  ];
}

function renderSnippetFilters() {
  const select = $('#platform-select');
  const query = state.query.trim();
  // 检索池先叠加“只看收藏”，搜索命中与各平台计数都从这里统计；
  // 否则开启收藏过滤后下拉数字仍是全库数量，与列表条数对不上
  const pool = applyFavorites(state.data.snippets);
  const hits = query
    ? searchItems(pool, query, { platformMap: state.data.platformMap })
    : null;
  // 自定义数据重载后，原先选中的平台可能已不存在；syncFilterSelect 会回落到
  // “全部平台”，这里必须把返回值写回 state，否则“下拉显示全部、筛选仍是失效值”
  state.platform = syncFilterSelect(select, platformOptions(hits, pool), {
    allLabel: '全部平台',
    allCount: hits ? hits.length : pool.length,
    value: state.platform
  });

  // 分类选项必须与“搜索 + 平台 + 收藏”后的结果同源，否则数字和列表条数对不上
  const base = applyFavorites(snippetScope());
  const counts = countCategories(base);
  const categories = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ id: name, name, count }));
  const categorySelect = $('#snippet-category-select');
  // 分类同样可能因数据重载而消失，落在不存在的分类上会得到空列表
  state.snippetCategory = syncFilterSelect(categorySelect, categories, {
    allLabel: '全部分类',
    value: state.snippetCategory
  });
  // 只有一个分类时二级筛选没有意义，隐藏整个下拉（连同“分类”标签）
  categorySelect.closest('.rb-select-wrap').hidden = categories.length < 2;
}

function renderSnippets() {
  renderSnippetFilters();
  renderSnippetList();
  renderFooter();
}

function snippetBase() {
  if (state.platform === '__recent') return recentItems('snippet');
  if (state.platform === 'all') return state.data.snippets;
  return state.data.snippets.filter((item) => item.platform === state.platform);
}

/**
 * 语法库检索池：搜索词与平台筛选叠加（平台 → 搜索，而不是二选一）。
 * 搜索时如果丢掉平台筛选去搜全库，切换平台会“毫无反应”，
 * 明明选了平台却冒出其他平台的结果，属于明显的行为不一致。
 */
function snippetScope() {
  const base = snippetBase();
  if (!state.query.trim()) return base;
  return searchItems(base, state.query, { platformMap: state.data.platformMap });
}

/**
 * “只看收藏”过滤，语法库与 Payload 共用。
 * 所有计数（平台下拉、类型下拉、分类下拉、最近）都必须先过这一层，
 * 否则收藏过滤开启时数字仍是全库口径，与列表条数、页脚条数三处打架。
 */
function applyFavorites(list) {
  if (!state.favoritesOnly) return list;
  return list.filter((item) => state.favorites.has(itemKey(item)));
}

/**
 * 常用优先排序。
 * 复制次数多的条目往上排，次数相同按最近使用时间倒序；从没用过的条目保持
 * 数据文件里的原有顺序（稳定排序，不靠随机打乱）。搜索时以匹配度为准，
 * 不掺入使用次数，避免不相关条目被“用得多”顶上来。
 * 关闭 settings.ui.frequentFirst 后完全保留原有顺序。
 */
function sortByUsage(list) {
  if (!state.settings.ui.frequentFirst) return list;
  if (state.query.trim()) return list;
  if (!state.recents.length || list.length < 2) return list;

  const stats = new Map(state.recents.map((entry) => [entry.key, entry]));
  return list
    .map((item, index) => ({ item, index, stat: stats.get(itemKey(item)) }))
    .sort((a, b) => {
      const countDiff = (b.stat?.count || 0) - (a.stat?.count || 0);
      if (countDiff) return countDiff;
      const timeDiff = (b.stat?.lastUsed || 0) - (a.stat?.lastUsed || 0);
      if (timeDiff) return timeDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

function visibleSnippets() {
  return sortByUsage(applyFavorites(filterByCategory(snippetScope(), state.snippetCategory)));
}

function renderSnippetList() {
  const list = visibleSnippets();
  const holder = $('#snippet-list');
  holder.replaceChildren();

  if (!list.length) {
    holder.appendChild(emptyResult('snippet'));
    return;
  }

  const shown = list.slice(0, state.limit);
  const fragment = document.createDocumentFragment();
  for (const item of shown) fragment.appendChild(buildCard(item));
  holder.appendChild(fragment);

  if (list.length > shown.length) {
    appendLoadMore(holder, list.length - shown.length, () => {
      state.limit += 60;
      renderSnippetList();
      persistUiState();
    });
  }
}

/** 语法库两个筛选下拉：换平台时清空分类，避免“平台 A 的分类套在平台 B 上” */
function bindSnippetFilters() {
  $('#platform-select').addEventListener('change', (event) => {
    state.platform = event.target.value;
    state.snippetCategory = 'all';
    state.limit = 60;
    resetContentScroll();
    renderSnippets();
    persistUiState();
  });
  $('#snippet-category-select').addEventListener('change', (event) => {
    state.snippetCategory = event.target.value;
    state.limit = 60;
    resetContentScroll();
    renderSnippets();
    persistUiState();
  });
  $('#btn-add-snippet')?.addEventListener('click', () => quickAddItem('snippet'));
}

/**
 * 面板内就地新增条目。
 * 直接复用设置页的条目表单；提交成功后主动重载数据并重渲染，
 * 不依赖 storage 变更事件（普通网页预览没有 chrome.storage.onChanged）。
 */
async function quickAddItem(defaultKind) {
  if (!state.data) {
    toast('内置数据尚未加载完成，请稍后再试', 'warn');
    return;
  }
  const custom = await getCustom();
  openItemDialog({
    data: state.data,
    custom: custom.items || [],
    customPlatforms: custom.platforms || [],
    settings: state.settings,
    commit: async (next) => {
      const ok = Boolean(await setCustom(next));
      if (!ok) return false;
      state.data = await loadPanelData(true);
      renderAll();
      return true;
    },
    compact: true,
    defaultKind
  });
}

/** 面板内编辑自定义条目：与新增共用表单，提交后重载数据 */
async function handleEditItem(item) {
  const custom = await getCustom();
  openItemDialog({
    item,
    data: state.data,
    custom: custom.items || [],
    customPlatforms: custom.platforms || [],
    settings: state.settings,
    commit: async (next) => {
      const ok = Boolean(await setCustom(next));
      if (!ok) return false;
      state.data = await loadPanelData(true);
      renderAll();
      return true;
    },
    compact: true
  });
}

/** 面板内删除自定义条目：确认后写回 rb.custom，并移除对应收藏 */
async function handleDeleteItem(item) {
  const ok = await confirmDialog({
    title: '删除自定义条目',
    message: `确定删除「${item.title || '未命名条目'}」吗？删除后不可恢复。`,
    confirmText: '删除',
    danger: true
  });
  if (!ok) return;

  const custom = await getCustom();
  const items = (custom.items || []).filter((entry) => !(entry.id === item.id && entry.kind === item.kind));
  if (!(await setCustom({ platforms: custom.platforms || [], items }))) {
    toast('删除失败，请重试', 'danger');
    return;
  }

  // 收藏按 kind:id 记录，条目删除后同步清掉，避免收藏计数虚高
  const key = itemKey(item);
  if (state.favorites.has(key)) {
    state.favorites.delete(key);
    await setFavorites([...state.favorites]);
  }

  state.data = await loadPanelData(true);
  renderAll();
  toast('条目已删除', 'success');
}

/**
 * 面板内隐藏内置条目。
 * 只写入 rb.hidden，内置 JSON 与自定义数据都不动，设置页可随时恢复。
 * 写入串行执行：连续快速点多个眼睛图标时，后一次必须基于前一次写入后的名单，
 * 否则两次“读-改-写”并发会互相覆盖，导致只生效一条。
 */
let hiddenWriteQueue = Promise.resolve();

function handleHideItem(item) {
  const key = itemKey(item);
  const run = async () => {
    let hidden;
    try {
      hidden = await getHidden();
      if (hidden.includes(key)) return;
      await setHidden([...hidden, key]);
    } catch {
      toast('隐藏失败，请重试', 'danger');
      return;
    }

    state.data = applyHidden(state.data, [...hidden, key]);
    state.hidden = [...hidden, key];
    renderAll();
    toast(`已隐藏 ${state.hidden.length} 条，点底部「已隐藏」可恢复`, 'success');
  };
  hiddenWriteQueue = hiddenWriteQueue.then(run, run);
  return hiddenWriteQueue;
}

/* ------------------------------------------------------------------ */
/* Payload                                                             */
/* ------------------------------------------------------------------ */

function bindPayloads() {
  $('#payload-group').addEventListener('change', (event) => {
    state.payloadGroup = event.target.value;
    state.payloadCategory = 'all';
    state.limit = 60;
    resetContentScroll();
    renderPayloads();
    persistUiState();
  });
  $('#payload-category-select').addEventListener('change', (event) => {
    state.payloadCategory = event.target.value;
    state.limit = 60;
    resetContentScroll();
    renderPayloads();
    persistUiState();
  });
  $('#btn-add-payload')?.addEventListener('click', () => quickAddItem('payload'));
}

/**
 * 类型下拉。
 * @param {Array|null} hits 有搜索词时的命中项，用于把括号内的数字换成命中数，
 *   与下方分类下拉、列表条数保持同一口径。
 * @param {Array} pool 当前检索池（已叠加“只看收藏”），无搜索词时从这里统计。
 */
function renderPayloadGroupSelect(hits, pool) {
  const recentPool = applyFavorites(recentItems('payload'));
  const recentKeys = new Set(recentPool.map(itemKey));
  const recentHits = hits
    ? hits.filter((item) => recentKeys.has(itemKey(item))).length
    : recentPool.length;
  const options = [
    { id: '__recent', name: '最近常用', count: recentHits },
    ...state.data.payloadGroups.map((group) => ({
      id: group.group,
      name: group.group,
      count: (hits || pool).filter((item) => item.group === group.group).length
    }))
  ];
  // 自定义数据重载后，原先选中的类型可能已不存在，syncFilterSelect 会回落到
  // “全部类型”，返回值必须写回 state，否则下拉显示全部但筛选仍是失效值
  state.payloadGroup = syncFilterSelect($('#payload-group'), options, {
    allLabel: '全部类型',
    allCount: hits ? hits.length : pool.length,
    value: state.payloadGroup
  });
}

function payloadBase() {
  if (state.payloadGroup === '__recent') return recentItems('payload');
  if (state.payloadGroup === 'all') return state.data.payloads;
  return state.data.payloads.filter((item) => item.group === state.payloadGroup);
}

/** Payload 检索池：搜索词与类型筛选叠加，规则同 snippetScope() */
function payloadScope() {
  const base = payloadBase();
  if (!state.query.trim()) return base;
  return searchItems(base, state.query, { platformMap: state.data.platformMap });
}

function visiblePayloads() {
  return sortByUsage(applyFavorites(filterByCategory(payloadScope(), state.payloadCategory)));
}

function renderPayloads() {
  const query = state.query.trim();
  // 与语法库同规则：检索池先叠加“只看收藏”，命中数与计数都同源
  const pool = applyFavorites(state.data.payloads);
  const hits = query
    ? searchItems(pool, query, { platformMap: state.data.platformMap })
    : null;
  renderPayloadGroupSelect(hits, pool);

  // 分类选项与“搜索 + 类型 + 收藏”后的结果同源
  const counts = countCategories(applyFavorites(payloadScope()));
  const categories = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ id: name, name, count }));
  const categorySelect = $('#payload-category-select');
  // 与语法分类同规则：分类下拉失效时回落“全部分类”，返回值写回 state
  state.payloadCategory = syncFilterSelect(categorySelect, categories, {
    allLabel: '全部分类',
    value: state.payloadCategory
  });
  categorySelect.closest('.rb-select-wrap').hidden = categories.length < 2;

  const list = visiblePayloads();
  const holder = $('#payload-list');
  holder.replaceChildren();

  if (!list.length) {
    holder.appendChild(emptyResult('payload'));
    renderFooter();
    return;
  }

  const shown = list.slice(0, state.limit);
  const fragment = document.createDocumentFragment();
  for (const item of shown) fragment.appendChild(buildCard(item));
  holder.appendChild(fragment);

  if (list.length > shown.length) {
    appendLoadMore(holder, list.length - shown.length, () => {
      state.limit += 60;
      renderPayloads();
      persistUiState();
    });
  }

  renderFooter();
}

/* ------------------------------------------------------------------ */
/* 列表共用                                                            */
/* ------------------------------------------------------------------ */

function buildCard(item) {
  return itemCard(item, {
    platformMap: state.data.platformMap,
    favorite: state.favorites.has(itemKey(item)),
    showDesc: state.settings.ui.showDesc,
    showRisk: state.settings.ui.showRiskBadges,
    onCopy: handleCopy,
    // 只有条目标注了建议文件名（item.file）才出现「存为文件」，避免每张卡片都挤图标
    onDownload: item.file ? handleDownload : null,
    onToggleFavorite: handleToggleFavorite,
    // 自定义条目支持在面板内直接编辑 / 删除；内置条目只提供“隐藏”，不改数据
    onEdit: item.custom ? handleEditItem : null,
    onDelete: item.custom ? handleDeleteItem : null,
    onHide: item.custom ? null : handleHideItem,
    // CSRF 组条目多一个「从请求包生成」入口：粘贴抓包原文即可得到完整 PoC
    onCsrfGen: item.kind === 'payload' && /csrf/i.test(item.group || '') ? handleCsrfGen : null
  });
}

/**
 * 追加“加载更多”按钮（语法库与 Payload 列表共用）。
 * 点击后列表会整体重建，原按钮被替换，焦点会掉到 body；
 * 这里在重建后把焦点交还给新的“加载更多”（已加载完则交给最后一张卡片的复制按钮），
 * 键盘用户可以连续按 Enter 继续翻页，不必从头 Tab 一遍。
 */
function appendLoadMore(holder, remaining, onMore) {
  const more = el('button', {
    className: 'rb-btn rb-btn--ghost rb-load-more',
    text: `加载更多（剩余 ${remaining} 条）`,
    attrs: { type: 'button' }
  });
  more.addEventListener('click', () => {
    onMore();
    const target = holder.querySelector('.rb-load-more')
      || holder.querySelector('.rb-card:last-child .rb-btn--primary');
    target?.focus({ preventScroll: true });
  });
  holder.appendChild(more);
}

/** 空状态里的多个出口横向排列；只有一个按钮时直接返回该按钮 */
function emptyActions(...buttons) {
  const list = buttons.filter(Boolean);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  return el('div', { className: 'rb-empty-actions' }, list);
}

/**
 * 另一类条目在当前搜索词下的命中数。
 * 搜索栏是语法库与 Payload 共用的，但结果按标签页分开；
 * 在语法库搜 “xss” 却只提示“没有入口”，用户很难想到要去 Payload 标签再看一眼。
 */
function otherKindHits(kind) {
  const query = state.query.trim();
  if (!query || !state.data) return 0;
  const pool = applyFavorites(kind === 'snippet' ? state.data.payloads : state.data.snippets);
  return searchItems(pool, query, { platformMap: state.data.platformMap }).length;
}

/**
 * 跳到另一类条目查看同一关键词。
 * 目标标签可能还挂着上一轮的窄筛选（例如 Payload 停在某个类型），
 * 必须一并放宽，否则提示的命中数到了那边仍然是 0 条。
 */
function openOtherKind(kind, count) {
  const target = kind === 'snippet' ? 'payloads' : 'snippets';
  state.limit = 60;
  if (target === 'payloads') {
    state.payloadGroup = 'all';
    state.payloadCategory = 'all';
  } else {
    state.platform = 'all';
    state.snippetCategory = 'all';
  }
  switchTab(target);
  renderAll();
  resetContentScroll();
  persistUiState();
  // 触发跳转的按钮随空状态一起被销毁，焦点会掉到 body；
  // 交给目标列表第一张卡片的复制按钮，键盘用户能直接继续操作
  const holder = $(target === 'payloads' ? '#payload-list' : '#snippet-list');
  const firstAction = holder?.querySelector('.rb-card .rb-btn--primary');
  firstAction?.focus({ preventScroll: true });
  toast(`已切到${target === 'payloads' ? ' Payload' : '语法库'}，共 ${count} 条匹配`, 'info', 1800);
}

/** 生成“去另一类条目看看”的按钮，文案带上真实命中数 */
function viewOtherKindButton(kind, count, ghost = false) {
  const label = kind === 'snippet' ? 'Payload' : '语法库';
  const button = el('button', {
    className: `rb-btn ${ghost ? 'rb-btn--ghost' : 'rb-btn--primary'} rb-btn--sm`,
    text: `在 ${label} 中查看 ${count} 条`,
    attrs: { type: 'button' }
  });
  button.addEventListener('click', () => openOtherKind(kind, count));
  return button;
}

/** 把某个列表的筛选重置为全库范围，供空状态里的“放宽搜索”复用 */
function widenFiltersFor(kind) {
  if (kind === 'payload') {
    state.payloadGroup = 'all';
    state.payloadCategory = 'all';
  } else {
    state.platform = 'all';
    state.snippetCategory = 'all';
  }
}

function emptyResult(kind) {
  const query = state.query.trim();

  if (state.favoritesOnly) {
    if (!state.favorites.size) {
      const browse = el('button', {
        className: 'rb-btn rb-btn--primary rb-btn--sm',
        text: '浏览全部条目',
        attrs: { type: 'button' }
      });
      browse.addEventListener('click', () => setFavoritesOnly(false));
      return emptyState({
        iconName: 'star',
        title: '还没有收藏',
        desc: '点击条目右上角的星标即可收藏，常用语法会在所有设备本地保留。',
        action: browse
      });
    }

    // 收藏 + 搜索叠加时，列表为空说明“收藏里没有关键词”，
    // 只提示切换筛选等于让用户逐个平台猜，必须给一个明确的放宽动作
    if (query) {
      const otherCount = otherKindHits(kind);
      const widen = el('button', {
        className: `rb-btn rb-btn--sm ${otherCount ? 'rb-btn--ghost' : 'rb-btn--primary'}`,
        text: '在全部条目中搜索',
        attrs: { type: 'button' }
      });
      // 除了关闭“只看收藏”，还要清掉平台/分类，否则叠加筛选后点一次仍然为空
      widen.addEventListener('click', () => {
        setFavoritesOnly(false, { render: false });
        widenFiltersFor(kind);
        resetContentScroll();
        renderAll();
        persistUiState();
      });
      return emptyState({
        iconName: 'star',
        title: '收藏中没有匹配',
        desc: `“${query}”在收藏范围内没有命中，可放开到全部条目再试。`,
        action: emptyActions(
          otherCount ? viewOtherKindButton(kind, otherCount) : null,
          widen
        )
      });
    }

    const showAll = el('button', {
      className: 'rb-btn rb-btn--primary rb-btn--sm',
      text: '关闭“只看收藏”',
      attrs: { type: 'button' }
    });
    showAll.addEventListener('click', () => setFavoritesOnly(false));
    return emptyState({
      iconName: 'star',
      title: '当前筛选下没有收藏',
      desc: '收藏的条目可能在其他平台或分类，试试切换筛选条件，或关闭“只看收藏”。',
      action: showAll
    });
  }

  if (query) {
    const narrowed = kind === 'payload'
      ? state.payloadGroup !== 'all' || state.payloadCategory !== 'all'
      : state.platform !== 'all' || state.snippetCategory !== 'all';

    // 搜索是在已选平台/类型内执行的，没有命中时最该给的是“放宽范围”，
    // 而不是让用户自己意识到要先去点“全部平台”。
    if (narrowed) {
      const scopeName = kind === 'payload'
        ? (state.payloadGroup === '__recent' ? '最近常用' : state.payloadGroup)
        : (state.platform === '__recent'
          ? '最近常用'
          : state.data.platformMap.get(state.platform)?.name || '当前平台');
      const widen = el('button', {
        className: 'rb-btn rb-btn--primary rb-btn--sm',
        text: '在全库中搜索',
        attrs: { type: 'button' }
      });
      widen.addEventListener('click', () => {
        state.limit = 60;
        widenFiltersFor(kind);
        resetContentScroll();
        if (kind === 'payload') renderPayloads();
        else renderSnippets();
        persistUiState();
      });
      const otherCount = otherKindHits(kind);
      return emptyState({
        iconName: 'search',
        title: `「${scopeName}」中没有匹配`,
        desc: otherCount
          ? `“${query}”在${scopeName}范围内没有命中，另一类条目里还有 ${otherCount} 条匹配。`
          : `“${query}”在${scopeName}范围内没有命中，可放宽到全库再试，或换个关键词。`,
        action: emptyActions(widen, otherCount ? viewOtherKindButton(kind, otherCount, true) : null)
      });
    }

    const otherCount = otherKindHits(kind);
    const action = el('button', {
      className: `rb-btn rb-btn--sm ${otherCount ? 'rb-btn--ghost' : 'rb-btn--primary'}`,
      text: '用 AI 生成',
      attrs: { type: 'button' }
    });
    action.addEventListener('click', () => {
      switchTab('ai');
      const input = $('#ai-input');
      input.value = `帮我生成与“${query}”相关的语法或 Payload`;
      input.focus();
      input.dispatchEvent(new Event('input'));
    });
    return emptyState({
      iconName: 'search',
      title: '没有匹配的条目',
      desc: otherCount
        ? `当前标签没有命中，另一类条目里还有 ${otherCount} 条，可直接过去查看。`
        : `换个关键词试试，或使用 AI 助手生成“${query}”对应的语法。`,
      action: emptyActions(otherCount ? viewOtherKindButton(kind, otherCount) : null, action)
    });
  }

  // “最近”为空与平台/分类为空是两种场景，文案要分开，避免误导
  const recentEmpty = kind === 'payload'
    ? state.payloadGroup === '__recent'
    : state.platform === '__recent';
  if (recentEmpty) {
    return emptyState({
      iconName: kind === 'payload' ? 'shield' : 'book',
      title: '还没有最近使用',
      desc: '复制任意条目后会自动出现在这里，复制次数越多排名越靠前。'
    });
  }

  if (kind === 'payload') {
    const canWiden = state.payloadGroup !== 'all' || state.payloadCategory !== 'all';
    const widen = canWiden
      ? el('button', {
        className: 'rb-btn rb-btn--primary rb-btn--sm',
        text: '查看全部 Payload',
        attrs: { type: 'button' }
      })
      : null;
    widen?.addEventListener('click', () => {
      widenFiltersFor('payload');
      renderPayloads();
      persistUiState();
    });
    return emptyState({
      iconName: 'shield',
      title: state.payloadCategory === 'all' ? '该类型暂无 Payload' : '该分类暂无 Payload',
      desc: '可以在设置页添加自定义条目，或检查是否有条目被隐藏、筛选条件是否过窄。',
      action: widen
    });
  }

  const canWiden = state.platform !== 'all' || state.snippetCategory !== 'all';
  const widen = canWiden
    ? el('button', {
      className: 'rb-btn rb-btn--primary rb-btn--sm',
      text: '查看全部语法',
      attrs: { type: 'button' }
    })
    : null;
  widen?.addEventListener('click', () => {
    widenFiltersFor('snippet');
    renderSnippets();
    persistUiState();
  });
  return emptyState({
    iconName: 'book',
    title: state.snippetCategory === 'all' ? '该平台暂无语法' : '该分类暂无语法',
    desc: '可以在设置页添加自定义条目，或检查是否有条目被隐藏、筛选条件是否过窄。',
    action: widen
  });
}

async function handleCopy(item) {
  const ok = await copyWithVariables(item, {
    settings: state.settings,
    variables: state.variables,
    // 变量记忆失败不应该影响这次复制结果与后续提示
    onRemember: async (filled) => {
      state.variables = { ...state.variables, ...filled };
      try {
        await setVariables(state.variables);
      } catch {
        /* 忽略：仅影响下次自动填充 */
      }
    }
  });
  if (!ok) return;

  try {
    await rememberRecent(item);
  } catch {
    /* 最近使用写入失败不阻断复制反馈 */
  }

  // 复制语法后提供“一站式查询”入口；提示出现时暂不自动关闭弹窗，
  // 否则用户还没来得及点击就被关掉了
  const showGuide = maybeShowCopyGuide(item);
  if (state.isPopup && state.settings.ui.closeAfterCopy && !showGuide) {
    setTimeout(() => window.close(), 520);
  }
}

/**
 * 「存为文件」：与复制共用同一套变量填写流程，填完直接下载成可上传的成品文件。
 * 不触发 closeAfterCopy —— 用户通常要连续取多个样本，留在面板里更方便；
 * 变量同样会记忆，避免同一个域名反复输入。
 */
async function handleDownload(item) {
  const ok = await downloadWithVariables(item, {
    variables: state.variables,
    onRemember: async (filled) => {
      state.variables = { ...state.variables, ...filled };
      try {
        await setVariables(state.variables);
      } catch {
        /* 忽略：仅影响下次自动填充 */
      }
    }
  });
  if (!ok) return;
  try {
    await rememberRecent(item);
  } catch {
    /* 最近使用写入失败不阻断下载 */
  }
}

/** 打开 CSRF 生成弹窗；与卡片里的模板内容无关，单独一条抓包请求即可生成 */
function handleCsrfGen() {
  openCsrfGeneratorDialog();
}

async function handleToggleFavorite(item) {
  const key = itemKey(item);
  const wasFavorite = state.favorites.has(key);
  if (wasFavorite) state.favorites.delete(key);
  else state.favorites.add(key);
  try {
    await setFavorites(Array.from(state.favorites));
  } catch {
    // 写入失败时回滚内存状态，避免界面星标与实际存储不一致
    if (wasFavorite) state.favorites.add(key);
    else state.favorites.delete(key);
    toast('收藏失败，请重试', 'danger');
    return;
  }

  if (state.favoritesOnly) {
    renderAll();
    // 取消收藏后卡片会被整张移除，焦点若还留在已删除的节点上就会掉到 body，
    // 键盘用户得重新 Tab 很多次才能回到列表。这里主动把焦点交给
    // 重新渲染后的第一个星标按钮；列表空了则回到头部“只看收藏”按钮
    // 用 data-action 精确定位星标：操作区里还有「存为文件」按钮，不能靠「第一个 ghost」猜
    const target = document.querySelector('.rb-panel:not([hidden]) .rb-card-actions [data-action="favorite"]')
      || $('#btn-favorites');
    target?.focus({ preventScroll: true });
    return;
  }

  updateFavoriteButton(key);
}

function updateFavoriteButton(key) {
  const card = document.querySelector(`.rb-card[data-key="${cssEscape(key)}"]`);
  if (!card) return;
  // 只取卡片操作区的星标，避免命中卡片内其他 ghost 按钮（如「存为文件」）
  const button = card.querySelector('.rb-card-actions [data-action="favorite"]');
  if (!button) return;
  const favorite = state.favorites.has(key);
  button.classList.toggle('is-favorite', favorite);
  button.replaceChildren(icon(favorite ? 'starFilled' : 'star'));
  button.title = favorite ? '取消收藏' : '收藏';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-pressed', String(favorite));
}

/** CSS 属性选择器转义，避免条目 ID 中的特殊字符破坏选择器 */
function cssEscape(value) {
  if (window.CSS?.escape) return window.CSS.escape(value);
  return String(value).replace(/["\\]/g, '\\$&');
}

async function rememberRecent(item) {
  const key = itemKey(item);
  const now = Date.now();
  const entry = state.recents.find((record) => record.key === key);
  if (entry) {
    // 命中已有记录：次数累加，刷新最近使用时间，复制越多的条目排名越靠前
    entry.count += 1;
    entry.lastUsed = now;
  } else {
    state.recents.push({ key, count: 1, lastUsed: now });
  }
  state.recents.sort(compareRecents);
  state.recents = state.recents.slice(0, Math.max(5, Number(state.settings.ui.recentsLimit) || 20));
  await setRecents(state.recents);
  syncRecentOption(item.kind);
}

/**
 * 复制后只更新“最近”选项的条数。
 * 不重跑 renderSnippetFilters：整块重建会打断正在进行的操作，
 * 也会让列表滚动位置变化。Payload 的“最近使用”由列表渲染自然收敛。
 */
function syncRecentOption(kind) {
  if (kind !== 'snippet') return;
  // 搜索中下拉里显示的是“命中数”而非全库数量，这里直接跳过，
  // 下一次渲染会按新的最近列表重新计算，避免把命中数覆盖成总数。
  if (state.query.trim()) return;
  const select = $('#platform-select');
  const option = select.querySelector('option[value="__recent"]');
  if (!option) return;
  option.textContent = `最近常用（${recentCount('snippet')}）`;
  // 选项文本已手动更新，清掉签名让下一次渲染重建一次，
  // 避免签名与实际选项内容不同步（否则会被误判为“无需更新”）
  delete select.dataset.optionSignature;
}

function recentCount(kind) {
  // 开启“只看收藏”时，最近入口的计数同样只统计收藏项
  return applyFavorites(recentItems(kind)).length;
}

function recentItems(kind) {
  const map = new Map();
  for (const item of [...state.data.snippets, ...state.data.payloads]) {
    map.set(itemKey(item), item);
  }
  const list = state.recents
    .map((entry) => map.get(entry.key))
    .filter((item) => item && item.kind === kind);
  return Array.from(new Map(list.map((item) => [itemKey(item), item])).values());
}

/* ------------------------------------------------------------------ */
/* 聚合查询                                                            */
/* ------------------------------------------------------------------ */

function cyberProviderConfigured(providerId) {
  return Boolean(String(state.settings?.search?.providers?.[providerId]?.apiKey || '').trim());
}

function cyberSelectedProviders() {
  return SEARCH_PROVIDERS.filter((provider) => state.cyber.providers.includes(provider.id));
}

function formatCyberCount(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toLocaleString('zh-CN') : '0';
}

/** 与后台通信：后台统一读取密钥并发起请求，面板不接触 Key 值 */
function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    if (!hasChrome || !chrome.runtime?.sendMessage) {
      reject(new Error('聚合查询需要在扩展环境中运行'));
      return;
    }
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message || '后台通信失败'));
        return;
      }
      resolve(response);
    });
  });
}

function bindCyber() {
  const form = $('#cyber-form');
  const input = $('#cyber-query');
  const pickerButton = $('#cyber-providers-btn');
  if (!form || !input || !pickerButton) return;

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void runCyberSearch({ page: 1 });
  });

  input.addEventListener('input', () => {
    state.cyber.query = input.value;
    updateCyberControls();
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void runCyberSearch({ page: 1 });
    }
  });

  $('#cyber-page-size').addEventListener('change', (event) => {
    const size = SEARCH_PAGE_SIZES.includes(Number(event.target.value))
      ? Number(event.target.value)
      : 20;
    state.cyber.pageSize = size;
    patchSettings((draft) => {
      draft.search.pageSize = size;
      return draft;
    }).then((settings) => {
      state.settings = settings;
    }).catch(() => {});
  });

  pickerButton.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleCyberPicker();
  });

  const providerSelect = $('#cyber-provider-select');
  if (providerSelect) {
    providerSelect.addEventListener('change', (event) => {
      const id = String(event.target.value || '');
      if (!SEARCH_PROVIDERS.some((provider) => provider.id === id)) return;
      state.cyber.providers = [id];
      persistCyberProviders();
      updateCyberControls();
    });
  }

  const modeButton = $('#cyber-mode-btn');
  if (modeButton) {
    modeButton.addEventListener('click', () => setCyberMode(!state.cyber.multi));
  }

  const copyAllButton = $('#cyber-copy-all');
  if (copyAllButton) copyAllButton.addEventListener('click', () => { void copyAllCyberItems(); });

  const exportButton = $('#cyber-export');
  if (exportButton) exportButton.addEventListener('click', () => exportCyberResults());

  // 筛选入口在结果区，和「查询」按钮分开：它不发起请求，只处理已加载的结果
  const filterButton = $('#cyber-filter-open');
  if (filterButton) filterButton.addEventListener('click', () => openCyberFilterDialog());

  const filterClear = $('#cyber-filter-clear');
  if (filterClear) filterClear.addEventListener('click', () => clearCyberFilter(true));

  // 点击选择面板外部时收起；选择面板本身不关闭，方便连续勾选多个平台
  document.addEventListener('click', (event) => {
    if (!state.cyber.pickerOpen) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('.rb-cyber-picker')) return;
    toggleCyberPicker(false);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !state.cyber.pickerOpen) return;
    // 上层弹窗或笔记本打开时，Esc 属于最上层界面，不能顺手关掉背后的平台选择面板
    if (document.querySelector('.rb-overlay, .rb-note-overlay')) return;
    toggleCyberPicker(false);
    pickerButton.focus();
  });

  updateCyberControls();
}

function toggleCyberPicker(force) {
  // 单选模式没有复选框面板，避免按钮误开空浮层
  if (!state.cyber.multi) return;
  const open = typeof force === 'boolean' ? force : !state.cyber.pickerOpen;
  state.cyber.pickerOpen = open;
  const pop = $('#cyber-providers-pop');
  const button = $('#cyber-providers-btn');
  if (!pop || !button) return;
  if (open) renderCyberPicker();
  pop.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}

/**
 * 切换单选 / 多选模式。
 * 单选是常用场景（大多数人只配了一两个平台），多选才展开复选框面板；
 * 切回单选时保留排序后的第一个平台，保证状态始终有效。
 */
function setCyberMode(multi) {
  state.cyber.multi = Boolean(multi);
  if (!state.cyber.multi) {
    const first = cyberSelectedProviders()[0] || SEARCH_PROVIDERS[0];
    state.cyber.providers = [first.id];
    persistCyberProviders();

    // 单选模式下复选框浮层必须收起
    state.cyber.pickerOpen = false;
    const pop = $('#cyber-providers-pop');
    const button = $('#cyber-providers-btn');
    if (pop) pop.hidden = true;
    if (button) button.setAttribute('aria-expanded', 'false');
  }
  updateCyberControls();
  // 底部提示同时反映“单平台 / 已选 N 个平台”
  renderFooter();
}

/** 单选下拉：选项标注是否已配置 Key，配置状态变化时才重建 */
function syncCyberProviderSelect(selected) {
  const select = $('#cyber-provider-select');
  if (!select) return;

  const signature = SEARCH_PROVIDERS
    .map((provider) => `${provider.id}:${cyberProviderConfigured(provider.id) ? 1 : 0}`)
    .join(',');
  if (select.dataset.signature !== signature) {
    select.replaceChildren(...SEARCH_PROVIDERS.map((provider) => el('option', {
      attrs: { value: provider.id },
      text: cyberProviderConfigured(provider.id)
        ? provider.name
        : `${provider.name} · 未配置`
    })));
    select.dataset.signature = signature;
  }

  const current = selected[0]?.id || SEARCH_PROVIDERS[0].id;
  if (select.value !== current) select.value = current;
  select.disabled = state.cyber.loading;
  select.hidden = state.cyber.multi;
}

function renderCyberPicker() {
  const pop = $('#cyber-providers-pop');
  if (!pop) return;

  const rows = SEARCH_PROVIDERS.map((provider) => {
    const checkbox = el('input', {
      attrs: { type: 'checkbox', value: provider.id, 'aria-label': provider.name }
    });
    checkbox.checked = state.cyber.providers.includes(provider.id);
    checkbox.addEventListener('change', () => {
      updateCyberProviderSelection(provider.id, checkbox.checked);
      checkbox.checked = state.cyber.providers.includes(provider.id);
    });

    const stateNode = el('span', {
      className: `rb-cyber-option-state${cyberProviderConfigured(provider.id) ? '' : ' is-missing'}`,
      text: cyberProviderConfigured(provider.id) ? '已配置' : '未配置',
      dataset: { provider: provider.id }
    });

    const row = el('label', { className: 'rb-cyber-option' }, [
      checkbox,
      el('span', {
        className: 'rb-cyber-dot',
        style: { '--rb-dot-color': provider.color }
      }),
      el('span', { className: 'rb-cyber-option-main' }, [
        el('span', { className: 'rb-cyber-option-name', text: provider.name }),
        el('span', { className: 'rb-cyber-option-sub', text: provider.vendor })
      ]),
      stateNode
    ]);
    return row;
  });

  pop.replaceChildren(...rows);
}

function updateCyberProviderSelection(providerId, checked) {
  if (checked) {
    if (!state.cyber.providers.includes(providerId)) state.cyber.providers.push(providerId);
  } else {
    state.cyber.providers = state.cyber.providers.filter((id) => id !== providerId);
    if (!state.cyber.providers.length) {
      // 至少保留一个平台，否则查询按钮会变成永远无效的空操作
      state.cyber.providers = [providerId];
      toast('至少保留一个查询平台', 'warn');
    }
  }
  state.cyber.providers = SEARCH_PROVIDERS
    .map((provider) => provider.id)
    .filter((id) => state.cyber.providers.includes(id));
  persistCyberProviders();
  updateCyberControls();
  renderFooter();
}

function persistCyberProviders() {
  const list = [...state.cyber.providers];
  patchSettings((draft) => {
    draft.search.lastProviders = list;
    return draft;
  }).then((settings) => {
    state.settings = settings;
  }).catch(() => {});
}

function updateCyberControls() {
  const selected = cyberSelectedProviders();
  const text = $('#cyber-providers-text');
  if (text) {
    text.textContent = selected.length > 2
      ? `${selected.slice(0, 2).map((provider) => provider.name).join('、')} 等 ${selected.length} 个`
      : selected.map((provider) => provider.name).join('、') || '选择平台';
  }

  const input = $('#cyber-query');
  if (input) input.placeholder = selected[0]?.placeholder || 'domain="example.com"';

  const size = $('#cyber-page-size');
  if (size) {
    size.value = String(state.cyber.pageSize);
    size.disabled = state.cyber.loading;
  }

  const picker = $('#cyber-providers-btn');
  if (picker) {
    picker.disabled = state.cyber.loading;
    picker.hidden = !state.cyber.multi;
  }

  const modeButton = $('#cyber-mode-btn');
  if (modeButton) {
    // 按钮显示“当前状态”而不是“点击后会变成什么”：截图里有用户把「单选」误读成
    // 只查了一个平台，实际两个平台都发了请求。改成状态文案后不再产生歧义。
    modeButton.textContent = state.cyber.multi ? '多平台' : '单平台';
    modeButton.setAttribute('aria-pressed', String(state.cyber.multi));
    modeButton.title = state.cyber.multi
      ? '当前为多选：可同时查询多个平台，点击切换为单平台'
      : '当前为单平台；点击切换为多选，可同时查询多个平台';
    modeButton.disabled = state.cyber.loading;
  }

  syncCyberProviderSelect(selected);

  const submit = $('#cyber-submit');
  if (submit) {
    submit.disabled = state.cyber.loading
      || !selected.length
      || !String(input?.value || '').trim()
      || state.settings?.search?.enabled === false;
  }

  // 配置状态徽标随设置页保存的 Key 实时更新，不必等到下次打开下拉
  for (const node of $$('#cyber-providers-pop [data-provider]')) {
    const configured = cyberProviderConfigured(node.dataset.provider);
    node.textContent = configured ? '已配置' : '未配置';
    node.classList.toggle('is-missing', !configured);
  }
}

function renderCyberNotice() {
  const holder = $('#cyber-notice');
  if (!holder) return;

  const disabled = state.settings?.search?.enabled === false;
  const configured = SEARCH_PROVIDERS.filter((provider) => cyberProviderConfigured(provider.id)).length;
  let text = '';
  if (disabled) {
    text = '聚合查询已在设置中关闭，当前不会向任何平台发起请求。';
  } else if (!configured) {
    text = '尚未配置测绘平台 API Key。前往设置填入密钥后，即可在这里直接搜索资产。';
  }

  holder.hidden = !text;
  if (!text) {
    holder.replaceChildren();
    return;
  }

  const action = el('button', {
    className: 'rb-btn rb-btn--primary rb-btn--sm',
    text: disabled ? '去开启' : '去配置',
    attrs: { type: 'button' }
  });
  action.addEventListener('click', () => openOptions('cyber'));

  holder.replaceChildren(
    el('span', { className: 'rb-cyber-notice-text', text }),
    action
  );
}

function renderCyberStatus() {
  const node = $('#cyber-status');
  if (!node) return;

  const count = cyberSelectedProviders().length;
  if (state.cyber.loading) {
    node.dataset.state = 'loading';
    node.textContent = `正在查询 ${count} 个平台，请稍候…`;
    return;
  }

  const data = state.cyber.results;
  if (!data) {
    node.dataset.state = '';
    node.textContent = state.cyber.providers.some((id) => cyberProviderConfigured(id))
      ? '输入语法后开始查询，可同时检索多个平台。'
      : '';
    return;
  }

  if (data.error) {
    node.dataset.state = 'error';
    node.textContent = data.error;
    return;
  }

  node.dataset.state = '';
  const groups = Array.isArray(data.results) ? data.results : [];
  const success = groups.filter((group) => group.ok);
  const failed = groups.length - success.length;
  const summary = success.map((group) => {
    const provider = getSearchProvider(group.provider);
    return `${provider?.name || group.provider} ${formatCyberCount(group.total)} 条`;
  });
  const prefix = state.cyber.restored ? `上次查询（${formatSessionStamp(state.cyber.savedAt)}）：` : '查询完成：';
  node.textContent = `${summary.length ? `${prefix}${summary.join(' · ')}` : `${prefix}没有平台返回结果`}${
    failed ? ` · ${failed} 个平台失败` : ''
  }`;
}

async function runCyberSearch({ page = 1, providers: onlyProviders = null, query: queryOverride = null } = {}) {
  if (state.cyber.loading) return;

  const input = $('#cyber-query');
  const query = String(queryOverride ?? input?.value ?? '').trim();
  if (!query) {
    toast('请输入查询语法', 'warn');
    input?.focus();
    return;
  }
  if (state.settings?.search?.enabled === false) {
    toast('聚合查询已在设置中关闭', 'warn');
    return;
  }

  const providers = (onlyProviders || state.cyber.providers)
    .filter((id) => SEARCH_PROVIDERS.some((provider) => provider.id === id));
  if (!providers.length) {
    toast('请至少选择一个查询平台', 'warn');
    return;
  }

  // 单个平台重试时保留其他平台的结果，避免整页闪烁并重复消耗其他平台的额度
  const mergeResults = Boolean(onlyProviders) && Array.isArray(state.cyber.results?.results);

  state.cyber.query = query;
  state.cyber.page = Math.max(1, Number(page) || 1);
  state.cyber.loading = true;
  // 新一轮查询会整体换掉结果，旧筛选条件不再适用（本地导入的 JSON 保留）
  if (!mergeResults) resetCyberFilterState();
  if (!mergeResults) state.cyber.results = null;
  renderCyber();

  try {
    const response = await sendRuntimeMessage({
      type: 'rb:cyber-search',
      query,
      providers,
      page: state.cyber.page,
      size: state.cyber.pageSize
    });
    if (!response || response.ok === false) {
      throw new Error(response?.error || '查询失败');
    }
    if (mergeResults) {
      const providerIds = new Set(providers);
      const rest = state.cyber.results.results.filter((group) => !providerIds.has(group.provider));
      state.cyber.results = {
        ...state.cyber.results,
        ...response,
        results: [...rest, ...(response.results || [])]
      };
    } else {
      state.cyber.results = response;
    }
    state.cyber.page = response.page || state.cyber.page;
    if (response.size) state.cyber.pageSize = response.size;
    state.cyber.restored = false;
    // 落一份快照：popup 关闭后重新打开仍能看到这批结果，不必重复查询
    void saveCyberSession();
  } catch (error) {
    if (mergeResults) {
      // 重试失败只标记该平台，已有结果保持可读
      state.cyber.results = {
        ...state.cyber.results,
        results: state.cyber.results.results.map((group) => (
          providers.includes(group.provider)
            ? { ...group, ok: false, error: error?.message || '查询失败，请稍后重试' }
            : group
        ))
      };
    } else {
      state.cyber.results = {
        error: error?.message || '查询失败，请稍后重试',
        results: []
      };
    }
  } finally {
    state.cyber.loading = false;
    renderCyber();
    const holder = $('#cyber-results');
    if (holder) holder.scrollTop = 0;
  }
}

/** 把会话快照套用到当前状态（语法、平台、页码、结果） */
function applyCyberSession(session) {
  if (!session) return;
  const providers = session.providers.filter((id) => SEARCH_PROVIDERS.some((provider) => provider.id === id));
  if (!providers.length) return;
  state.cyber.query = session.query;
  state.cyber.providers = providers;
  state.cyber.multi = providers.length > 1;
  state.cyber.page = session.page || 1;
  if (SEARCH_PAGE_SIZES.includes(session.pageSize)) state.cyber.pageSize = session.pageSize;
  state.cyber.savedAt = session.savedAt || 0;

  const input = $('#cyber-query');
  if (input) input.value = session.query;

  if (session.results?.length) {
    state.cyber.results = {
      ok: true,
      page: state.cyber.page,
      size: state.cyber.pageSize,
      results: session.results
    };
    state.cyber.restored = true;
  }
}

/** 保存当前查询快照；失败时静默（不影响查询结果展示） */
async function saveCyberSession() {
  const data = state.cyber.results;
  if (!data || data.error) return;
  try {
    const saved = await setCyberSession({
      query: state.cyber.query,
      providers: state.cyber.providers,
      page: state.cyber.page,
      pageSize: state.cyber.pageSize,
      results: Array.isArray(data.results) ? data.results : [],
      savedAt: Date.now()
    });
    if (saved) state.cyber.savedAt = saved.savedAt;
  } catch {
    /* 存储失败不影响本次查询 */
  }
}

/** 两位补零，时间标注与导出文件名共用 */
const pad2 = (value) => String(value).padStart(2, '0');

/** “MM-DD HH:mm”时间戳，用于标注恢复的结果来自上次查询 */
function formatSessionStamp(time) {
  const date = new Date(Number(time) || Date.now());
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function renderCyber() {
  updateCyberControls();
  updateCyberActions();
  updateCyberFilterBar();
  renderCyberNotice();
  // 面板隐藏时不必重建结果 DOM：语法库每次输入都会触发 renderAll，
  // 无谓地重建几十条结果会让输入变卡
  if (state.tab !== 'cyber') return;
  renderCyberStatus();
  renderCyberResults();
  renderCyberPager();
}

/** 结果批量操作（复制全部 / 导出）只在有成功条目时出现 */
function updateCyberActions() {
  const holder = $('#cyber-actions');
  if (!holder) return;
  holder.hidden = !cyberHasItems();
}

/**
 * 当前可参与筛选的全部条目：平台返回的结果 + 本地导入的 JSON。
 * 顺序保持平台分组顺序，本地导入排在最后。
 */
function cyberResultItems() {
  const groups = state.cyber.results?.results;
  const items = [];
  if (Array.isArray(groups)) {
    for (const group of groups) {
      if (!group?.ok || !Array.isArray(group.items)) continue;
      for (const item of group.items) {
        if (item) items.push(item);
      }
    }
  }
  for (const item of state.cyber.localItems) {
    if (item) items.push(item);
  }
  return items;
}

/** 本地导入的条目单独成组，避免和平台返回的结果混在一起 */
function cyberLocalGroup() {
  if (!state.cyber.localItems.length) return null;
  return {
    provider: 'local',
    name: '本地 JSON',
    ok: true,
    total: state.cyber.localItems.length,
    items: state.cyber.localItems,
    local: true
  };
}

/** 展示与导出用的分组：平台分组 + 本地导入分组 */
function cyberDisplayGroups() {
  const groups = Array.isArray(state.cyber.results?.results) ? state.cyber.results.results.slice() : [];
  const local = cyberLocalGroup();
  if (local) groups.push(local);
  return groups;
}

/**
 * 应用当前筛选条件，返回可见条目。
 * 没有筛选条件时 result 为 null，调用方按“未筛选”处理。
 */
function cyberVisibleItems() {
  const all = cyberResultItems();
  const filter = state.cyber.filter;
  if (!filter?.active) return { items: all, result: null };
  const result = filterItems(all, {
    conditions: filter.conditions,
    batch: filter.batch,
    imageHashes: filter.images.map((image) => image.hash),
    imageMode: filter.imageMode
  });
  return { items: result.items, result };
}

/** 当前结果里成功平台的全部条目（已应用筛选，未去重） */
function collectCyberItems() {
  return cyberVisibleItems().items;
}

function cyberHasItems() {
  if (state.cyber.loading) return false;
  const data = state.cyber.results;
  if (!data || data.error) return false;
  return collectCyberItems().length > 0;
}

/** 资产地址：优先页面地址，其次 IP:端口 */
function cyberItemAddress(item) {
  return item?.url || (item?.ip ? `${item.ip}${item.port ? `:${item.port}` : ''}` : '');
}

/** 复制当前结果的全部资产地址：每行一条并去重，方便直接喂给扫描器或脚本 */
async function copyAllCyberItems() {
  const addresses = [...new Set(collectCyberItems().map(cyberItemAddress).filter(Boolean))];
  if (!addresses.length) {
    toast('当前结果没有可复制的资产地址', 'warn');
    return;
  }
  const ok = await copyText(addresses.join('\n'));
  toast(
    ok ? `已复制 ${addresses.length} 条资产地址` : '复制失败，请检查剪贴板权限',
    ok ? 'success' : 'danger'
  );
}

/** CSV 单元格转义：逗号、引号、换行需要包裹，内部引号翻倍 */
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  // 防御 CSV 公式注入：以 = + - @ 开头的单元格在表格软件里会被当成公式执行
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * Markdown 表格单元格：竖线转义、换行压空格，尖括号转义防止被渲染成 HTML；
 * 同时转义反斜杠与链接 / 图片定界符，避免第三方标题、地址被拼成可点击的
 * Markdown 链接或图片（如 [[点击]](https://…)、!(…)）。
 */
function mdCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\[\]()!])/g, '\\$1')
    .trim();
}

/** Markdown 行内代码：查询语法可能来自自定义条目，压成单行并替换反引号，避免跳出代码段 */
function mdInlineCode(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.replace(/\r?\n/g, ' ').replace(/`/g, "'").trim();
}

/** 导出用的扁平记录：可见条目 + 平台名，供 CSV / MD / JSON 共用 */
function cyberExportRecords() {
  const keep = new Set(cyberVisibleItems().items);
  const records = [];
  for (const group of cyberDisplayGroups()) {
    if (!group?.ok || !Array.isArray(group.items)) continue;
    const providerName = group.name || getSearchProvider(group.provider)?.name || group.provider;
    for (const item of group.items) {
      if (!item || !keep.has(item)) continue;
      records.push({
        // 原始条目引用：导出 JSON 时按去重结果回筛各组 items，避免结构变形
        source: item,
        provider: providerName,
        title: item.title || item.domain || item.ip || '',
        address: cyberItemAddress(item),
        domain: item.domain || '',
        ip: item.ip || '',
        port: item.port || '',
        protocol: item.protocol || '',
        status: item.status ? `HTTP ${item.status}` : '',
        server: item.server || '',
        location: item.location || '',
        updatedAt: item.updatedAt || ''
      });
    }
  }
  return records;
}

/**
 * 去重键：同一资产可能被多个平台同时返回（同一语法在 FOFA 与鹰图各出现一次同一域名）。
 * 优先用资产地址；地址缺失时退回域名 / IP:端口 / 标题，保证每条记录都有稳定键。
 * 只把协议与主机统一小写——路径与查询串可能区分大小写，保持原样，避免误合并不同资源。
 */
function cyberRecordKey(record) {
  const address = String(record.address || '').trim();
  if (address) {
    return address.replace(
      /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i,
      (match, scheme, host) => `${scheme.toLowerCase()}${host.toLowerCase()}`
    );
  }
  const domain = String(record.domain || '').trim().toLowerCase();
  if (domain) return `domain:${domain}`;
  const ip = String(record.ip || '').trim();
  if (ip) return `ip:${ip}:${record.port || ''}`;
  return `title:${String(record.title || '').trim().toLowerCase()}`;
}

/** 按 cyberRecordKey 去重，保留首次出现的记录（平台顺序即查询时的勾选顺序） */
function dedupeCyberRecords(records) {
  const seen = new Set();
  const kept = [];
  for (const record of records) {
    const key = cyberRecordKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(record);
  }
  return kept;
}

/**
 * 导出当前结果。
 * 支持 JSON / CSV / Markdown / TXT：JSON 保留完整结构，CSV 便于表格筛选，
 * Markdown 便于写报告，TXT 每行一条资产地址，方便直接交给脚本或 AI。
 */
function exportCyberResults() {
  const data = state.cyber.results;
  if (!data || data.error) {
    toast('当前没有可导出的结果', 'warn');
    return;
  }
  // 默认去重：多平台同时返回同一资产时只保留首次出现的一条；
  // 关闭后按各平台原始条目导出，便于对比平台之间的差异
  const dedupe = state.settings?.search?.dedupeExport !== false;
  const rawRecords = cyberExportRecords();
  const records = dedupe ? dedupeCyberRecords(rawRecords) : rawRecords;
  const deduped = rawRecords.length - records.length;
  if (!records.length) {
    toast('当前结果没有可导出的资产', 'warn');
    return;
  }

  const format = String($('#cyber-export-format')?.value || 'json');
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  const baseName = `rulebox-cyber-${stamp}`;
  const query = String(state.cyber.query || '').trim();

  let filename = `${baseName}.json`;
  let mime = 'application/json;charset=utf-8';
  let text = '';
  let count = records.length;
  let label = 'JSON';

  if (format === 'csv') {
    const columns = [
      ['平台', 'provider'],
      ['标题', 'title'],
      ['地址', 'address'],
      ['域名', 'domain'],
      ['IP', 'ip'],
      ['端口', 'port'],
      ['协议', 'protocol'],
      ['状态码', 'status'],
      ['服务器', 'server'],
      ['归属地', 'location'],
      ['更新时间', 'updatedAt']
    ];
    const lines = [columns.map(([title]) => csvCell(title)).join(',')];
    for (const record of records) {
      lines.push(columns.map(([, field]) => csvCell(record[field])).join(','));
    }
    // 带 BOM，避免 Excel 打开中文表头乱码
    filename = `${baseName}.csv`;
    mime = 'text/csv;charset=utf-8';
    text = `\ufeff${lines.join('\r\n')}`;
    label = 'CSV';
  } else if (format === 'md') {
    const lines = [
      '# RuleBox 聚合查询结果',
      '',
      `- 查询语法：${query ? `\`${mdInlineCode(query)}\`` : '（未填写）'}`,
      `- 导出时间：${now.toLocaleString('zh-CN')}`,
      `- 页码：${state.cyber.page || 1}（每页 ${state.cyber.pageSize || 0} 条）`,
      `- 结果条目：${records.length} 条`,
      `- 去重：${dedupe ? `已开启${deduped ? `（合并重复 ${deduped} 条）` : ''}` : '已关闭'}`,
      '',
      '| 平台 | 标题 | 地址 | 域名 | IP | 端口 | 协议 | 状态码 | 归属地 | 更新时间 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
    ];
    for (const record of records) {
      lines.push(
        `| ${[
          record.provider,
          record.title,
          record.address,
          record.domain,
          record.ip,
          record.port,
          record.protocol,
          record.status,
          record.location,
          record.updatedAt
        ].map(mdCell).join(' | ')} |`
      );
    }
    filename = `${baseName}.md`;
    mime = 'text/markdown;charset=utf-8';
    text = lines.join('\n');
    label = 'Markdown';
  } else if (format === 'txt') {
    // 去重开启时记录本身已唯一，直接用地址；关闭时保留每个平台的原始行
    const addresses = dedupe
      ? [...new Set(records.map((record) => record.address).filter(Boolean))]
      : records.map((record) => record.address).filter(Boolean);
    if (!addresses.length) {
      toast('当前结果没有可导出的资产地址', 'warn');
      return;
    }
    filename = `${baseName}.txt`;
    mime = 'text/plain;charset=utf-8';
    text = addresses.join('\n');
    count = addresses.length;
    label = 'TXT';
  } else {
    const keep = new Set(records.map((record) => record.source));
    const payload = {
      generator: 'RuleBox',
      exportedAt: now.toISOString(),
      query,
      page: state.cyber.page,
      pageSize: state.cyber.pageSize,
      providers: state.cyber.providers,
      deduped,
      results: cyberDisplayGroups().map((group) => ({
        provider: group.provider,
        providerName: group.name || getSearchProvider(group.provider)?.name || group.provider,
        ok: group.ok === true,
        total: Number(group.total) || 0,
        error: group.error || '',
        // 按去重结果回筛条目，保持“平台分组”结构不变
        items: (Array.isArray(group.items) ? group.items : []).filter((item) => keep.has(item))
      }))
    };
    text = JSON.stringify(payload, null, 2);
  }

  const bytes = downloadText(filename, text, mime);
  toast(
    bytes
      ? `已导出 ${count} 条结果（${label}${deduped ? `，已去重 ${deduped} 条` : ''}）`
      : '没有可导出的内容',
    bytes ? 'success' : 'warn'
  );
}

function cyberEmptyState() {
  const configured = SEARCH_PROVIDERS.filter((provider) => cyberProviderConfigured(provider.id)).length;
  if (!configured) {
    return emptyState({
      iconName: 'shield',
      title: '先配置平台密钥',
      desc: '支持 FOFA、Hunter 鹰图、Quake、ZoomEye、Shodan、0.zone 与 DayDayMap。密钥只保存在本机，导出配置时自动剔除。'
    });
  }
  return emptyState({
    iconName: 'search',
    title: '一站式资产检索',
    desc: '选择平台（可切换多选），输入平台原生语法后查询；结果支持点击跳转与一键复制。'
  });
}

function renderCyberResults() {
  const holder = $('#cyber-results');
  if (!holder) return;

  if (state.cyber.loading) {
    holder.replaceChildren(emptyState({
      iconName: 'search',
      title: '正在查询',
      desc: '已向所选平台发起请求，返回后会按平台分组展示。'
    }));
    return;
  }

  const data = state.cyber.results;
  const keep = state.cyber.filter.active ? new Set(cyberVisibleItems().items) : null;

  if (keep && !keep.size) {
    holder.replaceChildren(cyberFilterEmptyNode());
    return;
  }

  if (!data) {
    // 只有本地导入的 JSON 时也要能看到条目，否则导入后没有任何反馈
    const local = cyberLocalGroup();
    if (!local) {
      holder.replaceChildren(cyberEmptyState());
      return;
    }
    const node = cyberGroupNode(local, keep);
    holder.replaceChildren(...(node ? [node] : []));
    return;
  }

  if (data.error) {
    holder.replaceChildren(emptyState({
      iconName: 'warning',
      title: '查询未完成',
      desc: data.error
    }));
    return;
  }

  holder.replaceChildren(
    ...cyberDisplayGroups()
      .map((group) => cyberGroupNode(group, keep))
      .filter(Boolean)
  );
}

/** 筛选后没有任何命中时的空状态，带一键清除 */
function cyberFilterEmptyNode() {
  const action = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '清除筛选',
    attrs: { type: 'button' }
  });
  action.addEventListener('click', () => clearCyberFilter(true));
  return emptyState({
    iconName: 'search',
    title: '没有符合筛选条件的结果',
    desc: '筛选只作用于当前已加载的结果与本地导入的 JSON，可调整条件后重试。',
    action
  });
}

function cyberGroupNode(group, keep = null) {
  const provider = getSearchProvider(group.provider);
  const sourceItems = Array.isArray(group.items) ? group.items.filter(Boolean) : [];
  const items = keep ? sourceItems.filter((item) => keep.has(item)) : sourceItems;
  // 开启筛选后，有结果但被整组筛掉的平台不再占位；查询失败的平台仍保留错误与重试入口
  if (keep && group.ok && !items.length) return null;

  const head = el('header', { className: 'rb-cyber-group-head' }, [
    el('span', {
      className: 'rb-cyber-dot',
      style: { '--rb-dot-color': provider?.color || 'var(--rb-accent)' }
    }),
    el('h3', { className: 'rb-cyber-group-title', text: group.name || provider?.name || group.provider }),
    group.ok
      ? el('span', {
        className: 'rb-cyber-group-total',
        text: keep
          ? `筛选 ${formatCyberCount(items.length)} / ${formatCyberCount(sourceItems.length)} 条`
          : `共 ${formatCyberCount(group.total)} 条`
      })
      : el('span', { className: 'rb-cyber-group-total', text: '(失败)' }),
    group.ok ? null : badge('失败', 'danger')
  ]);

  let body;
  if (!group.ok) {
    const actions = el('div', { className: 'rb-cyber-group-error-actions' });
    if (!/未配置/.test(group.error || '')) {
      const retry = el('button', {
        className: 'rb-btn rb-btn--ghost rb-btn--sm',
        text: '重试',
        attrs: { type: 'button' }
      });
      retry.addEventListener('click', () => {
        void runCyberSearch({
          page: state.cyber.page || 1,
          providers: [group.provider],
          query: state.cyber.query
        });
      });
      actions.appendChild(retry);
    }
    const configure = el('button', {
      className: 'rb-btn rb-btn--ghost rb-btn--sm',
      text: '去配置',
      attrs: { type: 'button' }
    });
    configure.addEventListener('click', () => openOptions('cyber'));
    actions.appendChild(configure);

    body = el('div', { className: 'rb-cyber-group-error' }, [
      el('span', { text: group.error || '查询失败' }),
      actions
    ]);
  } else if (!items.length) {
    body = el('div', { className: 'rb-cyber-group-empty', text: '没有匹配结果，可调整语法或换一页。' });
  } else {
    body = el('div', { className: 'rb-cyber-items' }, items.map((item) => cyberItemNode(item)));
  }

  return el('section', { className: 'rb-cyber-group' }, [head, body]);
}

/**
 * 取 URL 的主机名（去掉 www. 前缀）用于对比域名。
 * 解析失败时返回空字符串，调用方按“URL 不可比较”处理即可。
 */
function cyberUrlHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function cyberItemNode(item) {
  const titleText = item.title || item.domain || item.ip || '未命名资产';
  const url = typeof item.url === 'string' ? item.url.trim() : '';
  // 标题常常是中文站名（如“某某浏览器”），看不出真实域名与路径；
  // 而确认资产是否在收录范围时先要看 URL，所以 URL 必须单独占一行，
  // 不能只塞进链接的 title 属性里。
  const urlHost = cyberUrlHost(url);
  const title = item.url
    ? el('a', {
      className: 'rb-cyber-item-title',
      text: titleText,
      attrs: {
        href: item.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: item.url
      }
    })
    : el('span', { className: 'rb-cyber-item-title', text: titleText });

  const urlNode = url
    ? el('a', {
      className: 'rb-cyber-item-url',
      text: url,
      attrs: {
        href: url,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: `在新标签页打开 ${url}`
      }
    })
    : null;

  const metaParts = [
    item.ip ? `${item.ip}${item.port ? `:${item.port}` : ''}` : '',
    // 协议已经体现在 URL 里，有 URL 时不再重复展示
    url ? '' : item.protocol,
    item.status ? `HTTP ${item.status}` : '',
    item.domain &&
    item.domain !== item.ip &&
    item.domain.toLowerCase() !== urlHost
      ? item.domain
      : '',
    item.server
  ].filter(Boolean);

  const subParts = [
    item.location,
    item.updatedAt ? `更新 ${item.updatedAt}` : ''
  ].filter(Boolean);

  const copy = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--icon',
    attrs: { type: 'button', title: '复制资产地址', 'aria-label': '复制资产地址' }
  }, [icon('copy')]);
  copy.addEventListener('click', () => { void copyCyberItem(item); });

  const open = item.url
    ? el('a', {
      className: 'rb-btn rb-btn--ghost rb-btn--icon',
      attrs: {
        href: item.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: '在新标签页打开',
        'aria-label': '在新标签页打开'
      }
    }, [icon('external')])
    : null;

  return el('article', { className: 'rb-cyber-item' }, [
    el('div', { className: 'rb-cyber-item-main' }, [
      title,
      urlNode,
      metaParts.length ? el('p', { className: 'rb-cyber-item-meta', text: metaParts.join(' · ') }) : null,
      subParts.length ? el('p', { className: 'rb-cyber-item-sub', text: subParts.join(' · ') }) : null
    ]),
    el('div', { className: 'rb-cyber-item-actions' }, [copy, open])
  ]);
}

async function copyCyberItem(item) {
  const value = item.url || (item.ip ? `${item.ip}${item.port ? `:${item.port}` : ''}` : '');
  if (!value) {
    toast('该条目没有可复制的地址', 'warn');
    return;
  }
  const ok = await copyText(value);
  toast(ok ? '已复制资产地址' : '复制失败，请检查剪贴板权限', ok ? 'success' : 'danger');
}

function renderCyberPager() {
  const holder = $('#cyber-pager');
  if (!holder) return;

  const data = state.cyber.results;
  if (!data || data.error || state.cyber.loading) {
    holder.hidden = true;
    return;
  }

  const groups = (data.results || []).filter((group) => group.ok);
  const page = Number(data.page) || 1;
  const size = Number(data.size) || state.cyber.pageSize;
  // 每个平台按自己“实际返回的每页条数”判断：Shodan 固定 100 条/页，
  // 用用户选择的 10 / 20 / 50 会让分页判断失真
  const hasMore = groups.some((group) => {
    const groupSize = Number(group.size) || size;
    return group.items.length >= groupSize || group.total > page * groupSize;
  });
  const show = page > 1 || hasMore;
  holder.hidden = !show;
  if (!show) {
    holder.replaceChildren();
    return;
  }

  const prev = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '上一页',
    attrs: { type: 'button' }
  });
  prev.disabled = page <= 1;
  prev.addEventListener('click', () => { void runCyberSearch({ page: page - 1 }); });

  const next = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '下一页',
    attrs: { type: 'button' }
  });
  next.disabled = !hasMore;
  next.addEventListener('click', () => { void runCyberSearch({ page: page + 1 }); });

  holder.replaceChildren(
    prev,
    el('span', { className: 'rb-cyber-page-label', text: `第 ${page} 页` }),
    next
  );
}

/* ------------------------------------------------------------------ */
/* 结果筛选：只处理已加载的结果与本地导入的 JSON                         */
/* ------------------------------------------------------------------ */

const FILTER_IMAGE_TYPE = /^image\/(?:png|jpe?g|webp|x-icon|vnd\.microsoft\.icon)$/i;
const FILTER_IMAGE_NAME = /\.(?:ico|png|jpe?g|webp)$/i;
// 单张图片上限：再大只会让弹窗卡顿，直接跳过并提示
const FILTER_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

// 当前打开的筛选弹窗：关闭时统一回收焦点与事件监听
let cyberFilterDialog = null;

/** 结果区筛选状态条：未筛选时明确说明「只本地筛选、不上传文件」 */
function updateCyberFilterBar() {
  const bar = $('#cyber-filterbar');
  if (!bar) return;
  // 查询进行中结果会被换掉，筛选条件没有意义，先收起入口
  bar.hidden = state.cyber.loading;
  if (bar.hidden) return;

  const total = cyberResultItems().length;
  const summary = $('#cyber-filter-summary');
  const clear = $('#cyber-filter-clear');
  const filter = state.cyber.filter;
  if (filter.active) {
    const { result } = cyberVisibleItems();
    summary.textContent = `已筛选 ${result?.matched ?? 0} / ${total} 条 · ${result?.conditionCount || 0} 个条件`;
    summary.dataset.state = 'active';
    clear.hidden = false;
  } else if (total) {
    summary.textContent = `仅本地筛选这 ${total} 条结果，不会向任何平台上传文件`;
    summary.dataset.state = '';
    clear.hidden = true;
  } else {
    // 还没有结果时也保留入口，用户可以导入本地 JSON 后再筛选
    summary.textContent = '可导入本地 JSON 后筛选，不会向任何平台上传文件';
    summary.dataset.state = '';
    clear.hidden = true;
  }
}

/** 只重置筛选状态（含图片预览地址回收），不触发渲染 */
function resetCyberFilterState() {
  for (const image of state.cyber.filter.images) {
    if (image?.url) URL.revokeObjectURL(image.url);
  }
  state.cyber.filter = {
    active: false,
    conditions: [],
    batch: { mode: 'keep', text: '' },
    imageMode: 'keep',
    images: []
  };
}

function clearCyberFilter(notify = false) {
  resetCyberFilterState();
  renderCyber();
  if (notify) toast('已清除筛选条件', 'success');
}

function isFilterImage(file) {
  if (!file) return false;
  return FILTER_IMAGE_TYPE.test(file.type || '') || FILTER_IMAGE_NAME.test(file.name || '');
}

/** 把输入框里的值回写到草稿，重建筛选项时不会丢用户已经填好的条件 */
function syncFilterDraft(draft) {
  for (const row of draft.rows) {
    const value = row.input.value.trim();
    if (!value) {
      draft.conditions.delete(row.field);
      continue;
    }
    draft.conditions.set(row.field, {
      mode: row.modeSelect.value === 'exclude' ? 'exclude' : 'keep',
      value
    });
  }
}

/** 按当前数据动态生成筛选项：整批都没有值的字段不会出现 */
function renderFilterFacets(holder, draft) {
  const facets = collectFacets(cyberResultItems());
  const available = new Set(facets.map((facet) => facet.key));
  for (const field of [...draft.conditions.keys()]) {
    if (!available.has(field)) draft.conditions.delete(field);
  }

  draft.rows = [];
  if (!facets.length) {
    holder.replaceChildren(el('p', {
      className: 'rb-filter-hint',
      text: '当前结果没有可用于筛选的字段。'
    }));
    return;
  }

  const nodes = facets.map((facet) => {
    const saved = draft.conditions.get(facet.key) || { mode: 'keep', value: '' };
    const modeSelect = el('select', {
      className: 'rb-select rb-filter-mode',
      attrs: { 'aria-label': `${facet.label}条件模式` }
    }, [
      el('option', { attrs: { value: 'keep' }, text: '保留' }),
      el('option', { attrs: { value: 'exclude' }, text: '排除' })
    ]);
    modeSelect.value = saved.mode === 'exclude' ? 'exclude' : 'keep';

    const listId = `rb-filter-values-${facet.key}`;
    const input = el('input', {
      className: 'rb-input rb-filter-value',
      attrs: {
        type: 'text',
        value: saved.value,
        list: listId,
        placeholder: '留空表示不启用',
        'aria-label': `${facet.label}筛选值`
      }
    });
    const datalist = el('datalist', { attrs: { id: listId } },
      facet.values.map((entry) => el('option', { attrs: { value: entry.value } })));

    draft.rows.push({ field: facet.key, modeSelect, input });

    return el('div', { className: 'rb-filter-row' }, [
      el('span', { className: 'rb-filter-field' }, [
        el('span', { className: 'rb-filter-field-label', text: facet.label }),
        el('span', {
          className: 'rb-filter-field-count',
          text: `${facet.coverage}`,
          title: `${facet.coverage} 条结果有该字段，共 ${facet.distinct} 种取值`
        })
      ]),
      modeSelect,
      input,
      datalist
    ]);
  });

  holder.replaceChildren(...nodes);
}

/** 图片列表与「缺少可比对信息」提示；图片只保存 MD5，不上传 */
function renderFilterImages(holder, draft, warnNode, countNode = null) {
  if (!draft.images.length) {
    holder.replaceChildren(el('span', { className: 'rb-filter-hint', text: '还没有添加图片。' }));
  } else {
    holder.replaceChildren(...draft.images.map((image) => {
      const thumb = image.url
        ? el('img', {
          className: 'rb-filter-thumb',
          attrs: { src: image.url, alt: image.name || '已添加图片' }
        })
        : el('span', { className: 'rb-filter-thumb rb-filter-thumb--empty', text: '?' });
      const remove = el('button', {
        className: 'rb-btn rb-btn--ghost rb-btn--icon rb-filter-image-remove',
        attrs: { type: 'button', title: '移除这张图片', 'aria-label': `移除 ${image.name || '图片'}` }
      }, [icon('close')]);
      remove.addEventListener('click', () => {
        draft.images = draft.images.filter((entry) => entry !== image);
        renderFilterImages(holder, draft, warnNode, countNode);
      });
      return el('div', {
        className: 'rb-filter-image',
        attrs: { title: `${image.name || '图片'} · MD5 ${image.hash}` }
      }, [thumb, remove]);
    }));
  }

  const comparable = cyberResultItems().some((item) => Boolean(itemIconHash(item)));
  warnNode.hidden = !(draft.images.length && !comparable);
  if (countNode) {
    countNode.textContent = draft.images.length ? `${draft.images.length} 张` : '未添加';
  }
}

async function addFilterImages(files, { draft, imageList, imageWarn, imageCount }) {
  let skipped = 0;
  for (const file of files) {
    if (!isFilterImage(file) || Number(file.size) > FILTER_IMAGE_MAX_BYTES) {
      skipped += 1;
      continue;
    }
    let hash = '';
    try {
      hash = md5Hex(new Uint8Array(await file.arrayBuffer()));
    } catch {
      skipped += 1;
      continue;
    }
    if (!hash || draft.images.some((image) => image.hash === hash)) continue;
    draft.images.push({ name: file.name || '粘贴的图片', hash, url: URL.createObjectURL(file) });
  }
  if (skipped) toast(`已跳过 ${skipped} 个文件：只支持 8MB 以内的 ICO / PNG / JPG / WebP`, 'warn');
  renderFilterImages(imageList, draft, imageWarn, imageCount);
}

function closeCyberFilterDialog() {
  if (!cyberFilterDialog) return;
  const { overlay, onKeydown, onPaste, releaseFocus } = cyberFilterDialog;
  cyberFilterDialog = null;
  document.removeEventListener('keydown', onKeydown);
  document.removeEventListener('paste', onPaste);
  releaseFocus?.();
  overlay.remove();
}

/**
 * 打开「筛选结果」弹窗。
 * 弹窗只读当前已加载的结果与本地导入的 JSON：不发请求、不调用任何平台接口。
 */
function openCyberFilterDialog() {
  closeCyberFilterDialog();

  const applied = state.cyber.filter;
  const draft = {
    // field -> { mode, value }，输入框是唯一来源，重建筛选项前先回写
    conditions: new Map(),
    batchMode: applied.batch.mode === 'exclude' ? 'exclude' : 'keep',
    batchText: applied.batch.text || '',
    imageMode: applied.imageMode === 'exclude' ? 'exclude' : 'keep',
    images: applied.images.slice(),
    rows: []
  };
  for (const condition of applied.conditions) {
    draft.conditions.set(condition.field, {
      mode: condition.mode,
      value: condition.values.join(', ')
    });
  }

  const facetsHolder = el('div', { className: 'rb-filter-facets' });
  const imageList = el('div', { className: 'rb-filter-images' });
  const imageCount = el('span', { className: 'rb-filter-count' });
  const imageWarn = el('p', {
    className: 'rb-filter-warn',
    text: '当前结果缺少可比对图片信息',
    attrs: { hidden: true }
  });
  const imageCtx = { draft, imageList, imageWarn, imageCount };

  /* ---------------- 字段条件 ---------------- */
  const facetsSection = el('section', { className: 'rb-filter-section' }, [
    el('div', { className: 'rb-filter-section-head' }, [
      el('h3', { text: '按字段筛选' }),
      el('span', { className: 'rb-filter-count', text: `${cyberResultItems().length} 条结果` })
    ]),
    el('p', {
      className: 'rb-filter-hint',
      text: '筛选项按这批结果里真实存在的字段生成；组合多个条件时，需要同时满足才会保留。'
    }),
    facetsHolder
  ]);

  /* ---------------- 批量条件 ---------------- */
  const batchInput = el('textarea', {
    className: 'rb-input rb-textarea rb-filter-batch',
    attrs: {
      rows: '3',
      placeholder: 'example.com\n203.0.113.10:8443',
      spellcheck: 'false',
      'aria-label': '批量条件'
    }
  });
  batchInput.value = draft.batchText;

  const batchMode = el('select', {
    className: 'rb-select rb-filter-mode',
    attrs: { 'aria-label': '批量条件模式' }
  }, [
    el('option', { attrs: { value: 'keep' }, text: '保留' }),
    el('option', { attrs: { value: 'exclude' }, text: '排除' })
  ]);
  batchMode.value = draft.batchMode;
  batchMode.addEventListener('change', () => { draft.batchMode = batchMode.value; });

  const batchCount = el('span', { className: 'rb-filter-count' });
  const updateBatchCount = () => {
    draft.batchText = batchInput.value;
    batchCount.textContent = `${parseBatchText(batchInput.value).length} 条`;
  };
  batchInput.addEventListener('input', updateBatchCount);
  updateBatchCount();

  const txtInput = el('input', { attrs: { type: 'file', accept: '.txt,text/plain', hidden: true } });
  const txtButton = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '导入 TXT',
    attrs: { type: 'button' }
  });
  txtButton.addEventListener('click', () => txtInput.click());
  txtInput.addEventListener('change', async () => {
    const file = txtInput.files?.[0];
    txtInput.value = '';
    if (!file) return;
    try {
      const merged = parseBatchText(`${batchInput.value}\n${await file.text()}`);
      batchInput.value = merged.join('\n');
      updateBatchCount();
      toast(`已导入 ${merged.length} 条批量条件`, 'success');
    } catch {
      toast('读取 TXT 失败，请重试', 'danger');
    }
  });

  // 折叠区：在 420×580 的 popup 里，三个来源全部展开会把字段行挤出视口，
  // 用户会以为弹窗被裁切。默认收起，标题上直接显示条数，需要时再展开。
  const batchSection = el('details', {
    className: 'rb-filter-section rb-filter-details',
    attrs: { open: Boolean(draft.batchText.trim()) }
  }, [
    el('summary', { className: 'rb-filter-section-head' }, [
      el('h3', { text: '批量条件' }),
      batchCount
    ]),
    el('div', { className: 'rb-filter-details-body' }, [
      el('p', {
        className: 'rb-filter-hint',
        text: '每行一条域名、IP 或“主机:端口”，也支持直接粘贴或导入 TXT；自动去重，忽略 # 开头的注释行。'
      }),
      el('div', { className: 'rb-filter-row' }, [batchMode, txtButton, txtInput]),
      batchInput
    ])
  ]);

  /* ---------------- 图标 / 图片 ---------------- */
  const dropzone = el('button', {
    className: 'rb-filter-drop',
    attrs: { type: 'button', 'aria-label': '添加图标或图片用于筛选' }
  }, [
    el('strong', { text: '添加图标 / 图片' }),
    el('span', { text: '拖拽、点击选择，或直接 Ctrl+V 粘贴（ICO / PNG / JPG / WebP）' })
  ]);
  const imageInput = el('input', {
    attrs: { type: 'file', accept: '.ico,.png,.jpg,.jpeg,.webp,image/*', multiple: true, hidden: true }
  });
  dropzone.addEventListener('click', () => imageInput.click());
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('is-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-over'));
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-over');
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length) void addFilterImages(files, imageCtx);
  });
  imageInput.addEventListener('change', () => {
    const files = Array.from(imageInput.files || []);
    imageInput.value = '';
    if (files.length) void addFilterImages(files, imageCtx);
  });

  const imageMode = el('select', {
    className: 'rb-select rb-filter-mode',
    attrs: { 'aria-label': '图片条件模式' }
  }, [
    el('option', { attrs: { value: 'keep' }, text: '保留' }),
    el('option', { attrs: { value: 'exclude' }, text: '排除' })
  ]);
  imageMode.value = draft.imageMode;
  imageMode.addEventListener('change', () => { draft.imageMode = imageMode.value; });

  const imageSection = el('details', {
    className: 'rb-filter-section rb-filter-details',
    attrs: { open: draft.images.length > 0 }
  }, [
    el('summary', { className: 'rb-filter-section-head' }, [
      el('h3', { text: '图标 / 图片' }),
      imageCount
    ]),
    el('div', { className: 'rb-filter-details-body' }, [
      el('p', {
        className: 'rb-filter-hint',
        text: '按平台返回的图标 MD5 精确匹配；图片只在本地计算 MD5 后比对，不会上传到任何平台。'
      }),
      el('div', { className: 'rb-filter-row' }, [imageMode, imageInput]),
      dropzone,
      imageList,
      imageWarn
    ])
  ]);

  /* ---------------- 本地 JSON ---------------- */
  const localStatus = el('span', {
    className: 'rb-filter-count',
    text: state.cyber.localItems.length ? `已导入 ${state.cyber.localItems.length} 条` : '未导入'
  });
  const jsonInput = el('input', {
    attrs: { type: 'file', accept: '.json,application/json', hidden: true }
  });
  const jsonButton = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '导入 JSON',
    attrs: { type: 'button' }
  });
  const jsonClear = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '移除已导入',
    attrs: { type: 'button' }
  });
  jsonClear.hidden = !state.cyber.localItems.length;

  jsonButton.addEventListener('click', () => jsonInput.click());
  jsonInput.addEventListener('change', async () => {
    const file = jsonInput.files?.[0];
    jsonInput.value = '';
    if (!file) return;
    try {
      const items = importLocalItems(JSON.parse(await file.text()));
      state.cyber.localItems = items;
      state.cyber.localSource = file.name || '';
      localStatus.textContent = `已导入 ${items.length} 条`;
      jsonClear.hidden = false;
      // 导入后可能出现新字段：回写已填条件并重建筛选项
      syncFilterDraft(draft);
      renderFilterFacets(facetsHolder, draft);
      renderFilterImages(imageList, draft, imageWarn, imageCount);
      renderCyber();
      toast(`已导入 ${items.length} 条本地结果，仅在本机参与筛选`, 'success');
    } catch (error) {
      toast(`导入失败：${error?.message || 'JSON 解析失败'}`, 'danger');
    }
  });
  jsonClear.addEventListener('click', () => {
    state.cyber.localItems = [];
    state.cyber.localSource = '';
    localStatus.textContent = '未导入';
    jsonClear.hidden = true;
    syncFilterDraft(draft);
    renderFilterFacets(facetsHolder, draft);
    renderFilterImages(imageList, draft, imageWarn, imageCount);
    renderCyber();
    toast('已移除本地导入的结果', 'success');
  });

  const localSection = el('details', {
    className: 'rb-filter-section rb-filter-details',
    attrs: { open: state.cyber.localItems.length > 0 }
  }, [
    el('summary', { className: 'rb-filter-section-head' }, [
      el('h3', { text: '本地 JSON' }),
      localStatus
    ]),
    el('div', { className: 'rb-filter-details-body' }, [
      el('p', {
        className: 'rb-filter-hint',
        text: '支持本扩展导出的结果 JSON，或条目数组 / { items: [...] }；文件只在本地读取。'
      }),
      el('div', { className: 'rb-filter-row' }, [jsonButton, jsonClear, jsonInput])
    ])
  ]);

  /* ---------------- 组装弹窗 ---------------- */
  const applyButton = el('button', {
    className: 'rb-btn rb-btn--primary',
    text: '应用筛选',
    attrs: { type: 'button' }
  });
  const clearButton = el('button', {
    className: 'rb-btn rb-btn--ghost',
    text: '清除筛选',
    attrs: { type: 'button' }
  });
  const cancelButton = el('button', {
    className: 'rb-btn rb-btn--ghost',
    text: '取消',
    attrs: { type: 'button' }
  });
  const closeButton = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--icon',
    attrs: { type: 'button', 'aria-label': '关闭' }
  }, [icon('close')]);

  const dialog = el('div', {
    className: 'rb-dialog rb-dialog--wide rb-filter-dialog',
    attrs: {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '筛选结果',
      id: 'cyber-filter-dialog'
    }
  }, [
    el('div', { className: 'rb-dialog-head' }, [
      el('h2', { className: 'rb-dialog-title', text: '筛选结果' }),
      closeButton
    ]),
    el('div', { className: 'rb-dialog-body rb-filter-body' }, [
      el('p', {
        className: 'rb-filter-notice',
        text: '只作用于当前已加载的结果和本地导入的 JSON；不会向任何平台上传文件，也不会发起新的查询。'
      }),
      facetsSection,
      batchSection,
      imageSection,
      localSection
    ]),
    el('div', { className: 'rb-dialog-foot' }, [clearButton, cancelButton, applyButton])
  ]);

  const overlay = el('div', { className: 'rb-overlay' }, [dialog]);
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) closeCyberFilterDialog();
  });

  const onKeydown = (event) => {
    if (event.key !== 'Escape') return;
    const overlays = document.querySelectorAll('.rb-overlay');
    if (overlays[overlays.length - 1] !== overlay) return;
    event.preventDefault();
    event.stopPropagation();
    closeCyberFilterDialog();
  };
  // 直接粘贴剪贴板里的截图 / 图标也能加入筛选
  const onPaste = (event) => {
    const files = Array.from(event.clipboardData?.files || []);
    if (!files.length) return;
    event.preventDefault();
    void addFilterImages(files, imageCtx);
  };

  closeButton.addEventListener('click', () => closeCyberFilterDialog());
  cancelButton.addEventListener('click', () => closeCyberFilterDialog());
  clearButton.addEventListener('click', () => {
    closeCyberFilterDialog();
    clearCyberFilter(true);
  });
  applyButton.addEventListener('click', () => {
    syncFilterDraft(draft);
    const conditions = [];
    for (const [field, entry] of draft.conditions) {
      const values = parseConditionValues(entry.value);
      if (values.length) conditions.push({ field, mode: entry.mode, values });
    }
    const images = draft.images.slice();
    if (!conditions.length && !parseBatchText(draft.batchText).length && !images.length) {
      toast('没有可应用的条件', 'warn');
      return;
    }

    // 先试算一次，拿到真实的命中数与「缺少可比对图片信息」的结论
    const probe = filterItems(cyberResultItems(), {
      conditions,
      batch: { mode: draft.batchMode, text: draft.batchText },
      imageHashes: images.map((image) => image.hash),
      imageMode: draft.imageMode
    });
    if (!probe.applied) {
      // 图片条件因为缺信息没生效、又没有其他条件时，不把界面标成“已筛选”
      toast(
        images.length && !probe.image.comparable
          ? '当前结果缺少可比对图片信息，图片条件未生效'
          : '没有可应用的条件',
        'warn'
      );
      return;
    }
    if (images.length && !probe.image.comparable) {
      toast('当前结果缺少可比对图片信息，图片条件未生效', 'warn');
    }

    state.cyber.filter = {
      active: true,
      conditions,
      batch: { mode: draft.batchMode, text: draft.batchText },
      imageMode: draft.imageMode,
      images
    };
    closeCyberFilterDialog();
    renderCyber();
    toast(`已筛选 ${probe.matched} / ${probe.total} 条结果`, 'success');
  });

  document.body.appendChild(overlay);
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('paste', onPaste);
  const releaseFocus = manageDialogFocus(dialog);
  cyberFilterDialog = { overlay, onKeydown, onPaste, releaseFocus };

  renderFilterFacets(facetsHolder, draft);
  renderFilterImages(imageList, draft, imageWarn, imageCount);
  applyButton.focus();
}

/**
 * 复制语法后的一站式查询提示。
 * 只在语法库复制、对应平台支持 API 查询、且设置里未关闭时出现；
 * 出现期间不自动关闭弹窗（否则用户来不及点击）。
 */
function maybeShowCopyGuide(item) {  if (item.kind !== 'snippet') return false;
  if (state.settings?.search?.enabled === false) return false;
  if (state.settings?.search?.promptAfterCopy === false) return false;
  const provider = getSearchProvider(item.platform);
  if (!provider) return false;

  const code = applyVars(item.code, state.variables).trim();
  if (!code) return false;
  showCopyGuide(provider, code);
  return true;
}

function dismissCopyGuide() {
  if (state.cyber.guideTimer) {
    clearTimeout(state.cyber.guideTimer);
    state.cyber.guideTimer = null;
  }
  document.querySelector('.rb-copy-guide')?.remove();
}

function showCopyGuide(provider, code) {
  dismissCopyGuide();

  const ask = el('button', {
    className: 'rb-btn rb-btn--primary rb-btn--sm',
    text: '去查询',
    attrs: { type: 'button' }
  });
  ask.addEventListener('click', () => {
    dismissCopyGuide();
    openCyberWithQuery(provider.id, code);
  });

  const mute = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '不再提示',
    attrs: { type: 'button' }
  });
  mute.addEventListener('click', async () => {
    dismissCopyGuide();
    const settings = await patchSettings((draft) => {
      draft.search.promptAfterCopy = false;
      return draft;
    }).catch(() => null);
    if (settings) {
      state.settings = settings;
      toast('已关闭复制后的查询提示，可在设置中重新开启', 'info', 2600);
    }
  });

  const close = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--icon',
    attrs: { type: 'button', title: '关闭提示', 'aria-label': '关闭提示' }
  }, [icon('close')]);
  close.addEventListener('click', dismissCopyGuide);

  const guide = el('div', {
    className: 'rb-copy-guide',
    attrs: { role: 'region', 'aria-label': '一站式查询提示' }
  }, [
    el('span', {
      className: 'rb-copy-guide-text',
      text: `已复制语法。要在 ${provider.name} 直接检索这类资产吗？`
    }),
    el('div', { className: 'rb-copy-guide-actions' }, [ask, mute, close])
  ]);
  document.body.appendChild(guide);

  // 不自动关闭弹窗，但提示本身超时收起，避免长时间遮挡内容
  state.cyber.guideTimer = setTimeout(dismissCopyGuide, 15000);
}

function openCyberWithQuery(providerId, code) {
  state.cyber.providers = [providerId];
  state.cyber.multi = false;
  state.cyber.query = code;
  state.cyber.page = 1;
  state.cyber.results = null;

  const input = $('#cyber-query');
  if (input) input.value = code;
  persistCyberProviders();
  switchTab('cyber');
  renderCyber();

  if (cyberProviderConfigured(providerId) && !/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/.test(code)) {
    void runCyberSearch({ page: 1 });
    return;
  }

  input?.focus();
  input?.select();
  if (!cyberProviderConfigured(providerId)) {
    toast(`${getSearchProvider(providerId)?.name || providerId} 尚未配置 API Key`, 'warn', 2600);
  } else {
    toast('语法中还包含未填写的变量，请补全后再查询', 'info', 2600);
  }
}

/* ------------------------------------------------------------------ */
/* AI 助手                                                             */
/* ------------------------------------------------------------------ */

function bindAi() {
  const select = $('#ai-platform');
  const options = [
    el('option', { text: '通用（不限定平台）', attrs: { value: 'all' } }),
    ...state.data.platforms.map((platform) =>
      el('option', { text: `${platform.name} 语法`, attrs: { value: platform.id } })
    )
  ];
  select.replaceChildren(...options);
  select.value = state.ai.platform;
  select.addEventListener('change', () => {
    state.ai.platform = select.value;
    updateAiStatus();
    // 欢迎页的示例是按平台给的，切换平台后同步刷新
    if (!state.ai.messages.length) renderAiMessages();
  });

  // 模型档案快速切换：只写 ai.activeProfileId，请求时由 ai-client 读取，
  // 不需要改动对话内容，换模型后可以继续当前会话
  const profileSelect = $('#ai-profile');
  if (profileSelect) {
    profileSelect.addEventListener('change', async () => {
      const id = profileSelect.value;
      if (!id) return;
      try {
        state.settings = await patchSettings((draft) => {
          draft.ai.activeProfileId = id;
          return draft;
        });
        updateAiStatus();
        const profile = getActiveProfile(state.settings);
        if (profile) toast(`已切换到 ${profile.name} · ${profile.model || '未选择模型'}`, 'success', 1600);
      } catch {
        toast('切换模型失败，请重试', 'danger', 2000);
        renderAiProfileSelect();
      }
    });
  }

  // 提示词场景切换只重绘提示词列表，不动对话内容
  $('#ai-prompt-group-select').addEventListener('change', (event) => {
    state.ai.promptGroup = event.target.value;
    renderPromptLibrary();
  });

  $('#ai-clear').addEventListener('click', async () => {
    // 生成过程中清空会把正在流式写入的消息节点一起移除，必须先停
    if (state.ai.busy) {
      toast('正在生成回答，请先停止', 'warn', 1600);
      return;
    }
    try {
      await setAiHistory([]);
    } catch {
      toast('清空失败，请重试', 'danger', 2000);
      return;
    }
    state.ai.messages = [];
    renderAiMessages();
    toast('对话已清空', 'info', 1200);
  });

  const form = $('#ai-form');
  const input = $('#ai-input');

  const resize = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(140, input.scrollHeight)}px`;
  };
  input.addEventListener('input', resize);
  input.addEventListener('keydown', (event) => {
    // 输入法组词过程中的按键一律放行：此时 Enter 是在选词，不是提交
    if (event.isComposing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    // 生成中再次提交（Ctrl+Enter）不能清空输入框，否则草稿会凭空丢失
    if (state.ai.busy) return;
    const question = input.value.trim();
    if (!question) return;
    // 未配置时保留输入内容，避免用户辛苦写好的问题被清空
    const readiness = aiReadiness();
    if (!readiness.ready) {
      renderAiConfigNotice(readiness);
      toast(readiness.notice || 'AI 尚未配置', 'warn', 3200);
      $('#ai-config-action')?.focus({ preventScroll: true });
      return;
    }
    input.value = '';
    resize();
    sendAi(question);
  });

  // 按钮 title 中承诺了 Esc 可停止生成，这里补上对应快捷键；
  // 仅在 AI 标签可见时生效，避免在其它标签误触中断
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    // 组词时按 Esc 只是取消输入，不能顺手把正在生成的回答停掉
    if (event.isComposing) return;
    // 上层弹窗或笔记本打开时，Esc 应先关闭最上层界面，不该中断后台生成
    if (document.querySelector('.rb-overlay, .rb-note-overlay')) return;
    if (state.tab !== 'ai' || !state.ai.busy) return;
    state.ai.controller?.abort();
  });

  $('#ai-messages').addEventListener('click', onAiMessageClick);

  // 未配置引导里的按钮直达设置页 AI 分区（openOptionsPage 不支持锚点，见 openOptions）
  const configAction = $('#ai-config-action');
  if (configAction) configAction.addEventListener('click', () => openOptions('ai'));

  // HTML 里只有占位文案，这里统一成“图标 + 发送”，避免首次生成后按钮样式突变
  setAiBusy(false);
}

/**
 * 汇总 AI 可用状态。
 * 工具栏徽标、面板内的配置引导、发送前校验三处共用同一份判断，
 * 避免出现“徽标显示未启用、发送却报别的错”的口径不一致。
 */
function aiReadiness() {
  const settings = state.settings;
  if (!settings) return { ready: false, status: '', state: 'off', notice: '' };
  if (!settings.features.ai) {
    return {
      ready: false,
      status: 'AI 功能已关闭',
      state: 'off',
      notice: 'AI 功能已在设置中关闭，开启后即可使用对话生成。'
    };
  }
  if (!settings.ai.enabled) {
    return {
      ready: false,
      status: '未启用',
      state: 'off',
      notice: 'AI 助手尚未启用，需要先在设置中打开开关并填写接口信息。'
    };
  }
  const profile = getActiveProfile(settings);
  if (!profile) {
    return {
      ready: false,
      status: '缺少档案',
      state: 'warn',
      notice: '没有可用的 AI 档案，请先在设置中添加一个。'
    };
  }
  if (!profile.apiKey && profile.providerId !== 'ollama') {
    return {
      ready: false,
      status: `${profile.name} · 未填 Key`,
      state: 'warn',
      notice: `AI 档案「${profile.name}」还没有填写 API Key。`
    };
  }
  // 非内置域名必须先确认：否则用户只会看到发送后的报错，不知道要回设置页勾选
  if (needsEndpointConfirmation(profile)) {
    return {
      ready: false,
      status: `${profile.name} · 待确认端点`,
      state: 'warn',
      notice: `AI 档案「${profile.name}」使用的是非内置供应商地址，请到设置页勾选「确认向该地址发送对话内容」。`
    };
  }
  return { ready: true, status: `${profile.name} · ${profile.model}`, state: 'ok', notice: '' };
}

function updateAiStatus() {
  const node = $('#ai-status');
  if (!node) return;
  const readiness = aiReadiness();
  node.textContent = readiness.status;
  node.dataset.state = readiness.state;
  renderAiConfigNotice(readiness);
}

/**
 * 模型下拉：展示「档案名 · 模型」，未填 Key 的档案追加提示。
 * 选项只在设置变化时重建，避免切换后焦点与展开状态被重置。
 */
function renderAiProfileSelect() {
  const select = $('#ai-profile');
  if (!select) return;
  const ai = state.settings?.ai || {};
  const profiles = Array.isArray(ai.profiles) ? ai.profiles : [];

  if (!profiles.length) {
    select.replaceChildren(el('option', { text: '未配置模型', attrs: { value: '' } }));
    select.value = '';
    select.disabled = true;
    select.title = '还没有模型档案，请到设置 → AI 中添加';
    return;
  }

  select.disabled = false;
  select.title = '切换模型档案，管理请到设置 → AI';
  select.replaceChildren(...profiles.map((profile) => {
    const model = profile.model || '未选择模型';
    // Ollama 本地模型不需要 Key，只有云端供应商才提示未填
    const needKey = !profile.apiKey && profile.providerId !== 'ollama';
    return el('option', {
      text: `${profile.name} · ${model}${needKey ? '（未填 Key）' : ''}`,
      attrs: { value: profile.id }
    });
  }));
  select.value = ai.activeProfileId || profiles[0].id;
}

/**
 * 面板内的 AI 配置引导。
 * 未配置 / 未启用时不自动跳转设置页，而是就地说明原因并给出直达 AI 分区的入口，
 * 让用户明确知道缺什么、点了会去哪儿。
 */
function renderAiConfigNotice(readiness = aiReadiness()) {
  const notice = $('#ai-config-notice');
  if (!notice) return;
  notice.hidden = readiness.ready;
  if (readiness.ready) return;
  const text = $('#ai-config-notice-text');
  if (text) text.textContent = readiness.notice;
}

function renderPromptLibrary() {
  const groups = state.data.prompts || [];
  const select = $('#ai-prompt-group-select');
  const wrap = select?.closest('.rb-select-wrap');

  if (!groups.length) {
    // 自定义数据把提示词全部删掉时，空下拉没有意义，整块隐藏
    select.replaceChildren();
    delete select.dataset.optionSignature;
    if (wrap) wrap.hidden = true;
    $('#ai-prompts').replaceChildren();
    return;
  }

  if (wrap) wrap.hidden = false;

  // 提示词场景必须始终选中某一组，不存在“全部”这个概念（allLabel: null）
  state.ai.promptGroup = syncFilterSelect(
    select,
    groups.map((group) => ({ id: group.id, name: group.name })),
    { allLabel: null, value: state.ai.promptGroup }
  );

  const group = groups.find((entry) => entry.id === state.ai.promptGroup) || groups[0];
  const holder = $('#ai-prompts');
  const input = $('#ai-input');

  // 直接在创建时闭包绑定 prompt，避免用 title 文本反查（标题重复时会取错条目）
  holder.replaceChildren(
    ...(group.prompts || []).map((prompt) => {
      const button = el('button', {
        className: 'rb-prompt',
        text: prompt.title,
        attrs: { type: 'button', title: prompt.text }
      });
      button.addEventListener('click', () => {
        input.value = prompt.text;
        input.focus();
        input.dispatchEvent(new Event('input'));
      });
      return button;
    })
  );
}

function renderAiMessages() {
  const holder = $('#ai-messages');
  holder.replaceChildren();

  if (!state.ai.messages.length) {
    holder.appendChild(aiWelcome());
    return;
  }

  for (const message of state.ai.messages) {
    holder.appendChild(aiMessageNode(message));
  }
  scrollAiBottom();
}

/** 各平台的示例问题：带具体值，点击即可直接发送，降低上手成本 */
const AI_EXAMPLES = {
  all: [
    '用 FOFA 语法查找标题包含“管理后台”且位于中国的资产',
    '用 Quake 语法查 example.com 下开放 8080 端口的资产',
    '生成一条绕过空格过滤的 SQL 时间盲注测试 payload',
    'Google 语法：在 example.com 中查找包含“登录”的页面'
  ],
  fofa: [
    '查找标题包含“管理后台”且位于中国的资产',
    '查 example.com 的全部子域资产，并按域名去重',
    '排除登录页和错误页，只要标题非空的资产',
    '查 192.0.2.0/24 网段中开放 8080 端口的资产'
  ],
  hunter: [
    '按企业名称“示例科技”查找备案资产',
    '查找证书中包含 example.com 的资产',
    '查某域名下的 Web 资产，只保留标题包含“管理”的',
    '查找开放 3389 端口且位于中国的 Windows 主机'
  ],
  quake: [
    '查 example.com 下开放 8080 端口的资产',
    '按组件和版本查找 Apache Shiro 资产',
    '查找响应头里包含 nginx 且使用 HTTPS 的资产',
    '查 192.0.2.0/24 网段中的数据库服务'
  ],
  zoomeye: [
    '按应用名查找 Apache Tomcat 资产',
    '查 example.com 的子域名与对应 IP',
    '查找开放 22 端口的 Linux 主机',
    '按组件版本筛选存在已知漏洞风险的资产'
  ],
  shodan: [
    '查找 product 为 nginx 且位于中国的资产',
    '查 192.0.2.0/24 网段开放 3306 端口的主机',
    '按 HTTP 标题关键词筛选管理后台',
    '查找带有 SSL 证书且证书包含 example.com 的资产'
  ],
  ailpha: [
    '查高危且未处置的告警，按目的 IP 汇总',
    '查 alarmName 包含 WebShell 的告警',
    '查目的端口 8000-9000 的高危告警',
    '排除两个已知扫描源后查看中高危告警'
  ],
  tianyan: [
    '查源 IP 198.51.100.20 访问 192.0.2.10 的 80 端口流量',
    '查 uri 包含 /api/login 的 POST 请求',
    '查状态码 500 的 Web 访问',
    '查目的端口 3389 的访问来源'
  ],
  secmaster: [
    '查 GET 请求且状态码 200-299 的日志',
    '查 ipList 为 192.0.2.10 的访问日志',
    '查 url 包含 /admin 的请求',
    '查状态码 404 的 POST 请求'
  ],
  sangfor: [
    '查源 IP 192.0.2.10 访问 443 端口的日志',
    '查 dev_id 为 192.0.2.5_1518 且包含“加密操作”的日志',
    '全文模糊检索包含“密操作”的日志',
    '查两个来源地址访问 22 端口的日志'
  ],
  changting: [
    '查高危与超危且攻击成功的告警',
    '查攻击 IP 为 198.51.100.20 的全部告警',
    '查受害 IP 192.0.2.10 的高危告警',
    '查 URL 路径为 /admin 的高危告警'
  ],
  h3c: [
    '全文检索包含 192.0.2.10 的日志',
    '用通配符查 192.0.2.0/24 网段的日志',
    '全文检索包含“暴力破解”的日志',
    '用变量替换待查 IP 做全文检索'
  ],
  daydaymap: [
    '查 example.com 的子域与开放端口',
    '按标题关键词查找管理后台',
    '筛选 192.0.2.0/24 网段中的 Web 服务',
    '按组件名称查找资产'
  ],
  zerozone: [
    '查 example.com 的关联资产与子域',
    '按标题包含“管理后台”筛选资产',
    '查找开放 22 端口的主机',
    '按组件与版本筛选资产'
  ],
  google: [
    '在 example.com 中查找包含“登录”的页面',
    '查找 example.com 下暴露的 PDF 文档',
    '查找标题包含“后台管理”的站点',
    '排除 www 子域，只看 example.com 的其他子域'
  ],
  baidu: [
    '在 example.com 中查找包含“帮助中心”的页面',
    '查找标题包含“产品手册”的页面',
    '限定 site:example.com 并排除新闻栏目',
    '查找 example.com 下可下载的 PDF 文件'
  ],
  tools: [
    '生成一条 SQL 时间盲注的测试 payload',
    '生成一个检测命令注入的 curl 请求',
    '给出 SSRF 测试用的本地回环地址变体',
    '生成 XSS 测试用的无害弹窗 payload'
  ]
};

function aiWelcome() {
  const platformId = state.ai.platform || 'all';
  const platform = platformId === 'all' ? null : state.data.platformMap.get(platformId);
  const examples = AI_EXAMPLES[platformId] || AI_EXAMPLES.all;
  const steps = [
    '在上方选择目标平台，AI 会按该平台的字段与运算符生成语句。',
    '用一句话描述需求；已知的域名、IP、端口、关键词请直接写出来，生成结果会直接使用这些值。',
    '复制代码块到平台验证；字段无法确认时 AI 会标注“需在平台确认”，不要直接当成有效语法。'
  ];

  const box = el('div', { className: 'rb-ai-welcome' }, [
    el('div', { className: 'rb-ai-welcome-icon' }, [icon('ai')]),
    el('h2', { text: platform ? `用自然语言生成 ${platform.name} 语法` : '用自然语言生成语法与 Payload' }),
    el('ol', { className: 'rb-ai-steps' }, steps.map((text) =>
      el('li', { text })
    )),
    el('div', { className: 'rb-ai-examples' }, examples.map((text) =>
      el('button', { className: 'rb-ai-example', text, attrs: { type: 'button' } })
    ))
  ]);

  for (const button of $$('.rb-ai-example', box)) {
    button.addEventListener('click', () => {
      const input = $('#ai-input');
      input.value = button.textContent;
      input.focus();
      input.dispatchEvent(new Event('input'));
    });
  }

  return box;
}

/** 当前档案对应供应商的控制台地址（用于充值 / 换 Key） */
function consoleUrl() {
  const profile = getActiveProfile(state.settings);
  const url = getProvider(profile?.providerId)?.keyUrl || '';
  if (!url) return null;
  return el('a', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    text: '打开供应商控制台',
    attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' }
  });
}

function aiMessageNode(message) {
  const isUser = message.role === 'user';
  const body = el('div', { className: 'rb-ai-body' });

  if (isUser) {
    body.appendChild(el('div', { className: 'rb-ai-text', text: message.content }));
  } else {
    renderRichText(body, message.content || (message.pending ? '正在生成…' : ''));
  }

  // 额度耗尽 / 鉴权失败时给出供应商控制台入口，方便直接充值或换 Key
  const consoleLink = message.error && ['quota', 'auth', 'permission', 'config'].includes(message.errorCode)
    ? consoleUrl()
    : null;

  // 错误样式（左侧红色竖线 + 红色正文）由 .rb-ai-msg.is-assistant.is-error 决定，
  // 类名必须加在消息节点上；加到 .rb-ai-body 上不会命中任何规则（历史遗漏）
  const node = el('div', {
    className: `rb-ai-msg ${isUser ? 'is-user' : 'is-assistant'}`
      + `${message.pending ? ' is-pending' : ''}`
      + `${!isUser && message.error ? ' is-error' : ''}`
  }, [
    el('div', { className: 'rb-ai-role', text: isUser ? '你' : 'AI' }),
    body,
    !isUser && !message.pending && (message.content || message.error)
      ? el('div', { className: 'rb-ai-actions' }, [
        message.content
          ? el('button', {
            className: 'rb-btn rb-btn--ghost rb-btn--sm',
            text: '复制全文',
            attrs: { type: 'button', 'data-action': 'copy-message' }
          })
          : null,
        consoleLink
      ])
      : null
  ]);

  node.dataset.content = message.content || '';
  return node;
}

/** 渲染 AI 回复：拆出代码块并附带复制按钮，其余文本按纯文本展示 */
function renderRichText(container, text) {
  // 与 ai-client.js 的代码块提取保持一致：接口返回可能是 CRLF，
  // 只写 \n 会导致 ```lang\r\n... 整段无法识别为代码块
  const pattern = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  const source = String(text || '');
  let last = 0;
  let match;

  const addText = (segment) => {
    if (!segment.trim()) return;
    container.appendChild(el('div', { className: 'rb-ai-text', text: segment.trim() }));
  };

  while ((match = pattern.exec(source)) !== null) {
    addText(source.slice(last, match.index));
    container.appendChild(aiCodeBlock(match[1], match[2].replace(/\s+$/, '')));
    last = match.index + match[0].length;
  }
  addText(source.slice(last));

  if (!container.childNodes.length) {
    container.appendChild(el('div', { className: 'rb-ai-text', text: source }));
  }
}

function aiCodeBlock(lang, code) {
  const copy = el('button', {
    className: 'rb-btn rb-btn--ghost rb-btn--sm',
    attrs: { type: 'button', 'data-action': 'copy-code' }
  }, [icon('copy'), el('span', { text: '复制' })]);
  copy.dataset.code = code;

  return el('div', { className: 'rb-ai-code' }, [
    el('div', { className: 'rb-ai-code-head' }, [
      el('span', { className: 'rb-ai-code-lang', text: lang || 'text' }),
      copy
    ]),
    el('pre', {}, [el('code', { text: code })])
  ]);
}

async function onAiMessageClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;

  if (button.dataset.action === 'copy-code') {
    const ok = await copyText(button.dataset.code || '');
    toast(ok ? '代码已复制' : '复制失败', ok ? 'success' : 'danger', 1400);
    return;
  }

  if (button.dataset.action === 'copy-message') {
    const message = button.closest('.rb-ai-msg');
    const ok = await copyText(message?.dataset.content || '');
    toast(ok ? '完整回复已复制' : '复制失败', ok ? 'success' : 'danger', 1400);
  }
}

async function sendAi(question) {
  if (state.ai.busy) return;

  // 未配置 / 未启用时就地提示，不把用户直接丢到设置首页：
  // 面板内已有引导卡片说明缺什么，失败时把焦点交给“去配置 AI”按钮
  const readiness = aiReadiness();
  if (!readiness.ready) {
    renderAiConfigNotice(readiness);
    toast(readiness.notice || 'AI 尚未配置', 'warn', 3200);
    $('#ai-config-action')?.focus({ preventScroll: true });
    return;
  }

  const history = state.ai.messages
    // 失败 / 已停止的回复会被存成普通 assistant 消息，若带进上下文，
    // 模型会把“请求失败：…”当成自己说过的话，污染后续回答
    .filter((message) => !message.pending && !message.error)
    .slice(-Math.max(0, Number(state.settings.ai.historyLimit) || 6))
    .map((message) => ({ role: message.role, content: message.content }));

  state.ai.messages.push({ role: 'user', content: question, ts: Date.now() });
  const assistant = { role: 'assistant', content: '', ts: Date.now(), pending: true };
  state.ai.messages.push(assistant);
  // 只保留最近 40 条，避免存储无限增长
  if (state.ai.messages.length > 40) state.ai.messages = state.ai.messages.slice(-40);

  state.ai.busy = true;
  setAiBusy(true);
  renderAiMessages();

  const controller = new AbortController();
  state.ai.controller = controller;
  const platform = state.ai.platform === 'all' ? null : state.data.platformMap.get(state.ai.platform) || null;

  // 只在本地检索少量最相关条目作为示例，不发送全库；检索失败不影响请求本身
  let examples = [];
  if (state.settings.ai.includeLibraryExamples) {
    try {
      examples = retrieveExamples({
        question,
        snippets: state.data.snippets,
        payloads: state.data.payloads,
        platformId: state.ai.platform
      });
    } catch {
      examples = [];
    }
  }

  try {
    const answer = await requestAI({
      settings: state.settings,
      platform,
      examples,
      question,
      history,
      signal: controller.signal,
      onDelta: (delta) => {
        assistant.content += delta;
        updateStreamingText(assistant.content);
      }
    });
    assistant.content = answer;
    assistant.pending = false;
  } catch (error) {
    assistant.pending = false;
    if (controller.signal.aborted) {
      // 用户主动点击“停止”或按 Esc，不当作错误提示，消息也不走红色错误样式
      assistant.content = assistant.content || '已停止生成。';
      toast('已停止生成', 'info', 1400);
    } else {
      assistant.error = true;
      if (error instanceof AIError) {
        assistant.errorCode = error.code;
        assistant.content = assistant.content || `请求失败：${error.message}`;
        if (['disabled', 'config', 'permission', 'auth', 'quota'].includes(error.code)) {
          toast(error.message, 'danger', 3600);
        }
      } else {
        assistant.content = assistant.content || '请求失败，请稍后重试。';
        toast('请求失败，请检查网络或接口配置', 'danger');
      }
    }
  } finally {
    state.ai.busy = false;
    state.ai.controller = null;
    setAiBusy(false);
    // 收尾会把消息整体重渲染：用户若正在上翻历史（未贴底），保持其阅读位置，
    // 否则刚改好的“流式输出不抢滚动”会在最后一帧被推翻。
    const holder = $('#ai-messages');
    const pinned = !holder.scrollHeight
      || holder.scrollHeight - holder.scrollTop - holder.clientHeight < 48;
    const previousTop = holder.scrollTop;
    renderAiMessages();
    if (!pinned && holder.scrollHeight) {
      holder.scrollTop = previousTop;
      aiScroll = holder.scrollTop;
    }
    try {
      await setAiHistory(
        state.ai.messages
          .filter((message) => !message.pending)
          .slice(-40)
          .map((message) => ({ role: message.role, content: message.content, ts: message.ts }))
      );
    } catch {
      // 历史保存失败只影响下次打开时的记录，不应让按钮和状态栏卡在“生成中”
    }
    updateAiStatus();
  }
}

function updateStreamingText(content) {
  const holder = $('#ai-messages');
  const last = holder.querySelector('.rb-ai-msg:last-child .rb-ai-text');
  if (!last) return;

  // 更新前先判断用户是否停留在底部：正在往上翻历史时不要强行拽回底部，
  // 否则长回答流式输出期间根本没法回看前面的内容。
  const pinned = holder.scrollHeight - holder.scrollTop - holder.clientHeight < 48;
  last.textContent = content;
  if (pinned) scrollAiBottom();
}

function setAiBusy(busy) {
  const button = $('#ai-send');
  button.replaceChildren(icon(busy ? 'stop' : 'send'), el('span', { text: busy ? '停止' : '发送' }));
  button.classList.toggle('is-stop', busy);
  button.title = busy ? '停止生成（Esc）' : `发送（${SHORTCUT.send}）`;

  // 生成期间标记消息区为 busy：aria-live 会推迟到结束再播报，
  // 避免流式输出逐字触发读屏软件反复朗读
  $('#ai-messages').setAttribute('aria-busy', String(busy));

  if (busy) {
    button.onclick = (event) => {
      event.preventDefault();
      state.ai.controller?.abort();
    };
  } else {
    button.onclick = null;
  }
  // 页脚提示随生成状态切换（Esc 停止 / Ctrl+Enter 发送）
  renderFooter();
}

function scrollAiBottom() {
  const holder = $('#ai-messages');
  // 面板隐藏时 scrollHeight 为 0，此时不要写入，否则会把记忆位置清零
  if (!holder || !holder.scrollHeight) return;
  holder.scrollTop = holder.scrollHeight;
  aiScroll = holder.scrollTop;
}

/* ------------------------------------------------------------------ */
/* 翻译                                                                */
/* ------------------------------------------------------------------ */

const TRANSLATE_ENGINES = ['auto', 'local', 'ai', ...ONLINE_PROVIDER_IDS];
const TRANSLATE_TYPING_DELAY = 700;
const TRANSLATE_PASTE_DELAY = 120;

let translateTimer = null;

/**
 * 预热任务：第一次创建内置翻译器要下载语言模型（本机实测约 5 秒），
 * 提前在用户点击翻译标签 / 聚焦输入框时启动，粘贴时就能直接复用。
 */
let translatePrewarm = null;

/** 排定一次翻译：打字用较长防抖，粘贴用短延迟，保证“粘完马上出结果” */
function scheduleTranslate(delay = TRANSLATE_TYPING_DELAY) {
  if (translateTimer) clearTimeout(translateTimer);
  translateTimer = setTimeout(() => {
    translateTimer = null;
    void runTranslate();
  }, delay);
}

/** 取消进行中的翻译，并让所有未完成的回调失效 */
function cancelTranslate() {
  if (translateTimer) {
    clearTimeout(translateTimer);
    translateTimer = null;
  }
  state.translate.controller?.abort();
  state.translate.controller = null;
  state.translate.busy = false;
  state.translate.runId += 1;

  // 取消后要撤掉“正在翻译…”的等待态，否则 Esc 中止后会一直停在动画和占位上，
  // 让人误以为任务仍在后台进行。已有部分译文保留，只是不再显示等待动画。
  const output = $('#translate-output');
  const placeholder = $('#translate-placeholder');
  if (output) output.classList.remove('is-pending');
  if (placeholder) placeholder.textContent = '译文会显示在这里';
}

function updateTranslateMeta(direction) {
  const node = $('#translate-meta');
  if (!node) return;
  const dir = direction || currentTranslateDirection();
  const length = ($('#translate-input')?.value || '').trim().length;
  node.textContent = length ? `${dir.label} · ${length} 字符` : dir.label;
}

function currentTranslateDirection() {
  return detectDirection($('#translate-input')?.value || '');
}

function setTranslateOutput(text, { pending = false } = {}) {
  const output = $('#translate-output');
  const placeholder = $('#translate-placeholder');
  const copyButton = $('#translate-copy');
  if (!output) return;

  const value = String(text || '');
  output.textContent = value;
  output.classList.toggle('is-pending', pending);
  if (placeholder) {
    placeholder.hidden = Boolean(value);
    placeholder.textContent = pending ? '正在翻译…' : '译文会显示在这里';
  }
  if (copyButton) copyButton.disabled = !value.trim();
  if (value) output.scrollTop = output.scrollHeight;
}

function resetTranslateOutput() {
  setTranslateOutput('');
  refreshTranslateStatus();
}

function setTranslateStatus(text, stateName = 'off') {
  const node = $('#translate-status');
  if (!node) return;
  node.textContent = text;
  node.dataset.state = stateName;
}

/**
 * 顶部的引擎状态：优先展示当前选择实际会走哪条链路，
 * 避免用户选了“自动”却不知道这次到底用的本地还是 AI。
 */
function refreshTranslateStatus() {
  if (state.translate.busy) return;
  const local = state.translate.localState;
  const ai = aiReadiness();
  const engine = state.translate.engine;

  if (engine === 'ai') {
    const profile = getActiveProfile(state.settings);
    if (ai.ready) setTranslateStatus(`AI · ${profile?.model || ''}`.trim(), 'ok');
    else setTranslateStatus('AI 未配置', 'warn');
    return;
  }

  if (engine === 'local') {
    if (local === 'available') setTranslateStatus('内置引擎 · 就绪', 'ok');
    else if (local === 'downloadable') setTranslateStatus('内置引擎 · 首次需下载模型', 'warn');
    else if (local === 'downloading') setTranslateStatus('内置引擎 · 模型下载中', 'warn');
    else if (local === 'unsupported') setTranslateStatus('当前浏览器不支持内置引擎', 'warn');
    else setTranslateStatus('内置语言模型不可用', 'warn');
    return;
  }

  const online = getOnlineProvider(engine);
  if (online) {
    const ready = checkProviderReady(engine, state.settings);
    if (ready.ready) setTranslateStatus(`${online.name} · 就绪`, 'ok');
    else setTranslateStatus(`${online.shortName} 未配置`, 'warn');
    return;
  }

  if (local === 'available') setTranslateStatus('内置引擎 · 就绪', 'ok');
  else if (local === 'downloadable' || local === 'downloading') setTranslateStatus('内置引擎 · 首次需下载模型', 'warn');
  else if (ai.ready) setTranslateStatus('内置不可用 · 自动用 AI', 'warn');
  else setTranslateStatus('需 Chrome 138+ 或配置 AI', 'warn');
}

/**
 * 在线翻译的外发提示。
 * 阅读页在切到在线引擎时会提示一次，面板此前没有对应提示——用户可能以为
 * “翻译”始终在本机完成，从而把密钥、Cookie 之类内容粘进在线引擎。
 */
function showOnlineTranslateNotice(online) {
  renderTranslateNotice(
    `${online.name} 会把待翻译文本发送到第三方翻译服务，请勿粘贴密钥、Cookie 等敏感内容；内置引擎完全在本机运行。`,
    '改用内置',
    () => {
      state.translate.engine = 'local';
      const select = $('#translate-engine');
      if (select) select.value = 'local';
      renderTranslateNotice('');
      refreshTranslateStatus();
      persistUiState();
    }
  );
}

/**
 * 面板内提示条：文案与操作按钮由一个入口统一写入，
 * 避免多个错误分支各自拼 DOM 造成文案与按钮错位。
 */
function renderTranslateNotice(text = '', actionLabel = '', action = null) {
  const notice = $('#translate-notice');
  const textNode = $('#translate-notice-text');
  const actionButton = $('#translate-notice-action');
  if (!notice || !textNode || !actionButton) return;

  if (!text) {
    notice.hidden = true;
    actionButton.hidden = true;
    actionButton.onclick = null;
    return;
  }

  notice.hidden = false;
  textNode.textContent = text;
  actionButton.hidden = !actionLabel;
  actionButton.textContent = actionLabel || '';
  actionButton.onclick = actionLabel && typeof action === 'function' ? action : null;
}

/* ---------------- PDF 对照阅读入口 ---------------- */

// 当前标签的翻译入口：PDF 走对照阅读页，普通网页走整页翻译
const pageEntry = { tabId: -1, url: '', title: '', index: -1, isPdf: false, token: 0 };

/** 带 .pdf 后缀的地址直接判定为 PDF */
function looksLikePdfUrl(url) {
  return /\.pdf(?:[?#]|$)/i.test(url);
}

/**
 * 检测当前标签能否翻译，并切换入口按钮的文案。
 * 只按后缀判断 PDF：之前为了识别没有后缀的 PDF 会发探测请求，
 * 但每个网页都发一次既慢又有副作用；现在改成点「翻译整页」注入失败时
 * 自动退回对照阅读页，交给阅读页去报「不是有效 PDF」。
 */
async function refreshPageEntry() {
  const bar = $('#translate-page');
  if (!bar) return;
  const token = (pageEntry.token += 1);
  bar.hidden = true;
  pageEntry.tabId = -1;
  pageEntry.url = '';

  let tab = null;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    return;
  }
  const url = String(tab?.url || '');
  if (!/^https?:\/\//i.test(url)) return;
  if (token !== pageEntry.token) return;

  pageEntry.tabId = Number.isInteger(tab?.id) ? tab.id : -1;
  pageEntry.url = url;
  pageEntry.title = String(tab?.title || '').trim();
  pageEntry.index = Number.isInteger(tab?.index) ? tab.index : -1;
  pageEntry.isPdf = looksLikePdfUrl(url);

  const text = $('#translate-page-text');
  const button = $('#translate-page-open');
  if (pageEntry.isPdf) {
    if (text) text.textContent = '当前标签是一篇 PDF，可以整篇对照阅读';
    if (button) {
      button.textContent = '对照阅读';
      button.title = '左侧原页、右侧译文，逐页阅读整篇文档';
    }
  } else {
    if (text) text.textContent = '当前网页可以整页翻译：原文保留，译文逐段对照';
    if (button) {
      button.textContent = '翻译整页';
      button.title = '在网页上插入中文对照，可随时隐藏或还原';
    }
  }
  bar.hidden = false;
}

/** 打开对照阅读页；紧挨着原标签，读完关掉就能回到论文 */
function openPdfReader() {
  if (!pageEntry.url) return;
  const target = new URL(chrome.runtime.getURL('src/reader/reader.html'));
  target.searchParams.set('src', pageEntry.url);
  if (pageEntry.title) target.searchParams.set('title', pageEntry.title.slice(0, 120));
  const options = { url: target.toString(), active: true };
  if (pageEntry.index >= 0) options.index = pageEntry.index + 1;
  void chrome.tabs.create(options);
}

/**
 * 整页翻译：按需注入内容脚本，不在设置里常驻，未使用时不影响任何页面。
 * 注入失败通常说明当前是 PDF 阅读器或受限页面，直接退回对照阅读。
 */
async function startPageTranslate() {
  if (pageEntry.tabId < 0) return;
  const tabId = pageEntry.tabId;
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['src/content/page-translate.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/content/page-translate.js']
    });
    // 面板留着会挡住页面，翻译已经交给内容脚本自己跑
    if (state.isPopup) window.close();
  } catch {
    openPdfReader();
  }
}

/**
 * 点入口按钮：先确认当前标签实际返回的是不是 PDF。
 * 只看地址后缀会漏掉 /pdf/编号 这类没有后缀的论文地址，
 * 往 PDF 阅读器里注入脚本只会得到「没有找到可翻译的正文」，
 * 所以点击时让后台读一次响应头（只读首块，不下载整份文件）再决定去向。
 */
async function openPageTranslateEntry() {
  if (pageEntry.isPdf) {
    openPdfReader();
    return;
  }

  const button = $('#translate-page-open');
  const label = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = '识别页面…';
  }
  try {
    const result = await chrome.runtime.sendMessage({ type: 'rb:detect-pdf', url: pageEntry.url });
    if (result?.ok && result.isPdf) {
      openPdfReader();
      return;
    }
  } catch {
    /* 探测失败就按普通网页处理，注入失败时还会退回对照阅读 */
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }

  await startPageTranslate();
}

/** 初始化：恢复引擎选择，并探测内置语言模型的本机状态 */
async function initTranslateStatus() {
  const select = $('#translate-engine');
  if (select) select.value = state.translate.engine;
  // 恢复上次选择的在线引擎时同样提示一次外发范围，避免“静默联网”
  const online = getOnlineProvider(state.translate.engine);
  if (online) showOnlineTranslateNotice(online);
  updateTranslateMeta();
  refreshTranslateStatus();
  state.translate.localState = await localAvailability({ source: 'en', target: 'zh' });
  refreshTranslateStatus();
}

/**
 * 预热内置翻译器。
 * 只应在用户手势内调用：Chrome 对“需要下载模型”的创建操作要求手势，
 * 否则直接报 Requires a user gesture。失败保持静默——真正翻译时还会再试一次，
 * 缓存失败实例的清理已经在 translate.js 里处理。
 */
function prewarmTranslate() {
  if (state.translate.prewarmed || state.translate.prewarmFailed || translatePrewarm) return;
  if (state.translate.engine === 'ai' || ONLINE_PROVIDER_IDS.includes(state.translate.engine)) return;
  const local = state.translate.localState;
  if (local === 'unsupported' || local === 'unavailable') return;

  translatePrewarm = prewarmLocalTranslator(
    { source: 'en', target: 'zh' },
    {
      onProgress: (progress) => {
        setTranslateStatus(`首次下载语言模型 ${Math.round(progress * 100)}%`, 'loading');
      }
    }
  )
    .then(() => {
      state.translate.prewarmed = true;
      state.translate.localState = 'available';
      refreshTranslateStatus();
    })
    .catch((error) => {
      // 手势缺失是时机问题（页面刚打开、用户还没操作），下次点击还能再试；
      // 真正的下载失败则不再反复重试，等用户粘贴时再现场创建一次
      if (!/user gesture/i.test(String(error?.message || ''))) {
        state.translate.prewarmFailed = true;
      }
      refreshTranslateStatus();
    })
    .finally(() => {
      translatePrewarm = null;
    });
}

/**
 * 执行一次翻译。
 * 自动模式的处理顺序：内置模型可用就用内置（快、离线），
 * 不可用或创建失败时退回 AI（准、需要 Key），全程只发一次结果。
 */
async function runTranslate({ engine: forcedEngine = '' } = {}) {
  const input = $('#translate-input');
  if (!input) return;

  if (translateTimer) {
    clearTimeout(translateTimer);
    translateTimer = null;
  }
  state.translate.controller?.abort();
  state.translate.controller = null;
  const runId = ++state.translate.runId;

  const raw = input.value.trim();
  updateTranslateMeta();
  if (!raw) {
    resetTranslateOutput();
    return;
  }

  const direction = detectDirection(raw);
  updateTranslateMeta(direction);
  const clipped = raw.length > MAX_INPUT_CHARS ? raw.slice(0, MAX_INPUT_CHARS) : raw;
  const clipNote = raw.length > MAX_INPUT_CHARS
    ? `文本较长，本次只翻译前 ${MAX_INPUT_CHARS} 个字符；可分段粘贴获取完整译文。`
    : '';

  const pref = forcedEngine || state.translate.engine;
  const onlinePref = getOnlineProvider(pref);

  // 在线引擎与 AI 精翻都不依赖内置模型，跳过可用性查询省掉一次等待
  let availability = state.translate.localState;
  if (!onlinePref && pref !== 'ai') {
    availability = await localAvailability(direction);
    if (runId !== state.translate.runId) return;
    if (direction.target === 'zh') {
      state.translate.localState = availability;
    }
  }

  const ai = aiReadiness();
  const localUsable = availability === 'available' || availability === 'downloadable' || availability === 'downloading';
  let engine = '';
  if (onlinePref) engine = checkProviderReady(pref, state.settings).ready ? pref : '';
  else if (pref === 'ai') engine = ai.ready ? 'ai' : '';
  else if (pref === 'local') engine = localUsable ? 'local' : '';
  else engine = localUsable ? 'local' : ai.ready ? 'ai' : '';

  if (!engine) {
    const message = onlinePref
      ? checkProviderReady(pref, state.settings).message || '在线翻译引擎尚未配置。'
      : pref === 'ai'
        ? ai.notice || 'AI 精翻尚未就绪，请先在设置中配置模型。'
        : '内置翻译当前不可用（需要 Chrome 138+ 且可下载语言模型）。可升级浏览器，或在设置中配置 AI 模型后使用“AI 精翻”。';
    setTranslateOutput('');
    renderTranslateNotice(message, onlinePref ? '去设置' : '去设置 AI', () => openOptions(onlinePref ? 'translate' : 'ai'));
    setTranslateStatus(onlinePref ? `${onlinePref.shortName} 未配置` : pref === 'ai' ? 'AI 未配置' : '引擎不可用', 'danger');
    return;
  }

  renderTranslateNotice(clipNote);
  state.translate.busy = true;
  state.translate.controller = new AbortController();
  const { signal } = state.translate.controller;
  setTranslateOutput('', { pending: true });
  setTranslateStatus(
    engine === 'ai' ? 'AI 翻译中…' : getOnlineProvider(engine) ? `${getOnlineProvider(engine).shortName} 翻译中…` : '翻译中…',
    'loading'
  );
  renderFooter();

  try {
    if (engine === 'local') {
      const result = await translateLocal(clipped, {
        signal,
        onProgress: (progress) => {
          if (runId !== state.translate.runId) return;
          setTranslateStatus(`下载语言模型 ${Math.round(progress * 100)}%`, 'loading');
        },
        onChunk: (partial) => {
          if (runId !== state.translate.runId) return;
          setTranslateOutput(partial, { pending: true });
        }
      });
      if (runId !== state.translate.runId) return;
      setTranslateOutput(result.text);
      state.translate.localState = 'available';
      setTranslateStatus(`内置翻译 · ${result.direction.label}`, 'ok');
    } else if (getOnlineProvider(engine)) {
      const result = await translateOnline(engine, clipped, {
        settings: state.settings,
        direction,
        signal
      });
      if (runId !== state.translate.runId) return;
      setTranslateOutput(result.text);
      setTranslateStatus(`${result.provider.name} · ${result.direction.label}`, 'ok');
    } else {
      let buffer = '';
      const result = await translateAI({
        settings: state.settings,
        text: clipped,
        direction,
        signal,
        onDelta: (delta) => {
          if (runId !== state.translate.runId) return;
          buffer += delta;
          setTranslateOutput(buffer, { pending: true });
        }
      });
      if (runId !== state.translate.runId) return;
      setTranslateOutput(result || buffer);
      const profile = getActiveProfile(state.settings);
      setTranslateStatus(`AI 精翻 · ${profile?.model || '完成'}`, 'ok');
    }
  } catch (error) {
    if (runId !== state.translate.runId) return;
    if (error?.name === 'AbortError') return;

    // 自动模式下内置引擎临时失败（模型损坏、下载中断等）时静默改用 AI
    if (engine === 'local' && pref === 'auto' && aiReadiness().ready) {
      state.translate.busy = false;
      state.translate.controller = null;
      void runTranslate({ engine: 'ai' });
      return;
    }

    setTranslateOutput('');
    const aiReady = aiReadiness().ready;
    const onlineEngine = Boolean(getOnlineProvider(engine));
    const needsConfig = onlineEngine && ['config', 'auth', 'quota'].includes(error?.code || '');
    let actionLabel = '去设置';
    let action = () => openOptions(onlineEngine ? 'translate' : 'ai');
    if (needsConfig) {
      action = () => openOptions('translate');
    } else if ((engine === 'local' || onlineEngine) && aiReady) {
      actionLabel = '改用 AI 精翻';
      action = () => void runTranslate({ engine: 'ai' });
    } else if (onlineEngine) {
      actionLabel = '重试';
      action = () => void runTranslate();
    }
    renderTranslateNotice(`翻译失败：${error?.message || '请稍后重试。'}`, actionLabel, action);
    setTranslateStatus('翻译失败', 'danger');
  } finally {
    if (runId === state.translate.runId) {
      state.translate.busy = false;
      state.translate.controller = null;
      renderFooter();
    }
  }
}

function bindTranslate() {
  const input = $('#translate-input');
  const select = $('#translate-engine');
  if (!input || !select) return;

  select.value = state.translate.engine;
  select.addEventListener('change', () => {
    state.translate.engine = TRANSLATE_ENGINES.includes(select.value) ? select.value : 'auto';
    const online = getOnlineProvider(state.translate.engine);
    if (online) showOnlineTranslateNotice(online);
    else renderTranslateNotice('');
    refreshTranslateStatus();
    persistUiState();
    // 从“只用 AI”切回默认/本地时，借这次点击把模型下载提前启动
    prewarmTranslate();
    if (input.value.trim()) scheduleTranslate(0);
  });

  // 面板内的第一次点击 / 聚焦 / 按键都可能是“接下来要粘贴”的前兆，
  // 在这些手势里预热翻译器，等真正粘贴时模型通常已经就绪
  $('#panel-translate')?.addEventListener('pointerdown', prewarmTranslate);
  input.addEventListener('focus', prewarmTranslate);

  input.addEventListener('input', () => {
    updateTranslateMeta();
    if (!input.value.trim()) {
      cancelTranslate();
      resetTranslateOutput();
      renderTranslateNotice('');
      return;
    }
    scheduleTranslate(TRANSLATE_TYPING_DELAY);
  });

  // paste 事件触发时 textarea 的值还没更新，放到下一轮事件循环读取
  input.addEventListener('paste', () => {
    setTimeout(() => {
      updateTranslateMeta();
      scheduleTranslate(TRANSLATE_PASTE_DELAY);
    }, 0);
  });

  input.addEventListener('keydown', (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key === 'Enter') {
      event.preventDefault();
      void runTranslate();
    }
  });

  const aiButton = $('#translate-ai');
  if (aiButton) {
    aiButton.addEventListener('click', () => {
      const readiness = aiReadiness();
      if (!readiness.ready) {
        renderTranslateNotice(readiness.notice || 'AI 精翻尚未就绪，请先在设置中配置模型。', '去设置', () => openOptions('ai'));
        setTranslateStatus('AI 未配置', 'danger');
        return;
      }
      if (!input.value.trim()) {
        input.focus();
        return;
      }
      void runTranslate({ engine: 'ai' });
    });
  }

  const copyButton = $('#translate-copy');
  if (copyButton) {
    copyButton.addEventListener('click', async () => {
      const text = $('#translate-output')?.textContent || '';
      if (!text.trim()) return;
      const ok = await copyText(text);
      toast(ok ? '译文已复制' : '复制失败，请手动选择文本复制', ok ? 'success' : 'danger');
    });
  }

  const clearButton = $('#translate-clear');
  if (clearButton) {
    clearButton.addEventListener('click', () => {
      cancelTranslate();
      input.value = '';
      updateTranslateMeta();
      resetTranslateOutput();
      renderTranslateNotice('');
      input.focus();
    });
  }

  $('#translate-page-open')?.addEventListener('click', openPageTranslateEntry);

  // Esc 取消正在进行的翻译，与 AI 面板的操作习惯保持一致
  document.addEventListener('keydown', (event) => {
    // 弹层打开时 Esc 属于弹层，不能顺带取消后台翻译
    if (event.key !== 'Escape' || document.querySelector('.rb-overlay, .rb-note-overlay')) return;
    if (state.tab !== 'translate' || !state.translate.busy) return;
    cancelTranslate();
    setTranslateStatus('已取消', 'off');
    renderFooter();
  });
}

/* ------------------------------------------------------------------ */
/* 页脚与整体渲染                                                      */
/* ------------------------------------------------------------------ */

function renderAll() {
  renderSnippets();
  renderPayloads();
  renderCyber();
  renderPromptLibrary();
  updateAiStatus();
  renderFooter();
}

function renderFooter() {
  const count = $('#footer-count');
  const hint = $('#footer-hint');
  if (!count || !hint) return;

  renderHiddenFooter();

  if (state.tab === 'ai') {
    count.textContent = 'AI 输出仅供辅助，请核对字段后使用';
    // 生成中把快捷键提示换成“停止”，让用户知道此刻能做什么
    hint.textContent = state.ai.busy ? 'Esc 停止生成' : `${SHORTCUT.send} 发送`;
    return;
  }

  if (state.tab === 'cyber') {
    const configured = SEARCH_PROVIDERS.filter((provider) => cyberProviderConfigured(provider.id)).length;
    count.textContent = state.cyber.loading
      ? '正在向所选平台发起查询…'
      : `聚合查询：已配置 ${configured} / ${SEARCH_PROVIDERS.length} 个平台`;
    // 提示跟随当前模式：单平台时不再写“可多选平台”，避免和顶部按钮状态对不上
    hint.textContent = state.cyber.multi
      ? `Ctrl+Enter 查询 · 已选 ${state.cyber.providers.length} 个平台`
      : 'Ctrl+Enter 查询 · 单平台';
    return;
  }

  if (state.tab === 'translate') {
    count.textContent = state.translate.busy
      ? '正在翻译，结果会边生成边显示…'
      : '粘贴英文自动翻译 · 本地引擎不上传原文';
    hint.textContent = state.translate.busy ? 'Esc 取消' : `${SHORTCUT.send} 立即翻译`;
    return;
  }

  if (state.tab === 'tools') {
    count.textContent = '编解码 / 哈希 / 加解密均在本地完成';
    hint.textContent = 'Alt+1..6 切换标签';
    return;
  }

  const all = state.tab === 'snippets' ? state.data.snippets : state.data.payloads;
  const visible = state.tab === 'snippets' ? visibleSnippets().length : visiblePayloads().length;
  // 分母随“只看收藏”一起收敛，否则会出现“2 / 652 条”这种对不上的读数
  const total = applyFavorites(all).length;
  count.textContent = `${searchScopeLabel()}：${visible} / ${total} 条`;
  hint.textContent = `${SHORTCUT.search} 搜索 · 点条目右侧“复制”`;
}

/**
 * 有隐藏条目时，把页脚的快捷键提示换成“已隐藏 N 条 · 恢复”。
 * 隐藏入口在卡片上，恢复入口若只藏在设置页里，用户很容易找不到，
 * 所以列表页始终给一个一眼能看见的直达链接。
 */
function renderHiddenFooter() {
  const link = $('#footer-hidden');
  const hint = $('#footer-hint');
  if (!link || !hint) return;

  const total = state.hidden.length;
  // 隐藏条目只与语法库 / Payload 列表相关，AI 与聚合查询页脚不展示该入口
  const show = total > 0 && (state.tab === 'snippets' || state.tab === 'payloads');
  link.hidden = !show;
  hint.hidden = show;
  if (!show) return;

  link.textContent = `已隐藏 ${total} 条 · 恢复`;
  link.title = '打开设置页「内置条目显示」恢复';
}

/**
 * 页脚的结果范围文案。
 * 搜索与平台/类型筛选是叠加关系，所以搜索时要说清“在哪个范围内搜”，
 * 否则用户会以为搜索忽略了已选平台。
 */
function searchScopeLabel() {
  if (!state.query.trim()) return state.favoritesOnly ? '只看收藏' : '当前筛选';

  const scope = state.tab === 'snippets' ? state.platform : state.payloadGroup;
  if (state.favoritesOnly) {
    if (scope === '__recent') return '最近收藏内搜索';
    if (scope !== 'all') return state.tab === 'snippets' ? '收藏内平台搜索' : '收藏内类型搜索';
    return '收藏内搜索';
  }
  if (scope === '__recent') return '最近内搜索';
  if (scope !== 'all') return state.tab === 'snippets' ? '平台内搜索' : '类型内搜索';
  return '全库搜索';
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

init().catch((error) => {
  console.error('[RuleBox] 初始化失败', error);
  const holder = $('#snippet-list');
  if (holder) {
    holder.replaceChildren(
      emptyState({
        iconName: 'warning',
        title: '加载失败',
        desc: '数据文件读取失败，请重新加载扩展。若从本地预览，请通过静态服务器访问项目根目录。'
      })
    );
  }
});
