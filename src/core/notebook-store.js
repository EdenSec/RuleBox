/**
 * 笔记本本地存储（IndexedDB）
 * 设计说明：
 * - 笔记正文含图片 data URL，体积远超 chrome.storage.local 的配额，因此单独使用 IndexedDB；
 * - 数据库与扩展其他配置完全隔离，不与语法库、Cookie、AI 设置共享任何键；
 * - 所有数据只写入本机浏览器，模块内不发起任何网络请求。
 */

const DB_NAME = 'rulebox-notebook';
const DB_VERSION = 1;
const STORE_NAME = 'notes';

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
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('本地数据库打开失败'));
  });
  // 打开失败时清空缓存，下次调用可以重试，避免一直拿到同一个失败结果
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

/** 在指定事务中执行一次请求，统一封装成功与失败回调 */
function runRequest(mode, executor) {
  return openDatabase().then(
    (db) =>
      new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, mode);
        const store = transaction.objectStore(STORE_NAME);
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

/** 新增或覆盖一条笔记 */
export async function putNote(note) {
  if (!note || !note.id) throw new Error('笔记缺少标识');
  await runRequest('readwrite', (store) => store.put(note));
  return note;
}

/** 删除一条笔记 */
export async function deleteNote(id) {
  if (!id) return;
  await runRequest('readwrite', (store) => store.delete(id));
}

/** 统计笔记数量（列表页脚展示） */
export async function countNotes() {
  return runRequest('readonly', (store) => store.count());
}
