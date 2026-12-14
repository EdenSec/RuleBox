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

test('一行只保住半句时用整行兜底，正文不再缺字', () => {
  const blocks = [
    {
      paragraphs: [
        {
          lines: [
            {
              // 浅灰小字：前半句置信度够，后半句被逐词判低置信，整行仍然可信
              text: '这条消息已撤回',
              confidence: 78,
              bbox: { x0: 100, y0: 500, x1: 700, y1: 540 },
              words: [
                word('这条消息', 82, 100, 500, 400, 540),
                word('已', 12, 410, 500, 470, 540),
                word('撤回', 14, 480, 500, 700, 540)
              ]
            },
            {
              // 只丢了一小段，保留逐词结果，划词粒度更细
              text: 'Alice Wang 邀请',
              confidence: 90,
              bbox: { x0: 100, y0: 100, x1: 400, y1: 140 },
              words: [
                word('Alice', 92, 100, 100, 180, 140),
                word('Wang', 88, 200, 100, 300, 140),
                word('邀请', 10, 310, 100, 400, 140)
              ]
            }
          ]
        }
      ]
    }
  ];
  const lines = ocr.flattenBlocks(blocks, WIDTH, HEIGHT);
  assert.equal(lines.length, 2);
  const whole = lines.find((line) => line.text.includes('撤回'));
  assert.equal(whole.words.length, 1);
  assert.equal(whole.words[0].text, '这条消息已撤回');
  const partial = lines.find((line) => line.text.includes('Alice'));
  assert.equal(partial.words.length, 2);
  assert.equal(partial.text, 'Alice Wang');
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

test('第二遍补充结果只补没识别到的位置，并过滤低置信噪声', () => {
  const base = [
    {
      text: 'Alice',
      top: 0.05,
      words: [{ text: 'Alice', x: 0.1, y: 0.05, w: 0.08, h: 0.02, conf: 92 }]
    }
  ];
  const extra = [
    {
      text: 'Alice 百事可乐 会',
      top: 0.05,
      words: [
        // 与第一遍同一处文字，重复
        { text: 'Alice', x: 0.1, y: 0.05, w: 0.08, h: 0.02, conf: 90 },
        // 第一遍漏掉的绿色气泡文字
        { text: '百事可乐', x: 0.6, y: 0.9, w: 0.1, h: 0.02, conf: 93 },
        // 状态栏图标被误读成字，置信度不够高，不收
        { text: '会', x: 0.3, y: 0.02, w: 0.02, h: 0.02, conf: 22 }
      ]
    }
  ];
  ocr.mergeExtraLines(base, extra, 35);
  assert.equal(base.length, 2);
  assert.equal(base[1].words.length, 1);
  assert.equal(base[1].words[0].text, '百事可乐');
  assert.equal(base[1].top, 0.9);
});

test('孤立的小字符行当图标碎屑丢掉，置信度高的单字保留', () => {
  const blocks = [
    {
      paragraphs: [
        {
          lines: [
            {
              // 气泡旁的小箭头被识成一个字，置信度也低
              text: '由',
              confidence: 40,
              bbox: { x0: 700, y0: 500, x1: 720, y1: 530 },
              words: [word('由', 38, 700, 500, 720, 530)]
            },
            {
              // 编号里的单个数字有实际含义，留着
              text: '9',
              confidence: 88,
              bbox: { x0: 100, y0: 300, x1: 120, y1: 330 },
              words: [word('9', 88, 100, 300, 120, 330)]
            },
            {
              text: '百事可乐',
              confidence: 90,
              bbox: { x0: 100, y0: 400, x1: 220, y1: 430 },
              words: [word('百事可乐', 90, 100, 400, 220, 430)]
            }
          ]
        }
      ]
    }
  ];
  const lines = ocr.flattenBlocks(blocks, WIDTH, HEIGHT);
  assert.equal(lines.length, 2);
  assert.equal(lines.some((line) => line.text === '由'), false);
  assert.equal(lines.some((line) => line.text === '9'), true);
});

test('重叠比例按面积较小的一方算，完全错开不算重复', () => {
  const a = { x: 0.1, y: 0.1, w: 0.2, h: 0.1 };
  assert.equal(ocr.overlapRatio(a, { x: 0.1, y: 0.1, w: 0.2, h: 0.1 }), 1);
  assert.equal(ocr.overlapRatio(a, { x: 0.5, y: 0.1, w: 0.2, h: 0.1 }), 0);
  // 大部分重叠视为同一处
  assert.ok(ocr.overlapRatio(a, { x: 0.11, y: 0.1, w: 0.2, h: 0.1 }) > 0.5);
});

test('装饰符号与图标误识的文字当噪声丢掉，真实内容保留', () => {
  // 竖线、圆点这类装饰被识成纯符号
  assert.equal(ocr.isNoiseWord('|', 90), true);
  assert.equal(ocr.isNoiseWord('·', 80), true);
  // 图标被识成一两个低置信字母
  assert.equal(ocr.isNoiseWord('y', 30), true);
  assert.equal(ocr.isNoiseWord("'y", 45), true);
  // 真实内容：单个数字、单个大写键名、正常词都保留
  assert.equal(ocr.isNoiseWord('9', 88), false);
  assert.equal(ocr.isNoiseWord('B', 72), false);
  assert.equal(ocr.isNoiseWord('Alice', 90), false);
  assert.equal(ocr.isNoiseWord('重新编辑', 88), false);
  assert.equal(ocr.isNoiseWord('', 90), true);
});

test('同一位置文字相同也算重复，位置略偏不会复制出第二份', () => {
  const a = { text: 'Alice', x: 0.1, y: 0.1, w: 0.1, h: 0.02 };
  // 两遍识别的框略有出入，重叠三成左右，文字一样
  assert.equal(ocr.isDuplicateWord(a, { text: 'Alice', x: 0.118, y: 0.102, w: 0.1, h: 0.02 }), true);
  // 同一处但识别成不同的字，仍然只留一份，避免同一行出现两个近似的词
  assert.equal(ocr.isDuplicateWord(a, { text: 'Alicf', x: 0.118, y: 0.102, w: 0.1, h: 0.02 }), true);
  // 只擦到一点边、文字又不相同，当成两个不同的词
  assert.equal(ocr.isDuplicateWord(a, { text: 'Alicf', x: 0.17, y: 0.1, w: 0.1, h: 0.02 }), false);
  // 位置完全错开的同名文字是图上真有两处
  assert.equal(ocr.isDuplicateWord(a, { text: 'Alice', x: 0.6, y: 0.1, w: 0.1, h: 0.02 }), false);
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
