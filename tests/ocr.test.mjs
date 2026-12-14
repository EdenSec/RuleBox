/**
 * 图片文字识别结果整理的测试。
 * ocr.js 平时跑在扩展的 offscreen 页里，这里用 vm 加载同一份文件，
 * 只取它导出的、与 DOM 无关的整理逻辑，避免把判定抄一份到测试里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/offscreen/ocr.js', import.meta.url), 'utf8');
const sandbox = {
  module: { exports: {} },
  chrome: {
    runtime: {
      id: 'rulebox-test',
      onMessage: { addListener() {} },
      getURL: (path) => `chrome-extension://rulebox-test/${path}`
    }
  }
};
vm.runInNewContext(source, sandbox, { filename: 'ocr.js' });
const ocr = sandbox.module.exports;

const WIDTH = 1000;
const HEIGHT = 2000;

function word(text, confidence, x0, y0, x1, y1) {
  return { text, confidence, bbox: { x0, y0, x1, y1 } };
}

test('识别结果按行拍平，坐标换算成整图比例', () => {
  const blocks = [
    {
      paragraphs: [
        {
          lines: [
            {
              text: 'Alice Wang',
              confidence: 92,
              bbox: { x0: 100, y0: 100, x1: 300, y1: 140 },
              words: [word('Alice', 92, 100, 100, 180, 140), word('Wang', 88, 200, 100, 300, 140)]
            }
          ]
        }
      ]
    }
  ];
  const lines = ocr.flattenBlocks(blocks, WIDTH, HEIGHT);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'Alice Wang');
  assert.equal(lines[0].words.length, 2);
  assert.equal(lines[0].words[0].x, 0.1);
  assert.equal(lines[0].words[1].w, 0.1);
  assert.equal(lines[0].top, 0.05);
});

test('词置信度太低时用整行框兜底，整行也不可信才丢掉', () => {
  const blocks = [
    {
      paragraphs: [
        {
          lines: [
            {
              // 中文小字常被逐词判低置信，但整行仍然可信
              text: '百事可乐',
              confidence: 70,
              bbox: { x0: 200, y0: 1800, x1: 400, y1: 1860 },
              words: [word('百事', 8, 200, 1800, 300, 1860), word('可乐', 6, 300, 1800, 400, 1860)]
            },
            {
              text: '噪声',
              confidence: 20,
              bbox: { x0: 0, y0: 0, x1: 50, y1: 20 },
              words: [word('噪声', 3, 0, 0, 50, 20)]
            }
          ]
        }
      ]
    }
  ];
  const lines = ocr.flattenBlocks(blocks, WIDTH, HEIGHT);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].words.length, 1);
  assert.equal(lines[0].words[0].text, '百事可乐');
  assert.equal(lines[0].words[0].x, 0.2);
  assert.equal(lines[0].words[0].h, 0.03);
  assert.equal(lines[0].words[0].conf, 70);
});

test('第二遍补充结果只补没识别到的位置', () => {
  const base = [
    {
      text: 'Alice',
      top: 0.05,
      words: [{ text: 'Alice', x: 0.1, y: 0.05, w: 0.08, h: 0.02, conf: 92 }]
    }
  ];
  const extra = [
    {
      text: 'Alice 百事可乐',
      top: 0.05,
      words: [
        // 与第一遍同一处文字，重复
        { text: 'Alice', x: 0.1, y: 0.05, w: 0.08, h: 0.02, conf: 90 },
        // 第一遍漏掉的绿色气泡文字
        { text: '百事可乐', x: 0.6, y: 0.9, w: 0.1, h: 0.02, conf: 93 }
      ]
    }
  ];
  ocr.mergeExtraLines(base, extra);
  assert.equal(base.length, 2);
  assert.equal(base[1].words.length, 1);
  assert.equal(base[1].words[0].text, '百事可乐');
  assert.equal(base[1].top, 0.9);
});

test('重叠比例按面积较小的一方算，完全错开不算重复', () => {
  const a = { x: 0.1, y: 0.1, w: 0.2, h: 0.1 };
  assert.equal(ocr.overlapRatio(a, { x: 0.1, y: 0.1, w: 0.2, h: 0.1 }), 1);
  assert.equal(ocr.overlapRatio(a, { x: 0.5, y: 0.1, w: 0.2, h: 0.1 }), 0);
  // 大部分重叠视为同一处
  assert.ok(ocr.overlapRatio(a, { x: 0.11, y: 0.1, w: 0.2, h: 0.1 }) > 0.5);
});

test('行按从上到下排序，同一高度的按从左到右', () => {
  const lines = [
    { top: 0.5, words: [{ x: 0.1 }] },
    { top: 0.1, words: [{ x: 0.6 }] },
    { top: 0.1, words: [{ x: 0.2 }] }
  ];
  const sorted = ocr.sortLines(lines);
  assert.equal(sorted[0].words[0].x, 0.2);
  assert.equal(sorted[1].words[0].x, 0.6);
  assert.equal(sorted[2].top, 0.5);
  // 不改动原数组，缓存里的顺序保持稳定
  assert.equal(lines[0].top, 0.5);
});

test('词数统计用于判断要不要补第二遍识别', () => {
  assert.equal(ocr.countWords([]), 0);
  assert.equal(ocr.countWords([{ words: [{}, {}] }, { words: [{}] }, {}]), 3);
});
