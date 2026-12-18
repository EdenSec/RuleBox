/**
 * 网络空间语法库与 AI 助手联动回归测试：
 * 校验 7 个平台语法数据的结构、待确认条目标记、示例召回过滤，
 * 以及 AI 提示词底线与代码块到联合查询的联动入口。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { extractVars } from '../src/core/template.js';
import { retrieveExamples } from '../src/core/retrieve.js';
import { FORCED_RULES, buildSystemPrompt } from '../src/core/ai-client.js';
import {
  looksLikeCyberQuery,
  inferProviderFromContext,
  inferProviderFromSyntax,
  resolveAiCodeTarget
} from '../src/core/cyber-link.js';

const PLATFORMS = ['fofa', 'hunter', 'quake', 'zoomeye', 'shodan', 'zerozone', 'daydaymap'];
const readJson = (relativePath) => JSON.parse(readFileSync(new URL('../' + relativePath, import.meta.url), 'utf8'));

test('七个平台的语法库结构完整、分类一致、变量占位与代码匹配', () => {
  for (const platform of PLATFORMS) {
    const data = readJson(`src/data/snippets/${platform}.json`);
    assert.equal(data.platform, platform);
    assert.ok(Array.isArray(data.categories) && data.categories.length, platform);
    assert.ok(typeof data.notice === 'string' && data.notice.trim(), platform);
    assert.ok(Array.isArray(data.items) && data.items.length, platform);

    const seen = new Set();
    for (const item of data.items) {
      assert.ok(item.id && !seen.has(item.id), `${platform}: id 重复或缺失 ${item.id}`);
      seen.add(item.id);
      assert.ok(item.title && item.title.trim(), `${platform}: ${item.id} 缺少标题`);
      assert.ok(data.categories.includes(item.category), `${platform}: ${item.id} 分类不在 categories 中`);
      assert.ok(typeof item.code === 'string' && item.code.trim() === item.code && item.code, `${platform}: ${item.id} 代码为空或带首尾空白`);
      assert.equal(item.code.includes('\n'), false, `${platform}: ${item.id} 代码不应跨行`);

      const vars = extractVars(item.code);
      for (const name of vars) {
        assert.ok(
          Array.isArray(item.vars) && item.vars.some((v) => v.name === name),
          `${platform}: ${item.id} 变量 ${name} 缺少取值说明`
        );
      }
      if (Array.isArray(item.vars)) {
        for (const v of item.vars) {
          assert.ok(vars.includes(v.name), `${platform}: ${item.id} 声明了未使用的变量 ${v.name}`);
        }
      }
    }
  }
});

test('零零信安只把官方可确认的条目作为可用示例，其余保留并标记待确认', () => {
  const { items } = readJson('src/data/snippets/zerozone.json');
  const confirmed = new Set([
    'zz-company', 'zz-title', 'zz-html-banner', 'zz-banner', 'zz-tags', 'zz-ssl-detail',
    'zz-root-domain', 'zz-email', 'zz-apk-type', 'zz-op-not-equal',
    'zz-combo-company-or', 'zz-api-access', 'zz-api-paging', 'zz-enterprise-profile'
  ]);
  const pending = items.filter((item) => item.needsConfirm).map((item) => item.id);
  assert.ok(pending.length > 50, '应为原文缺口保留待确认条目，而不是删除');
  for (const id of confirmed) {
    const item = items.find((row) => row.id === id);
    assert.ok(item, `缺少已确认条目 ${id}`);
    assert.ok(!item.needsConfirm, `${id} 不应标记待确认`);
  }
  const unexpected = items.filter((item) => !item.needsConfirm && !confirmed.has(item.id)).map((item) => item.id);
  assert.deepEqual(unexpected, [], '未列入白名单的条目应标记待确认');
});

test('示例召回跳过待确认条目，避免把未核实语法当成参考', () => {
  const snippets = [
    {
      id: 'ready', platform: 'zerozone', kind: 'snippet', title: '标题匹配', category: 'Web 指纹',
      code: 'title==登录', desc: '按标题匹配', tags: ['title', '登录']
    },
    {
      id: 'pending', platform: 'zerozone', kind: 'snippet', title: '标题匹配（待确认）', category: 'Web 指纹',
      code: 'title===登录', desc: '按标题匹配 登录', tags: ['title', '登录'], needsConfirm: true
    }
  ];
  const result = retrieveExamples({ question: '零信任 标题匹配 登录', snippets, platformId: 'zerozone' });
  assert.deepEqual(result.map((item) => item.id), ['ready']);
});

test('AI 底线要求包含检索字段区分、平台互不通用与平台限制提醒', () => {
  const text = FORCED_RULES.join('\n');
  assert.match(text, /检索字段与返回字段/);
  assert.match(text, /互不通用/);
  assert.match(text, /默认时间范围/);
  assert.match(text, /积分/);
  assert.match(text, /测绘平台语法代码块的语言标记必须写对应平台名小写/);
  const prompt = buildSystemPrompt({ ai: {} }, null, [{
    title: '标题匹配', desc: '按标题匹配关键词', code: 'title="demo"'
  }]);
  assert.match(prompt, /禁止原样照抄/);
  assert.match(prompt, /若与目标平台语法规则或底线要求冲突/);
});

test('AI 代码块提供去查询入口并复用联合查询已有能力', () => {
  const source = readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  assert.match(source, /resolveAiCodeTarget/);
  assert.match(source, /'data-action': 'query-cyber'/);
  assert.match(source, /dataset\.action === 'query-cyber'/);
  assert.match(source, /openCyberWithQuery\(/);
  assert.match(source, /同一语法会原样发往/);
  assert.match(source, /dismissCopyGuide\(\)/);
  assert.match(source, /当前为多选，请切换单选并选择对应平台后再查询/);
});

test('通用目标下的 text 代码块可按前文或语法特征识别测绘查询', () => {
  const fofaQuery = 'title="办公系统" && country="CN" && status="200"';
  assert.equal(looksLikeCyberQuery(fofaQuery), true);

  // 截图场景：通用目标 + text 代码块 + 前文标注 FOFA
  const byContext = resolveAiCodeTarget({
    lang: 'text',
    code: fofaQuery,
    context: '2. FOFA 语法（直接复制）：\n',
    activePlatform: 'all'
  });
  assert.deepEqual(byContext, { providerId: 'fofa', generic: false });

  // 前文同时提到多个平台时不猜平台，但保留去查询入口
  const ambiguous = resolveAiCodeTarget({
    lang: 'text',
    code: fofaQuery,
    context: '1. Google / FOFA / Shodan 标准语法：\n',
    activePlatform: 'all'
  });
  assert.deepEqual(ambiguous, { providerId: '', generic: true });

  // 搜索引擎语法与 SQL payload 不出现去查询
  assert.equal(resolveAiCodeTarget({
    lang: 'text',
    code: 'site:example.com filetype:pdf inurl:download',
    context: '搜索引擎语法：',
    activePlatform: 'all'
  }), null);
  assert.equal(resolveAiCodeTarget({
    lang: 'text',
    code: "' AND 1=2-- -",
    context: 'SQL payload：',
    activePlatform: 'all'
  }), null);
  assert.equal(resolveAiCodeTarget({
    lang: 'sql',
    code: "' AND 1=2-- -",
    context: '',
    activePlatform: 'all'
  }), null);

  // 明确平台语言标记仍按标记走
  assert.deepEqual(resolveAiCodeTarget({
    lang: 'shodan',
    code: 'http.title:"登录"',
    context: '',
    activePlatform: 'all'
  }), { providerId: 'shodan', generic: false });

  // 目标是具体平台时沿用目标平台
  assert.deepEqual(resolveAiCodeTarget({
    lang: '',
    code: fofaQuery,
    context: '',
    activePlatform: 'zoomeye'
  }), { providerId: 'zoomeye', generic: false });

  // 语法特征能区分零零信安、Shodan、FOFA 独占写法
  assert.equal(inferProviderFromSyntax('title==登录 && country==中国'), 'zerozone');
  assert.equal(inferProviderFromSyntax('company=empty'), 'zerozone');
  assert.equal(inferProviderFromSyntax('http.title:"后台"'), 'shodan');
  assert.equal(inferProviderFromSyntax('status_code="200" && icon_hash="123"'), 'fofa');
  assert.equal(inferProviderFromSyntax(fofaQuery), '');
  assert.equal(inferProviderFromContext('可参考 FOFA 与 ZoomEye 的写法'), '');
  assert.equal(inferProviderFromContext('2. FOFA 语法：'), 'fofa');
});

test('平台上下文与提问示例已按技能修正矛盾描述', () => {
  const { platforms } = readJson('src/data/platforms.json');
  const byId = Object.fromEntries(platforms.map((p) => [p.id, p]));
  assert.deepEqual(PLATFORMS.filter((id) => !byId[id]), []);

  const hunter = byId.hunter;
  assert.ok(hunter.operators.some((item) => item.op === '!=='));
  assert.match(hunter.tips.join('；'), /!=""/);
  assert.match(hunter.tips.join('；'), /is_ipv6/);

  const quake = byId.quake;
  assert.ok(quake.fields.some((item) => item.key === 'sys_tag' && /卫星互联网/.test(item.desc)));
  assert.match(quake.tips.join('；'), /积分/);
  assert.match(quake.tips.join('；'), /pagination_id/);

  const zerozone = byId.zerozone;
  assert.match(zerozone.summary, /互不通用/);
  assert.ok(zerozone.operators.some((item) => item.op === '=empty'));
  assert.ok(!zerozone.operators.some((item) => item.op === '===' && !/需在平台确认/.test(item.desc)));
  assert.match(zerozone.tips.join('；'), /9 个/);
  assert.ok(!zerozone.fields.some((item) => item.key === 'cdn'));

  const prompts = readJson('src/data/prompts.json');
  assert.ok(JSON.stringify(prompts).includes('各平台请按自身语法与状态码字段分别书写'));

  assert.equal(readJson('skills/rulebox-platform-guide/references/catalog.json').reviewedOn, '2026-12-19');
});
