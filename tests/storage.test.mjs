import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS, STORAGE_KEYS } from '../src/core/defaults.js';
import {
  applyConfig, getFavorites, getSettings, patchSettings, resetAll, saveSettings, validateConfig
} from '../src/core/storage.js';

function useLocalStorage(t) {
  const store = new Map();
  globalThis.window = { localStorage: {
    getItem(key) { return store.get(key) ?? null; },
    setItem(key, value) { store.set(key, value); },
    removeItem(key) { store.delete(key); }
  } };
  t.after(() => { delete globalThis.window; });
  return store;
}

const config = { app: 'RuleBox', type: 'config', version: 1, settings: { theme: 'light' } };

test('设置写入、导入和重置按调用顺序执行，重置不会被排队的旧保存覆盖', async (t) => {
  const store = useLocalStorage(t);
  store.set('unrelated', 'keep');
  await Promise.all([
    patchSettings({ theme: 'dark' }),
    applyConfig(config)
  ]);
  assert.equal((await getSettings()).theme, 'light');
  await Promise.all([
    patchSettings({ theme: 'dark' }),
    saveSettings({ theme: 'auto' })
  ]);
  assert.equal((await getSettings()).theme, 'auto');
  await Promise.all([patchSettings({ theme: 'dark' }), resetAll()]);
  for (const key of Object.values(STORAGE_KEYS)) assert.ok(!store.has(key));
  assert.equal(store.get('unrelated'), 'keep');
});

test('无效写入不会使后续设置队列停止', async (t) => {
  useLocalStorage(t);
  const failed = saveSettings([]);
  const next = patchSettings((draft) => { draft.theme = 'dark'; });
  await assert.rejects(failed, /设置数据无效/);
  await next;
  assert.equal((await getSettings()).theme, 'dark');
});

test('损坏或超限的配置整份拒绝，不截断列表或覆盖现有数据', async (t) => {
  const store = useLocalStorage(t);
  await saveSettings({ theme: 'dark' });
  store.set(STORAGE_KEYS.custom, JSON.stringify({ platforms: [{ id: 'existing' }], items: [] }));
  const before = new Map(store);
  const tooMany = Array(DEFAULT_SETTINGS.limits.maxCustomItems + 1).fill({ id: 'item' });
  for (const invalid of [
    { settings: { ui: [] } }, { settings: { ai: { profiles: [1] } } }, { favorites: [null] },
    { version: 2 }, { favorites: {} }, { variables: [] }, { custom: [] },
    { custom: { items: 'bad' } }, { custom: { items: [null] } },
    { custom: { platforms: [[]] } }, { custom: { platforms: tooMany } },
    { settings: { limits: { maxCustomItems: 999999 } }, custom: { items: tooMany } }
  ]) {
    const payload = { ...config, ...invalid };
    assert.equal(validateConfig(payload).ok, false);
    await assert.rejects(applyConfig(payload));
    assert.deepEqual(store, before);
  }
  assert.equal(validateConfig({ ...config, version: undefined }).ok, true);
});

test('读取旧收藏时跳过损坏的记录，兼容旧对象和字符串键', async (t) => {
  const store = useLocalStorage(t);
  const valid = ['item:a', { key: 'item:b' }];
  store.set(STORAGE_KEYS.favorites, JSON.stringify([...valid, null, 5, {}, { key: 3 }]));
  assert.deepEqual(await getFavorites(), valid);
  assert.equal(validateConfig({ ...config, favorites: valid }).ok, true);
});
