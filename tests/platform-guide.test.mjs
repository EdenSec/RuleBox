import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  answerGuide, guideLinks, isGuideCommand, lookupGuide, validateGuide
} from '../src/core/platform-guide.js';
import { isRuntimeFile } from '../scripts/privacy-scan.mjs';

const path = 'skills/rulebox-platform-guide/references/catalog.json';
const catalog = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const lookup = (question, platformId = 'all', local = false) =>
  lookupGuide(catalog, { question, platformId, local });
const ids = (result) => result.records.map(({ id }) => id);

test('资料包与插件平台编号对齐，发布仅包含审核后的目录', () => {
  assert.equal(validateGuide(catalog), catalog);
  const { platforms } = JSON.parse(readFileSync(new URL('../src/data/platforms.json', import.meta.url)));
  for (const [id, platform] of Object.entries(catalog.platforms)) {
    assert.ok(platforms.some((p) => p.id === id), id);
    const records = catalog.records.filter((row) => row.platform === id);
    assert.ok(records.length && records.some((row) => row.lines), id);
    for (const alias of platform.aliases) {
      const result = lookup('/docs ' + alias + ' ' + records[0].terms[0]);
      assert.ok(ids(result).includes(records[0].id), alias);
      assert.ok(result.records.every((row) => row.platform === id));
    }
  }
  for (const row of catalog.records) {
    assert.ok(row.id.startsWith(row.platform + '-'));
    if (row.lines) assert.match(row.lines, /^\d+(?:–\d+)?(?:、\d+(?:–\d+)?)*$/);
    assert.equal(guideLinks(catalog, [row.id]).length, 1);
  }
  assert.ok(isRuntimeFile(path));
  assert.ok(!isRuntimeFile(path.replace('catalog.json', 'raw.txt')));
  assert.ok(!isRuntimeFile('skills/rulebox-platform-guide/SKILL.md'));
});

test('目录拒绝未知版本、重复编号、缺少依据、断链或不安全的链接', () => {
  for (const change of [
    (c) => { c.schemaVersion = 2; },
    (c) => { c.records.push(c.records[0]); },
    (c) => { c.records[0].platform = 'made-up'; },
    (c) => { c.records[0].source = 'absent'; },
    (c) => { delete c.records[0].lines; },
    (c) => { c.sources['shodan-time'][1] = 'file:///local'; },
    (c) => { c.platforms.baidu.portal = 'https://name@example.test'; }
  ]) {
    const broken = structuredClone(catalog);
    change(broken);
    assert.throws(() => validateGuide(broken));
  }
  assert.deepEqual(guideLinks(catalog, ['https://example.test/']), []);
});

test('自动识别释义意图，显式平台优先，普通消息不受影响', () => {
  assert.equal(lookup('总结这段话'), null);
  assert.equal(lookup('写一首有关春天的诗', 'fofa'), null);
  assert.equal(lookup('解释 JSON', 'all'), null);
  assert.equal(lookup('介绍一下 Google Sheets'), null);
  assert.equal(lookup('把 Shodan 的 banner 是什么翻译成英文'), null);
  assert.deepEqual(ids(lookup('Shodan 的时间窗口？')), ['shodan-time']);
  assert.deepEqual(ids(lookup('Shodan 的 Banner 是什么意思？', 'hunter')), ['shodan-banner']);
  assert.deepEqual(ids(lookup('时区是什么？', 'quake')), ['quake-time']);
  assert.deepEqual(ids(lookup('钟馗之眼区分大小写吗？')), ['zoomeye-match']);
  assert.deepEqual(ids(lookup('０．ｚｏｎｅ 的 timestamp_sort 是什么？')), ['zerozone-sort']);
  assert.equal(ids(lookup('FOFA 的 page_size 字段是什么意思？')).length, 0);
  assert.deepEqual(ids(lookup('DayDayMap 的 page_size 字段是什么意思？')), ['daydaymap-counts']);
  assert.deepEqual(ids(lookup('鹰图 !== 是什么意思？')), ['hunter-exclude']);
  assert.deepEqual(ids(lookup('What is the difference between FOFA and Hunter exact matching?')), ['fofa-match', 'hunter-match']);
});

test('本地指令、缺资料和空目录有明确结果，未匹配不会要求模型自行补写', async () => {
  assert.ok(isGuideCommand(' /DOCS 百度 '));
  assert.ok(!isGuideCommand('/docstore'));
  assert.ok(lookup('', 'all', true).message.includes('Shodan'));
  const select = () => assert.fail('不得调用模型');
  const result = lookup('/docs 鹰图 未收录概念');
  const reply = await answerGuide(catalog, result, select);
  assert.deepEqual(reply.ids, []);
  assert.match(reply.content, /未匹配/);
  assert.match(lookupGuide(null, { question: '/docs test' }).message, /加载失败/);
  assert.equal(lookupGuide(null, { question: '你好' }), null);
});

test('跨平台对照保留各自证据，未核实的摘录不能伪装成官方结论', async () => {
  let calls = 0;
  const select = () => { calls++; };
  const result = await answerGuide(catalog, lookup('FOFA 和 ZoomEye 精确匹配有什么区别？'), select);
  assert.deepEqual(result.ids, ['fofa-match', 'zoomeye-match']);
  assert.match(result.content, /摘录待复核/);
  assert.match(result.content, /官方资料/);
  assert.ok(result.content.includes(catalog.reviewedOn));
  const mixed = await answerGuide(catalog, lookup('Shodan 和 FOFA 的 Banner 是什么？'), select);
  assert.match(mixed.content, /FOFA 未匹配/);
  assert.equal(calls, 0);
  assert.equal(guideLinks(catalog, result.ids).length, 2);
});

test('模型仅能选择本轮条目，证据来自本地，链接不接受模型输入', async () => {
  const result = lookup('Shodan 的 banner、导出格式和时间窗口有什么区别？');
  let prompt;
  const reply = await answerGuide(catalog, result, async (s) => {
    prompt = s;
    return '["shodan-formats"]';
  });
  assert.deepEqual(reply.ids, ['shodan-formats']);
  assert.match(reply.content, /CSV/);
  assert.ok(!reply.content.includes('30 天'));
  assert.ok(!prompt.includes('FOFA'));
  assert.ok(!prompt.includes('https:'));
  assert.equal(guideLinks(catalog, reply.ids)[0].url, catalog.sources['shodan-formats'][1]);
  assert.equal(guideLinks(catalog, ['google-time', 'google-quotes']).length, 1);
});

test('空选择明确说明证据不足，伪造编号、链接和服务异常只能回退到本地候选', async () => {
  const result = lookup('Shodan banner 是什么？');
  const empty = await answerGuide(catalog, result, async () => '[]');
  assert.deepEqual(empty.ids, []);
  assert.match(empty.content, /不足/);
  for (const output of ['["fofa-match"]', 'https://example.test/', '{"id":"shodan-banner"}', null]) {
    const answer = await answerGuide(catalog, result, async () => {
      if (output === null) throw new Error('untrusted-verbose-error');
      return output;
    });
    assert.deepEqual(answer.ids, ['shodan-banner']);
    assert.doesNotMatch(answer.content, /fofa-match|example\.test|untrusted-verbose-error/);
    assert.match(answer.content, /本地候选/);
  }
});

test('用户停止时不再追加候选答案', async () => {
  const controller = new AbortController();
  await assert.rejects(answerGuide(catalog, lookup('Shodan banner 是什么？'), async () => {
    controller.abort();
    return '["shodan-banner"]';
  }, controller.signal), { name: 'AbortError' });
});
