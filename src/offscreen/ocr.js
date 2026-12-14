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
  const LOW_CONFIDENCE = 24;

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

  /* ------------------------------ 结果整理 ------------------------------ */

  function ratio(value, total) {
    const size = Number(total) || 0;
    if (!size) return 0;
    const result = (Number(value) || 0) / size;
    return Math.min(1, Math.max(0, result));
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
          for (const word of Array.isArray(line?.words) ? line.words : []) {
            const text = String(word?.text || '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            if (Number(word?.confidence || 0) < LOW_CONFIDENCE) continue;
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
          }
          if (!words.length) continue;
          lines.push({
            text: words.map((item) => item.text).join(' '),
            words
          });
        }
      }
    }
    return lines;
  }

  function round(value, digits) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  }

  /* ------------------------------ 识别 ------------------------------ */

  async function recognize(source) {
    const url = readSource(source);
    const blob = await fetchBlob(url);
    const bitmap = await decodeImage(blob);
    const canvas = toCanvas(bitmap);
    const size = { width: canvas.width, height: canvas.height };

    const worker = await getEngine();
    const result = await worker.recognize(canvas.toDataURL('image/png'), {}, { text: true, blocks: true });
    const data = result?.data || {};

    const lines = flattenBlocks(data.blocks, size.width, size.height);
    const text = String(data.text || '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return {
      ok: true,
      text,
      lines,
      width: size.width,
      height: size.height,
      confidence: Math.round(Number(data.confidence) || 0)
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
})();
