import assert from 'node:assert/strict';
import test from 'node:test';
import { mask } from '../src/core/logger.js';
import { applyConfig, exportConfig, getSettings, setVariables, saveSettings, validateConfig } from '../src/core/storage.js';
import { mergeSettings } from '../src/core/defaults.js';

test('日志脱敏覆盖请求头、查询参数、JSON 以及有分隔符的密钥', () => {
  const value = 'synthetic_' + '7'.repeat(20);
  for (const input of [
    'Cookie: sid=' + value + '; session=' + value,
    'Authorization: Basic ' + value,
    'https://example.test/?access_token=' + value + '&next=public',
    JSON.stringify({ token: value, password: value }),
    'sk-' + value
  ]) assert.ok(!mask(input).includes(value));
});

test('迁移时剔除隐含凭据，保留正常网址、设置和非敏感变量，不改动本机原值', async (t) => {
  const store = new Map();
  globalThis.window = { localStorage: {
    setItem(key, value) { store.set(key, value); },
    getItem(key) { return store.get(key) ?? null; }
  } };
  t.after(() => { delete globalThis.window; });

  const marker = 'sample-' + Date.now();
  const settings = mergeSettings({});
  const profile = settings.ai.profiles[0];
  profile.baseUrl = 'https://user:' + marker + '@example.test/v1?token=' + marker + '&team=abc';
  profile.apiKey = marker;
  profile.extraBody = JSON.stringify({ nested: [{ 'X-Api-Key': marker, top_p: 0.5 }] });
  settings.search.providers.fofa.apiKey = marker;
  settings.tools.lookup.providers.hashes.apiKey = marker;
  settings.translate = {
    libreUrl: 'https://tr.example.test/?api_key=' + marker,
    deeplApiKey: marker,
    libreApiKey: marker
  };
  settings.security = { virustotalApiKey: marker };
  await saveSettings(settings);
  const variables = { session_id: marker, cookie: marker, topic: 'demo' };
  await setVariables(variables);
  const exported = await exportConfig();
  assert.ok(!JSON.stringify(exported).includes(marker));
  assert.equal(exported.settings.translate.libreUrl, 'https://tr.example.test/');
  assert.equal(exported.settings.security.virustotalApiKey, '');
  assert.equal(exported.settings.ai.profiles[0].baseUrl, 'https://example.test/v1?team=abc');
  assert.deepEqual(JSON.parse(exported.settings.ai.profiles[0].extraBody), { nested: [{ top_p: 0.5 }] });
  assert.deepEqual(exported.variables, { topic: 'demo' });
  assert.equal((await getSettings()).ai.profiles[0].apiKey, marker);
  assert.equal((await getSettings()).ai.profiles[0].baseUrl, profile.baseUrl);

  assert.equal(validateConfig({ ...exported, settings: [] }).ok, false);
  const expectedLimits = structuredClone(settings.limits);
  settings.limits.maxCustomItems = 999999;
  const imported = await applyConfig({ ...exported, settings, variables });
  assert.deepEqual(imported.limits, expectedLimits);
  assert.ok(![...store.values()].join('').includes(marker));
  assert.equal(imported.ai.profiles[0].apiKey, '');
  assert.equal(imported.security.virustotalApiKey, '');
});
