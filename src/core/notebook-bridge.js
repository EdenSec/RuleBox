/**
 * 阅读页与面板之间的笔记本联动。
 *
 * 职责只有三件事：
 * 1. 在用户点击的同步调用栈里打开侧边栏（不支持或失败时可按需退回标签页）；
 * 2. 新笔记写入 IndexedDB 后广播 noteId，让已经打开的侧边栏立即刷新并定位；
 * 3. 侧边栏尚未加载时留下一次性待处理请求，等面板初始化后再消费。
 *
 * 不读写笔记内容本身，避免与 notebook-store 的职责重叠。
 */

export const NOTEBOOK_UPDATED_MESSAGE = 'rb:notebook-updated';

const PENDING_KEY = 'rb.pendingNotebook';
/** 待处理请求只在短时间内有效，避免面板很久以后才打开时突然弹出旧笔记 */
const PENDING_TTL_MS = 30000;
const PANEL_PATH = 'src/popup/popup.html#notebook';

/** 当前浏览器窗口 ID 缓存：让 sidePanel.open 不必在点击回调里先 await，避免丢失用户手势 */
let cachedWindowId = null;

function chromeApi() {
  return typeof chrome !== 'undefined' ? chrome : null;
}

/** 页面初始化时提前取一次窗口 ID，后续打开侧边栏可以直接同步调用 */
export async function primeNotebookWindow() {
  const api = chromeApi();
  if (Number.isFinite(cachedWindowId)) return cachedWindowId;
  if (!api?.windows?.getCurrent) return null;
  try {
    const win = await api.windows.getCurrent();
    if (Number.isFinite(win?.id)) cachedWindowId = win.id;
    return cachedWindowId;
  } catch {
    return null;
  }
}

function pendingArea() {
  const api = chromeApi();
  return api?.storage?.session || api?.storage?.local || null;
}

export function canOpenNotebookSidePanel(settings) {
  const api = chromeApi();
  return Boolean(api?.sidePanel?.open) && settings?.features?.sidePanel !== false;
}

/**
 * 打开侧边栏。必须在用户点击事件里同步触发调用，否则 Chrome 会以缺少手势拒绝。
 * fallbackTab 为 true 且侧边栏不可用时，在标签页里打开同一个面板并直达笔记本。
 */
export async function openNotebookPanel({ settings = null, fallbackTab = true } = {}) {
  const api = chromeApi();
  if (canOpenNotebookSidePanel(settings)) {
    try {
      let windowId = cachedWindowId;
      if (!Number.isFinite(windowId)) {
        const win = await api.windows.getCurrent();
        windowId = win?.id;
      }
      if (Number.isFinite(windowId)) {
        // 命中缓存时 sidePanel.open 在点击的同步调用栈里发起，不会因 await 丢失手势
        await api.sidePanel.open({ windowId });
        return 'sidepanel';
      }
    } catch {
      // 落到下面的标签页兜底
    }
  }
  if (!fallbackTab) return 'failed';
  try {
    const url = api.runtime.getURL(PANEL_PATH);
    if (api.tabs?.create) {
      await api.tabs.create({ url });
      return 'tab';
    }
  } catch {
    // 打开标签页也失败时交由调用方提示
  }
  return 'failed';
}

async function writePending(payload) {
  const area = pendingArea();
  if (!area) return;
  try {
    await area.set({ [PENDING_KEY]: payload });
  } catch {
    // 待处理请求只是兜底，写失败不影响已保存的笔记与消息广播
  }
}

export async function clearPendingNotebookRequest() {
  const area = pendingArea();
  if (!area) return;
  try {
    await area.remove(PENDING_KEY);
  } catch {
    // 忽略
  }
}

/**
 * 笔记保存成功后调用：
 * - 先写入一次性待处理请求，覆盖“侧边栏刚被打开还没初始化完”的竞态；
 * - 再广播消息，覆盖“侧边栏早已打开”的实时刷新场景。
 */
export async function announceNotebookSaved(noteId) {
  const id = String(noteId || '');
  if (!id) return;
  await writePending({ noteId: id, at: Date.now() });
  const api = chromeApi();
  if (!api?.runtime?.sendMessage) return;
  try {
    api.runtime.sendMessage({ type: NOTEBOOK_UPDATED_MESSAGE, noteId: id }, () => {
      // 没有任何页面监听时 Chrome 会设置 lastError，这里读一下避免控制台告警
      void api.runtime.lastError;
    });
  } catch {
    // 忽略：面板初始化时会从待处理请求里恢复
  }
}

/** 面板初始化时读取并删除待处理请求；过期或格式不对返回 null */
export async function consumePendingNotebookRequest() {
  const area = pendingArea();
  if (!area) return null;
  try {
    const data = await area.get(PENDING_KEY);
    const payload = data?.[PENDING_KEY];
    await area.remove(PENDING_KEY);
    if (!payload || typeof payload !== 'object') return null;
    const at = Number(payload.at || 0);
    if (!at || Date.now() - at > PENDING_TTL_MS) return null;
    const noteId = String(payload.noteId || '');
    return noteId ? { noteId } : null;
  } catch {
    return null;
  }
}
