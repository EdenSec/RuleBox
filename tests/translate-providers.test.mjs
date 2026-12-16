/**
 * 在线翻译引擎单元测试。
 * 通过替换 globalThis.fetch 模拟各引擎响应，不发起真实网络请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ONLINE_PROVIDER_IDS,
  getOnlineProvider,
  isOnlineProvider,
  checkProviderReady,
  translateOnline,
  TranslateProviderError
} from '../src/core/translate-providers.js';
import { mergeSettings } from '../src/core/defaults.js';

function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis.fetch = original;
    });
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function settingsWith(translate) {
  return mergeSettings({ translate });
}

test('在线引擎元数据与标识', () => {
  assert.deepEqual(ONLINE_PROVIDER_IDS, ['google', 'deepl', 'libretranslate']);
  for (const id of ONLINE_PROVIDER_IDS) {
    assert.equal(isOnlineProvider(id), true);
    assert.ok(getOnlineProvider(id).name);
  }
  assert.equal(isOnlineProvider('local'), false);
  assert.equal(getOnlineProvider('unknown'), null);
});

test('在线引擎配置校验', () => {
  assert.deepEqual(checkProviderReady('google', settingsWith({})), { ready: true, message: '' });
  assert.equal(checkProviderReady('deepl', settingsWith({})).ready, false);
  assert.equal(checkProviderReady('deepl', settingsWith({ deeplApiKey: '   ' })).ready, false);
  assert.equal(checkProviderReady('deepl', settingsWith({ deeplApiKey: 'abc:fx' })).ready, true);
  assert.equal(checkProviderReady('libretranslate', settingsWith({})).ready, false);
  assert.equal(checkProviderReady('libretranslate', settingsWith({ libreUrl: 'ftp://bad' })).ready, false);
  assert.equal(checkProviderReady('libretranslate', settingsWith({ libreUrl: 'https://tr.example.com' })).ready, true);
  assert.equal(checkProviderReady('nope', settingsWith({})).ready, false);
});

test('默认配置：translate 字段归一化并过滤非法地址', () => {
  const defaults = mergeSettings({});
  assert.deepEqual(defaults.translate, { deeplApiKey: '', libreUrl: '', libreApiKey: '' });

  const merged = mergeSettings({
    translate: { deeplApiKey: '  key:fx  ', libreUrl: 'javascript:alert(1)', libreApiKey: 'abc' }
  });
  assert.equal(merged.translate.deeplApiKey, 'key:fx');
  assert.equal(merged.translate.libreUrl, '');
  assert.equal(merged.translate.libreApiKey, 'abc');

  const http = mergeSettings({ translate: { libreUrl: 'http://localhost:5000' } });
  assert.equal(http.translate.libreUrl, 'http://localhost:5000');
});

test('Google 引擎：中文目标与英文目标、多段合并', async () => {
  const calls = [];
  await withFetch(async (url, options) => {
    calls.push({ url, options });
    return jsonResponse([[
      ['你好，', 'Hello, ', null, null, 10],
      ['世界', 'world', null, null, 10]
    ]]);
  }, async () => {
    const result = await translateOnline('google', 'Hello, world', { settings: settingsWith({}) });
    assert.equal(result.text, '你好，世界');
    assert.equal(result.direction.target, 'zh');
    assert.equal(result.provider.id, 'google');

    await translateOnline('google', '你好世界', { settings: settingsWith({}) });
  });

  assert.equal(calls.length, 2);
  const first = new URL(calls[0].url);
  assert.equal(first.hostname, 'translate.googleapis.com');
  assert.equal(first.searchParams.get('tl'), 'zh-CN');
  assert.equal(first.searchParams.get('sl'), 'en');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body, 'q=Hello%2C%20world');

  const second = new URL(calls[1].url);
  assert.equal(second.searchParams.get('tl'), 'en');
  assert.equal(second.searchParams.get('sl'), 'zh-CN');
});

test('Google 引擎：公式占位符翻完原样还原', async () => {
  let sentBody = '';
  await withFetch(async (url, options) => {
    sentBody = options.body;
    // 模拟引擎原样保留占位符
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    return jsonResponse([[[`译文 ${q}`, q, null, null, 10]]]);
  }, async () => {
    const result = await translateOnline('google', '计算 α + β 的值', { settings: settingsWith({}) });
    assert.match(sentBody, /%E2%9F%A6M1%E2%9F%A7/);
    assert.ok(result.text.includes('α + β'));
    assert.ok(!result.text.includes('⟦M1⟧'));
  });
});

test('DeepL 引擎：免费 Key 走免费端点并批量提交', async () => {
  const calls = [];
  const longText = `${'Hello world. '.repeat(160)}`;
  await withFetch(async (url, options) => {
    calls.push({ url, options });
    const body = JSON.parse(options.body);
    return jsonResponse({ translations: body.text.map((item) => ({ text: `译:${item}` })) });
  }, async () => {
    const result = await translateOnline('deepl', longText, {
      settings: settingsWith({ deeplApiKey: 'secret:fx' })
    });
    assert.ok(result.text.startsWith('译：Hello world.'));
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api-free.deepl.com/v2/translate');
  assert.equal(calls[0].options.headers.Authorization, 'DeepL-Auth-Key secret:fx');
  const payload = JSON.parse(calls[0].options.body);
  assert.ok(payload.text.length >= 2);
  assert.equal(payload.target_lang, 'ZH-HANS');
  assert.equal(payload.source_lang, 'EN');
  assert.equal(payload.preserve_formatting, true);
});

test('DeepL 引擎：付费 Key 走付费端点、中文翻英文', async () => {
  const calls = [];
  await withFetch(async (url, options) => {
    calls.push({ url, options });
    const body = JSON.parse(options.body);
    return jsonResponse({ translations: body.text.map((item) => ({ text: `EN:${item}` })) });
  }, async () => {
    const result = await translateOnline('deepl', '你好，世界。这是一段中文。', {
      settings: settingsWith({ deeplApiKey: 'paid-key' })
    });
    assert.ok(result.text.startsWith('EN:你好'));
    assert.equal(result.direction.target, 'en');
  });
  assert.equal(calls[0].url, 'https://api.deepl.com/v2/translate');
  assert.equal(JSON.parse(calls[0].options.body).target_lang, 'EN-US');
  assert.equal(JSON.parse(calls[0].options.body).source_lang, 'ZH');
});

test('LibreTranslate 引擎：地址规范化与可选 API Key', async () => {
  const calls = [];
  await withFetch(async (url, options) => {
    calls.push({ url, options });
    const body = JSON.parse(options.body);
    return jsonResponse({ translatedText: `译:${body.q}` });
  }, async () => {
    const result = await translateOnline('libretranslate', 'Hello world', {
      settings: settingsWith({
        libreUrl: 'https://tr.example.com/',
        libreApiKey: 'libre-secret'
      })
    });
    assert.equal(result.text, '译：Hello world');
  });

  assert.equal(calls[0].url, 'https://tr.example.com/translate');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.referrerPolicy, 'no-referrer');
  assert.equal(calls[0].options.redirect, 'error');
  const payload = JSON.parse(calls[0].options.body);
  assert.equal(payload.target, 'zh');
  assert.equal(payload.source, 'en');
  assert.equal(payload.format, 'text');
  assert.equal(payload.api_key, 'libre-secret');
});

test('LibreTranslate 引擎：未配置地址直接拒绝且不发请求', async () => {
  let called = false;
  await withFetch(async () => {
    called = true;
    return jsonResponse({});
  }, async () => {
    await assert.rejects(
      () => translateOnline('libretranslate', 'Hello', { settings: settingsWith({}) }),
      (error) => error instanceof TranslateProviderError && error.code === 'config'
    );
  });
  assert.equal(called, false);
});

test('在线引擎错误映射：鉴权、限流、网络与空译文', async () => {
  await withFetch(async () => jsonResponse({ message: 'bad' }, 401), async () => {
    await assert.rejects(
      () => translateOnline('google', 'Hello', { settings: settingsWith({}) }),
      (error) => error.code === 'auth' && error.status === 401
    );
  });

  await withFetch(async () => jsonResponse({ message: 'slow down' }, 429), async () => {
    await assert.rejects(
      () => translateOnline('google', 'Hello', { settings: settingsWith({}) }),
      (error) => error.code === 'quota'
    );
  });

  await withFetch(async () => {
    throw new TypeError('Failed to fetch');
  }, async () => {
    await assert.rejects(
      () => translateOnline('google', 'Hello', { settings: settingsWith({}) }),
      (error) => error.code === 'network'
    );
  });

  await withFetch(async () => jsonResponse([[]]), async () => {
    await assert.rejects(
      () => translateOnline('google', 'Hello', { settings: settingsWith({}) }),
      (error) => error.code === 'empty'
    );
  });

  await withFetch(async () => jsonResponse({ message: 'quota' }, 456), async () => {
    await assert.rejects(
      () => translateOnline('deepl', 'Hello', { settings: settingsWith({ deeplApiKey: 'secret:fx' }) }),
      (error) => error.code === 'quota'
    );
  });
});

test('在线引擎分块：单行超长硬切不凭空多出换行，且不会切断公式占位符', async () => {
  const sent = [];
  await withFetch(async (url, options) => {
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    sent.push(q);
    return jsonResponse([[[q, q, null, null, 10]]]);
  }, async () => {
    const longLine = `${'a'.repeat(1598)}α${'b'.repeat(500)}`;
    const single = await translateOnline('google', longLine, { settings: settingsWith({}) });
    assert.equal(single.text, longLine);
    assert.equal(sent.length >= 2, true);
    for (const chunk of sent) {
      assert.equal(chunk.includes('⟦'), chunk.includes('M1⟧'));
    }

    sent.length = 0;
    const multiLine = Array.from({ length: 400 }, (_, i) => `line-${i}`).join('\n');
    const lines = await translateOnline('google', multiLine, { settings: settingsWith({}) });
    assert.equal(lines.text, multiLine);
    assert.equal(sent.length >= 2, true);
  });
});

test('在线引擎：占位符被吞掉时退回按公式片段翻译，不丢公式', async () => {
  const sent = [];
  await withFetch(async (url, options) => {
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    sent.push(q);
    if (sent.length === 1) {
      // 第一次带占位符的整句请求，模拟引擎把 ⟦M1⟧ 吞掉
      return jsonResponse([[[ '计算的值', q, null, null, 10 ]]]);
    }
    return jsonResponse([[[ `T(${q})`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline('google', '计算 α + β 的值', { settings: settingsWith({}) });
    assert.equal(result.text, 'T(计算) α + β T(的值)');
    assert.equal(sent.length, 3);
    assert.ok(!result.text.includes('⟦'));
  });
});

test('在线引擎：空白输入直接返回，不发请求', async () => {
  let called = false;
  await withFetch(async () => {
    called = true;
    return jsonResponse([[]]);
  }, async () => {
    const result = await translateOnline('google', '   ', { settings: settingsWith({}) });
    assert.equal(result.text, '   ');
  });
  assert.equal(called, false);
});

test('在线引擎支持外部取消信号', async () => {
  const controller = new AbortController();
  controller.abort();
  await withFetch(async (url, options) => {
    assert.equal(options.signal.aborted, true);
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  }, async () => {
    await assert.rejects(
      () => translateOnline('google', 'Hello', { settings: settingsWith({}), signal: controller.signal }),
      (error) => error.name === 'AbortError'
    );
  });
});

test('在线引擎：瞬时错误自动重试一次，鉴权失败不重试', async () => {
  let calls = 0;
  await withFetch(async (url, options) => {
    calls += 1;
    if (calls === 1) return new Response('busy', { status: 503 });
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    return jsonResponse([[[ `T(${q})`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline('google', 'Hello', { settings: settingsWith({}) });
    assert.equal(result.text, 'T(Hello)');
  });
  assert.equal(calls, 2);

  calls = 0;
  await withFetch(async () => {
    calls += 1;
    return new Response('unauthorized', { status: 401 });
  }, async () => {
    await assert.rejects(
      () => translateOnline('google', 'Hello', { settings: settingsWith({}) }),
      (error) => error.code === 'auth'
    );
  });
  assert.equal(calls, 1);

  calls = 0;
  await withFetch(async (url, options) => {
    calls += 1;
    if (calls === 1) throw new TypeError('Failed to fetch');
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    return jsonResponse([[[ `T(${q})`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline('google', 'Hello', { settings: settingsWith({}) });
    assert.equal(result.text, 'T(Hello)');
  });
  assert.equal(calls, 2);
});

test('在线引擎：429 限流退避重试后恢复', async () => {
  let calls = 0;
  await withFetch(async (url, options) => {
    calls += 1;
    if (calls === 1) return new Response('slow down', { status: 429 });
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    return jsonResponse([[[ `T(${q})`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline('google', 'Hello', { settings: settingsWith({}) });
    assert.equal(result.text, 'T(Hello)');
  });
  assert.equal(calls, 2);
});

test('在线引擎：学术文本自动保护术语并按指定译名还原', async () => {
  let sentBody = '';
  await withFetch(async (url, options) => {
    sentBody = options.body;
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    // 模拟在线引擎原样保留占位符，把占位符以外的词换成占位译文
    return jsonResponse([[[ `译文 ${q}`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline(
      'google',
      'Let f be a functor, and take the fiber applying the proof of the theorem.',
      { settings: settingsWith({}) }
    );
    assert.ok(result.text.includes('设'));
    assert.ok(result.text.includes('函子'));
    assert.ok(result.text.includes('纤维'));
    assert.ok(result.text.includes('取'));
    assert.ok(result.text.includes('应用'));
    assert.ok(result.text.includes('证明'));
    assert.ok(result.text.includes('定理'));
    assert.ok(!result.text.includes('⟦G'));
    // 发送给在线引擎的文本里术语已换成占位符，避免把 fiber 译成光纤
    const sent = decodeURIComponent(sentBody.replace(/^q=/, ''));
    assert.ok(sent.includes('⟦G'));
    assert.ok(!sent.includes('functor'));
  });
});

test('在线引擎：术语占位符被吞掉时不泄漏占位符', async () => {
  const sent = [];
  await withFetch(async (url, options) => {
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    sent.push(q);
    if (q.includes('⟦G')) {
      // 模拟引擎把术语占位符吞掉
      return jsonResponse([[[ '译文', q, null, null, 10 ]]]);
    }
    return jsonResponse([[[ `T(${q})`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline(
      'google',
      'Let f be a functor and take the fiber of the proof.',
      { settings: settingsWith({}) }
    );
    assert.ok(!result.text.includes('⟦'));
    assert.ok(sent.length >= 2);
  });
});

test('在线引擎：中文目标输出做排版润色', async () => {
  await withFetch(async (url, options) => {
    const q = decodeURIComponent(options.body.replace(/^q=/, ''));
    return jsonResponse([[[ `译文:${q}`, q, null, null, 10 ]]]);
  }, async () => {
    const result = await translateOnline('google', 'Hello world', { settings: settingsWith({}) });
    assert.equal(result.text, '译文：Hello world');
  });
});
