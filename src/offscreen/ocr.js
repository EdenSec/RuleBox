/**
 * 图片文字识别（本机离线）
 *
 * 为什么单独开一个 offscreen 页：
 * 1. 内容脚本跑在站点页面里，受页面 CSP 限制，WASM 与 Worker 都可能被拦；
 * 2. 识别引擎要占几十 MB 内存、初始化要一两秒，放在面板里会随弹窗关闭而中断；
 * 3. 引擎与中文 / 英文模型都随扩展分发，图片只在本机解码，不上传任何服务器。
 *
 * 只接受后台转发过来的 rb:ocr-run 消息；识别结果统一换算成 0~1 的相对坐标，
 * 上层按图片实际显示尺寸还原，不受缩放比例影响。
 */

(() => {
  'use strict';

  const LANGS = ['chi_sim', 'eng'];
  /** LSTM_ONLY：与随扩展分发的 lstm 精简核心对应，体积最小 */
  const OEM = 1;
  /** 长边低于该值时放大，手机截图、表格截图里的小字直接识别率很差 */
  const UPSCALE_BELOW = 900;
  const UPSCALE_LIMIT = 3;
  /** 长边超过该值时缩小，太大既慢又容易把行切碎 */
  const DOWNSCALE_ABOVE = 2600;
  /** 图片体积上限，避免误选超大文件把内存撑爆 */
  const MAX_BYTES = 32 * 1024 * 1024;
  const FETCH_TIMEOUT_MS = 20000;
  /** 置信度低于该值的词直接丢掉 */
  const LOW_CONFIDENCE = 20;
  /** 行整体置信度够高时，即使词全被过滤也保留一个整行框，至少让这行划得中 */
  const LINE_FALLBACK_CONF = 45;
  /**
   * 单块模式识别第一遍：截图、聊天记录、表格这类排版，
   * 自动分页（默认的 PSM 3）会把气泡、彩色底上的文字当成图片整块跳过。
   */
  const PSM_BLOCK = '6';
  /** 稀疏模式兜底：海报、商品图、彩色气泡这类零散文字，单块模式容易漏 */
  const PSM_SPARSE = '11';
  /** 第二遍只为补漏，只收置信度够高的词，避免把图标当成字 */
  const SPARSE_MIN_CONF = 35;
  /** 纯符号、没有字母数字的词一律当成装饰元素 */
  const SYMBOL_ONLY_RE = /^[^\p{L}\p{N}]+$/u;
  /** 以标点开头的短词多半是图标被识成了字母，例如 "'y" 这类 */
  const PUNCT_LEAD_RE = /^[^\p{L}\p{N}]/u;
  /** 汉字：这类字不按长度当成噪声，单字也有实际含义 */
  const CJK_RE = /[\u3400-\u9fff]/;

  let enginePromise = null;
  let queue = Promise.resolve();

  function assetUrl(path) {
    return chrome.runtime.getURL(path);
  }

  /* ------------------------------ 引擎 ------------------------------ */

  function createEngine() {
    if (!globalThis.Tesseract) {
      return Promise.reject(new Error('识别引擎未加载，请重新加载扩展后再试'));
    }
    return Tesseract.createWorker(LANGS, OEM, {
      // workerBlobURL 必须关掉：扩展页不允许用 blob 地址起 Worker，
      // 指向扩展内的真实文件才能拿到同源 Worker
      workerPath: assetUrl('vendor/tesseract/worker.min.js'),
      workerBlobURL: false,
      corePath: assetUrl('vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js'),
      langPath: assetUrl('vendor/tesseract/lang'),
      cacheMethod: 'write',
      gzip: true,
      logger: () => {}
    });
  }

  function getEngine() {
    if (!enginePromise) {
      enginePromise = createEngine().catch((error) => {
        // 初始化失败不缓存失败态，用户重试时还能再来一次
        enginePromise = null;
        throw error;
      });
    }
    return enginePromise;
  }

  /* ------------------------------ 取图 ------------------------------ */

  function readSource(source) {
    const text = String(source || '').trim();
    if (!text) throw new Error('缺少图片地址');
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(text)) return text;
    if (!/^https?:\/\//i.test(text)) throw new Error('仅支持识别网络图片或本地图片数据');
    return text;
  }

  async function fetchBlob(source) {
    if (source.startsWith('data:')) {
      const response = await fetch(source);
      return response.blob();
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(source, {
        credentials: 'omit',
        cache: 'force-cache',
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`图片读取失败（HTTP ${response.status}）`);
      const size = Number(response.headers.get('content-length') || 0);
      if (size > MAX_BYTES) throw new Error('图片过大，暂不支持识别');
      const blob = await response.blob();
      if (blob.size > MAX_BYTES) throw new Error('图片过大，暂不支持识别');
      if (!/^image\//i.test(blob.type || '')) throw new Error('该地址返回的不是图片');
      return blob;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('图片读取超时，请稍后重试');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 解码图片；SVG 之类 createImageBitmap 不接受的格式退回 <img> */
  async function decodeImage(blob) {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* 继续走 <img> 兜底 */
    }
    const url = URL.createObjectURL(blob);
    try {
      const image = await new Promise((resolve, reject) => {
        const node = new Image();
        node.onload = () => resolve(node);
        node.onerror = () => reject(new Error('图片解码失败'));
        node.src = url;
      });
      return image;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function targetScale(width, height) {
    const longest = Math.max(width, height);
    if (!longest) return 1;
    if (longest < UPSCALE_BELOW) return Math.min(UPSCALE_LIMIT, UPSCALE_BELOW / longest);
    if (longest > DOWNSCALE_ABOVE) return DOWNSCALE_ABOVE / longest;
    return 1;
  }

  /** 统一成白底位图再送识别：透明底 PNG 直接识别会大面积漏字 */
  function toCanvas(bitmap) {
    const width = Number(bitmap.width || bitmap.naturalWidth) || 0;
    const height = Number(bitmap.height || bitmap.naturalHeight) || 0;
    if (!width || !height) throw new Error('图片尺寸异常，无法识别');

    const scale = targetScale(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));

    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建绘图上下文');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  /**
   * 灰度副本：彩色底（绿色气泡、彩色海报）上的字在彩色图上容易被
   * 版面分析当图片跳过，转灰度后二值化更稳定，稀疏模式那一遍用这张。
   */
  function toGrayCanvas(canvas) {
    const gray = document.createElement('canvas');
    gray.width = canvas.width;
    gray.height = canvas.height;
    const context = gray.getContext('2d');
    if (!context) return canvas;
    try {
      // Chrome 支持 canvas 滤镜；不支持时退回原图，识别效果退化但不报错
      context.filter = 'grayscale(1)';
      context.drawImage(canvas, 0, 0);
    } finally {
      context.filter = 'none';
    }
    return gray;
  }

  /* ------------------------------ 结果整理 ------------------------------ */

  function ratio(value, total) {
    const size = Number(total) || 0;
    if (!size) return 0;
    const result = (Number(value) || 0) / size;
    return Math.min(1, Math.max(0, result));
  }

  /**
   * 图标、表情、装饰线条被识成一两个字符时，置信度普遍偏低。
   * 直接按置信度阈值一刀切会连真实的单个数字一起丢掉，
   * 所以只处理三类最典型的噪声，其余交给渲染层让用户自己删改。
   */
  function isNoiseWord(text, confidence) {
    const value = String(text || '');
    if (!value) return true;
    const conf = Number(confidence) || 0;
    if (SYMBOL_ONLY_RE.test(value)) return true;
    // 汉字的单字词有实际含义（「会」「的」），不按长度与置信度丢
    if (value.length <= 2 && conf < LOW_CONFIDENCE + 15 && !CJK_RE.test(value)) return true;
    if (value.length <= 3 && PUNCT_LEAD_RE.test(value) && conf < 60) return true;
    return false;
  }

  /**
   * 整行兜底：把一个行的框换成等大的词，让这一行至少划得中、复制得全。
   * 词被置信度砍掉一部分时也用它，否则一行只露出半句，用户拿到的正文缺字。
   */
  function pushLineFallback(lines, lineText, box, width, height, confidence) {
    const x = ratio(box?.x0, width);
    const y = ratio(box?.y0, height);
    const w = Math.max(0, ratio(box?.x1, width) - x);
    const h = Math.max(0, ratio(box?.y1, height) - y);
    if (w <= 0 || h <= 0) return;
    lines.push({
      text: lineText,
      words: [{
        text: lineText,
        x: round(x, 5),
        y: round(y, 5),
        w: round(w, 5),
        h: round(h, 5),
        conf: Math.round(confidence)
      }],
      top: round(y, 5)
    });
  }

  /**
   * 把 Tesseract 的 blocks / paragraphs / lines / words 拍平成「行 + 词」，
   * 坐标换算成相对整张图的 0~1 比例，上层不需要知道识别时用了多大尺寸。
   */
  function flattenBlocks(blocks, width, height) {
    const lines = [];
    for (const block of Array.isArray(blocks) ? blocks : []) {
      for (const paragraph of Array.isArray(block?.paragraphs) ? block.paragraphs : []) {
        for (const line of Array.isArray(paragraph?.lines) ? paragraph.lines : []) {
          const words = [];
          let top = Infinity;
          for (const word of Array.isArray(line?.words) ? line.words : []) {
            const text = String(word?.text || '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            if (Number(word?.confidence || 0) < LOW_CONFIDENCE) continue;
            if (isNoiseWord(text, word?.confidence)) continue;
            const box = word?.bbox || {};
            const x = ratio(box.x0, width);
            const y = ratio(box.y0, height);
            const w = Math.max(0, ratio(box.x1, width) - x);
            const h = Math.max(0, ratio(box.y1, height) - y);
            if (w <= 0 || h <= 0) continue;
            words.push({
              text,
              x: round(x, 5),
              y: round(y, 5),
              w: round(w, 5),
              h: round(h, 5),
              conf: Math.round(Number(word.confidence) || 0)
            });
            top = Math.min(top, y);
          }

          const lineText = String(line?.text || '').replace(/\s+/g, ' ').trim();
          const lineConf = Number(line?.confidence) || 0;
          if (words.length) {
            // 词被砍掉一大半（低对比度的小字最容易这样），整行兜底保证不漏字
            const kept = words.map((item) => item.text.replace(/\s+/g, '')).join('');
            const whole = lineText.replace(/\s+/g, '');
            const partial = whole.length > kept.length && kept.length / whole.length < 0.6;
            if (partial && lineConf >= LINE_FALLBACK_CONF) {
              pushLineFallback(lines, lineText, line?.bbox, width, height, lineConf);
              continue;
            }
            lines.push({ text: words.map((item) => item.text).join(' '), words, top: round(top, 5) });
            continue;
          }
          // 词全被置信度过滤掉：整行框兜底，否则这一行在图上完全划不中
          if (!lineText || lineConf < LINE_FALLBACK_CONF) continue;
          pushLineFallback(lines, lineText, line?.bbox, width, height, lineConf);
        }
      }
    }
    return lines.filter((line) => !isIsolatedCharLine(line));
  }

  /**
   * 整行只有一个孤立的小字符，多半是图标碎屑、返回箭头、竖线被切开的一笔，
   * 单独成行复制出去没有任何用处。置信度高的单字（键位、序号）保留。
   */
  function isIsolatedCharLine(line) {
    const words = Array.isArray(line?.words) ? line.words : [];
    if (words.length !== 1) return false;
    const text = String(words[0].text || '').trim();
    return text.length === 1 && Number(words[0].conf || 0) < 60;
  }

  /** 两个词框的重叠比例，取面积较小的一方作分母，用来判断是不是同一处文字 */
  function overlapRatio(a, b) {
    const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (overlapW <= 0 || overlapH <= 0) return 0;
    const own = Math.min(a.w * a.h, b.w * b.h);
    if (own <= 0) return 0;
    return (overlapW * overlapH) / own;
  }

  /** 同一位置的词算重复：重叠过半一定是同一处；文字相同、重叠超过四分之一也是 */
  function isDuplicateWord(a, b) {
    const overlap = overlapRatio(a, b);
    if (overlap >= 0.5) return true;
    return overlap >= 0.25 && String(a.text || '') === String(b.text || '');
  }

  /**
   * 把第二遍的补充行并进来：已经识别到的位置不再重复添加。
   * 两遍识别在彩色图和灰度图上的框会略有出入，重叠四分之一以上且文字相同
   * 的同样视为同一处，否则复制出来会出现一模一样的第二份。
   */
  function mergeExtraLines(baseLines, extraLines, minConf = 0) {
    const taken = [];
    baseLines.forEach((line) => {
      line.words = (line.words || []).filter((word) => {
        if (taken.some((item) => isDuplicateWord(item, word))) return false;
        taken.push(word);
        return true;
      });
    });
    extraLines.forEach((line) => {
      const words = (line.words || []).filter(
        (word) =>
          Number(word.conf || 0) >= minConf &&
          !taken.some((item) => isDuplicateWord(item, word))
      );
      if (!words.length) return;
      words.forEach((word) => taken.push(word));
      const top = Math.min(...words.map((word) => word.y));
      baseLines.push({ text: words.map((item) => item.text).join(' '), words, top });
    });
    // 词被整块去重后可能剩下空行，留着会多出空行高亮
    for (let i = baseLines.length - 1; i >= 0; i -= 1) {
      if (!baseLines[i].words?.length) baseLines.splice(i, 1);
    }
  }

  /** 行按从上到下、从左到右排：渲染顺序稳定，跨行拼接也跟着正常 */
  function sortLines(lines) {
    return lines.slice().sort((a, b) => {
      const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
      if (Math.abs(dy) > 0.002) return dy;
      const ax = Number(a.words?.[0]?.x) || 0;
      const bx = Number(b.words?.[0]?.x) || 0;
      return ax - bx;
    });
  }

  function round(value, digits) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  }

  /* ------------------------------ 识别 ------------------------------ */

  /** 跑一遍识别，返回拍平后的行；data URL 只生成一次，两遍共用 */
  async function runPass(worker, dataUrl, psm, size) {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    const result = await worker.recognize(dataUrl, {}, { text: true, blocks: true });
    const data = result?.data || {};
    return {
      lines: flattenBlocks(data.blocks, size.width, size.height),
      text: String(data.text || '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
      confidence: Math.round(Number(data.confidence) || 0)
    };
  }

  async function recognize(source) {
    const url = readSource(source);
    const blob = await fetchBlob(url);
    const bitmap = await decodeImage(blob);
    const canvas = toCanvas(bitmap);
    const size = { width: canvas.width, height: canvas.height };
    const colorUrl = canvas.toDataURL('image/png');
    const grayCanvas = toGrayCanvas(canvas);
    const grayUrl = grayCanvas === canvas ? colorUrl : grayCanvas.toDataURL('image/png');

    const worker = await getEngine();
    // 第一遍按截图排版走单块模式；第二遍在灰度图上用稀疏模式补彩色底、零散处的字
    const primary = await runPass(worker, colorUrl, PSM_BLOCK, size);
    const extra = await runPass(worker, grayUrl, PSM_SPARSE, size).catch(() => null);
    if (extra) mergeExtraLines(primary.lines, extra.lines, SPARSE_MIN_CONF);

    const extraText = String(extra?.text || '');
    return {
      ok: true,
      text: extraText.length > primary.text.length ? extraText : primary.text,
      lines: sortLines(primary.lines),
      width: size.width,
      height: size.height,
      confidence: primary.confidence
    };
  }

  function describeError(error) {
    const message = String(error?.message || error || '');
    if (!message) return '文字识别失败，请稍后重试';
    // 引擎内部报错会带上临时路径或长堆栈，只留一句可操作的话
    if (/fetch|network|Network|load/i.test(message) && !/HTTP/.test(message)) {
      return '图片读取失败，可能已被删除或需要登录后才能查看';
    }
    if (message.length > 120) return '文字识别失败，请稍后重试';
    return message;
  }

  /* ------------------------------ 消息入口 ------------------------------ */

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'rb:ocr-run') return;
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '请求来源校验失败' });
      return;
    }
    // 后台可能已经超时断开，回包失败不应再抛错
    const respond = (payload) => {
      try {
        sendResponse(payload);
      } catch {
        /* 消息端口已关闭，忽略 */
      }
    };
    // 只有一册引擎，多个识别请求排队执行，避免 Worker 抢占
    queue = queue
      .catch(() => {})
      .then(() => recognize(message?.source))
      .then(respond)
      .catch((error) => respond({ ok: false, error: describeError(error) }));
    return true;
  });

  // Node 单元测试用：只导出与 DOM 无关的整理逻辑，浏览器里 module 不存在，不受影响
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      flattenBlocks,
      mergeExtraLines,
      sortLines,
      overlapRatio,
      isNoiseWord,
      isDuplicateWord,
      isIsolatedCharLine
    };
  }
})();
