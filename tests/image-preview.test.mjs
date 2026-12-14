/**
 * GitHub 图片预览纯函数测试。
 * 内容脚本用全局变量共享实现，这里用 vm 加载同一份文件，
 * 保证测的就是线上跑的那套判定，不是另抄一份。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { mergeSettings } from '../src/core/defaults.js';

const source = readFileSync(new URL('../src/content/image-preview-core.js', import.meta.url), 'utf8');
// vm 的新上下文只有 ECMAScript 内建对象，URL 要显式传入
const sandbox = { module: { exports: {} }, URL };
vm.runInNewContext(source, sandbox, { filename: 'image-preview-core.js' });
const core = sandbox.module.exports;

const PAGE = 'https://github.com/owner/repo';

test('图片地址判定只看路径后缀', () => {
  assert.equal(core.isImageUrl('https://x.test/a/b/demo.PNG?raw=true'), true);
  assert.equal(core.isImageUrl('https://x.test/a/b/demo.webp#top'), true);
  assert.equal(core.isImageUrl('/docs/demo.svg'), true);
  assert.equal(core.isImageUrl('https://x.test/a.png/extra'), false);
  assert.equal(core.isImageUrl('https://x.test/a.pdf'), false);
  assert.equal(core.isImageUrl(''), false);
});

test('只接管“点开还是在看这张图”的链接', () => {
  assert.equal(core.shouldInterceptAnchor('', PAGE), true);
  assert.equal(core.shouldInterceptAnchor('#preview', PAGE), true);
  assert.equal(core.shouldInterceptAnchor('/owner/repo/raw/main/demo.png', PAGE), true);
  assert.equal(core.shouldInterceptAnchor('https://github.com/owner/repo/blob/main/docs/demo.png', PAGE), true);
  assert.equal(core.shouldInterceptAnchor('https://github.com/user-attachments/assets/8cf1', PAGE), true);
  assert.equal(core.shouldInterceptAnchor('https://raw.githubusercontent.com/owner/repo/main/demo.png', PAGE), true);
  // 徽章、Logo 指向的站点与文档保持原生跳转
  assert.equal(core.shouldInterceptAnchor('https://img.shields.io/badge/build-passing', PAGE), false);
  assert.equal(core.shouldInterceptAnchor('https://example.com/docs', PAGE), false);
  assert.equal(core.shouldInterceptAnchor('mailto:test@example.com', PAGE), false);
});

test('原图优先用图片型外链，其次用实际加载地址', () => {
  assert.equal(
    core.chooseOriginalUrl({
      anchorHref: 'https://cdn.test/full/demo.png',
      currentSrc: 'https://github.com/owner/repo/raw/main/demo.png',
      pageUrl: PAGE
    }),
    'https://cdn.test/full/demo.png'
  );
  assert.equal(
    core.chooseOriginalUrl({
      anchorHref: '/owner/repo/blob/main/demo.png',
      currentSrc: 'https://github.com/owner/repo/raw/main/demo.png',
      pageUrl: PAGE
    }),
    'https://github.com/owner/repo/raw/main/demo.png'
  );
  assert.equal(
    core.chooseOriginalUrl({ anchorHref: '', currentSrc: '', src: '/raw/main/demo.png', pageUrl: PAGE }),
    '/raw/main/demo.png'
  );
});

test('下载文件名去路径、解码并清理非法字符', () => {
  assert.equal(
    core.fileNameFromUrl('https://github.com/o/r/raw/main/docs/%E6%BC%94%E7%A4%BA%E5%9B%BE.png?raw=true'),
    '演示图.png'
  );
  assert.equal(core.fileNameFromUrl('https://x.test/a/a%3Ab.png'), 'a-b.png');
  assert.equal(core.fileNameFromUrl('https://x.test/', '截图 1'), '截图 1');
  assert.equal(core.fileNameFromUrl('', ''), 'image');
  assert.equal(core.fileNameFromUrl('https://x.test/...hidden.png'), 'hidden.png');
});

test('适应窗口按旋转后的尺寸计算，小图最多放大两倍', () => {
  const base = { viewportWidth: 1200, viewportHeight: 700 };
  assert.equal(core.fitScale({ ...base, imageWidth: 1600, imageHeight: 900, rotation: 0 }), 0.75);
  assert.equal(core.fitScale({ ...base, imageWidth: 400, imageHeight: 800, rotation: 0 }), 0.875);
  assert.equal(core.fitScale({ ...base, imageWidth: 1600, imageHeight: 900, rotation: 90 }), 700 / 1600);
  assert.equal(core.fitScale({ viewportWidth: 1000, viewportHeight: 1000, imageWidth: 20, imageHeight: 20 }), 2);
  assert.equal(core.fitScale({ imageWidth: 0, imageHeight: 0, viewportWidth: 100, viewportHeight: 100 }), 1);
});

test('以光标为锚缩放时，缩放点下的内容不漂移', () => {
  const plain = core.zoomAtPoint({
    scale: 1, tx: 0, ty: 0, nextScale: 2, pointX: 100, pointY: -50, rotation: 0
  });
  assert.equal(plain.scale, 2);
  assert.ok(Math.abs(plain.tx - -100) < 1e-9);
  assert.ok(Math.abs(plain.ty - 50) < 1e-9);

  const rotation = 90;
  const start = { scale: 1.3, tx: 24, ty: -18, rotation };
  const nextScale = 2.7;
  const pointX = 183;
  const pointY = -64;

  // 把锚点换算成图像本地坐标，再正向投影，缩放前后应落在同一屏幕位置
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = pointX - start.tx;
  const dy = pointY - start.ty;
  const localX = (dx * cos + dy * sin) / start.scale;
  const localY = (-dx * sin + dy * cos) / start.scale;

  const result = core.zoomAtPoint({ ...start, nextScale, pointX, pointY });
  const screenX = localX * nextScale * cos - localY * nextScale * sin + result.tx;
  const screenY = localX * nextScale * sin + localY * nextScale * cos + result.ty;
  assert.ok(Math.abs(screenX - pointX) < 1e-9);
  assert.ok(Math.abs(screenY - pointY) < 1e-9);
});

test('平移边界：小图居中，大图最多贴到边缘', () => {
  // vm 里创建的对象原型与当前上下文不同，逐字段比较
  const small = core.clampTranslate({
    scale: 1, tx: 999, ty: -999, imageWidth: 100, imageHeight: 100, viewportWidth: 1000, viewportHeight: 800
  });
  assert.equal(small.tx, 0);
  assert.equal(small.ty, 0);

  const large = core.clampTranslate({
    scale: 1, tx: 999, ty: -999, imageWidth: 2000, imageHeight: 1000, viewportWidth: 1000, viewportHeight: 800
  });
  assert.equal(large.tx, 500);
  assert.equal(large.ty, -100);

  const rotated = core.clampTranslate({
    scale: 1, tx: 30, ty: 900, imageWidth: 2000, imageHeight: 1000, viewportWidth: 1000, viewportHeight: 800, rotation: 90
  });
  assert.equal(rotated.tx, 0);
  assert.equal(rotated.ty, 600);
});

test('索引、步进与比例文案', () => {
  assert.equal(core.nextIndex(0, 3, -1), 0);
  assert.equal(core.nextIndex(2, 3, 1), 2);
  assert.equal(core.nextIndex(1, 3, 1), 2);
  assert.equal(core.nextIndex(1, 0, 1), 0);
  assert.equal(core.nextIndex(1, 3, 9), 2);

  assert.equal(core.stepScale(1, 1), 1.25);
  assert.equal(core.stepScale(1, -1), 0.8);

  assert.equal(core.normalizeRotation(-90), 270);
  assert.equal(core.normalizeRotation(450), 90);
  assert.equal(core.normalizeRotation(0), 0);

  assert.equal(core.formatPercent(0.754), '75%');
  assert.equal(core.formatPercent(1), '100%');
  assert.equal(core.formatPercent(0), '100%');
});

test('设置里默认开启，只有显式关闭才生效', () => {
  assert.equal(mergeSettings({}).features.githubImagePreview, true);
  assert.equal(mergeSettings({ features: {} }).features.githubImagePreview, true);
  assert.equal(mergeSettings({ features: { githubImagePreview: false } }).features.githubImagePreview, false);
});

/* ------------------------------ 文字层 ------------------------------ */

// 相对坐标：三行文字，坐标与识别服务返回的口径一致
const OCR_LINES = [
  {
    text: 'hello world',
    words: [
      { text: 'hello', x: 0.10, y: 0.10, w: 0.10, h: 0.04 },
      { text: 'world', x: 0.21, y: 0.10, w: 0.10, h: 0.04 }
    ]
  },
  {
    text: '你好世界',
    words: [
      { text: '你', x: 0.10, y: 0.20, w: 0.05, h: 0.05 },
      { text: '好', x: 0.15, y: 0.20, w: 0.05, h: 0.05 },
      { text: '，', x: 0.20, y: 0.21, w: 0.02, h: 0.03 },
      { text: '世界', x: 0.22, y: 0.20, w: 0.10, h: 0.05 }
    ]
  }
];

test('框选区域允许反向拖拽，并夹在图片范围内', () => {
  const forward = core.ocrRectFromPoints({ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.5 });
  assert.equal(forward.x, 0.2);
  assert.equal(forward.y, 0.3);
  assert.ok(Math.abs(forward.w - 0.4) < 1e-9);
  assert.ok(Math.abs(forward.h - 0.2) < 1e-9);

  const backward = core.ocrRectFromPoints({ x: 0.9, y: 0.8 }, { x: -0.2, y: 0.4 });
  assert.equal(backward.x, 0);
  assert.equal(backward.y, 0.4);
  assert.equal(backward.w, 0.9);

  const empty = core.ocrRectFromPoints({}, {});
  assert.equal(empty.w, 0);
  assert.equal(empty.h, 0);
});

test('点选命中最近的词，点空白不选中', () => {
  const hit = core.ocrPickAt(OCR_LINES, { x: 0.12, y: 0.11 });
  assert.equal(hit.line, 0);
  assert.equal(hit.word, 0);
  assert.equal(core.ocrPickAt(OCR_LINES, { x: 0.5, y: 0.9 }), null);
  // 手指点偏一点也能命中
  assert.equal(core.ocrPickAt(OCR_LINES, { x: 0.098, y: 0.125 })?.line, 0);
  assert.deepEqual(core.ocrLinePicks(OCR_LINES, 1).length, 4);
  assert.deepEqual(core.ocrAllPicks(OCR_LINES).length, 6);
});

test('框选按覆盖比例挑选词', () => {
  // 只压住第一行左半边的 hello
  const picks = core.ocrPicksInRect(OCR_LINES, { x: 0.10, y: 0.095, w: 0.11, h: 0.05 });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].line, 0);
  assert.equal(picks[0].word, 0);

  // 只擦到词的一角不算选中
  assert.equal(core.ocrPicksInRect(OCR_LINES, { x: 0.195, y: 0.135, w: 0.01, h: 0.005 }).length, 0);
  // 空选区不选中任何词
  assert.equal(core.ocrPicksInRect(OCR_LINES, { x: 0, y: 0, w: 0, h: 0 }).length, 0);
});

test('选中文本按行拼接：西文补空格、中文与标点不补', () => {
  assert.equal(core.ocrComposeText(OCR_LINES, core.ocrAllPicks(OCR_LINES)), 'hello world\n你好，世界');
  assert.equal(
    core.ocrComposeText(OCR_LINES, [{ line: 0, word: 1 }]),
    'world'
  );
  // 只选中文行，标点两侧也不出现空格
  assert.equal(
    core.ocrComposeText(OCR_LINES, core.ocrLinePicks(OCR_LINES, 1)),
    '你好，世界'
  );
  assert.equal(core.ocrComposeText(OCR_LINES, []), '');
  assert.equal(core.ocrComposeText([], [{ line: 0, word: 0 }]), '');
});

test('拼接规则与查看器共用一套：西文补空格，中文与标点不补', () => {
  assert.equal(core.shouldJoinWithSpace('Alice', 'Wang'), true);
  assert.equal(core.shouldJoinWithSpace('百事', '可乐'), false);
  assert.equal(core.shouldJoinWithSpace('你好', '，'), false);
  assert.equal(core.shouldJoinWithSpace('（', '提示'), false);
  assert.equal(core.shouldJoinWithSpace('', 'Wang'), false);
});

test('逻辑行按词框垂直位置重排，不看识别引擎切的行', () => {
  // 引擎把「重新编辑」和同一块里的人名并进了一行，垂直位置其实差一整行
  const rows = core.assignRows([
    { y: 100, h: 20 },
    { y: 140, h: 20 },
    { y: 104, h: 18 },
    { y: 180, h: 20 }
  ]);
  assert.deepEqual(Array.from(rows), [0, 1, 0, 2]);
  // 同一行的两个词框高度略有出入，仍然归到同一行
  assert.deepEqual(Array.from(core.assignRows([{ y: 50, h: 20 }, { y: 52, h: 24 }])), [0, 0]);
  assert.deepEqual(Array.from(core.assignRows([])), []);
});

test('同行空格看原图间隙：分开的两段补空格，紧邻不加', () => {
  // 西文单词之间一律补
  assert.equal(core.needsSpace('Alice', 'Wang', 1, 20), true);
  // 中文之间不补，字距宽一点也不补
  assert.equal(core.needsSpace('重新', '编辑', 1, 20), false);
  assert.equal(core.needsSpace('重新', '编辑', 6, 20), false);
  // 拉开一整个字宽以上（表格分栏）才当两段
  assert.equal(core.needsSpace('姓名', '年龄', 30, 20), true);
  // 中英交界补空格，跟中文排版惯例一致
  assert.equal(core.needsSpace('重新编辑', 'Alice', 1, 20), true);
  assert.equal(core.needsSpace('编辑于', '05:16', 8, 20), true);
  // 标点两侧永远不加
  assert.equal(core.needsSpace('你好', '，世界', 9, 20), false);
  assert.equal(core.needsSpace('', 'Alice', 9, 20), false);
});

test('词框命中留白：屏幕字太小时补足，但不越过行距', () => {
  // 914×2000 的截图在 22% 下，一行字在屏幕上不到三像素，留白要补到十几个屏幕像素
  assert.equal(core.wordHitPad({ height: 11, lineGap: 60, scale: 0.22 }), 24);
  // 行距不够时只留到行距，不与相邻行重叠
  assert.equal(core.wordHitPad({ height: 11, lineGap: 14, scale: 0.22 }), 1.5);
  // 已经够大就不再补
  assert.equal(core.wordHitPad({ height: 40, lineGap: 80, scale: 1 }), 0);
  // 只有一行时没有行距限制，按目标命中高度走
  assert.equal(core.wordHitPad({ height: 10, lineGap: 0, scale: 1 }), 3);
  assert.equal(core.wordHitPadX(0.22), 10);
  assert.equal(core.wordHitPadX(2), 2);
});

test('选区高亮块去掉零面积碎片，并上下各收一点', () => {
  const boxes = core.selectionBoxes([
    { left: 10, top: 100, width: 80, height: 20 },
    { left: 10, top: 130, width: 0, height: 20 },
    { left: 10, top: 160, width: 80, height: 0.2 }
  ]);
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].left, 10);
  assert.equal(boxes[0].top, 101.6);
  assert.equal(boxes[0].height, 16.8);
  // 收得再狠也留一条可见的带，不会缩没
  const tight = core.selectionBoxes([{ left: 0, top: 0, width: 4, height: 1 }], { insetRatio: 0.9 });
  assert.equal(tight[0].height, 1);
  assert.equal(tight[0].top, 0.3);
  // 默认不收横向，文字宽度保持选区原样
  assert.equal(boxes[0].width, 80);
});

test('标注坐标：屏幕点按缩放与旋转换算回图片像素', () => {
  // vm 里的对象原型不同，比较前先转成普通对象
  const plain = (value) => JSON.parse(JSON.stringify(value));
  // 不缩放不旋转时，中心点就是图片中心
  const center = core.viewPointToImage({
    clientX: 500,
    clientY: 400,
    centerX: 500,
    centerY: 400,
    imageWidth: 1000,
    imageHeight: 800,
    scale: 1,
    rotation: 0
  });
  assert.deepEqual(plain(center), { x: 500, y: 400 });

  // 画面放大两倍后，屏幕往右 100 像素只对应图片 50 像素
  const zoomed = core.viewPointToImage({
    clientX: 600,
    clientY: 400,
    centerX: 500,
    centerY: 400,
    imageWidth: 1000,
    imageHeight: 800,
    scale: 2,
    rotation: 0
  });
  assert.equal(zoomed.x, 550);
  assert.equal(zoomed.y, 400);

  // 顺时针旋转 90° 后，屏幕上往右走对应图片从上往下走
  const rotated = core.viewPointToImage({
    clientX: 600,
    clientY: 400,
    centerX: 500,
    centerY: 400,
    imageWidth: 1000,
    imageHeight: 800,
    scale: 1,
    rotation: 90
  });
  assert.equal(Math.round(rotated.x), 500);
  assert.equal(Math.round(rotated.y), 300);

  // 落在图片外要夹回边界，避免标注画到画布外面去
  const outside = core.viewPointToImage({
    clientX: -4000,
    clientY: 9999,
    centerX: 500,
    centerY: 400,
    imageWidth: 1000,
    imageHeight: 800,
    scale: 1,
    rotation: 0
  });
  assert.deepEqual(plain(outside), { x: 0, y: 800 });
});

test('标注矩形允许反向拖拽，并夹在图片范围内', () => {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const forward = core.annotationRect({ x: 100, y: 50 }, { x: 300, y: 150 }, 1000, 800);
  assert.deepEqual(plain(forward), { x: 100, y: 50, w: 200, h: 100 });
  const backward = core.annotationRect({ x: 300, y: 150 }, { x: 100, y: 50 }, 1000, 800);
  assert.deepEqual(plain(backward), plain(forward));
  const clipped = core.annotationRect({ x: -50, y: -50 }, { x: 2000, y: 2000 }, 1000, 800);
  assert.deepEqual(plain(clipped), { x: 0, y: 0, w: 1000, h: 800 });
});

test('马赛克块、线宽、字号按短边取比例，大小图观感一致', () => {
  // 1000 短边时块宽 9 像素；小图不至于糊成一块，大图也不会细到看不清
  assert.equal(core.mosaicBlockSize(1000, 1000), 9);
  assert.equal(core.mosaicBlockSize(200, 300), 4);
  assert.equal(core.mosaicBlockSize(4000, 3000), 27);
  assert.equal(core.annotationStrokeWidth(1000, 1000), 5);
  assert.equal(core.annotationStrokeWidth(200, 300), 2);
  assert.equal(core.annotationFontSize(1000, 1000), 35);
  // 再小的图也留一个能看清的字号
  assert.equal(core.annotationFontSize(120, 120), 12);
});
