/**
 * PDF 阅读页的本地持久化：每篇文档的阅读偏好 + 按页缓存译文。
 *
 * 使用 IndexedDB 而不是 chrome.storage.local：整篇论文的译文很容易超过 storage 配额，
 * 且 PDF 解析结果本来就只在本机，不涉及同步。关闭阅读页后缓存仍在，重新打开
 * 同一篇文档可以直接恢复译文、页码与缩放，不必重复调用模型。
 */

const DB_NAME = 'rulebox-reader';
const DB_VERSION = 2;
const DOC_STORE = 'docs';
const PAGE_STORE = 'pages';
/** 原页自由批注：按 文档指纹 + 页码 保存，不随译文缓存过期清理 */
const ANNOT_STORE = 'annotations';
/** 译文缓存保留 45 天，避免长期使用后无限增长 */
const CACHE_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DOC_STORE)) {
        db.createObjectStore(DOC_STORE, { keyPath: 'fingerprint' });
      }
      if (!db.objectStoreNames.contains(PAGE_STORE)) {
        const store = db.createObjectStore(PAGE_STORE, { keyPath: 'key' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(ANNOT_STORE)) {
        const store = db.createObjectStore(ANNOT_STORE, { keyPath: 'key' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error || new Error('打开本地缓存失败'));
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('本地缓存操作失败'));
  });
}

async function withStore(name, mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let settled = false;
    const tx = db.transaction(name, mode);
    tx.oncomplete = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    tx.onerror = () => {
      if (!settled) {
        settled = true;
        reject(tx.error || new Error('本地缓存事务失败'));
      }
    };
    tx.onabort = () => {
      if (!settled) {
        settled = true;
        reject(tx.error || new Error('本地缓存事务已中止'));
      }
    };
    let result;
    try {
      result = action(tx.objectStore(Array.isArray(name) ? name[0] : name), tx);
    } catch (error) {
      settled = true;
      reject(error);
      return;
    }
    if (result !== undefined) {
      settled = true;
      if (result && typeof result.then === 'function') result.then(resolve, reject);
      else resolve(result);
    }
  });
}

/** 清理过期译文缓存；失败不影响阅读。整个会话只扫一次，避免每次写页都遍历全库 */
let prunedThisSession = false;

async function pruneExpiredPages() {
  if (prunedThisSession) return;
  prunedThisSession = true;
  try {
    const db = await openDb();
    const cutoff = Date.now() - CACHE_MAX_AGE_MS;
    await new Promise((resolve) => {
      const tx = db.transaction(PAGE_STORE, 'readwrite');
      const index = tx.objectStore(PAGE_STORE).index('updatedAt');
      const request = index.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (Number(cursor.value?.updatedAt) < cutoff) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
  } catch {
    // 缓存清理失败不影响翻译与阅读
  }
}

export async function getReaderPrefs(fingerprint) {
  if (!fingerprint) return null;
  try {
    const record = await withStore(DOC_STORE, 'readonly', (store) => requestToPromise(store.get(fingerprint)));
    return record?.prefs && typeof record.prefs === 'object' ? record.prefs : null;
  } catch {
    return null;
  }
}

/**
 * 旧版本在 PDF.js 接管缓冲区后读取字节数，部分文档以 0 字节生成了指纹。
 * 只在旧记录存在时沿用旧键。首次打开将其绑定到文件大小，后续不同大小
 * 的版本使用独立指纹。读写事务保证并行打开时不会同时认领同一份批注。
 */
export async function resolveReaderDocument(fingerprint, legacy, bytes) {
  const prefs = await getReaderPrefs(fingerprint);
  if (prefs || !legacy || legacy === fingerprint) return { fingerprint, prefs };
  let result = { fingerprint, prefs: null };
  await withStore([DOC_STORE, ANNOT_STORE], 'readwrite', (docs, tx) => {
    const previous = docs.get(legacy);
    const range = IDBKeyRange.bound(`${legacy}:`, `${legacy}:\uffff`);
    // 旧文档可能只写入了批注，还没来得及写入阅读偏好。
    const annotation = tx.objectStore(ANNOT_STORE).getKey(range);
    annotation.onsuccess = () => {
      const record = previous.result;
      if (!record && annotation.result === undefined) return;
      const saved = record?.prefs || {};
      if (saved.docBytes && saved.docBytes !== bytes) return;
      result = { fingerprint: legacy, prefs: saved };
      if (!saved.docBytes) {
        docs.put({ ...record, fingerprint: legacy, prefs: { ...saved, docBytes: bytes } });
      }
    };
  });
  return result;
}

export async function saveReaderPrefs(fingerprint, prefs) {
  if (!fingerprint) return;
  try {
    await withStore(DOC_STORE, 'readwrite', (store) => {
      store.put({ fingerprint, prefs, updatedAt: Date.now() });
    });
  } catch {
    // 偏好写入失败不打断阅读
  }
}

export async function getPageCache(key) {
  if (!key) return null;
  try {
    return await withStore(PAGE_STORE, 'readonly', (store) => requestToPromise(store.get(key)));
  } catch {
    return null;
  }
}

function annotationKey(fingerprint, pageNo) {
  return `${fingerprint}:${pageNo}`;
}

// 批注是用户创作的数据。区分读取失败与空列表，避免空数组覆盖本机记录。
export async function getPageAnnotations(fingerprint, pageNo) {
  if (!fingerprint || !Number.isFinite(Number(pageNo))) return [];
  const record = await withStore(ANNOT_STORE, 'readonly', (store) =>
    requestToPromise(store.get(annotationKey(fingerprint, Number(pageNo)))));
  if (!record) return [];
  if (!Array.isArray(record.annotations)) throw new Error('批注数据格式无效');
  return record.annotations;
}

export async function putPageAnnotations(fingerprint, pageNo, annotations) {
  const page = Number(pageNo);
  if (!fingerprint || !Number.isFinite(page) || !Array.isArray(annotations)) {
    throw new Error('批注数据无效');
  }
  const key = annotationKey(fingerprint, page);
  await withStore(ANNOT_STORE, 'readwrite', (store) => {
    if (!annotations.length) store.delete(key);
    else store.put({ key, fingerprint, pageNo: page, annotations, updatedAt: Date.now() });
  });
}

export async function putPageCache(key, payload) {
  if (!key || !payload) return;
  try {
    await withStore(PAGE_STORE, 'readwrite', (store) => {
      store.put({
        key,
        texts: Array.isArray(payload.texts) ? payload.texts : [],
        translations: Array.isArray(payload.translations) ? payload.translations : [],
        updatedAt: Date.now()
      });
    });
    void pruneExpiredPages();
  } catch {
    // 缓存写入失败只影响下次复用，不影响当前翻译
  }
}
