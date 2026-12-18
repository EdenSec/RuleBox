/**
 * AI 客户端响应兼容测试：覆盖内容片段数组、忽略 stream 参数的整段 JSON、
 * 非流式返回 SSE、仅输出思考过程与输出截断等场景。
 * 通过替换 globalThis.fetch 与最小的浏览器环境桩模拟接口，不发起真实网络请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { AIError, buildSystemPrompt, DEFAULT_SYSTEM_PROMPT, FORCED_RULES, requestAI } from '../src/core/ai-client.js';
import { mergeSettings } from '../src/core/defaults.js';
import { logger } from '../src/core/logger.js';

test('只留标题、删去一条或改写正文时补齐底线要求，完整规则不重复', () => {
  assert.equal(buildSystemPrompt({}), DEFAULT_SYSTEM_PROMPT);
  for (const systemPrompt of [
    '用简短中文回答',
    DEFAULT_SYSTEM_PROMPT.split('\n').slice(0, -FORCED_RULES.length).join('\n'),
    DEFAULT_SYSTEM_PROMPT.replace(FORCED_RULES[0], '已改写的内容'),
    DEFAULT_SYSTEM_PROMPT.replace(FORCED_RULES[1], ''),
    DEFAULT_SYSTEM_PROMPT.replaceAll('\n', '\r\n')
  ]) {
    const lines = buildSystemPrompt({ ai: { systemPrompt } }).split('\n');
    for (const rule of FORCED_RULES) assert.equal(lines.filter((line) => line === rule).length, 1);
  }
});

function installEnvironment() {
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => {
        store.set(key, String(value));
      }
    }
  };
  globalThis.chrome = {
    permissions: {
      contains: async () => true
    }
  };
}

function cleanupEnvironment() {
  delete globalThis.window;
  delete globalThis.chrome;
}

test('AI 客户端：错误响应与私有接口地址不进入历史提示或日志', async () => {
  installEnvironment();
  logger.clear();
  try {
    const marker = 'private-example';
    const settings = testSettings();
    settings.ai.profiles[0].baseUrl = 'https://api.example.test/' + marker;
    settings.ai.profiles[0].endpointConfirmed = 'https://api.example.test';
    await withFetch(async () => jsonTextResponse(marker, 400), async () => {
      await assert.rejects(
        () => requestAI({ settings, question: marker }),
        (error) => error instanceof AIError && error.status === 400 && !error.message.includes(marker)
      );
    });
    assert.ok(!JSON.stringify(logger.list()).includes(marker));
  } finally {
    logger.clear();
    cleanupEnvironment();
  }
});

function testSettings(overrides = {}) {
  return mergeSettings({
    ai: {
      enabled: true,
      stream: false,
      minIntervalMs: 0,
      dailyRequestLimit: 0,
      activeProfileId: 'default',
      profiles: [
        {
          id: 'default',
          name: '测试档案',
          providerId: 'deepseek',
          baseUrl: 'https://api.example.test/v1',
          endpointConfirmed: 'https://api.example.test',
          model: 'test-model',
          apiKey: 'test-key',
          temperature: 0.2,
          maxTokens: 1024,
          timeoutMs: 5000,
          thinking: '',
          extraBody: ''
        }
      ],
      ...overrides
    }
  });
}

function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis.fetch = original;
    });
}

function jsonTextResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}

function streamResponse(text) {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      }
    })
  };
}

test('AI 客户端：非流式响应兼容内容片段数组', async () => {
  installEnvironment();
  try {
    await withFetch(async () => jsonTextResponse({
      choices: [
        {
          message: {
            content: [
              { type: 'text', text: '第一段' },
              { type: 'text', text: '第二段' }
            ]
          }
        }
      ]
    }), async () => {
      const result = await requestAI({ settings: testSettings(), question: '你好' });
      assert.equal(result, '第一段第二段');
    });
  } finally {
    cleanupEnvironment();
  }
});

test('AI 客户端：非流式响应忽略 stream:false 返回 SSE 时仍能恢复正文', async () => {
  installEnvironment();
  try {
    const sse = [
      'data: {"choices":[{"message":{"content":"恢复"}}]}',
      '',
      'data: {"choices":[{"message":{"content":"成功"}}]}',
      '',
      'data: [DONE]',
      ''
    ].join('\n');
    await withFetch(async () => jsonTextResponse(sse), async () => {
      const result = await requestAI({ settings: testSettings(), question: '你好' });
      assert.equal(result, '恢复成功');
    });
  } finally {
    cleanupEnvironment();
  }
});

test('AI 客户端：流式请求收到整段 JSON 时兜底解析', async () => {
  installEnvironment();
  try {
    const whole = {
      choices: [{ message: { content: '整段JSON' }, finish_reason: 'stop' }]
    };
    const deltas = [];
    await withFetch(async () => streamResponse(JSON.stringify(whole)), async () => {
      const result = await requestAI({
        settings: testSettings({ stream: true }),
        question: '你好',
        onDelta: (delta) => deltas.push(delta)
      });
      assert.equal(result, '整段JSON');
      assert.equal(deltas.join(''), '整段JSON');
    });
  } finally {
    cleanupEnvironment();
  }
});

test('AI 客户端：仅输出思考过程时给出明确空响应提示', async () => {
  installEnvironment();
  try {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考内容"}}]}',
      '',
      'data: [DONE]',
      ''
    ].join('\n');
    await withFetch(async () => streamResponse(sse), async () => {
      await assert.rejects(
        () => requestAI({ settings: testSettings({ stream: true }), question: '你好' }),
        (error) => error instanceof AIError && error.code === 'empty' && error.message.includes('思考过程')
      );
    });
  } finally {
    cleanupEnvironment();
  }
});

test('AI 客户端：finish_reason=length 的空响应提示调大输出上限', async () => {
  installEnvironment();
  try {
    await withFetch(async () => jsonTextResponse({
      choices: [{ message: { content: '' }, finish_reason: 'length' }]
    }), async () => {
      await assert.rejects(
        () => requestAI({ settings: testSettings(), question: '你好' }),
        (error) => error instanceof AIError && error.code === 'empty' && error.message.includes('长度上限')
      );
    });
  } finally {
    cleanupEnvironment();
  }
});
