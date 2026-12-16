import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hashText,
  documentFingerprint,
  cacheKey,
  buildCachePayload,
  matchCachedTranslations,
  clampPage,
  resolveInitialPage,
  truncate,
  buildReaderPath,
  buildReaderLink,
  buildCitation,
  buildParagraphNote,
  buildSelectionNote,
  buildImageNote,
  buildAskAiQuestion,
  buildPageNote,
  buildDocumentNote,
  findMatchRanges,
  parseGlossary,
  formatGlossaryText,
  unitsToNoteItems,
  splitSentences,
  mapSelectionToSource,
  buildWordsForLine,
  matchBackTranslation,
  refineSelectionByBackTranslation,
  wordsInRange,
  pickWordsForRange,
  mergeFigureBoxes,
  estimateOverlayFontSize,
  protectOverlayLineBreaks,
  resolveOverlayBaseFont,
  OVERLAY_MIN_READABLE_FONT
} from '../src/core/reader-model.js';
import { getPageAnnotations, putPageAnnotations } from '../src/core/reader-store.js';
import { isAllowedNoteLink, linkifyPlainUrl } from '../src/core/notebook-export.js';
import { groupPageBlocks, extractHeadings, mergeParagraphs, toLines } from '../src/core/pdf-text.js';
import {
  ANNOTATION_COLORS,
  ANNOTATION_LIMIT,
  sanitizeAnnotations,
  cloneAnnotations,
  createStroke,
  createTextAnnotation,
  measureTextAnnotation,
  hitTestAnnotation,
  eraseAt,
  drawAnnotations,
  toPixelOps,
  fromPixelOps
} from '../src/core/annotation-model.js';
import {
  buildTranslateSystemPrompt,
  buildBatchTranslateSystemPrompt,
  normalizeGlossary
} from '../src/core/translate.js';

function pdfChunk(str, x, y, size = 10) {
  return {
    str,
    transform: [size, 0, 0, size, x, y],
    width: str.length * size * 0.5,
    height: size
  };
}

test('阅读存储：批注读取异常不能伪装成空列表，写入失败必须告知调用方', async () => {
  await assert.rejects(getPageAnnotations('document', 1), /IndexedDB/);
  await assert.rejects(putPageAnnotations('document', 1, []), /IndexedDB/);
  await assert.rejects(putPageAnnotations('document', 1, null), /批注数据无效/);
});

test('阅读模型：文档指纹与缓存键隔离文档、页码、引擎与方向', () => {
  const a = documentFingerprint({ src: 'https://example.test/a.pdf', bytes: 100, numPages: 3, sample: 'hello' });
  const b = documentFingerprint({ src: 'https://example.test/a.pdf', bytes: 100, numPages: 3, sample: 'hello' });
  const c = documentFingerprint({ src: 'https://example.test/a.pdf', bytes: 101, numPages: 3, sample: 'hello' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(hashText('').length, 8);

  const keyZh = cacheKey(a, 2, 'local', { source: 'en', target: 'zh' });
  const keyEn = cacheKey(a, 2, 'local', { source: 'zh', target: 'en' });
  const keyAi = cacheKey(a, 2, 'ai', { source: 'en', target: 'zh' });
  assert.notEqual(keyZh, keyEn);
  assert.notEqual(keyZh, keyAi);
  assert.equal(keyZh, `${a}:2:local:en>zh`);
  assert.equal(cacheKey(a, 2, 'local', null), `${a}:2:local:en>zh`);
});

test('阅读模型：缓存载荷校验原文一致才复用，允许部分完成', () => {
  const units = [{ text: 'alpha' }, { text: 'beta' }, { text: 'gamma' }];
  const payload = buildCachePayload(units, ['甲', '', null]);
  assert.deepEqual(payload.texts, ['alpha', 'beta', 'gamma']);
  assert.deepEqual(payload.translations, ['甲', null, null]);

  const restored = matchCachedTranslations(units, payload);
  assert.equal(restored[0], '甲');
  assert.equal(restored[1], undefined);
  assert.equal(restored[2], undefined);

  const changed = [{ text: 'alpha' }, { text: 'beta changed' }, { text: 'gamma' }];
  assert.equal(matchCachedTranslations(changed, payload), null);
  assert.equal(matchCachedTranslations(units, { texts: ['alpha'], translations: ['甲'] }), null);
  assert.equal(matchCachedTranslations(units, { texts: payload.texts, translations: [null, null, null] }), null);
});

test('阅读模型：页码、截断与深链生成', () => {
  assert.equal(clampPage(0, 10), 1);
  assert.equal(clampPage(99, 10), 10);
  assert.equal(clampPage('abc', 10), 1);
  assert.equal(clampPage(3.9, 5), 3);
  assert.equal(truncate('  a   b  ', 10), 'a b');
  assert.equal(truncate('abcdef', 4), 'abc…');

  const path = buildReaderPath({ src: 'https://example.test/a.pdf', title: '示例 文档' });
  assert.match(path, /^src\/reader\/reader\.html\?/);
  assert.ok(path.includes('page=') === false);
  const deep = buildReaderPath({ src: 'https://example.test/a.pdf', title: '示例', page: 3 });
  assert.ok(deep.includes('page=3'));

  const link = buildReaderLink('chrome-extension://abc/', { src: 'https://example.test/a.pdf', title: '论文', page: 2 });
  assert.ok(link.startsWith('chrome-extension://abc/src/reader/reader.html?'));
  assert.ok(link.includes('page=2'));
  assert.equal(buildReaderLink('chrome-extension://abc', { src: '', page: 2 }), '');
  assert.equal(buildReaderLink('', { src: 'https://example.test/a.pdf' }), '');
});

test('阅读模型：显式第一页优先，无页码时续读并限制在文档范围内', () => {
  const src = 'https://example.test/book.pdf';
  const first = buildReaderLink('chrome-extension://abc', { src, page: 1 });
  assert.equal(new URL(first).searchParams.get('page'), '1');
  assert.equal(resolveInitialPage('1', 7, 10), 1);
  assert.equal(resolveInitialPage(20, 7, 10), 10);
  assert.equal(resolveInitialPage(0, 7, 10), 7);
  assert.equal(resolveInitialPage(undefined, 12, 10), 10);
  assert.equal(resolveInitialPage('invalid', undefined, 10), 1);
  assert.ok(!buildReaderPath({ src, page: Infinity }).includes('page='));
});

test('阅读模型：页码出处与三类笔记 HTML 转义并保留阅读页深链', () => {
  assert.equal(buildCitation('论文', 3), '（来源：论文 第 3 页）');
  assert.equal(buildCitation('', 3), '（第 3 页）');
  assert.equal(buildCitation('论文', 0), '（来源：论文）');
  assert.equal(buildCitation('', 0), '');

  const link = 'chrome-extension://abc/src/reader/reader.html?src=https%3A%2F%2Fexample.test%2Fa.pdf&page=2';
  const para = buildParagraphNote({
    docTitle: '论文 <A>',
    page: 2,
    original: 'a < b & c',
    translation: '甲 & 乙',
    readerLink: link
  });
  assert.ok(para.html.includes('&lt;A&gt;'));
  assert.ok(para.html.includes('&lt;blockquote&gt;') === false);
  assert.ok(para.html.includes('<blockquote>a &lt; b &amp; c</blockquote>'));
  assert.ok(para.html.includes('<p>甲 &amp; 乙</p>'));
  assert.ok(para.html.includes(`href="${link.replace(/&/g, '&amp;')}"`));

  const same = buildParagraphNote({ docTitle: '论文', page: 1, original: 'same', translation: 'same' });
  assert.ok(same.html.includes('<blockquote>') === false);

  const items = [
    { kind: 'paragraph', text: 'orig', translation: '译' },
    { kind: 'formula', text: 'x < y', translation: '' },
    { kind: 'paragraph', text: 'only src', translation: '' }
  ];
  const page = buildPageNote({
    docTitle: '论文',
    page: 4,
    items,
    readerLink: 'https://example.test/r',
    includeOriginal: true
  });
  assert.ok(page.html.includes('<h3>论文 · 第 4 页</h3>'));
  assert.ok(page.html.includes('<blockquote>orig</blockquote>'));
  assert.ok(page.html.includes('<p>译</p>'));
  assert.ok(page.html.includes('<pre>x &lt; y</pre>'));
  assert.ok(page.html.includes('<p>only src</p>'));
  assert.ok(page.html.includes('回到 PDF 阅读页第 4 页'));

  const doc = buildDocumentNote({
    docTitle: '整篇论文',
    pages: [
      { page: 1, items: [{ kind: 'paragraph', text: 'one', translation: '一' }] },
      { page: 2, items: [{ kind: 'paragraph', text: 'two', translation: '' }] }
    ],
    linkForPage: (pageNo) => `https://example.test/r?page=${pageNo}`,
    includeOriginal: false
  });
  assert.ok(doc.html.includes('<h2>整篇论文</h2>'));
  assert.ok(doc.html.includes('<h3>第 1 页</h3>'));
  assert.ok(doc.html.includes('打开 PDF 阅读页第 2 页'));
  assert.ok(doc.html.includes('page=2'));

  const converted = unitsToNoteItems(
    [{ kind: 'paragraph', text: 'a', translatable: true }, { kind: 'cell', text: 'b', translatable: true }],
    ['甲', '']
  );
  assert.equal(converted[0].translation, '甲');
  assert.equal(converted[1].translation, '');
});

test('阅读模型：搜索区间大小写不敏感且不重叠', () => {
  const ranges = findMatchRanges('Alpha alpha ALPHA', 'alpha');
  assert.deepEqual(ranges, [
    { start: 0, end: 5 },
    { start: 6, end: 11 },
    { start: 12, end: 17 }
  ]);
  assert.deepEqual(findMatchRanges('aaaa', 'aa'), [{ start: 0, end: 2 }, { start: 2, end: 4 }]);
  assert.deepEqual(findMatchRanges('Alpha', 'alpha', { caseSensitive: true }), []);
  assert.deepEqual(findMatchRanges('abc', ''), []);
  assert.equal(findMatchRanges('a'.repeat(1000), 'a', { limit: 30 }).length, 30);
});

test('阅读模型：术语表解析支持多种分隔符、注释与去重', () => {
  const list = parseGlossary([
    '# 注释行',
    'attention = 注意力机制',
    'embedding -> 嵌入',
    'token: 词元',
    'token : 重复词元',
    'mixed => 混合  空格',
    'invalid line',
    '  = 空术语',
    'max = '
  ].join('\n'));
  assert.deepEqual(list, [
    { term: 'attention', target: '注意力机制' },
    { term: 'embedding', target: '嵌入' },
    { term: 'token', target: '词元' },
    { term: 'mixed', target: '混合 空格' }
  ]);
  assert.equal(parseGlossary('a=1\nb=2\nc=3', 2).length, 2);
  assert.equal(formatGlossaryText(list).split('\n').length, 4);
  assert.ok(formatGlossaryText(list).includes('attention = 注意力机制'));
});

test('阅读模型：笔记链接白名单只允许 http(s)、mailto 与本扩展阅读页', () => {
  assert.equal(isAllowedNoteLink('https://example.test/a', 'abcdef'), true);
  assert.equal(isAllowedNoteLink('http://example.test/a', 'abcdef'), true);
  assert.equal(isAllowedNoteLink('mailto:someone@example.test', 'abcdef'), true);
  assert.equal(isAllowedNoteLink('javascript:alert(1)', 'abcdef'), false);
  assert.equal(isAllowedNoteLink('chrome-extension://abcdef/src/reader/reader.html?page=2', 'abcdef'), true);
  assert.equal(isAllowedNoteLink('chrome-extension://abcdef/src/popup/popup.html', 'abcdef'), false);
  assert.equal(isAllowedNoteLink('chrome-extension://otherid/src/reader/reader.html', 'abcdef'), false);
  assert.equal(isAllowedNoteLink('chrome-extension://abcdef/src/reader/reader.html', ''), false);
  assert.equal(isAllowedNoteLink('', 'abcdef'), false);
});

test('PDF 版面：段落与表格单元格带定位框，公式保留矩形列表', () => {
  const items = [
    pdfChunk('Abstract', 60, 730, 15),
    pdfChunk('This paragraph describes the method.', 60, 708, 10),
    pdfChunk('and continues on the next line.', 60, 696, 10)
  ];
  const rows = [
    ['rule', 'effect'],
    ['O-Insert', 'context created'],
    ['O-Retire', 'context removed'],
    ['O-Remove', 'field dropped'],
    ['L-Begin', 'fiber started'],
    ['L-Leave', 'fiber stopped']
  ];
  rows.forEach((row, index) => {
    const y = 660 - index * 16;
    items.push(pdfChunk(row[0], 60, y, 9));
    items.push(pdfChunk(row[1], 300, y, 9));
  });
  const blocks = groupPageBlocks(items, { width: 612, rotated: false });
  const table = blocks.find((block) => block.type === 'table');
  assert.ok(table, '应识别出表格');
  const cell = table.rows[1][1];
  assert.ok(cell.rect && typeof cell.rect.x0 === 'number');
  assert.ok(cell.rect.top > cell.rect.bottom);
  const paragraphs = blocks.filter((block) => block.type === 'paragraph');
  assert.ok(paragraphs.length > 0);
  for (const paragraph of paragraphs) {
    assert.ok(paragraph.rect, '段落应带定位框');
    assert.ok(paragraph.rect.x0 <= paragraph.rect.x1);
    assert.ok(paragraph.rect.top >= paragraph.rect.bottom);
  }
});

test('PDF 目录兜底：按字号从正文中挑出标题候选', () => {
  const items = [
    pdfChunk('A Large Document Title', 72, 730, 20),
    pdfChunk('1 Introduction', 72, 690, 15),
    pdfChunk('Body text line one is here.', 72, 670, 10),
    pdfChunk('Body text line two is here.', 72, 658, 10),
    pdfChunk('Body text line three is here.', 72, 646, 10),
    pdfChunk('2 Method', 72, 620, 15),
    pdfChunk('Body text line four is here.', 72, 600, 10)
  ];
  const headings = extractHeadings(items);
  assert.deepEqual(headings.map((heading) => heading.text), [
    'A Large Document Title',
    '1 Introduction',
    '2 Method'
  ]);
  assert.ok(headings.every((heading) => heading.y > 0 && heading.size > 10));
  assert.deepEqual(extractHeadings([]), []);
});

test('阅读模型：句子切分保留偏移', () => {
  const text = 'First one. Second one! Third?';
  const sentences = splitSentences(text);
  assert.equal(sentences.length, 3);
  assert.equal(text.slice(sentences[0].start, sentences[0].end), 'First one.');
  assert.equal(text.slice(sentences[1].start, sentences[1].end).trim(), 'Second one!');
  assert.deepEqual(splitSentences(''), []);
});

test('阅读模型：划选译文映射回原文，单句按比例、多句按句子对齐', () => {
  const single = mapSelectionToSource('A book on the table', '桌上有一本书', 3, 5);
  assert.ok(single.start < single.end, '应给出有效区间');
  assert.ok(single.end <= 'A book on the table'.length);

  const source = 'The first sentence is here. The second one mentions book clearly.';
  const translated = '第一句在这里。第二句明确提到了书。';
  const range = mapSelectionToSource(source, translated, 9, 11);
  const snippet = source.slice(range.start, range.end);
  assert.ok(snippet.length > 0);
  assert.ok(range.start >= source.indexOf('The second'), `应落在第二句，实际 ${snippet}`);

  assert.equal(mapSelectionToSource('', 'x', 0, 1), null);
  const clamped = mapSelectionToSource('abc', 'abcdef', -5, 99);
  assert.equal(clamped.start, 0);
  assert.equal(clamped.end, 3);
});

test('阅读模型：按区间取重叠的单词框', () => {
  const words = [
    { start: 0, end: 1, rect: { x0: 0, x1: 1 } },
    { start: 2, end: 6, rect: { x0: 1, x1: 3 } },
    { start: 7, end: 11, rect: { x0: 3, x1: 5 } }
  ];
  assert.deepEqual(wordsInRange(words, 3, 4).map((word) => word.start), [2]);
  assert.deepEqual(wordsInRange(words, 0, 8).map((word) => word.start), [0, 2, 7]);
  assert.deepEqual(wordsInRange(null, 0, 3), []);
  // 选区落在词间空白或标点上时吸附到最近的词，不退回到整段
  const sparse = [
    { start: 0, end: 1, rect: { x0: 0, x1: 1 } },
    { start: 3, end: 4, rect: { x0: 1, x1: 2 } },
    { start: 10, end: 12, rect: { x0: 2, x1: 4 } }
  ];
  assert.deepEqual(pickWordsForRange(sparse, 5, 6).map((word) => word.start), [3]);
  // 边缘只蹭到一点的相邻词不框出来，只保留重叠过半的词
  const line = [
    { start: 0, end: 3, rect: { x0: 0, x1: 1 } },
    { start: 4, end: 7, rect: { x0: 1, x1: 2 } }
  ];
  assert.deepEqual(pickWordsForRange(line, 0, 4).map((word) => word.start), [0]);
  assert.deepEqual(pickWordsForRange(line, 0, 6).map((word) => word.start), [0, 4]);
  assert.deepEqual(pickWordsForRange(null, 0, 3), []);
});

test('阅读模型：图表区域过滤细小路径并合并重叠块', () => {
  const page = { pageWidth: 600, pageHeight: 800 };
  const boxes = [
    // 一条分隔线：宽度够但高度不足，应被丢掉
    { x0: 40, y0: 400, x1: 560, y1: 402 },
    // 一小块公式碎片
    { x0: 100, y0: 600, x1: 130, y1: 615 },
    // 同一张图被切成两块，应合并
    { x0: 300, y0: 300, x1: 560, y1: 500 },
    { x0: 310, y0: 310, x1: 550, y1: 480 }
  ];
  const merged = mergeFigureBoxes(boxes, page);
  assert.equal(merged.length, 1);
  assert.deepEqual(
    { x0: merged[0].x0, y0: merged[0].y0, x1: merged[0].x1, y1: merged[0].y1 },
    { x0: 300, y0: 300, x1: 560, y1: 500 }
  );
  assert.deepEqual(mergeFigureBoxes([], page), []);
  assert.equal(mergeFigureBoxes(boxes, { ...page, maxFigures: 0 }).length, 0);
});

test('笔记本：纯文本网址转成可点链接并保留原样文字', () => {
  assert.equal(
    linkifyPlainUrl('www.example.com'),
    '<a href="https://www.example.com" target="_blank" rel="noopener noreferrer">www.example.com</a>'
  );
  assert.ok(linkifyPlainUrl('https://example.com/a?b=1').includes('href="https://example.com/a?b=1"'));
  assert.equal(linkifyPlainUrl('example.com'), '');
  assert.equal(linkifyPlainUrl('看这个 https://example.com'), '');
  assert.equal(linkifyPlainUrl('javascript:alert(1)'), '');
  assert.equal(linkifyPlainUrl(''), '');
});

test('翻译提示词：术语表只拼接清洗后的条目，且出现在单段与批量提示中', () => {
  const glossary = normalizeGlossary([
    { term: 'attention', target: '注意力机制' },
    { term: 'bad\nterm', target: '过滤\n换行' },
    { term: '', target: '无效' }
  ]);
  assert.equal(glossary.length, 2);
  assert.equal(glossary[1].term, 'bad term');

  const single = buildTranslateSystemPrompt({ source: 'en', target: 'zh' }, glossary);
  assert.ok(single.includes('- attention → 注意力机制'));
  assert.ok(single.includes('术语表'));
  assert.equal(single.includes('过滤\n换行'), false);

  const batch = buildBatchTranslateSystemPrompt({ source: 'en', target: 'zh' }, 3, glossary);
  assert.ok(batch.includes('- attention → 注意力机制'));
  assert.ok(batch.includes('<<<SEG>>>'));

  const none = buildTranslateSystemPrompt({ source: 'en', target: 'zh' }, []);
  assert.equal(none.includes('术语表（原文出现'), false);
});

test('版面解析：段落记录每行在文本中的偏移，连字符断行也能对上', () => {
  const paragraphs = mergeParagraphs([
    { text: 'First line of', x0: 50, x1: 200, y: 700, size: 10 },
    { text: 'the paragraph.', x0: 50, x1: 180, y: 686, size: 10 }
  ]);
  assert.equal(paragraphs.length, 1);
  const paragraph = paragraphs[0];
  assert.equal(paragraph.text, 'First line of the paragraph.');
  assert.equal(paragraph.lines.length, 2);
  assert.equal(paragraph.lines[0].start, 0);
  assert.equal(
    paragraph.text.slice(paragraph.lines[1].start, paragraph.lines[1].end),
    'the paragraph.'
  );

  const hyphenated = mergeParagraphs([
    { text: 'This is inter-', x0: 50, x1: 200, y: 700, size: 10 },
    { text: 'national law.', x0: 50, x1: 150, y: 686, size: 10 }
  ]);
  assert.equal(hyphenated[0].text, 'This is international law.');
  const tail = hyphenated[0].lines[1];
  assert.equal(hyphenated[0].text.slice(tail.start, tail.end), 'national law.');
});

test('阅读模型：句子数量不一致时按长度对齐，数字与术语锚点优先', () => {
  const source = 'Theorem 1 proves the bound. Proof. By induction on K, each step keeps the norm small. The final inequality follows from Lemma 2.';
  const translated = '定理 1 证明了该界。证明：对 K 归纳，每一步都保持范数很小，最后的不等式由引理 2 得出。';
  const target = '引理 2';
  const at = translated.indexOf(target);
  const range = mapSelectionToSource(source, translated, at, at + target.length);
  const snippet = source.slice(range.start, range.end);
  assert.ok(snippet.includes('2') || /Lemma\s*2/.test(snippet), `应落到引理 2 附近，实际 ${snippet}`);
  assert.ok(range.start > source.indexOf('Proof.'), `不应退回到第一句，实际起点 ${range.start}`);

  const mathSource = 'Given the state K, the map m acts on every fibre x in M. We say the pair (K, x) is admissible.';
  const mathTranslated = '给定状态 K，映射 m 作用在 M 中的每根纤维 x 上。我们称对 (K, x) 是可容许的。';
  const picked = '映射 m';
  const from = mathTranslated.indexOf(picked);
  const mapped = mapSelectionToSource(mathSource, mathTranslated, from, from + picked.length);
  const mathSnippet = mathSource.slice(mapped.start, mapped.end);
  assert.ok(mathSnippet.includes('m'), `应落到 map m 附近，实际 ${mathSnippet}`);
  assert.ok(mapped.start < mathSource.indexOf('every fibre'), `不应落到句尾，实际 ${mathSnippet}`);

  // 公式与符号密集的长句里划一个中文字，映射区间必须很短，
  // 不能被个别错配的编号 / 符号锚点拉成整句高亮
  const denseSource = "That is, applying n's accumulator at gamma leaves every fiber's table where those same steps would have left it from gamma b, the control fields lying outside the comparison. Reading the right side as the state reached had n never begun assumes that no fiber n instantiates take a step in [b,u) since a fiber n instantiates is one that would not be there to take it.";
  const denseTranslated = '即申请n的累加器，将每根纤维的表都留在了这些相同的步骤中gamma b控制字段位于比较之外。读取右侧，因为达到的状态有n never started，假设没有纤维n实例化在一个不存在接受它的地方，因为纤维n实例化是一个不会在那里接受它的人。';
  for (const picked of ['人', '纤维', '控制字段']) {
    const at = denseTranslated.indexOf(picked);
    const result = mapSelectionToSource(denseSource, denseTranslated, at, at + picked.length);
    const span = result.end - result.start;
    assert.ok(span > 0 && span <= 40, `${picked} 映射区间应保持很短，实际 ${span} 字符：${denseSource.slice(result.start, result.end)}`);
  }
});

test('阅读模型：译文改写英文片段后划词仍只落到对应源词，不退化成整句', () => {
  const source = 'Reading the right side as the state reached had n never begun assumes that no fiber n instantiates take a step in [b,u).';
  const translated = '读取右侧，因为达到的状态有nnever started，假设没有纤维n实例化在一个不存在的步中。';
  const picked = 'nnever started';
  const at = translated.indexOf(picked);
  const range = mapSelectionToSource(source, translated, at, at + picked.length);
  const snippet = source.slice(range.start, range.end);
  assert.ok(/n\s*never\s*begun/i.test(snippet), `应落到 n never begun，实际 ${snippet}`);
  assert.equal(snippet.trim().toLowerCase(), 'n never begun', `不应蹭到后面的 assumes，实际 ${snippet}`);
  assert.ok(!snippet.includes('Reading'), `不应把前面的词带进来，实际 ${snippet}`);
  const words = [];
  const pattern = /[A-Za-z0-9]+/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    words.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
  }
  const pickedWords = pickWordsForRange(words, range.start, range.end).map((word) => word.text.toLowerCase());
  assert.deepEqual(pickedWords.slice(-3), ['n', 'never', 'begun'], `词框应只覆盖对应源词，实际 ${pickedWords.join(' ')}`);
  assert.ok(pickedWords.length <= 3, `不应框出选区以外的词，实际 ${pickedWords.join(' ')}`);

  // 完全没有同形锚点的改写：按选区长度截取，不能沿用中英字符比例拉成整句
  const plainSource = 'The state reached had already begun quickly in the latest run.';
  const plainTranslated = '达到的状态在最近一次运行中已经很快开始了，用 started fast 描述。';
  const plainPick = 'started fast';
  const plainAt = plainTranslated.indexOf(plainPick);
  const plainRange = mapSelectionToSource(plainSource, plainTranslated, plainAt, plainAt + plainPick.length);
  const span = plainRange.end - plainRange.start;
  assert.ok(span > 0 && span <= 26, `无锚点的英文选区应保持短区间，实际 ${span} 字符：${plainSource.slice(plainRange.start, plainRange.end)}`);
});

test('阅读模型：划选摘录、图片笔记与问 AI 提问文本', () => {
  const link = buildReaderLink('chrome-extension://abcdefghijklmnopabcdefghijklmnop', {
    src: 'https://example.test/paper.pdf',
    title: 'Example Paper',
    page: 4
  });
  const excerpt = buildSelectionNote({
    docTitle: 'Example Paper',
    page: 4,
    selected: '选中的中文 <script>alert(1)</script>',
    source: 'The selected source sentence.',
    readerLink: link
  });
  assert.equal(excerpt.title.includes('第 4 页'), true);
  assert.equal(excerpt.html.includes('<script>'), false);
  assert.ok(excerpt.html.includes('The selected source sentence.'));
  assert.ok(excerpt.html.includes('回到 PDF 阅读页第 4 页'));
  assert.ok(excerpt.html.includes('chrome-extension://'));

  const image = buildImageNote({
    docTitle: 'Example Paper',
    page: 2,
    imageSrc: 'data:image/png;base64,AAAA',
    caption: '第 2 页原页插图',
    readerLink: link
  });
  assert.ok(image.html.includes('data:image/png;base64,AAAA'));
  assert.ok(image.title.includes('第 2 页'));
  const rejected = buildImageNote({
    docTitle: 'Example Paper',
    page: 2,
    imageSrc: 'javascript:alert(1)',
    readerLink: link
  });
  assert.equal(rejected.html.includes('javascript:'), false);

  const question = buildAskAiQuestion({
    docTitle: 'Example Paper',
    page: 4,
    selected: '纤维丛',
    source: 'Each fibre bundle over M',
    translation: 'M 上的每根纤维丛'
  });
  assert.ok(question.includes('Example Paper'));
  assert.ok(question.includes('第 4 页'));
  assert.ok(question.includes('纤维丛'));
  assert.ok(question.includes('Each fibre bundle over M'));
  assert.ok(question.includes('M 上的每根纤维丛'));
});

test('原页批注：清洗非法数据、限制数量与体量', () => {
  assert.deepEqual(sanitizeAnnotations(null), []);
  assert.deepEqual(sanitizeAnnotations('bad'), []);
  const list = sanitizeAnnotations([
    { type: 'pen', color: '#ff0000', width: 99, points: [[-2, 0.5], [0.5, 2], ['x', 1]] },
    { type: 'highlighter', color: '#f9ab00', width: 0.0001, points: [[0.1, 0.2]] },
    { type: 'text', color: '#1a73e8', x: 1.5, y: -1, fontSize: 9, text: '  第一行\r\n\u0007第二行  ' },
    { type: 'text', color: '#202124', text: '   ' },
    { type: 'pen', points: [] },
    { type: 'polygon', points: [[0, 0]] },
    null
  ]);
  assert.equal(list.length, 3);
  assert.equal(list[0].color, '#ff0000');
  assert.equal(createStroke({ color: '#ABC', points: [[0, 0]] }).color, '#aabbcc');
  assert.equal(createStroke({ color: 'invalid', points: [[0, 0]] }).color, ANNOTATION_COLORS[0]);
  assert.equal(list[0].width, 0.03);
  assert.deepEqual(list[0].points, [[0, 0.5], [0.5, 1]]);
  assert.equal(list[1].type, 'highlighter');
  assert.equal(list[1].width, 0.006);
  assert.equal(list[2].x, 1);
  assert.equal(list[2].y, 0);
  assert.equal(list[2].fontSize, 0.7);
  assert.equal(list[2].text, '第一行\n第二行');
  assert.ok(ANNOTATION_COLORS.includes(list[1].color));

  const long = sanitizeAnnotations([{ type: 'text', text: 'a'.repeat(2000) }]);
  assert.equal(long[0].text.length, 600);
  const many = sanitizeAnnotations(Array.from({ length: ANNOTATION_LIMIT + 10 }, () => ({ type: 'pen', points: [[0, 0]] })));
  assert.equal(many.length, ANNOTATION_LIMIT);
});

test('原页批注：新增图形与图片来源校验，拒绝非法 data URL', () => {
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const list = sanitizeAnnotations([
    { type: 'arrow', color: '#2b6cb0', width: 0.004, x1: -1, y1: 0.2, x2: 0.8, y2: 2 },
    { type: 'rect', color: '#e5484d', width: 0.004, x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
    { type: 'ellipse', color: '#3fb950', x: 0.1, y: 0.2, w: 0, h: 0.1 },
    { type: 'mosaic', x: 0.2, y: 0.3, w: 0.2, h: 0.1 },
    { type: 'fill', color: '#123456', x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
    { type: 'patch', x: 0.1, y: 0.1, w: 0.2, h: 0.2, sx: 0.1, sy: 0.1, sw: 0, sh: 0.2, pad: 0.5, snapData: img },
    { type: 'patch', x: 0.1, y: 0.1, w: 0.2, h: 0.2, snapData: 'javascript:alert(1)' },
    { type: 'sticker', x: 0.1, y: 0.1, w: 0.2, h: 0.2, aspect: 1.5, srcW: 300, srcH: 200, data: img },
    { type: 'sticker', x: 0.1, y: 0.1, w: 0.2, h: 0.2, data: 'data:image/svg+xml;base64,PHN2Zz4=' }
  ]);
  assert.equal(list.length, 6);
  assert.equal(list[0].color, '#2b6cb0');
  assert.deepEqual([list[0].x1, list[0].y1, list[0].x2, list[0].y2], [0, 0.2, 0.8, 1]);
  assert.equal(list[2].type, 'mosaic');
  assert.equal(list[3].color, '#123456');
  assert.equal(list[4].type, 'patch');
  assert.equal(list[4].sw, 0.2);
  assert.equal(list[4].pad, 0.05);
  assert.equal(list[5].type, 'sticker');
  assert.equal(list[5].aspect, 1.5);
  // 图片类批注数量封顶，防止存储被贴图撑爆
  const many = sanitizeAnnotations(Array.from({ length: 95 }, () => ({ type: 'sticker', x: 0.1, y: 0.1, w: 0.2, h: 0.2, data: img })));
  assert.equal(many.length, 80);
});

test('原页批注：控制器像素操作与归一化数据可逆，兼容旧数据', () => {
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(toPixelOps([], 1200, 1600), []);
  assert.deepEqual(toPixelOps([{ type: 'pen', points: [[0.1, 0.1]] }], 0, 1600), []);
  assert.deepEqual(fromPixelOps([{ tool: 'pen', points: [{ x: 1, y: 1 }] }], 0, 1600), []);
  const annotations = sanitizeAnnotations([
    { id: 'p1', type: 'pen', color: '#1a73e8', width: 0.004, points: [[0.1, 0.1], [0.2, 0.2]] },
    { id: 't1', type: 'text', color: '#202124', x: 0.25, y: 0.5, fontSize: 0.02, scaleX: 1.5, scaleY: 0.8, text: '结论' },
    { id: 'a1', type: 'arrow', color: '#e5484d', width: 0.004, x1: 0.1, y1: 0.2, x2: 0.6, y2: 0.4 },
    { id: 'r1', type: 'rect', color: '#e3b341', width: 0.004, x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
    { id: 'e1', type: 'ellipse', color: '#3fb950', width: 0.004, x: 0.2, y: 0.3, w: 0.2, h: 0.2 },
    { id: 'm1', type: 'mosaic', x: 0.3, y: 0.3, w: 0.1, h: 0.1 },
    { id: 'f1', type: 'fill', color: '#123456', x: 0.4, y: 0.4, w: 0.2, h: 0.1 },
    { id: 'g1', type: 'patch', x: 0.1, y: 0.1, w: 0.2, h: 0.1, sx: 0.1, sy: 0.2, sw: 0.2, sh: 0.1, pad: 0.002, snapData: img },
    { id: 's1', type: 'sticker', x: 0.5, y: 0.5, w: 0.2, h: 0.15, aspect: 1.33, srcW: 200, srcH: 150, data: img }
  ]);
  const ops = toPixelOps(annotations, 1200, 1600);
  assert.equal(ops.length, annotations.length);
  assert.equal(ops[0].tool, 'pen');
  assert.equal(ops[0].size, 4.8);
  assert.deepEqual(ops[0].points[0], { x: 120, y: 160 });
  assert.equal(ops[1].tool, 'text');
  assert.equal(ops[1].size, 24);
  assert.equal(ops[1].scaleX, 1.5);
  assert.equal(ops[7].tool, 'patch');
  assert.equal(ops[7].snapData, img);
  assert.equal(ops[8].tool, 'sticker');
  const round = fromPixelOps(ops, 1200, 1600);
  assert.equal(round.length, annotations.length);
  assert.deepEqual(round.map((item) => item.id), annotations.map((item) => item.id));
  assert.deepEqual(round.map((item) => item.type), annotations.map((item) => item.type));
  for (let i = 0; i < annotations.length; i += 1) {
    for (const key of ['x', 'y', 'w', 'h', 'width', 'fontSize', 'scaleX', 'scaleY', 'x1', 'y1', 'x2', 'y2', 'sw', 'sh', 'pad', 'aspect', 'color', 'text']) {
      if (!(key in annotations[i])) continue;
      const a = annotations[i][key];
      const b = round[i][key];
      if (typeof a === 'number') assert.ok(Math.abs(a - b) < 1e-6, `${annotations[i].id}.${key}: ${a} vs ${b}`);
      else assert.equal(b, a, `${annotations[i].id}.${key}`);
    }
  }
  assert.deepEqual(round[0].points, annotations[0].points);
  // 旧版只认识 pen / highlighter / text，读取时不丢字段
  const legacy = sanitizeAnnotations([{ type: 'pen', color: '#d93025', width: 0.0032, points: [[0.1, 0.2]] }]);
  assert.equal(fromPixelOps(toPixelOps(legacy, 1200, 1600), 1200, 1600)[0].type, 'pen');
});

test('原页批注：命中测试、橡皮与深拷贝', () => {
  const stroke = createStroke({ type: 'pen', color: '#1a73e8', points: [[0.1, 0.1], [0.5, 0.1]] });
  const highlighter = createStroke({ type: 'highlighter', color: '#f9ab00', points: [[0.1, 0.5], [0.6, 0.5]] });
  const text = createTextAnnotation({ color: '#202124', x: 0.2, y: 0.7, fontSize: 0.02, text: '重点结论' });
  const annotations = [stroke, highlighter, text];
  const aspect = 1.4;
  assert.equal(hitTestAnnotation(stroke, { x: 0.3, y: 0.1 }, { aspect }), true);
  assert.equal(hitTestAnnotation(stroke, { x: 0.3, y: 0.3 }, { aspect }), false);
  const box = measureTextAnnotation(text, { aspect });
  assert.ok(box.x1 - box.x0 > 0.02);
  assert.equal(hitTestAnnotation(text, { x: 0.25, y: 0.71 }, { aspect }), true);
  assert.equal(hitTestAnnotation(text, { x: 0.9, y: 0.9 }, { aspect }), false);
  const longText = createTextAnnotation({ x: 0.2, y: 0.7, fontSize: 0.02, text: '重点结论'.repeat(20) });
  const longBox = measureTextAnnotation(longText, { aspect });
  assert.ok(longBox.y1 > box.y1 + 0.01);
  assert.equal(hitTestAnnotation(longText, { x: 0.3, y: 0.73 }, { aspect }), true);
  const erased = eraseAt(annotations, { x: 0.3, y: 0.1 }, { radius: 0.01, aspect });
  assert.equal(erased.length, 2);
  assert.ok(erased.includes(highlighter));
  assert.ok(erased.includes(text));

  const copy = cloneAnnotations(annotations);
  assert.deepEqual(copy, annotations);
  assert.notEqual(copy[0], stroke);
  copy[0].points.push([0.9, 0.9]);
  assert.equal(stroke.points.length, 2);
});

test('原页批注：绘制参数按页面尺寸缩放，覆盖层与导出共用', () => {
  const calls = [];
  const ctx = {
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    translate(...args) { calls.push(['translate', ...args]); },
    scale(...args) { calls.push(['scale', ...args]); },
    beginPath() { calls.push(['begin']); },
    moveTo(...args) { calls.push(['moveTo', ...args]); },
    quadraticCurveTo(...args) { calls.push(['quad', ...args]); },
    lineTo(...args) { calls.push(['lineTo', ...args]); },
    stroke() { calls.push(['stroke', this.lineWidth, this.globalAlpha, this.strokeStyle]); },
    fill() { calls.push(['fill', this.fillStyle]); },
    fillText(text, x, y) { calls.push(['fillText', text, x, y, this.fillStyle]); },
    strokeText(text) { calls.push(['strokeText', text]); },
    measureText(text) { return { width: text.length * 10 }; },
    lineWidth: 1,
    globalAlpha: 1,
    strokeStyle: '',
    fillStyle: '',
    font: '',
    textBaseline: '',
    textAlign: '',
    lineJoin: '',
    lineCap: ''
  };
  const stroke = createStroke({ type: 'highlighter', color: '#f9ab00', points: [[0.1, 0.1], [0.3, 0.2], [0.5, 0.2]] });
  const text = createTextAnnotation({ color: '#d93025', x: 0.2, y: 0.6, fontSize: 0.02, text: '笔记\n第二行' });
  drawAnnotations(ctx, [stroke, { ...text, scaleX: 2, scaleY: 0.5 }], 1000, 1400);
  const strokeCall = calls.find((item) => item[0] === 'stroke');
  assert.equal(strokeCall[1], 20);
  assert.equal(strokeCall[2], 0.32);
  assert.equal(strokeCall[3], '#f9ab00');
  const fills = calls.filter((item) => item[0] === 'fillText');
  assert.equal(fills.length, 2);
  assert.equal(fills[0][1], '笔记');
  assert.deepEqual(calls.find(([op]) => op === 'translate'), ['translate', 200, 840]);
  assert.deepEqual(calls.find(([op]) => op === 'scale'), ['scale', 2, 0.5]);
  assert.deepEqual(fills[0].slice(2, 4), [0, 0]);
  assert.deepEqual(fills[1].slice(2, 4), [0, 20 * 1.32]);
  assert.equal(fills[0][4], '#d93025');
  const strokes = calls.filter((item) => item[0] === 'strokeText');
  assert.equal(strokes.length, 2);

  // 单点笔画应画出圆点而不是空路径
  const dotCalls = [];
  const dotCtx = { ...ctx, arc(...args) { dotCalls.push(args); }, save() {}, restore() {}, beginPath() {}, fill() {}, stroke() {}, measureText() { return { width: 0 }; } };
  drawAnnotations(dotCtx, [createStroke({ type: 'pen', points: [[0.5, 0.5]] })], 800, 1000);
  assert.equal(dotCalls.length, 1);
  assert.equal(dotCalls[0][0], 400);
  assert.equal(dotCalls[0][1], 500);
});

test('原页覆盖模式：字号估算在框内随文字增多而缩小并守住上下限', () => {
  const short = estimateOverlayFontSize('结论', 80, 30);
  const long = estimateOverlayFontSize('这是一段明显更长的译文，用来验证字号会随文字量增加而自动缩小避免溢出。', 80, 30);
  assert.ok(short > long);
  assert.ok(long >= 5);
  assert.equal(estimateOverlayFontSize('结论', 300, 120, { max: 8 }), 8);
  assert.equal(estimateOverlayFontSize('结论', 10, 10, { min: 6 }), 6);
  assert.equal(estimateOverlayFontSize('', 300, 120), 5);
  assert.equal(estimateOverlayFontSize('文字', 0, 120), 5);
});

test('原页覆盖模式：引用编号、单位与范围之间用不换行空格粘住', () => {
  const text = protectOverlayLineBreaks('见图 2.7 与表 1，温度为 300 K，式 (2.21) 给出 3 - 5 mm 的结果');
  assert.ok(text.includes('图\u00A02.7'));
  assert.ok(text.includes('表\u00A01'));
  assert.ok(text.includes('300\u00A0K'));
  assert.ok(text.includes('式\u00A0(2.21)'));
  assert.ok(text.includes('3\u00A0-\u00A05'));
  assert.ok(text.includes('5\u00A0mm'));
  assert.equal(protectOverlayLineBreaks('Fig. 2.7 shows C - H bond'), 'Fig.\u00A02.7 shows C\u00A0-\u00A0H bond');
  assert.equal(protectOverlayLineBreaks('第 3 章'), '第\u00A03\u00A0章');
  // 没有需要保护的内容时保持原文
  assert.equal(protectOverlayLineBreaks('普通的中文句子'), '普通的中文句子');
  assert.equal(protectOverlayLineBreaks(''), '');
});

test('原页覆盖模式：整页基准字号取估算中位数并守住下限', () => {
  const entries = [
    { text: '结论', width: 300, height: 120 },
    { text: '这是一段明显更长的译文，用来验证整页基准字号取中位数而不是被个别长段落拉低。', width: 120, height: 40 },
    { text: '中等长度译文用于测试', width: 200, height: 80 }
  ];
  const base = resolveOverlayBaseFont(entries);
  assert.ok(base >= OVERLAY_MIN_READABLE_FONT);
  assert.ok(base <= 18);
  // 空列表返回默认基准，不返回 0 导致调用方无法排版
  assert.equal(resolveOverlayBaseFont([]), 10);
});

test('PDF 词框几何：按原始文字块 spans 定位单词，保留词间真实间距', () => {
  const line = toLines([pdfChunk('Hello', 50, 700, 10), pdfChunk('world', 86, 700, 10)])[0];
  assert.equal(line.text, 'Hello world');
  assert.equal(line.spans.length, 2);
  assert.deepEqual({ x0: line.spans[0].x0, x1: line.spans[0].x1 }, { x0: 50, x1: 75 });
  assert.deepEqual({ x0: line.spans[1].x0, x1: line.spans[1].x1 }, { x0: 86, x1: 111 });

  const words = buildWordsForLine(line);
  assert.equal(words.length, 2);
  assert.deepEqual({ start: words[0].start, end: words[0].end }, { start: 0, end: 5 });
  assert.deepEqual({ start: words[1].start, end: words[1].end }, { start: 6, end: 11 });
  assert.ok(Math.abs(words[0].rect.x0 - 50) < 0.01);
  assert.ok(Math.abs(words[0].rect.x1 - 75) < 0.01);
  assert.ok(Math.abs(words[1].rect.x0 - 86) < 0.01);
  assert.ok(Math.abs(words[1].rect.x1 - 111) < 0.01);
  assert.ok(words[1].rect.top > words[1].rect.bottom);
  // 词间 11pt 的真实空白不能被均分到整行宽度里
  assert.ok(words[1].rect.x0 - words[0].rect.x1 > 10);

  // 没有 spans 的旧行对象退回整行加权分配，仍需给出两个词框
  const fallback = buildWordsForLine({ text: 'Hello world', x0: 0, x1: 100, y: 700, size: 10 });
  assert.equal(fallback.length, 2);
  assert.ok(fallback[0].rect.x0 >= 0 && fallback[1].rect.x1 <= 100);
  assert.ok(fallback[1].rect.x0 > fallback[0].rect.x0);
});

test('回译校正：把英文回译对齐回原句对应单词', () => {
  const sentence = 'Model performance depends on computational efficiency.';
  const exact = matchBackTranslation(sentence, 'computational efficiency');
  assert.ok(exact);
  assert.equal(sentence.slice(exact.start, exact.end), 'computational efficiency');
  assert.ok(exact.score > 0.9);

  // 词形变化与英美拼写差异（parallelization / parallelized、fibres / fiber）应能命中
  const morphSentence = 'The parallelized pipeline keeps every fibre stable.';
  const morph = matchBackTranslation(morphSentence, 'parallelization fiber');
  assert.ok(morph, '词形变化应能对齐');
  assert.ok(/parallelized/i.test(morphSentence.slice(morph.start, morph.end)));

  // 功能词被过滤：只保留内容词参与匹配
  const filtered = matchBackTranslation('The state of the model is stable.', 'of the model');
  assert.ok(filtered);
  assert.equal('The state of the model is stable.'.slice(filtered.start, filtered.end), 'model');
  assert.equal(matchBackTranslation('The state of the model is stable.', 'of the and'), null);

  // 多词连续区间覆盖完整短语，首尾不越界
  const multiSentence = 'Reading the right side had n never begun quickly.';
  const multi = matchBackTranslation(multiSentence, 'n never begun');
  assert.ok(multi);
  assert.equal(multiSentence.slice(multi.start, multi.end), 'n never begun');

  // 单字母变量只认精确匹配，不能把 Map 当成 m
  const variable = matchBackTranslation('Map m acts on M.', 'm');
  assert.ok(variable);
  assert.equal(variable.start, 'Map m acts on M.'.indexOf(' m ') + 1);

  // 重复词按位置先验消歧：选区在句尾时命中第二个 model
  const repeated = 'We train the model quickly. Then we test the model again.';
  const picked = matchBackTranslation(repeated, 'model', { priorStart: 0.7, priorEnd: 0.8 });
  assert.ok(picked);
  assert.equal(picked.start, repeated.lastIndexOf('model'));

  // 匹配数量或分数不足时返回 null，交由调用方保留基准高亮
  assert.equal(matchBackTranslation(sentence, 'completely unrelated'), null);
  assert.equal(matchBackTranslation('Model performance depends on memory.', 'model banana zebra'), null);
  assert.equal(matchBackTranslation('', 'model'), null);
  assert.equal(matchBackTranslation(sentence, ''), null);
});

test('回译校正：按基准区间定位原句并返回整段字符偏移', () => {
  const source = 'The first sentence is short. Model performance depends on computational efficiency.';
  const secondStart = source.indexOf('Model');
  const refined = refineSelectionByBackTranslation(source, 'computational efficiency', secondStart + 10, secondStart + 24);
  assert.ok(refined);
  assert.equal(source.slice(refined.start, refined.end), 'computational efficiency');
  assert.ok(refined.start >= secondStart, `应落在第二句，实际起点 ${refined.start}`);

  // 回译不可信或输入为空时返回 null
  assert.equal(refineSelectionByBackTranslation(source, 'the of', secondStart + 10, secondStart + 20), null);
  assert.equal(refineSelectionByBackTranslation(source, 'computational efficiency', 0, 0), null);
  assert.equal(refineSelectionByBackTranslation('', 'model', 0, 1), null);
});
