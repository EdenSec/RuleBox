/**
 * 笔记本本地存储（IndexedDB）
 * 设计说明：
 * - 笔记正文含图片 data URL，体积远超 chrome.storage.local 的配额，因此单独使用 IndexedDB；
 * - 数据库与扩展其他配置完全隔离，不与语法库、Cookie、AI 设置共享任何键；
 * - 所有数据只写入本机浏览器，模块内不发起任何网络请求。
 */

import { uid } from './utils.js';

const DB_NAME = 'rulebox-notebook';
const DB_VERSION = 2;
const STORE_NAME = 'notes';
/** 草稿表：只存当前编辑中、尚未保存的一份快照，用于弹窗被浏览器关闭后的恢复 */
const DRAFT_STORE = 'drafts';
const DRAFT_ID = 'active';

let dbPromise = null;

/** 打开数据库（首次创建 notes 表与更新时间索引） */
function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持本地数据库'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;
    // 已经因超时或失败返回过结果，之后到达的成功回调只负责关闭连接，避免留下僵尸连接
    let settled = false;
    // IndexedDB 在被其他窗口占用时可能既不成功也不失败，必须给出超时兜底，
    // 否则整个笔记本会永久停在“读取中”，用户看不到任何原因。
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(blocked
        ? '本地数据库被其他窗口占用，请关闭其他 RuleBox 窗口后重试'
        : '本地数据库打开超时，请稍后重试'));
    }, 8000);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        db.createObjectStore(DRAFT_STORE, { keyPath: 'id' });
      }
    };
    request.onblocked = () => {
      blocked = true;
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      // 超时后连接才打开：直接关闭，否则它会一直占着旧版本，挡住后续升级
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      // 主动让出旧连接，避免旧窗口一直挡住版本升级
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(request.error || new Error('本地数据库打开失败'));
    };
  });
  // 打开失败时清空缓存，下次调用可以重试，避免一直拿到同一个失败结果
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

/** 在指定事务中执行一次请求，统一封装成功与失败回调 */
function runRequest(mode, executor, storeName = STORE_NAME) {
  return openDatabase().then(
    (db) =>
      new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const store = transaction.objectStore(storeName);
        let result;
        try {
          const request = executor(store);
          if (request) request.onsuccess = () => { result = request.result; };
          if (request) request.onerror = () => reject(request.error || new Error('本地数据库操作失败'));
        } catch (error) {
          reject(error);
          return;
        }
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(transaction.error || new Error('本地数据库事务失败'));
        transaction.onabort = () => reject(transaction.error || new Error('本地数据库事务已中止'));
      })
  );
}

/**
 * 读取全部笔记，按更新时间倒序。
 * 未保存过的草稿没有 updatedAt，排在最后。
 */
export async function listNotes() {
  const notes = await runRequest('readonly', (store) => store.getAll());
  return (notes || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** 读取单条笔记 */
export async function getNote(id) {
  if (!id) return null;
  return runRequest('readonly', (store) => store.get(id));
}

/**
 * 新笔记与导入使用 add，冲突时另存副本。编辑时在同一个读写事务中
 * 比对打开时的版本，避免从旧窗口保存时覆盖另一窗口的更新或复活已删除记录。
 */
export async function putNote(note, { expectedUpdatedAt } = {}) {
  if (!note || !note.id) throw new Error('笔记缺少标识');
  let saved = note;
  await runRequest('readwrite', (store) => {
    // 导入时只取主键，避免为检测重复 ID 把整篇图文读入内存。
    const inserting = expectedUpdatedAt === undefined;
    const previous = inserting ? store.getKey(note.id) : store.get(note.id);
    previous.onsuccess = () => {
      if (!inserting && previous.result && (previous.result.updatedAt || 0) === expectedUpdatedAt) {
        saved = { ...note, updatedAt: Math.max(note.updatedAt, expectedUpdatedAt + 1) };
        store.put(saved);
        return;
      }
      if (!inserting || previous.result !== undefined) saved = { ...note, id: uid('note') };
      store.add(saved);
    };
  });
  return saved;
}

/** 只删除用户确认过的版本，旧窗口不能删除其他窗口刚保存的内容。 */
export async function deleteNote(id, expectedUpdatedAt) {
  if (!id) return false;
  let deleted = false;
  await runRequest('readwrite', (store) => {
    const previous = store.get(id);
    previous.onsuccess = () => {
      if (!previous.result || (previous.result.updatedAt || 0) !== expectedUpdatedAt) return;
      store.delete(id);
      deleted = true;
    };
  });
  return deleted;
}

/** 统计笔记数量（列表页脚展示） */
export async function countNotes() {
  return runRequest('readonly', (store) => store.count());
}

/** 保存编辑中的草稿（覆盖同一份记录，避免堆积） */
export async function saveDraft(draft) {
  if (!draft) return;
  await runRequest('readwrite', (store) => store.put({ ...draft, id: DRAFT_ID }), DRAFT_STORE);
}

/** 读取当前草稿，没有则返回 null */
export async function getDraft() {
  const draft = await runRequest('readonly', (store) => store.get(DRAFT_ID), DRAFT_STORE);
  return draft || null;
}

/** 清除草稿：保存、放弃或删除后调用 */
export async function clearDraft() {
  await runRequest('readwrite', (store) => store.delete(DRAFT_ID), DRAFT_STORE);
}
