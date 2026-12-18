﻿/**
 * 图片标注层
 *
 * 两处查看器（笔记内的图片查看器、GitHub 页内预览）共用这一份：
 * 贴图、抠图、涂鸦、文字、马赛克、箭头、矩形、椭圆，撤销重做，导出时把原图与标注合成一张 PNG。
 *
 * 几个约定：
 * 1. 标注全部记在图片原始像素坐标里，画布与图片挂同一串 CSS transform，
 *    所以缩放、平移、旋转时标注跟着走，不用重算；
 * 2. 撤销栈只存操作列表，每次变更整体重画，操作数量少时比增量绘制更不容易错；
 * 3. 马赛克、合成导出都要读原图像素；跨域图片会污染画布，导出时会抛错，
 *    所以调用方可以给一个 loadSource()，用带 CORS 的位图替代。
 */

(function (root) {
  'use strict';

  const core = root.RuleBoxImagePreviewCore;
  if (!core) return;
  if (root.RuleBoxImageAnnotate) return;

  /** 标注文字统一用这套黑体：优先系统里好看的开源 / 免费商用中文字体，再逐级回退 */
  const FONT_STACK = '"HarmonyOS Sans SC", "MiSans", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", "Segoe UI", Arial, sans-serif';
  const FONT_WEIGHT = 500;
  /** 画布像素上限：整张图超过这个长边时缩小画布，标注坐标仍按原图算 */
  const CANVAS_MAX_SIDE = 4096;
  /** 画布总像素上限：缩小查看时按需超采样，但别把内存吃穿 */
  const CANVAS_MAX_PIXELS = 10_000_000;
  const COLORS = [
    { value: '#111111', label: '黑色' },
    { value: '#e5484d', label: '红色' },
    { value: '#e3b341', label: '黄色' },
    { value: '#3fb950', label: '绿色' },
    { value: '#ffffff', label: '白色' }
  ];

  /** 抠下来的块留下的空位用什么颜色垫：白色最接近「拿走一块」的直觉 */
  const HOLE_COLOR = '#ffffff';
  /** 片段快照四周多留的像素：边缘过渡用，也避免压在白底上露白 */
  const SNAP_PAD = 2;
  /** 标注存档前缀：面板被收起也不要把刚做的东西丢了 */
  const STORE_PREFIX = 'rulebox.anno.v1.';

  /** 贴图长边上限：再大也压到这个尺寸以内，避免存档塞爆 localStorage */
  const STICKER_MAX_SIDE = 1600;
  /** 贴图 data URL 长度上限：超过就重新编码压缩一次 */
  const STICKER_MAX_DATA = 900 * 1024;
  /** 贴图源文件大小上限：防止误选超大文件把页面卡住 */
  const STICKER_MAX_FILE = 16 * 1024 * 1024;

  /** 荧光笔比画笔宽、半透明，借画笔的折线绘制逻辑 */
  const HIGHLIGHTER_WIDTH_FACTOR = 3.2;
  const HIGHLIGHTER_ALPHA = 0.36;
  /** 撤销栈最多保留多少步，防止连续涂鸦吃光内存 */
  const MAX_HISTORY = 100;

  /** P 图类工具单独排一组：贴图、抠图、填色、随时取色 */
  const PAINT_TOOLS = ['sticker', 'cut', 'copy', 'fill', 'pick'];

  const TOOLS = [
    { id: 'sticker', label: '贴图：选一张本地图片贴到图上（也可以直接粘贴或把图片拖进来）；拖动移位，拉四角或浮条按钮等比缩放，选中后按 [ ] 可微调大小' },
    { id: 'cut', label: '抠图：拖一个框把画面抠下来，原位留白；按住抠下来的块可拖走、可复制多份' },
    { id: 'copy', label: '复印：拖一个框复制一份，原处保持不动；把「00」往后多拼几位用它' },
    { id: 'fill', label: '填充：框住一块填上当前颜色；点一下已有的底色可以换成当前颜色' },
    { id: 'pick', label: '吸管：点图上任意位置取色，之后文字和填充都用这个颜色' },
    { id: 'pen', label: '画笔：按住拖动即可涂鸦' },
    { id: 'highlighter', label: '荧光笔：半透明宽笔迹划重点，可叠在文字上' },
    { id: 'text', label: '文字：点一下输入；拖动可移位，拖手柄可放大缩小' },
    { id: 'eraser', label: '橡皮擦：在笔迹、文字或图形上划过即可擦除' },
    { id: 'mosaic', label: '马赛克：拖一个矩形盖住敏感内容' },
    { id: 'arrow', label: '箭头：拖出指向重点的箭头' },
    { id: 'rect', label: '矩形：框住一块区域' },
    { id: 'ellipse', label: '椭圆：圈出重点' }
  ];

  const ICONS = {
    sticker: ['M4.2 5h11.6v10H4.2z', 'M4.2 12.8l3.3-3.3 2.6 2.6 2.2-2.2 3.5 3.5', 'M12.4 7h1.4v1.4h-1.4z'],
    cut: ['M5 10.2h4.2v4.4H5z', 'M11.4 8.4l3.2-3.2', 'M12.2 4.6h2.6v2.6'],
    copy: ['M7.6 4.6h7.8v7.8', 'M4.6 7.6h7.8v7.8H4.6z'],
    fill: [
      'M8.4 4.6l6.2 6.2-4.2 4.2a1.5 1.5 0 0 1-2.1 0L3.9 11.6a1.5 1.5 0 0 1 0-2.1z',
      'M15.4 12.4c.9 1.2 1.4 2 1.4 2.6a1.4 1.4 0 0 1-2.8 0c0-.6.5-1.4 1.4-2.6z'
    ],
    pick: [
      'M14.4 5a1.9 1.9 0 0 1 0 2.7l-1 1-2.7-2.7 1-1a1.9 1.9 0 0 1 2.7 0z',
      'M10.7 6l2.7 2.7-6 6H4.6v-2.8z'
    ],
    pen: ['M4.5 15.5l.9-3.3 7.4-7.4a1.6 1.6 0 0 1 2.3 0l.1.1a1.6 1.6 0 0 1 0 2.3l-7.4 7.4-3.3.9z', 'M11.8 5.8l2.4 2.4'],
    highlighter: ['M5.6 14.4l1.4-3.6 5.6-5.6a1.5 1.5 0 0 1 2.1 0l.1.1a1.5 1.5 0 0 1 0 2.1l-5.6 5.6-3.6 1.4z', 'M4 16.4h6.4', 'M11.4 6.6l2 2'],
    text: ['M5 5.5h10', 'M10 5.5v9', 'M7.6 14.5h4.8'],
    eraser: ['M4.4 12.2l6.4-6.4a1.4 1.4 0 0 1 2 0l1.4 1.4a1.4 1.4 0 0 1 0 2l-6.4 6.4H7.2z', 'M9.4 14.6l5-5', 'M5 16.2h10.4'],
    mosaic: ['M4 4h4v4H4z', 'M11.5 4H16v4h-4.5z', 'M7.8 9.5h4.4v4H7.8z', 'M4 14.5h3.2v3.2H4z', 'M12 14.5h4v3.2h-4z'],
    arrow: ['M5 15L14.6 5.4', 'M9.6 5h5.4v5.4'],
    rect: ['M4.2 5.4h11.6v9.2H4.2z'],
    ellipse: ['M10 5.2c3.2 0 5.8 2.2 5.8 4.8s-2.6 4.8-5.8 4.8S4.2 12.6 4.2 10 6.8 5.2 10 5.2z'],
    undo: ['M4.6 8.4A5.8 5.8 0 1 1 10 15.8', 'M4.2 4.6v4.2h4.2'],
    redo: ['M15.4 8.4A5.8 5.8 0 1 0 10 15.8', 'M15.8 4.6v4.2h-4.2'],
    clear: ['M5 5.5h10', 'M8.2 5.5V4h3.6v1.5', 'M6.6 5.5l.6 9.3h5.6l.6-9.3']
  };

  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const child of [].concat(children || [])) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function icon(paths) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  /**
   * 创建标注控制器。
   * @param {object} options
   * @param {HTMLElement} options.stage 承载图片的层，标注层插在它的末尾
   * @param {HTMLElement} options.root 灯箱根节点，工具条挂在它下面
   * @param {() => ({scale: number, rotation: number})} [options.getView] 当前缩放与旋转
   * @param {() => (string|Promise<*>)} [options.loadSource] 返回未污染画布的位图，用于导出
   * @param {() => string} [options.getName] 导出文件名
   * @param {(blob: Blob) => Promise<void>|void} [options.onInsert] 提供后才出现「插入到笔记」
   * @param {() => void} [options.onChange] 标注变化（用于状态同步）
   * @param {(text: string) => void} [options.onToast] 提示文案
   */
  function create(options) {
    const opts = options || {};
    let stage = opts.stage;
    const rootNode = opts.root;
    /** 工具条与浮层挂载点：PDF 阅读页把它们挂到自己的容器和 body 上 */
    const barHost = opts.barHost || rootNode;
    const overlayHost = opts.overlayHost || rootNode;
    /** 是否把标注存进 localStorage（图片查看器需要，PDF 由调用方存 IndexedDB） */
    const persist = opts.persist !== false;
    const onActiveChange = typeof opts.onActiveChange === 'function' ? opts.onActiveChange : () => {};
    const rawActions = opts.actions || {};
    const actionCfg = {
      copy: rawActions.copy !== false,
      save: rawActions.save !== false,
      insert: rawActions.insert !== undefined
        ? Boolean(rawActions.insert) && typeof opts.onInsert === 'function'
        : typeof opts.onInsert === 'function',
      done: rawActions.done !== false
    };
    const colorList = (Array.isArray(opts.colors) && opts.colors.length ? opts.colors : COLORS)
      .map((item) => (typeof item === 'string' ? { value: item, label: item } : item))
      .filter((item) => item && item.value);
    if (!colorList.length) colorList.push(...COLORS);
    const getView = typeof opts.getView === 'function' ? opts.getView : () => ({ scale: 1, rotation: 0 });
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
    const onToast = typeof opts.onToast === 'function' ? opts.onToast : () => {};
    const getName = typeof opts.getName === 'function' ? opts.getName : () => 'image.png';

    let layer = null;
    let canvas = null;
    let ctx = null;
    let bar = null;
    /** 选中文字时浮在它上方的小工具条：调字号、删除 */
    let textBar = null;
    let input = null;
    let inputPoint = null;
    let image = null;
    let width = 0;
    let height = 0;
    let ratio = 1;
    let resizeRatioTimer = 0;
    let active = false;
    let tool = null;
    let color = colorList[0].value;
    let ops = [];
    /** 撤销/重做栈存操作列表快照：一次拖拽、一次橡皮擦多个对象都算一步 */
    let undoStack = [];
    let redoStack = [];
    let pendingHistory = null;
    let dragMutated = false;
    let draft = null;
    let drawing = null;
    /** 正在用橡皮擦划过 */
    let eraseDrag = null;
    /** 贴图/抠图片段里的图片对象还在解码时，导出前要等它们就绪 */
    const pendingImages = new Set();
    /** 当前选中的文字操作下标，null 表示没选 */
    let selectedText = null;
    /** 当前选中的抠图片段下标，null 表示没选 */
    let selectedPatch = null;
    /** 正在拖动片段 */
    let patchDrag = null;
    /** 正在拉片段的手柄改大小 */
    let patchResize = null;
    /** 当前选中的贴图下标，null 表示没选 */
    let selectedSticker = null;
    /** 正在拖动贴图 */
    let stickerDrag = null;
    /** 正在拉贴图的角手柄等比缩放 */
    let stickerResize = null;
    /** 选图用的隐藏 input：点工具按钮时临时创建并复用 */
    let stickerInput = null;
    /** 当前图片的存档键：同一张图重新打开时按它找回标注 */
    let imageKey = '';
    /** 每次换图自增，异步读图回来时用它判断是不是还在这张图上 */
    let imageSession = 0;
    /** 选中片段时浮在它上方的小工具条：复制、删除 */
    let clipBar = null;
    /** 正在拖动或缩放文字 */
    let textDrag = null;
    /** 正在改写第几条文字，-1 表示新增 */
    let editingIndex = -1;
    /** 输入框外层：带八个拉伸手柄，拖边框可整体移动 */
    let inputBox = null;
    /** 输入框里的字号与拉伸倍数，提交时原样写进操作 */
    let inputSize = 16;
    let inputScaleX = 1;
    let inputScaleY = 1;
    /** 正在拖输入框的手柄或边框 */
    let inputDrag = null;
    /** 拖之前输入框有没有焦点，松手后还回去继续打字 */
    let focusedDuringDrag = false;
    let displaySourceCache = null;
    let displaySourceFor = null;
    /** 最近一次设置过的跟随变换，层晚于变换创建时补上 */
    let lastTransform = '';
    const mosaicTiles = document.createElement('canvas');
    /** 吸管取色时用的合成画布，反复取色就反复用这一块 */
    let pickBoard = null;

    /* ------------------------------ 历史与工具 ------------------------------ */

    function cloneOp(op) {
      const copy = { ...op };
      if (Array.isArray(op.points)) copy.points = op.points.map((p) => ({ x: p.x, y: p.y }));
      return copy;
    }

    function snapshotOps() {
      return ops.map(cloneOp);
    }

    /** 在真正改 ops 之前调用：把改动前快照压入撤销栈并清空重做栈 */
    function recordHistory() {
      undoStack.push(snapshotOps());
      if (undoStack.length > MAX_HISTORY) undoStack.shift();
      redoStack = [];
      pendingHistory = null;
      dragMutated = false;
    }

    /** 连续拖拽/缩放/橡皮擦：按下时记快照，修改时标脏，松手才真正入栈 */
    function beginHistory() {
      if (pendingHistory) return;
      pendingHistory = snapshotOps();
      dragMutated = false;
    }

    function markMutated() {
      dragMutated = true;
    }

    function commitHistory() {
      if (!pendingHistory) return;
      if (dragMutated) {
        undoStack.push(pendingHistory);
        if (undoStack.length > MAX_HISTORY) undoStack.shift();
        redoStack = [];
      }
      pendingHistory = null;
      dragMutated = false;
    }

    function discardHistory() {
      pendingHistory = null;
      dragMutated = false;
    }

    function trackImage(node) {
      if (!node || typeof node.getContext === 'function' || node.complete) return;
      pendingImages.add(node);
      const done = () => pendingImages.delete(node);
      node.addEventListener('load', done, { once: true });
      node.addEventListener('error', done, { once: true });
    }

    function ready() {
      if (!pendingImages.size) return Promise.resolve();
      return Promise.all(Array.from(pendingImages).map((node) => new Promise((resolve) => {
        if (node.complete) {
          resolve();
          return;
        }
        const done = () => resolve();
        node.addEventListener('load', done, { once: true });
        node.addEventListener('error', done, { once: true });
        window.setTimeout(done, 3000);
      }))).then(() => {});
    }

    function clearSelections() {
      selectedText = null;
      selectedPatch = null;
      selectedSticker = null;
      textDrag = null;
      patchDrag = null;
      patchResize = null;
      stickerDrag = null;
      stickerResize = null;
    }

    /* ------------------------------ 界面 ------------------------------ */

    function buildBar() {
      if (bar || !barHost) return;

      const makeTool = (item) =>
        h('button', {
          type: 'button',
          class: 'rb-gip-anno-btn',
          'data-tool': item.id,
          title: item.label,
          'aria-label': item.label
        }, icon(ICONS[item.id]));
      // P 图工具（抠、填、吸管）和标注工具分开排，中间自然有一条分隔线
      const paintButtons = TOOLS.filter((item) => PAINT_TOOLS.includes(item.id)).map(makeTool);
      const toolButtons = TOOLS.filter((item) => !PAINT_TOOLS.includes(item.id)).map(makeTool);

      const colorButtons = colorList.map((item) =>
        h('button', {
          type: 'button',
          class: 'rb-gip-anno-color',
          'data-color': item.value,
          title: `标注颜色：${item.label}`,
          'aria-label': `标注颜色：${item.label}`,
          style: `--rb-anno-color:${item.value}`
        })
      );
      // 吸管取到的颜色不在预设里，单独留一个位置显示，不然会像“没选颜色”
      const currentColor = h('span', {
        class: 'rb-gip-anno-color rb-gip-anno-current',
        'data-role': 'anno-color-current',
        title: '当前颜色：吸管取到的颜色会显示在这里'
      });

      const undo = h('button', {
        type: 'button',
        class: 'rb-gip-anno-btn',
        'data-action': 'undo',
        title: '撤销（Ctrl+Z）',
        'aria-label': '撤销'
      }, icon(ICONS.undo));
      const redo = h('button', {
        type: 'button',
        class: 'rb-gip-anno-btn',
        'data-action': 'redo',
        title: '重做（Ctrl+Y）',
        'aria-label': '重做'
      }, icon(ICONS.redo));
      const clear = h('button', {
        type: 'button',
        class: 'rb-gip-anno-btn',
        'data-action': 'clear',
        title: '清除这张图上的全部标注',
        'aria-label': '清除全部标注'
      }, icon(ICONS.clear));
      // 导出用带文字的按钮：图标看不出是复制还是保存，编辑完总得让人一眼找到出口
      const copy = h('button', {
        type: 'button',
        class: 'rb-gip-anno-done',
        'data-action': 'copy',
        title: '把带标注的图片复制到剪贴板，可直接粘贴到报告里'
      }, '复制图片');
      const save = h('button', {
        type: 'button',
        class: 'rb-gip-anno-done',
        'data-action': 'save',
        title: '把原图与标注合成一张 PNG 另存到下载目录'
      }, '保存 PNG');
      const done = h('button', {
        type: 'button',
        class: 'rb-gip-anno-done rb-gip-anno-primary',
        'data-action': 'done',
        title: '收起标注工具（标注会留在图上，关闭查看器后不保留）'
      }, '完成');
      // 只有调用方给了回调且没被配置关掉才出现：GitHub 页内预览没有笔记可插
      const insert = actionCfg.insert
        ? h('button', { type: 'button', class: 'rb-gip-anno-done', 'data-action': 'insert' }, '插入笔记')
        : null;
      const actions = [];
      if (actionCfg.copy) actions.push(copy);
      if (actionCfg.save) actions.push(save);
      if (insert) actions.push(insert);
      if (actionCfg.done) actions.push(done);

      bar = h('div', {
        class: 'rb-gip-anno-bar',
        'data-role': 'anno-bar',
        role: 'toolbar',
        'aria-label': '图片标注工具',
        hidden: 'true'
      }, [
        h('div', { class: 'rb-gip-anno-group' }, paintButtons),
        h('div', { class: 'rb-gip-anno-group' }, toolButtons),
        h('div', { class: 'rb-gip-anno-group rb-gip-anno-colors' }, [...colorButtons, currentColor]),
        h('div', { class: 'rb-gip-anno-group' }, [undo, redo, clear]),
        actions.length ? h('div', { class: 'rb-gip-anno-group rb-gip-anno-actions' }, actions) : null
      ]);

      bar.addEventListener('pointerdown', (event) => {
        // 工具条自己的按下不要冒到舞台，否则会当成拖动图片
        event.stopPropagation();
      });
      bar.addEventListener('click', onBarClick);
      barHost.append(bar);
      buildTextBar();
      buildClipBar();
      syncBar();
    }

    function onBarClick(event) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const toolBtn = target.closest('[data-tool]');
      if (toolBtn) {
        const toolId = toolBtn.getAttribute('data-tool');
        setTool(toolId);
        // 贴图工具每次点都重新选图：已经贴过也可以再点按钮加第二张
        if (toolId === 'sticker') chooseStickerFile();
        return;
      }
      const colorBtn = target.closest('[data-color]');
      if (colorBtn) {
        color = colorBtn.getAttribute('data-color') || color;
        // 正在输入的文字立刻换色，选中已提交的文字也一起改
        if (input) input.style.color = color;
        if (selectedText != null && ops[selectedText] && ops[selectedText].color !== color) {
          recordHistory();
          ops[selectedText].color = color;
          render();
          changed();
        }
        syncBar();
        return;
      }
      const actionBtn = target.closest('[data-action]');
      if (actionBtn) {
        const action = actionBtn.getAttribute('data-action');
        if (action === 'undo') undo();
        else if (action === 'redo') redo();
        else if (action === 'clear') clear();
        else if (action === 'copy') void copyImage();
        else if (action === 'save') void saveImage();
        else if (action === 'insert') void insertImage();
        else if (action === 'done') setActive(false);
      }
    }

    function syncBar() {
      if (!bar) return;
      bar.querySelectorAll('[data-tool]').forEach((node) => {
        node.classList.toggle('is-active', node.getAttribute('data-tool') === tool);
        node.setAttribute('aria-pressed', node.getAttribute('data-tool') === tool ? 'true' : 'false');
      });
      bar.querySelectorAll('[data-color]').forEach((node) => {
        node.classList.toggle('is-active', node.getAttribute('data-color') === color);
      });
      const current = bar.querySelector('[data-role="anno-color-current"]');
      if (current) current.style.setProperty('--rb-anno-color', color);
      const disable = (action, disabled) => {
        const node = bar.querySelector(`[data-action="${action}"]`);
        if (node) node.disabled = Boolean(disabled);
      };
      disable('undo', !undoStack.length);
      disable('redo', !redoStack.length);
      disable('clear', !ops.length);
    }

    function buildLayer() {
      if (!stage) return;
      if (layer) {
        if (layer.parentNode !== stage) stage.append(layer);
        return;
      }
      canvas = h('canvas', {
        class: 'rb-gip-anno-canvas',
        'data-role': 'anno-canvas',
        'aria-label': '图片标注层'
      });
      layer = h('div', { class: 'rb-gip-anno', 'data-role': 'anno' }, [canvas]);
      if (lastTransform) layer.style.transform = lastTransform;
      stage.append(layer);
      ctx = canvas.getContext('2d');
      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointermove', onPointerMove);
      canvas.addEventListener('pointerup', onPointerEnd);
      canvas.addEventListener('pointercancel', onPointerEnd);
      canvas.addEventListener('dblclick', onCanvasDoubleClick);
    }

    /* ------------------------------ 坐标与画布 ------------------------------ */

    /**
     * 标注画布相对图片像素的倍率。
     * 画布最后会被 CSS 按缩放比例压到屏幕上，倍率小于 1 时文字和细线会被
     * 降采样磨灰；所以缩小查看时反过来超采样，让落屏的笔画像原生一样实。
     */
    function computeRatio() {
      const scale = viewScale();
      const wanted = Math.min(2.5, Math.max(1, 1 / Math.max(0.1, scale)));
      const bySide = CANVAS_MAX_SIDE / Math.max(1, width, height);
      const byPixels = Math.sqrt(CANVAS_MAX_PIXELS / Math.max(1, width * height));
      return Math.max(0.2, Math.min(wanted, bySide, byPixels));
    }

    function resizeCanvas() {
      if (!canvas) return;
      ratio = computeRatio();
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      displaySourceCache = null;
      displaySourceFor = null;
    }

    function toImagePoint(event) {
      const rect = layer ? layer.getBoundingClientRect() : null;
      const view = getView() || {};
      return core.viewPointToImage({
        clientX: event.clientX,
        clientY: event.clientY,
        centerX: rect ? rect.left + rect.width / 2 : 0,
        centerY: rect ? rect.top + rect.height / 2 : 0,
        imageWidth: width,
        imageHeight: height,
        scale: view.scale,
        rotation: view.rotation
      });
    }

    /** 供马赛克取像素：从当前显示的图片画一份底图，跨域时会被污染但不影响显示 */
    function displaySource() {
      if (displaySourceCache && displaySourceFor === image) return displaySourceCache;
      if (!image) return null;
      const isCanvas = typeof image.getContext === 'function';
      if (isCanvas) {
        if (!image.width || !image.height) return null;
      } else if (!image.complete || !image.naturalWidth) {
        return null;
      }
      const board = document.createElement('canvas');
      board.width = Math.max(1, width);
      board.height = Math.max(1, height);
      const boardCtx = board.getContext('2d');
      if (!boardCtx) return null;
      boardCtx.drawImage(image, 0, 0, width, height);
      displaySourceCache = board;
      displaySourceFor = image;
      return board;
    }

    /** 形状类操作统一成矩形：拖动过程中只有对角两点，落笔后才存成 x/y/w/h */
    function rectOf(op) {
      if (Number.isFinite(op?.w) && Number.isFinite(op?.h)) {
        return { x: op.x, y: op.y, w: op.w, h: op.h };
      }
      return core.annotationRect(
        { x: op?.x1, y: op?.y1 },
        { x: op?.x2, y: op?.y2 },
        width,
        height
      );
    }

    function paintMosaic(g, op, source) {
      const rect = rectOf(op);
      if (rect.w < 1 || rect.h < 1) return;
      const block = core.mosaicBlockSize(width, height);
      const cols = Math.max(1, Math.ceil(rect.w / block));
      const rows = Math.max(1, Math.ceil(rect.h / block));
      if (mosaicTiles.width !== cols || mosaicTiles.height !== rows) {
        mosaicTiles.width = cols;
        mosaicTiles.height = rows;
      }
      const tileCtx = mosaicTiles.getContext('2d');
      if (!tileCtx) return;
      if (source) {
        tileCtx.clearRect(0, 0, cols, rows);
        tileCtx.imageSmoothingEnabled = true;
        tileCtx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, cols, rows);
      } else {
        // 取不到像素时退成实心块：打码场景下遮住比好看更要紧
        tileCtx.fillStyle = 'rgba(28, 30, 33, 1)';
        tileCtx.fillRect(0, 0, cols, rows);
      }
      g.save();
      g.imageSmoothingEnabled = false;
      g.drawImage(mosaicTiles, 0, 0, cols, rows, rect.x, rect.y, rect.w, rect.h);
      g.restore();
    }

    /** 纯色填充：抠图留下的空位也用它垫底，改颜色就等于换底色 */
    function paintFill(g, op) {
      const rect = rectOf(op);
      if (rect.w < 1 || rect.h < 1) return;
      // 铺色按设备像素对齐：留半个像素的羽化，叠在片段边缘就会显出一道浅色缝
      const matrix = g.getTransform();
      const scaleX = matrix.a || 1;
      const scaleY = matrix.d || 1;
      const left = Math.floor(rect.x * scaleX);
      const top = Math.floor(rect.y * scaleY);
      const right = Math.ceil((rect.x + rect.w) * scaleX);
      const bottom = Math.ceil((rect.y + rect.h) * scaleY);
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.fillStyle = op.color;
      g.fillRect(left, top, Math.max(1, right - left), Math.max(1, bottom - top));
      g.restore();
    }

    /**
     * 抠下来的片段：自带一份取下来的画面快照，画到当前落点。
     * 快照四周多留两像素：一是片段压在白底上时边缘那半格抗锯齿不会露白；
     * 二是从已经抠出来的块上再抠时，取到的是眼下看到的画面，而不是底下的原图。
     */
    function paintPatch(g, op) {
      const snap = op.snap;
      const w = Number(op.w);
      const h = Number(op.h);
      if (!snap || !(w > 0) || !(h > 0)) return;
      // 存档取回来的快照是 Image，没解码完先不画，避免报错
      if (typeof HTMLImageElement !== 'undefined' && snap instanceof HTMLImageElement) {
        if (!snap.complete || !snap.naturalWidth) return;
      } else if (!snap.width) {
        return;
      }
      const pad = Number(op.pad) || 0;
      const padX = pad * (w / Math.max(1, Number(op.sw) || w));
      const padY = pad * (h / Math.max(1, Number(op.sh) || h));
      g.save();
      g.drawImage(snap, op.x - padX, op.y - padY, w + padX * 2, h + padY * 2);
      g.restore();
    }

    /** 贴上去的图片：按落点矩形直接画一张整图，透明通道保留 */
    function paintSticker(g, op) {
      const img = op.img;
      const w = Number(op.w);
      const h = Number(op.h);
      if (!img || !(w > 0) || !(h > 0)) return;
      // 存档取回来的贴图是 Image，没解码完先不画，避免报错
      if (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) {
        if (!img.complete || !img.naturalWidth) return;
      } else if (!img.width) {
        return;
      }
      g.save();
      g.drawImage(img, op.x, op.y, w, h);
      g.restore();
    }

    function paintPen(g, op) {
      const points = op.points || [];
      if (!points.length) return;
      g.save();
      g.strokeStyle = op.color;
      g.fillStyle = op.color;
      g.lineWidth = op.size;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      if (points.length === 1) {
        g.beginPath();
        g.arc(points[0].x, points[0].y, Math.max(1, op.size / 2), 0, Math.PI * 2);
        g.fill();
      } else {
        g.beginPath();
        g.moveTo(points[0].x, points[0].y);
        for (let i = 1; i < points.length - 1; i += 1) {
          const midX = (points[i].x + points[i + 1].x) / 2;
          const midY = (points[i].y + points[i + 1].y) / 2;
          g.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
        }
        const last = points[points.length - 1];
        g.lineTo(last.x, last.y);
        g.stroke();
      }
      g.restore();
    }

    function paintArrow(g, op) {
      const angle = Math.atan2(op.y2 - op.y1, op.x2 - op.x1);
      const head = Math.max(op.size * 4, 12);
      g.save();
      g.strokeStyle = op.color;
      g.lineWidth = op.size;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      g.moveTo(op.x1, op.y1);
      g.lineTo(op.x2, op.y2);
      g.stroke();
      g.beginPath();
      g.moveTo(op.x2 - head * Math.cos(angle - Math.PI / 7), op.y2 - head * Math.sin(angle - Math.PI / 7));
      g.lineTo(op.x2, op.y2);
      g.lineTo(op.x2 - head * Math.cos(angle + Math.PI / 7), op.y2 - head * Math.sin(angle + Math.PI / 7));
      g.stroke();
      g.restore();
    }

    function paintShape(g, op) {
      const rect = rectOf(op);
      if (rect.w < 1 && rect.h < 1) return;
      g.save();
      g.strokeStyle = op.color;
      g.lineWidth = op.size;
      g.lineJoin = 'round';
      g.beginPath();
      if (op.tool === 'rect') {
        g.rect(rect.x, rect.y, rect.w, rect.h);
      } else {
        g.ellipse(
          rect.x + rect.w / 2,
          rect.y + rect.h / 2,
          Math.max(0.5, rect.w / 2),
          Math.max(0.5, rect.h / 2),
          0,
          0,
          Math.PI * 2
        );
      }
      g.stroke();
      g.restore();
    }

    function paintText(g, op) {
      const lines = String(op.text || '').split('\n');
      if (!lines.length) return;
      const size = Number(op.size) || 16;
      const scaleX = clampScaleFactor(op.scaleX);
      const scaleY = clampScaleFactor(op.scaleY);
      g.save();
      // 落点做原点再按拉伸倍数缩放，横向拉宽、纵向拉高都只是改倍数
      g.translate(Number(op.x) || 0, Number(op.y) || 0);
      g.scale(scaleX, scaleY);
      g.font = `${FONT_WEIGHT} ${size}px ${FONT_STACK}`;
      g.textBaseline = 'top';
      g.lineJoin = 'round';
      // 描一圈很淡的深色底，压在白图上不糊、落在深色截图上也不丢
      g.strokeStyle = 'rgba(12, 14, 16, 0.42)';
      g.lineWidth = Math.max(1.5, size * 0.09) / Math.max(0.4, Math.max(scaleX, scaleY));
      g.fillStyle = op.color;
      lines.forEach((line, at) => {
        if (!line) return;
        const y = at * size * 1.35;
        g.strokeText(line, 0, y);
        g.fillText(line, 0, y);
      });
      g.restore();
    }

    function paintOp(g, op, source) {
      if (!op) return;
      if (op.tool === 'pen') paintPen(g, op);
      else if (op.tool === 'highlighter') {
        g.save();
        g.globalAlpha = HIGHLIGHTER_ALPHA;
        paintPen(g, op);
        g.restore();
      }
      else if (op.tool === 'arrow') paintArrow(g, op);
      else if (op.tool === 'rect' || op.tool === 'ellipse') paintShape(g, op);
      else if (op.tool === 'text') paintText(g, op);
      else if (op.tool === 'mosaic') paintMosaic(g, op, source);
      else if (op.tool === 'fill') paintFill(g, op);
      else if (op.tool === 'patch') paintPatch(g, op);
      else if (op.tool === 'sticker') paintSticker(g, op);
    }

    /** 有操作要读原图像素时才去合成底图：目前只有马赛克需要 */
    function needsSource() {
      return ops.some((op) => op.tool === 'mosaic') || draft?.tool === 'mosaic';
    }

    /* ------------------------------ 橡皮擦 ------------------------------ */

    function eraseRadius() {
      return Math.max(strokeSize() * 2.2, 8);
    }

    function distanceToSegment(px, py, ax, ay, bx, by) {
      const dx = bx - ax;
      const dy = by - ay;
      if (!dx && !dy) return Math.hypot(px - ax, py - ay);
      const raw = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
      const t = Math.max(0, Math.min(1, raw));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    }

    function pointNearRect(px, py, box, radius) {
      const cx = Math.max(box.x, Math.min(px, box.x + box.w));
      const cy = Math.max(box.y, Math.min(py, box.y + box.h));
      return Math.hypot(px - cx, py - cy) <= radius;
    }

    function hitOpAt(op, point, radius) {
      if (!op) return false;
      const px = point.x;
      const py = point.y;
      if (op.tool === 'pen' || op.tool === 'highlighter') {
        const points = op.points || [];
        if (!points.length) return false;
        const tol = Math.max((Number(op.size) || 1) / 2, radius);
        if (points.length === 1) return Math.hypot(px - points[0].x, py - points[0].y) <= tol;
        for (let i = 1; i < points.length; i += 1) {
          if (distanceToSegment(px, py, points[i - 1].x, points[i - 1].y, points[i].x, points[i].y) <= tol) return true;
        }
        return false;
      }
      if (op.tool === 'text') return pointNearRect(px, py, textBoxOf(op), radius);
      if (op.tool === 'arrow') {
        const tol = radius + (Number(op.size) || 0) / 2;
        if (distanceToSegment(px, py, op.x1, op.y1, op.x2, op.y2) <= tol) return true;
        return Math.hypot(px - op.x1, py - op.y1) <= radius || Math.hypot(px - op.x2, py - op.y2) <= radius;
      }
      const rect = rectOf(op);
      if (!(rect.w > 0 || rect.h > 0)) return false;
      return pointNearRect(px, py, rect, radius);
    }

    /** 沿划过路径按半径采样，命中就从后往前删掉；一笔擦掉多个对象也只记一步历史 */
    function eraseAlong(from, to) {
      const radius = eraseRadius();
      const total = Math.hypot(to.x - from.x, to.y - from.y);
      const steps = Math.max(1, Math.ceil(total / Math.max(2, radius / 2)));
      let removed = false;
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const point = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
        for (;;) {
          let hit = -1;
          for (let at = ops.length - 1; at >= 0; at -= 1) {
            if (hitOpAt(ops[at], point, radius)) {
              hit = at;
              break;
            }
          }
          if (hit < 0) break;
          ops.splice(hit, 1);
          selectedText = null;
          selectedPatch = null;
          selectedSticker = null;
          removed = true;
        }
      }
      if (removed) markMutated();
      return removed;
    }

    /* ------------------------------ 文字的选择与调整 ------------------------------ */

    let measureCtx = null;

    /** 按当前字号量一次文字的自然尺寸，拉伸倍数另存 */
    function naturalTextBox(op) {
      if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
      const size = Number(op?.size) || 16;
      const lines = String(op?.text || '').split('\n');
      let widest = 0;
      if (measureCtx) {
        measureCtx.font = `${FONT_WEIGHT} ${size}px ${FONT_STACK}`;
        lines.forEach((line) => {
          widest = Math.max(widest, measureCtx.measureText(line).width);
        });
      }
      return {
        w: Math.max(widest, size * 0.6),
        h: Math.max(size, lines.length * size * 1.35)
      };
    }

    function clampScaleFactor(value) {
      const number = Number(value);
      if (!Number.isFinite(number) || number <= 0) return 1;
      return Math.min(12, Math.max(0.15, number));
    }

    /** 文字在图上占的框 = 自然尺寸 × 横向 / 纵向拉伸倍数 */
    function textBoxOf(op) {
      const natural = naturalTextBox(op);
      return {
        x: Number(op?.x) || 0,
        y: Number(op?.y) || 0,
        w: natural.w * clampScaleFactor(op?.scaleX),
        h: natural.h * clampScaleFactor(op?.scaleY)
      };
    }

    function viewScale() {
      const scale = Number(getView()?.scale);
      return Number.isFinite(scale) && scale > 0 ? scale : 1;
    }

    /** 手柄按屏幕像素算：图片缩到两成时也还抓得住，但别大到盖住字 */
    function handleSize() {
      return Math.max(4, 8 / viewScale());
    }

    const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

    function selectionRect(op) {
      const box = textBoxOf(op);
      const pad = Math.max(2, 4 / viewScale());
      return { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
    }

    function handlePoint(rect, id) {
      const centerX = rect.x + rect.w / 2;
      const centerY = rect.y + rect.h / 2;
      return {
        x: id.includes('w') ? rect.x : id.includes('e') ? rect.x + rect.w : centerX,
        y: id.includes('n') ? rect.y : id.includes('s') ? rect.y + rect.h : centerY
      };
    }

    /** 选中框与八向手柄，只画在画布上，不进操作列表也不进导出 */
    function drawSelection(g) {
      const op = selectedText == null ? null : ops[selectedText];
      if (!op) return;
      const rect = selectionRect(op);
      const size = handleSize();
      g.save();
      g.strokeStyle = 'rgba(88, 166, 255, 0.95)';
      g.lineWidth = Math.max(1, 1.2 / viewScale());
      g.setLineDash([size * 0.6, size * 0.5]);
      g.strokeRect(rect.x, rect.y, rect.w, rect.h);
      g.setLineDash([]);
      // 手柄画成白底蓝边，压在深色图上也能看清边界
      visibleHandles(op).forEach((id) => {
        const point = handlePoint(rect, id);
        g.fillStyle = '#ffffff';
        g.fillRect(point.x - size / 2, point.y - size / 2, size, size);
        g.strokeStyle = 'rgba(88, 166, 255, 0.95)';
        g.lineWidth = Math.max(1, 1.4 / viewScale());
        g.strokeRect(point.x - size / 2, point.y - size / 2, size, size);
      });
      g.restore();
    }

    /** 字很小时只给四角手柄：八个小方块会把字盖得看不清 */
    function visibleHandles(op) {
      const box = textBoxOf(op);
      const screenW = box.w * viewScale();
      const screenH = box.h * viewScale();
      return screenW < 96 || screenH < 44 ? ['nw', 'ne', 'se', 'sw'] : HANDLES;
    }

    /** 命中选中框上的手柄 */
    function pickHandle(point) {
      const op = selectedText == null ? null : ops[selectedText];
      if (!op) return '';
      const rect = selectionRect(op);
      const size = handleSize();
      for (const id of visibleHandles(op)) {
        const center = handlePoint(rect, id);
        if (Math.abs(point.x - center.x) <= size && Math.abs(point.y - center.y) <= size) return id;
      }
      return '';
    }

    function cursorForHandle(id) {
      if (id === 'nw' || id === 'se') return 'nwse-resize';
      if (id === 'ne' || id === 'sw') return 'nesw-resize';
      if (id === 'n' || id === 's') return 'ns-resize';
      if (id === 'e' || id === 'w') return 'ew-resize';
      return 'move';
    }

    /** 命中已有文字：从后往前找，后画的压在上面；extraScreenPad 用来放宽双击的命中范围 */
    function pickTextAt(point, extraScreenPad) {
      const extra = extraScreenPad ? extraScreenPad / viewScale() : 0;
      for (let at = ops.length - 1; at >= 0; at -= 1) {
        const op = ops[at];
        if (op.tool !== 'text') continue;
        const box = textBoxOf(op);
        const pad = Math.max(4, strokeSize()) + extra;
        if (
          point.x >= box.x - pad && point.x <= box.x + box.w + pad &&
          point.y >= box.y - pad && point.y <= box.y + box.h + pad
        ) {
          return at;
        }
      }
      return -1;
    }

    /* ------------------------------ 抠图与填色 ------------------------------ */

    function activePatch() {
      const op = selectedPatch == null ? null : ops[selectedPatch];
      return op && op.tool === 'patch' ? op : null;
    }

    function hitInside(op, point) {
      return Boolean(op)
        && point.x >= op.x && point.x <= op.x + op.w
        && point.y >= op.y && point.y <= op.y + op.h;
    }

    /** 从后往前找按到的片段：后放的压在上面 */
    function pickPatchAt(point) {
      for (let at = ops.length - 1; at >= 0; at -= 1) {
        const op = ops[at];
        if (op.tool !== 'patch') continue;
        if (
          point.x >= op.x && point.x <= op.x + op.w &&
          point.y >= op.y && point.y <= op.y + op.h
        ) {
          return at;
        }
      }
      return -1;
    }

    /** 拖动的片段拿到最上面：之后填的底色不能把它压住 */
    function bringToFront(index) {
      if (index < 0 || index >= ops.length - 1) return index;
      const [op] = ops.splice(index, 1);
      ops.push(op);
      return ops.length - 1;
    }

    const PATCH_HANDLES = ['nw', 'ne', 'se', 'sw'];

    function patchHandlePoint(op, id) {
      return {
        x: id.includes('w') ? op.x : op.x + op.w,
        y: id.includes('n') ? op.y : op.y + op.h
      };
    }

    /** 按到片段四角的手柄：拉大拉小都从这里开始 */
    function pickPatchHandle(point) {
      const op = activePatch();
      if (!op) return '';
      if (!patchHandlesVisible(op)) return '';
      const size = handleSize();
      for (const id of PATCH_HANDLES) {
        const handle = patchHandlePoint(op, id);
        if (Math.abs(point.x - handle.x) <= size && Math.abs(point.y - handle.y) <= size) return id;
      }
      return '';
    }

    /** 片段在屏幕上太小时不给手柄，否则整块都被手柄盖住，连拖都拖不动 */
    function patchHandlesVisible(op) {
      const size = handleSize();
      return op.w * viewScale() >= size * 3 && op.h * viewScale() >= size * 3;
    }

    /** 选中片段时画一圈虚线加四个角手柄；片段本身就是画面，不画满八个免得挡内容 */
    function drawPatchSelection(g) {
      const op = activePatch();
      if (!op) return;
      const size = handleSize();
      g.save();
      g.strokeStyle = 'rgba(88, 166, 255, 0.95)';
      g.lineWidth = Math.max(1, 1.2 / viewScale());
      g.setLineDash([size * 0.6, size * 0.5]);
      g.strokeRect(op.x, op.y, op.w, op.h);
      g.setLineDash([]);
      if (patchHandlesVisible(op)) {
        PATCH_HANDLES.forEach((id) => {
          const point = patchHandlePoint(op, id);
          g.fillStyle = '#ffffff';
          g.fillRect(point.x - size / 2, point.y - size / 2, size, size);
          g.strokeStyle = 'rgba(88, 166, 255, 0.95)';
          g.lineWidth = Math.max(1, 1.4 / viewScale());
          g.strokeRect(point.x - size / 2, point.y - size / 2, size, size);
        });
      }
      g.restore();
    }

    /* ------------------------------ 贴图 ------------------------------ */

    function activeSticker() {
      const op = selectedSticker == null ? null : ops[selectedSticker];
      return op && op.tool === 'sticker' ? op : null;
    }

    /** 从后往前找按到的贴图：后贴的压在上面 */
    function pickStickerAt(point) {
      for (let at = ops.length - 1; at >= 0; at -= 1) {
        const op = ops[at];
        if (op.tool !== 'sticker') continue;
        if (hitInside(op, point)) return at;
      }
      return -1;
    }

    /**
     * 贴图手柄按屏幕 12px 画，比文字手柄稍大一点，手指也抓得住。
     * 贴图本身很小时按短边收窄，只占住四角，中间仍留给拖动。
     */
    function stickerHandleSize(op) {
      const wanted = 12 / viewScale();
      const cap = Math.min(op.w, op.h) * 0.34;
      return Math.max(3 / viewScale(), Math.min(wanted, cap));
    }

    /** 四角抓取范围：屏幕上至少给 10px 的容错，贴图很小时按短边收，不把整张贴图都判成手柄 */
    function stickerHandleTolerance(op) {
      const loose = Math.min(10 / viewScale(), Math.min(op.w, op.h) * 0.35);
      return Math.max(stickerHandleSize(op), loose);
    }

    /** 按到贴图四角的手柄：四角等比缩放，不拉变形；贴图再小也保留手柄，不会缩到再也拉不回来 */
    function pickStickerHandle(point) {
      const op = activeSticker();
      if (!op) return '';
      const tolerance = stickerHandleTolerance(op);
      for (const id of PATCH_HANDLES) {
        const handle = patchHandlePoint(op, id);
        if (Math.abs(point.x - handle.x) <= tolerance && Math.abs(point.y - handle.y) <= tolerance) return id;
      }
      return '';
    }

    function drawStickerSelection(g) {
      const op = activeSticker();
      if (!op) return;
      const size = stickerHandleSize(op);
      g.save();
      g.strokeStyle = 'rgba(88, 166, 255, 0.95)';
      g.lineWidth = Math.max(1, 1.2 / viewScale());
      g.setLineDash([Math.max(3 / viewScale(), size * 0.6), size * 0.5]);
      g.strokeRect(op.x, op.y, op.w, op.h);
      g.setLineDash([]);
      PATCH_HANDLES.forEach((id) => {
        const point = patchHandlePoint(op, id);
        g.fillStyle = '#ffffff';
        g.fillRect(point.x - size / 2, point.y - size / 2, size, size);
        g.strokeStyle = 'rgba(88, 166, 255, 0.95)';
        g.lineWidth = Math.max(1, 1.4 / viewScale());
        g.strokeRect(point.x - size / 2, point.y - size / 2, size, size);
      });
      g.restore();
    }

    /**
     * 把眼下看到的画面（原图 + 已有操作）合成一份。
     * 吸管取色、抠图取样都用它：从已经抠出来的块上再抠时，取到的才是看到的内容。
     */
    function compositeBoard() {
      const base = displaySource();
      if (!base) return null;
      if (!pickBoard) pickBoard = document.createElement('canvas');
      if (pickBoard.width !== Math.max(1, width) || pickBoard.height !== Math.max(1, height)) {
        pickBoard.width = Math.max(1, width);
        pickBoard.height = Math.max(1, height);
      }
      const g = pickBoard.getContext('2d');
      if (!g) return null;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, pickBoard.width, pickBoard.height);
      g.drawImage(base, 0, 0, width, height);
      for (const op of ops) paintOp(g, op, base);
      return pickBoard;
    }

    /** 从合成画面里裁一块当片段，四周多留一点余量，边缘过渡才自然 */
    function snapshotOf(source, box) {
      const pad = SNAP_PAD;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, box.w + pad * 2);
      canvas.height = Math.max(1, box.h + pad * 2);
      const g = canvas.getContext('2d');
      if (!g) return null;
      // 超出画布的部分会被自动裁掉，留下的透明边只在移动后露出几像素
      g.drawImage(source, box.x - pad, box.y - pad, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
      return canvas;
    }

    /**
     * 框出一块画面做成片段。
     * withHole 为真时是「抠」：原位垫白底；为假时是「复印」：原处一点都不动。
     * 两者靠工具区分，不看框到哪里，避免同样的操作一会儿挖白一会儿不挖。
     */
    function commitRegion(rect, withHole) {
      const source = compositeBoard();
      if (!source) {
        onToast('图片还没加载好，稍等一下再试');
        return;
      }
      // 对齐到整像素：片段复制多份往后接时，边缘不会因半像素重采样发虚
      const box = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        w: Math.max(1, Math.round(rect.w)),
        h: Math.max(1, Math.round(rect.h))
      };
      const snap = snapshotOf(source, box);
      if (!snap) return;
      recordHistory();
      if (withHole) ops.push({ tool: 'fill', color: HOLE_COLOR, ...box });
      ops.push({
        tool: 'patch',
        ...box,
        sx: box.x,
        sy: box.y,
        sw: box.w,
        sh: box.h,
        snap,
        snapData: safeDataUrl(snap),
        pad: SNAP_PAD
      });
      selectedText = null;
      selectedSticker = null;
      selectedPatch = ops.length - 1;
      render();
      changed();
      onToast(withHole
        ? '抠下来了：按住可拖走，白色空位用填充点一下补色'
        : '复印了一块：按住可拖走，浮条里可再复制');
    }

    /** 复制一块同样的画面，默认往右挨着放，拼数字时不用再对半天 */
    function duplicatePatch() {
      const op = activePatch();
      if (!op) return;
      const maxX = Math.max(0, width - op.w);
      let nextX = Math.min(maxX, op.x + op.w);
      let nextY = op.y;
      if (Math.abs(nextX - op.x) < 0.5) {
        // 已经贴到右边：往左下一个身位，别和原来完全重叠
        nextX = Math.max(0, op.x - op.w);
        nextY = Math.min(Math.max(0, height - op.h), op.y + Math.max(2, op.h * 0.12));
      }
      recordHistory();
      ops.push({ ...op, x: nextX, y: nextY });
      selectedText = null;
      selectedSticker = null;
      selectedPatch = ops.length - 1;
      render();
      changed();
      onToast('已复制一块，拖到需要的位置');
    }

    function removeSelectedPatch() {
      const op = activePatch();
      if (!op) return;
      recordHistory();
      ops.splice(selectedPatch, 1);
      selectedPatch = null;
      render();
      changed();
    }

    /** 复制当前选中的贴图：往旁边错开一点，方便一次贴多个表情 */
    function duplicateSticker() {
      const op = activeSticker();
      if (!op) return;
      const maxX = Math.max(0, width - op.w);
      const maxY = Math.max(0, height - op.h);
      let nextX = Math.min(maxX, op.x + op.w);
      let nextY = op.y;
      if (Math.abs(nextX - op.x) < 0.5) {
        nextX = Math.max(0, op.x - op.w);
        nextY = Math.min(maxY, op.y + Math.max(2, op.h * 0.12));
      }
      recordHistory();
      ops.push({ ...op, x: Math.round(nextX), y: Math.round(nextY) });
      selectedText = null;
      selectedPatch = null;
      selectedSticker = ops.length - 1;
      render();
      changed();
      onToast('已复制一份贴图，拖到需要的位置');
    }

    function removeSelectedSticker() {
      const op = activeSticker();
      if (!op) return;
      recordHistory();
      ops.splice(selectedSticker, 1);
      selectedSticker = null;
      render();
      changed();
    }

    /** 贴图原始像素宽：存档里没记的话，等图片解码后用它的自然宽度兜底 */
    function stickerNaturalWidth(op) {
      const stored = Number(op && op.srcW);
      if (Number.isFinite(stored) && stored > 0) return stored;
      const img = op && op.img;
      const natural = img && (img.naturalWidth || img.width);
      return Number(natural) > 0 ? Number(natural) : 0;
    }

    /** 浮条上显示当前贴图相对原始尺寸的比例，一眼能看出放大缩小到哪了 */
    function stickerScaleLabel(op) {
      const natural = stickerNaturalWidth(op);
      if (!natural) return '';
      return `${Math.round((op.w / natural) * 100)}%`;
    }

    /**
     * 按比例放大或缩小当前选中的贴图：以中心为锚点，结果始终夹在画布内。
     * 浮条的放大 / 缩小按钮和键盘 [ ] 都走这里，点一下有明确反馈，不怕拖不准。
     */
    function resizeStickerBy(factor) {
      const op = activeSticker();
      if (!op || !(factor > 0)) return;
      const minSide = Math.max(4, Math.min(12, Math.min(width, height) * 0.05));
      let nextW = op.w * factor;
      let nextH = op.h * factor;
      // 先保证整张贴图仍在画布内
      const fit = Math.min(width / nextW, height / nextH);
      if (fit < 1) {
        nextW *= fit;
        nextH *= fit;
      }
      // 再保证不小于最小边长；若与画布上限冲突以能放下为准
      const smallest = Math.min(nextW, nextH);
      if (smallest < minSide) {
        const grow = minSide / smallest;
        nextW *= grow;
        nextH *= grow;
        const fitAgain = Math.min(width / nextW, height / nextH);
        if (fitAgain < 1) {
          nextW *= fitAgain;
          nextH *= fitAgain;
        }
      }
      nextW = Math.max(1, Math.round(nextW));
      nextH = Math.max(1, Math.round(nextH));
      if (nextW === Math.round(op.w) && nextH === Math.round(op.h)) {
        onToast(factor > 1 ? '已经放到最大了' : '已经缩到最小了');
        return;
      }
      const centerX = op.x + op.w / 2;
      const centerY = op.y + op.h / 2;
      recordHistory();
      op.w = nextW;
      op.h = nextH;
      op.x = Math.min(Math.max(0, width - nextW), Math.round(centerX - nextW / 2));
      op.y = Math.min(Math.max(0, height - nextH), Math.round(centerY - nextH / 2));
      render();
      changed();
    }

    function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取失败'));
        reader.readAsDataURL(file);
      });
    }

    function loadStickerImage(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('解码失败'));
        img.src = src;
      });
    }

    /** 贴图过大时压到长边上限并转成体积更小的格式，避免把存档配额占满 */
    function shrinkStickerData(source, src) {
      const maxSide = Math.max(source.naturalWidth, source.naturalHeight);
      if (maxSide <= STICKER_MAX_SIDE && src.length <= STICKER_MAX_DATA) return src;
      const scale = Math.min(1, STICKER_MAX_SIDE / maxSide);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
      const g = canvas.getContext('2d');
      if (!g) return src;
      g.drawImage(source, 0, 0, canvas.width, canvas.height);
      try {
        const webp = canvas.toDataURL('image/webp', 0.92);
        if (webp.startsWith('data:image/webp')) return webp;
        const png = canvas.toDataURL('image/png');
        return png || src;
      } catch {
        return src;
      }
    }

    function chooseStickerFile() {
      if (!active || !width) return;
      if (!stickerInput) {
        stickerInput = h('input', { type: 'file', accept: 'image/*', hidden: 'true' });
        stickerInput.addEventListener('change', onStickerInputChange);
        (rootNode || document.body).append(stickerInput);
      }
      stickerInput.value = '';
      stickerInput.click();
    }

    function onStickerInputChange() {
      const file = stickerInput && stickerInput.files && stickerInput.files[0];
      if (file) void addStickerFile(file);
    }

    /** 选图 / 粘贴 / 拖入的统一入口：解码、压尺寸、放到画布中间并选中 */
    async function addStickerFile(file) {
      if (!active || !width || !height) {
        onToast('先打开一张图并进入标注模式');
        return;
      }
      if (!file) return;
      if (!String(file.type || '').startsWith('image/')) {
        onToast('请选择图片文件');
        return;
      }
      if (file.size > STICKER_MAX_FILE) {
        onToast('图片太大了，换一张小一点的');
        return;
      }
      const sessionBefore = imageSession;
      try {
        const raw = await readFileAsDataUrl(file);
        if (!/^data:image\//i.test(raw)) throw new Error('格式不支持');
        const source = await loadStickerImage(raw);
        const naturalWidth = source.naturalWidth || source.width;
        const naturalHeight = source.naturalHeight || source.height;
        if (!(naturalWidth > 0) || !(naturalHeight > 0)) throw new Error('尺寸异常');
        const data = shrinkStickerData(source, raw);
        const img = data === raw ? source : await loadStickerImage(data);
        // 读图期间可能已经退出标注或换了图，这时不要再往旧图上贴
        if (!active || !width || !height || imageSession !== sessionBefore) return;
        const fitScale = Math.min((width * 0.35) / naturalWidth, (height * 0.35) / naturalHeight, 4);
        const w = Math.max(12, Math.min(width, Math.round(naturalWidth * fitScale)));
        const h = Math.max(12, Math.min(height, Math.round(naturalHeight * fitScale)));
        const op = {
          tool: 'sticker',
          x: Math.round((width - w) / 2),
          y: Math.round((height - h) / 2),
          w,
          h,
          aspect: naturalWidth / naturalHeight,
          srcW: naturalWidth,
          srcH: naturalHeight,
          data,
          img
        };
        setTool('sticker');
        recordHistory();
        ops.push(op);
        selectedText = null;
        selectedPatch = null;
        selectedSticker = ops.length - 1;
        render();
        changed();
        onToast('已贴上图片：拖动移位，拉四角或在浮条里缩放');
      } catch (error) {
        onToast(`贴图失败：${error && error.message ? error.message : '图片无法读取'}`);
      }
    }

    function isTypingTarget(target) {
      if (!(target instanceof Element)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
    }

    /** 标注模式下 Ctrl+V 贴剪贴板图片；正在打字时交给输入框自己处理 */
    function onDocumentPaste(event) {
      if (!active || !width) return;
      if (input || isTypingTarget(event.target)) return;
      const items = event.clipboardData && event.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind !== 'file' || !String(item.type || '').startsWith('image/')) continue;
        const file = item.getAsFile();
        if (!file) continue;
        event.preventDefault();
        event.stopPropagation();
        void addStickerFile(file);
        return;
      }
    }

    function onStageDragOver(event) {
      if (!active || !width) return;
      const types = event.dataTransfer && event.dataTransfer.types;
      if (!types || !Array.from(types).includes('Files')) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    }

    function onStageDrop(event) {
      if (!active || !width) return;
      const files = event.dataTransfer && event.dataTransfer.files;
      if (!files || !files.length) return;
      // 拖进来的文件一律拦下：哪怕不是图片也不能让浏览器直接跳走，把当前编辑丢掉
      event.preventDefault();
      event.stopPropagation();
      const file = Array.from(files).find((item) => String(item.type || '').startsWith('image/'));
      if (!file) {
        onToast('只支持拖入图片文件');
        return;
      }
      void addStickerFile(file);
    }

    /** 点一下已有的底色：直接换成当前颜色，不用再对着边拖一次 */
    function recolorFillAt(point) {
      for (let at = ops.length - 1; at >= 0; at -= 1) {
        const op = ops[at];
        if (op.tool !== 'fill') continue;
        if (point.x >= op.x && point.x <= op.x + op.w && point.y >= op.y && point.y <= op.y + op.h) {
          if (op.color !== color) {
            recordHistory();
            op.color = color;
          }
          render();
          changed();
          onToast('这块底色已换成当前颜色');
          return;
        }
      }
      onToast('拖一个框圈住要填色的地方');
    }

    function rgbToHex(r, g, b) {
      const hex = (value) => Math.max(0, Math.min(255, Math.round(Number(value) || 0))).toString(16).padStart(2, '0');
      return `#${hex(r)}${hex(g)}${hex(b)}`;
    }

    /** 吸管：点哪取哪，读的是当前画面合成后的像素 */
    function pickColorAt(point) {
      const board = compositeBoard();
      if (!board) {
        onToast('图片还没加载好，稍等一下再取色');
        return;
      }
      const g = board.getContext('2d');
      if (!g) return;
      let data;
      try {
        data = g.getImageData(
          Math.min(width - 1, Math.max(0, Math.floor(point.x))),
          Math.min(height - 1, Math.max(0, Math.floor(point.y))),
          1,
          1
        ).data;
      } catch {
        onToast('这张图来自外部站点，浏览器不允许读取像素颜色');
        return;
      }
      color = rgbToHex(data[0], data[1], data[2]);
      if (input) input.style.color = color;
      syncBar();
      onToast(`已取到颜色 ${color.toUpperCase()}`);
    }

    function render() {
      if (!ctx || !width || !height) return;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const source = needsSource() ? displaySource() : null;
      // 正在改的那条文字画布上先不画：输入框里就是它本身，否则看着像多叠了一层
      for (let at = 0; at < ops.length; at += 1) {
        if (input && at === editingIndex) continue;
        paintOp(ctx, ops[at], source);
      }
      if (draft) paintOp(ctx, draft, source);
      // 拖马赛克、填充、抠图时给一圈虚线，边界看得准一点
      if (draft && ['mosaic', 'fill', 'cut', 'copy'].includes(draft.tool)) {
        const rect = rectOf(draft);
        const size = handleSize();
        ctx.save();
        ctx.strokeStyle = 'rgba(88, 166, 255, 0.9)';
        ctx.lineWidth = Math.max(1, strokeSize() * 0.35);
        ctx.setLineDash([size * 0.5, size * 0.4]);
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
        ctx.restore();
      }
      drawSelection(ctx);
      drawPatchSelection(ctx);
      drawStickerSelection(ctx);
      syncTextBar();
      syncClipBar();
    }

    function changed() {
      syncBar();
      if (persist) saveAnnotations();
      onChange(getOps());
    }

    /** 对外读写操作列表：存归一化坐标后的可序列化副本 */
    function getOps() {
      return ops.map(encodeOp);
    }

    /* ------------------------------ 绘制交互 ------------------------------ */

    function strokeSize() {
      return core.annotationStrokeWidth(width, height);
    }

    /**
     * 新文字的起始字号：按屏幕约 22 像素起步。
     * 截图在适应窗口时往往只有两成多，按图片像素给固定字号会小到看不见。
     */
    function defaultTextSize() {
      const shortSide = Math.min(width, height) || 1;
      return Math.max(shortSide * 0.02, Math.min(shortSide * 0.3, 18 / viewScale()));
    }

    function beginDraft(point) {
      const size = strokeSize();
      if (tool === 'pen') return { tool: 'pen', color, size, points: [point] };
      if (tool === 'highlighter') {
        return { tool: 'highlighter', color, size: Math.max(size * HIGHLIGHTER_WIDTH_FACTOR, size + 1), points: [point] };
      }
      return { tool, color, size, x1: point.x, y1: point.y, x2: point.x, y2: point.y };
    }

    function onPointerDown(event) {
      if (!active || !tool || !width) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const point = toImagePoint(event);
      // 正在打的字先落地：以前直接开新输入框会把没提交的内容丢掉
      if (input) commitTextInput();
      if (tool === 'text') {
        selectedSticker = null;
        // 先看是不是按在八个手柄上：那是拉伸，不是移动
        const handle = pickHandle(point);
        if (handle) {
          const op = ops[selectedText];
          beginHistory();
          textDrag = {
            mode: 'resize',
            handle,
            index: selectedText,
            startBox: textBoxOf(op),
            originX: point.x,
            originY: point.y
          };
          drawing = { pointerId: event.pointerId };
          try {
            canvas.setPointerCapture(event.pointerId);
          } catch {
            /* 不支持指针捕获时按普通拖动处理 */
          }
          render();
          return;
        }
        const hit = pickTextAt(point);
        if (hit >= 0) {
          // 点到已有文字：按住拖动移位，拖手柄拉伸；顺手把调色板切成它的颜色
          selectedText = hit;
          const op = ops[hit];
          color = op.color || color;
          syncBar();
          beginHistory();
          textDrag = {
            mode: 'move',
            index: hit,
            startX: op.x,
            startY: op.y,
            originX: point.x,
            originY: point.y
          };
          drawing = { pointerId: event.pointerId };
          try {
            canvas.setPointerCapture(event.pointerId);
          } catch {
            /* 不支持指针捕获时按普通拖动处理 */
          }
          render();
          return;
        }
        selectedText = null;
        openTextInput(point);
        return;
      }
      if (tool === 'pick') {
        selectedText = null;
        selectedPatch = null;
        selectedSticker = null;
        pickColorAt(point);
        render();
        return;
      }
      if (tool === 'eraser') {
        clearSelections();
        beginHistory();
        eraseDrag = { last: point };
        drawing = { pointerId: event.pointerId };
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch {
          /* 不支持指针捕获时按普通拖动处理 */
        }
        eraseAlong(point, point);
        render();
        return;
      }
      if (tool === 'sticker') {
        selectedText = null;
        selectedPatch = null;
        const handle = pickStickerHandle(point);
        if (handle) {
          const op = activeSticker();
          beginHistory();
          stickerResize = {
            index: selectedSticker,
            handle,
            start: { x: op.x, y: op.y, w: op.w, h: op.h },
            aspect: Number(op.aspect) || op.w / Math.max(1, op.h)
          };
          drawing = { pointerId: event.pointerId };
          try {
            canvas.setPointerCapture(event.pointerId);
          } catch {
            /* 不支持指针捕获时按普通拖动处理 */
          }
          canvas.style.cursor = cursorForHandle(handle);
          render();
          return;
        }
        const hit = pickStickerAt(point);
        if (hit >= 0) {
          selectedSticker = bringToFront(hit);
          const op = ops[selectedSticker];
          beginHistory();
          stickerDrag = {
            index: selectedSticker,
            startX: op.x,
            startY: op.y,
            originX: point.x,
            originY: point.y
          };
          drawing = { pointerId: event.pointerId };
          try {
            canvas.setPointerCapture(event.pointerId);
          } catch {
            /* 不支持指针捕获时按普通拖动处理 */
          }
          canvas.style.cursor = 'grabbing';
          render();
          return;
        }
        selectedSticker = null;
        render();
        return;
      }
      if (tool === 'cut' || tool === 'copy') {
        selectedSticker = null;
        // 只拖「选中的」那一块：没选中的块不拦手，才能直接在它上面重新框选
        // （比如把放回去的 100 里的后两个 0 框出来复印）
        const op = activePatch();
        const handle = pickPatchHandle(point);
        if (op && handle) {
          selectedText = null;
          beginHistory();
          patchResize = {
            index: selectedPatch,
            handle,
            start: { x: op.x, y: op.y, w: op.w, h: op.h },
            origin: { x: point.x, y: point.y }
          };
          drawing = { pointerId: event.pointerId };
          try {
            canvas.setPointerCapture(event.pointerId);
          } catch {
            /* 不支持指针捕获时按普通拖动处理 */
          }
          render();
          return;
        }
        if (op && hitInside(op, point)) {
          selectedText = null;
          beginHistory();
          patchDrag = {
            index: selectedPatch,
            startX: op.x,
            startY: op.y,
            originX: point.x,
            originY: point.y
          };
          drawing = { pointerId: event.pointerId };
          try {
            canvas.setPointerCapture(event.pointerId);
          } catch {
            /* 不支持指针捕获时按普通拖动处理 */
          }
          render();
          return;
        }
      }
      selectedText = null;
      selectedPatch = null;
      selectedSticker = null;
      draft = beginDraft(point);
      drawing = { pointerId: event.pointerId };
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        /* 不支持指针捕获时按普通拖动处理 */
      }
      render();
    }

    function onPointerMove(event) {
      const point = toImagePoint(event);
      if (!drawing) {
        // 没在拖的时候给手柄换成拉伸光标，能看出这里可以拖
        if (active && tool === 'text' && selectedText != null) {
          const handle = pickHandle(point);
          canvas.style.cursor = handle ? cursorForHandle(handle) : '';
        } else if (active && (tool === 'cut' || tool === 'copy')) {
          const handle = pickPatchHandle(point);
          if (handle) canvas.style.cursor = cursorForHandle(handle);
          else if (hitInside(activePatch(), point)) canvas.style.cursor = 'move';
          else canvas.style.cursor = '';
        } else if (active && tool === 'sticker') {
          const handle = pickStickerHandle(point);
          if (handle) canvas.style.cursor = cursorForHandle(handle);
          else if (hitInside(activeSticker(), point)) canvas.style.cursor = 'move';
          else canvas.style.cursor = '';
        } else if (canvas) {
          canvas.style.cursor = '';
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (eraseDrag) {
        eraseAlong(eraseDrag.last, point);
        eraseDrag.last = point;
        render();
        return;
      }
      if (stickerResize) {
        const op = ops[stickerResize.index];
        if (op) {
          const { start, handle, aspect } = stickerResize;
          const east = handle.includes('e');
          const south = handle.includes('s');
          // 对角顶点固定不动，按鼠标在对角线上的投影算缩放，拖起来不跳
          const anchorX = east ? start.x : start.x + start.w;
          const anchorY = south ? start.y : start.y + start.h;
          const dx = (point.x - anchorX) * (east ? 1 : -1);
          const dy = (point.y - anchorY) * (south ? 1 : -1);
          const denom = start.w * start.w + start.h * start.h;
          let scale = denom > 0 ? (dx * start.w + dy * start.h) / denom : 1;
          const minSide = Math.max(4, Math.min(12, Math.min(width, height) * 0.05));
          const minScale = Math.max(minSide / start.w, minSide / start.h);
          const maxW = east ? width - anchorX : anchorX;
          const maxH = south ? height - anchorY : anchorY;
          const maxScale = Math.min(maxW / start.w, maxH / start.h);
          scale = Math.max(minScale, Math.min(Math.max(minScale, maxScale), scale));
          const nextW = start.w * scale;
          const nextH = start.h * scale;
          op.aspect = aspect || start.w / Math.max(1, start.h);
          op.w = nextW;
          op.h = nextH;
          op.x = east ? anchorX : anchorX - nextW;
          op.y = south ? anchorY : anchorY - nextH;
          markMutated();
          render();
        }
        return;
      }
      if (stickerDrag) {
        const op = ops[stickerDrag.index];
        if (op) {
          const maxX = Math.max(0, width - op.w);
          const maxY = Math.max(0, height - op.h);
          op.x = Math.min(maxX, Math.max(0, stickerDrag.startX + (point.x - stickerDrag.originX)));
          op.y = Math.min(maxY, Math.max(0, stickerDrag.startY + (point.y - stickerDrag.originY)));
          markMutated();
          render();
        }
        return;
      }
      if (patchResize) {
        const op = ops[patchResize.index];
        if (op) {
          const { start, handle, origin } = patchResize;
          const dx = point.x - origin.x;
          const dy = point.y - origin.y;
          let left = start.x;
          let top = start.y;
          let right = start.x + start.w;
          let bottom = start.y + start.h;
          if (handle.includes('w')) left = Math.min(right - 4, Math.max(0, start.x + dx));
          if (handle.includes('e')) right = Math.max(left + 4, Math.min(width, start.x + start.w + dx));
          if (handle.includes('n')) top = Math.min(bottom - 4, Math.max(0, start.y + dy));
          if (handle.includes('s')) bottom = Math.max(top + 4, Math.min(height, start.y + start.h + dy));
          op.x = left;
          op.y = top;
          op.w = right - left;
          op.h = bottom - top;
          markMutated();
          render();
        }
        return;
      }
      if (patchDrag) {
        const op = ops[patchDrag.index];
        if (op) {
          const maxX = Math.max(0, width - op.w);
          const maxY = Math.max(0, height - op.h);
          op.x = Math.min(maxX, Math.max(0, patchDrag.startX + (point.x - patchDrag.originX)));
          op.y = Math.min(maxY, Math.max(0, patchDrag.startY + (point.y - patchDrag.originY)));
          markMutated();
          render();
        }
        return;
      }
      if (textDrag) {
        const op = ops[textDrag.index];
        if (op) {
          if (textDrag.mode === 'move') {
            const dx = point.x - textDrag.originX;
            const dy = point.y - textDrag.originY;
            op.x = Math.min(width, Math.max(0, textDrag.startX + dx));
            op.y = Math.min(height, Math.max(0, textDrag.startY + dy));
          } else {
            // 八个方向各自拉伸：左边的往左拉是变宽，上边的往上拉是变高
            const natural = naturalTextBox(op);
            const start = textDrag.startBox;
            let left = start.x;
            let top = start.y;
            let right = start.x + start.w;
            let bottom = start.y + start.h;
            const id = textDrag.handle;
            const minW = natural.w * 0.15;
            const minH = natural.h * 0.15;
            if (id.includes('w')) left = Math.min(point.x, right - minW);
            if (id.includes('e')) right = Math.max(point.x, left + minW);
            if (id.includes('n')) top = Math.min(point.y, bottom - minH);
            if (id.includes('s')) bottom = Math.max(point.y, top + minH);
            op.x = left;
            op.y = top;
            op.scaleX = clampScaleFactor((right - left) / natural.w);
            op.scaleY = clampScaleFactor((bottom - top) / natural.h);
          }
          markMutated();
          render();
        }
        return;
      }
      if (!draft) return;
      if (draft.tool === 'pen' || draft.tool === 'highlighter') {
        const last = draft.points[draft.points.length - 1];
        if (Math.hypot(point.x - last.x, point.y - last.y) >= 1.5) draft.points.push(point);
      } else {
        draft.x2 = point.x;
        draft.y2 = point.y;
      }
      render();
    }

    function onPointerEnd(event) {
      if (!drawing) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        canvas.releasePointerCapture(event.pointerId);
      } catch {
        /* 指针已释放 */
      }
      drawing = null;
      if (eraseDrag) {
        const hit = dragMutated;
        eraseDrag = null;
        commitHistory();
        render();
        if (hit) changed();
        return;
      }
      if (stickerResize) {
        const op = ops[stickerResize.index];
        if (op) {
          const w = Math.min(width, Math.max(1, Math.round(op.w)));
          const h = Math.min(height, Math.max(1, Math.round(op.h)));
          op.w = w;
          op.h = h;
          // 四舍五入后可能多出半像素，重新夹回画布范围
          op.x = Math.min(Math.max(0, width - w), Math.round(op.x));
          op.y = Math.min(Math.max(0, height - h), Math.round(op.y));
        }
        stickerResize = null;
        commitHistory();
        canvas.style.cursor = '';
        render();
        changed();
        return;
      }
      if (stickerDrag) {
        const op = ops[stickerDrag.index];
        if (op) {
          op.x = Math.round(op.x);
          op.y = Math.round(op.y);
        }
        stickerDrag = null;
        commitHistory();
        canvas.style.cursor = '';
        render();
        changed();
        return;
      }
      if (patchResize) {
        // 松手时对齐整像素：拉伸过的片段边缘不会发虚
        const op = ops[patchResize.index];
        if (op) {
          op.x = Math.round(op.x);
          op.y = Math.round(op.y);
          op.w = Math.max(1, Math.round(op.w));
          op.h = Math.max(1, Math.round(op.h));
        }
        patchResize = null;
        commitHistory();
        render();
        changed();
        return;
      }
      if (patchDrag) {
        // 松手时对齐整像素：片段复制多份往后接，边缘不会发虚
        const op = ops[patchDrag.index];
        if (op) {
          op.x = Math.round(op.x);
          op.y = Math.round(op.y);
        }
        patchDrag = null;
        commitHistory();
        render();
        changed();
        return;
      }
      if (textDrag) {
        textDrag = null;
        commitHistory();
        render();
        changed();
        return;
      }
      const op = draft;
      draft = null;
      if (op) {
        if (op.tool === 'pen' || op.tool === 'highlighter') {
          if (op.points.length) pushOp(op);
        } else {
          const rect = core.annotationRect(
            { x: op.x1, y: op.y1 },
            { x: op.x2, y: op.y2 },
            width,
            height
          );
          // 手滑点了一下没拖动，别留下一个看不见的标注
          if (rect.w >= 3 || rect.h >= 3) {
            if (op.tool === 'arrow') pushOp(op);
            else if (op.tool === 'cut') commitRegion(rect, true);
            else if (op.tool === 'copy') commitRegion(rect, false);
            else pushOp({ tool: op.tool, color: op.color, size: op.size, ...rect });
          } else if (op.tool === 'fill') {
            // 填充工具点一下就松手：把点到的底色换成当前颜色
            recolorFillAt({ x: op.x1, y: op.y1 });
          } else if (op.tool === 'cut' || op.tool === 'copy') {
            // 点一下（没拖出框）：选中这块，之后才能拖动、复制或删除
            const hit = pickPatchAt({ x: op.x1, y: op.y1 });
            if (hit >= 0) {
              selectedText = null;
              selectedPatch = bringToFront(hit);
              onToast('选中了这块：按住可拖动，浮条里可复制或删除');
            }
          }
        }
      }
      render();
      changed();
    }

    /** 双击已有文字改内容，不用删了重写 */
    function onCanvasDoubleClick(event) {
      if (!active || !tool) return;
      event.preventDefault();
      event.stopPropagation();
      if (tool !== 'text') return;
      // 双击是"改字"的入口，命中范围放宽 10 屏幕像素，小字也点得中
      const hit = pickTextAt(toImagePoint(event), 10);
      if (hit >= 0) openTextInput(null, hit);
    }

    function pushOp(op) {
      recordHistory();
      ops.push(op);
      changed();
    }

    /* ------------------------------ 文字输入 ------------------------------ */

    /**
     * 打开文字输入框。
     * @param {{x: number, y: number}|null} point 新文字落点；改已有文字时传 null
     * @param {number} [existing] 要改写的文字下标
     */
    function openTextInput(point, existing) {
      cancelTextInput();
      if (!layer) return;
      const index = Number.isInteger(existing) ? existing : -1;
      const target = index >= 0 ? ops[index] : null;
      const size = target ? target.size : defaultTextSize();
      const anchor = target ? { x: target.x, y: target.y } : point;
      if (!anchor) return;
      editingIndex = index;
      // 输入框自己有手柄，画布上就不再叠一层选中框，免得两套框到处跑
      selectedText = null;
      inputPoint = { x: anchor.x, y: anchor.y };
      inputSize = size;
      inputScaleX = target ? clampScaleFactor(target.scaleX) : 1;
      inputScaleY = target ? clampScaleFactor(target.scaleY) : 1;
      // 改已有文字时调色板跟着切到它的颜色，改完能直接看到当前色
      if (target && target.color) {
        color = target.color;
        syncBar();
      }
      input = h('textarea', {
        class: 'rb-gip-anno-input',
        'data-role': 'anno-input',
        spellcheck: 'false',
        rows: '1',
        placeholder: '文字'
      });
      if (target) input.value = target.text || '';
      input.style.fontSize = `${size}px`;
      input.style.lineHeight = '1.35';
      input.style.color = target ? target.color : color;
      // 改已有文字时不铺底色，让输入框看起来就是原来那行字，而不是新盖的一层
      if (target) input.style.background = 'transparent';

      inputBox = h('div', { class: 'rb-gip-anno-inputbox', 'data-role': 'anno-inputbox' }, [input]);
      // 八个手柄：边上是单向拉伸，角上是双向；拖边框附近整体移动
      HANDLES.forEach((id) => {
        inputBox.append(h('span', {
          class: 'rb-gip-anno-handle',
          'data-handle': id,
          style: handleInlineStyle(id)
        }));
      });
      layer.append(inputBox);
      inputBox.addEventListener('pointerdown', onInputPointerDown);
      input.addEventListener('input', syncInputBox);
      input.addEventListener('keydown', onInputKey);
      input.addEventListener('blur', onInputBlur);
      syncInputBox();
      render();
      requestAnimationFrame(() => {
        if (!input) return;
        input.focus({ preventScroll: true });
        // 改已有文字时把光标放在末尾：想补字直接打，全选会逼人重写
        const at = input.value.length;
        if (target) input.setSelectionRange(at, at);
        syncInputBox();
      });
    }

    /** 手柄尺寸按当前缩放换算成固定屏幕像素，图片缩得再小也抓得住 */
    function inputHandlePx() {
      return Math.max(4.5, 8 / viewScale());
    }

    function handleInlineStyle(id) {
      const size = inputHandlePx();
      const style = [`width:${size}px`, `height:${size}px`];
      const offset = `-${size / 2}px`;
      const center = `calc(50% - ${size / 2}px)`;
      if (id.includes('w')) style.push(`left:${offset}`);
      else if (id.includes('e')) style.push(`right:${offset}`);
      else style.push(`left:${center}`);
      if (id.includes('n')) style.push(`top:${offset}`);
      else if (id.includes('s')) style.push(`bottom:${offset}`);
      else style.push(`top:${center}`);
      style.push(`cursor:${cursorForHandle(id)}`);
      return style.join(';');
    }

    /** 量出这段文字在当前字号下的自然尺寸 */
    function measureText(text, size) {
      if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
      const lines = String(text || '').split('\n');
      let widest = 0;
      if (measureCtx) {
        measureCtx.font = `${FONT_WEIGHT} ${size}px ${FONT_STACK}`;
        lines.forEach((line) => {
          widest = Math.max(widest, measureCtx.measureText(line || ' ').width);
        });
      }
      return {
        w: Math.max(widest, size * 0.6),
        h: Math.max(size, lines.length * size * 1.35)
      };
    }

    /**
     * 输入框第一行的基线与画布文字对齐。
     * 行盒比字高多出来的那点会平均分在行首，不减掉的话一进编辑文字就往下跳。
     */
    function lineBoxOffset(size) {
      if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
      if (!measureCtx) return 0;
      measureCtx.font = `${FONT_WEIGHT} ${size}px ${FONT_STACK}`;
      const metrics = measureCtx.measureText('汉');
      const ascent = metrics.fontBoundingBoxAscent || size * 0.88;
      const descent = metrics.fontBoundingBoxDescent || size * 0.22;
      const half = (size * 1.35 - (ascent + descent)) / 2;
      return Math.max(0, Math.min(size * 0.4, half));
    }

    /** 输入框与内容同步：打字只改自然尺寸，拉伸倍数交给手柄 */
    function syncInputBox() {
      if (!input || !inputBox) return;
      const text = input.value || input.placeholder || ' ';
      const natural = measureText(text, inputSize);
      const pad = Math.max(2, 3 / viewScale());
      // 文字从输入框内边距里开始，手柄就落在字外面，不会压住占位符
      input.style.left = `${pad}px`;
      input.style.top = `${pad - lineBoxOffset(inputSize)}px`;
      input.style.width = `${natural.w + pad * 2}px`;
      input.style.height = `${natural.h + pad * 2}px`;
      input.style.transform = `scale(${inputScaleX}, ${inputScaleY})`;
      inputPoint.x = Math.min(width, Math.max(0, inputPoint.x));
      inputPoint.y = Math.min(height, Math.max(0, inputPoint.y));
      inputBox.style.left = `${inputPoint.x - pad}px`;
      inputBox.style.top = `${inputPoint.y - pad}px`;
      inputBox.style.width = `${(natural.w + pad * 2) * inputScaleX}px`;
      inputBox.style.height = `${(natural.h + pad * 2) * inputScaleY}px`;
      syncTextBar();
    }

    function onInputPointerDown(event) {
      if (!inputBox) return;
      const handle = event.target instanceof Element ? event.target.getAttribute('data-handle') : null;
      const natural = measureText(input.value || input.placeholder || ' ', inputSize);
      const pad = Math.max(2, 3 / viewScale());
      if (handle) {
        event.preventDefault();
        event.stopPropagation();
        inputDrag = {
          mode: 'resize',
          handle,
          naturalW: natural.w + pad * 2,
          naturalH: natural.h + pad * 2,
          startX: inputPoint.x,
          startY: inputPoint.y,
          startScaleX: inputScaleX,
          startScaleY: inputScaleY
        };
      } else {
        // 按在文字上就是正常选字，按在边框附近才整块移动
        const ring = Math.max(4, 8 / viewScale());
        const box = inputBox.getBoundingClientRect();
        const nearEdge =
          event.clientX - box.left <= ring || box.right - event.clientX <= ring ||
          event.clientY - box.top <= ring || box.bottom - event.clientY <= ring;
        if (!nearEdge) return;
        event.preventDefault();
        event.stopPropagation();
        const point = toImagePoint(event);
        inputDrag = {
          mode: 'move',
          originX: point.x,
          originY: point.y,
          startX: inputPoint.x,
          startY: inputPoint.y
        };
      }
      focusedDuringDrag = document.activeElement === input;
      try {
        inputBox.setPointerCapture(event.pointerId);
      } catch {
        /* 不支持捕获时按普通拖动处理 */
      }
      inputBox.addEventListener('pointermove', onInputPointerMove);
      inputBox.addEventListener('pointerup', onInputPointerUp);
      inputBox.addEventListener('pointercancel', onInputPointerUp);
      syncInputBox();
    }

    function onInputPointerMove(event) {
      if (!inputDrag) return;
      event.preventDefault();
      event.stopPropagation();
      const point = toImagePoint(event);
      if (inputDrag.mode === 'move') {
        inputPoint.x = Math.min(width, Math.max(0, inputDrag.startX + (point.x - inputDrag.originX)));
        inputPoint.y = Math.min(height, Math.max(0, inputDrag.startY + (point.y - inputDrag.originY)));
      } else {
        const baseW = Math.max(1, inputDrag.naturalW);
        const baseH = Math.max(1, inputDrag.naturalH);
        const right = inputDrag.startX + baseW * inputDrag.startScaleX;
        const bottom = inputDrag.startY + baseH * inputDrag.startScaleY;
        const id = inputDrag.handle;
        if (id.includes('w')) {
          inputPoint.x = Math.max(0, Math.min(point.x, right - baseW * 0.15));
          inputScaleX = clampScaleFactor((right - inputPoint.x) / baseW);
        } else if (id.includes('e')) {
          inputScaleX = clampScaleFactor((point.x - inputDrag.startX) / baseW);
        }
        if (id.includes('n')) {
          inputPoint.y = Math.max(0, Math.min(point.y, bottom - baseH * 0.15));
          inputScaleY = clampScaleFactor((bottom - inputPoint.y) / baseH);
        } else if (id.includes('s')) {
          inputScaleY = clampScaleFactor((point.y - inputDrag.startY) / baseH);
        }
      }
      syncInputBox();
    }

    function onInputPointerUp(event) {
      if (!inputDrag) return;
      try {
        inputBox.releasePointerCapture(event.pointerId);
      } catch {
        /* 指针已释放 */
      }
      inputBox.removeEventListener('pointermove', onInputPointerMove);
      inputBox.removeEventListener('pointerup', onInputPointerUp);
      inputBox.removeEventListener('pointercancel', onInputPointerUp);
      inputDrag = null;
      // 拖动期间焦点可能被抢走，松手后还回去继续打字
      if (focusedDuringDrag && input) input.focus({ preventScroll: true });
      focusedDuringDrag = false;
      syncInputBox();
    }

    function onInputBlur() {
      // 拖手柄或拖边框时别顺手提交，松手后继续编辑
      if (inputDrag) return;
      commitTextInput();
    }

    function onInputKey(event) {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        commitTextInput();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelTextInput();
      }
    }

    function commitTextInput() {
      if (!input) return;
      const value = String(input.value || '').trim();
      const point = inputPoint;
      const textColor = color;
      const index = editingIndex;
      const target = index >= 0 ? ops[index] : null;
      const size = inputSize;
      const scaleX = inputScaleX;
      const scaleY = inputScaleY;
      removeInput();
      if (!value || !point) return;
      recordHistory();
      if (target) {
        target.text = value;
        target.scaleX = scaleX;
        target.scaleY = scaleY;
        selectedText = index;
      } else {
        ops.push({
          tool: 'text',
          x: point.x,
          y: point.y,
          text: value,
          size,
          color: textColor,
          scaleX,
          scaleY
        });
        selectedText = ops.length - 1;
      }
      render();
      changed();
    }

    function cancelTextInput() {
      if (!input) return;
      removeInput();
      render();
    }

    function removeInput() {
      if (!inputBox) {
        input = null;
        inputPoint = null;
        inputDrag = null;
        editingIndex = -1;
        return;
      }
      const box = inputBox;
      inputBox = null;
      input = null;
      inputPoint = null;
      inputDrag = null;
      editingIndex = -1;
      box.removeEventListener('pointerdown', onInputPointerDown);
      box.remove();
    }

    /* ------------------------------ 存档 ------------------------------ */

    /** 图片标识：data URL 很长，只取头尾加长度算个稳定的短哈希 */
    function imageStorageKey(src, w, h) {
      const raw = String(src || '');
      if (!raw) return '';
      const sample = raw.length > 4096 ? `${raw.slice(0, 2048)}|${raw.slice(-2048)}` : raw;
      let hash = 2166136261;
      for (let at = 0; at < sample.length; at += 1) {
        hash ^= sample.charCodeAt(at);
        hash = Math.imul(hash, 16777619);
      }
      return `${(hash >>> 0).toString(36)}-${raw.length}-${Math.round(w)}x${Math.round(h)}`;
    }

    function store() {
      try {
        return root.localStorage || null;
      } catch {
        return null;
      }
    }

    function safeDataUrl(canvas) {
      try {
        return canvas.toDataURL('image/png');
      } catch {
        return '';
      }
    }

    /** 片段快照与贴图存成 data URL，其余操作本来就是纯数据 */
    function encodeOp(op) {
      if (op.tool === 'sticker') return { ...op, img: undefined };
      if (op.tool !== 'patch') return { ...op };
      const snap = op.snap;
      const data = op.snapData || (snap && typeof snap.toDataURL === 'function' ? safeDataUrl(snap) : '') || '';
      return { ...op, snap: undefined, snapData: data };
    }

    /** 存档/外部传入的图片 data URL 只认常见位图格式，拒绝 svg 等可执行内容 */
    const SAFE_IMAGE_DATA = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;
    const KNOWN_TOOLS = new Set(TOOLS.map((item) => item.id));

    function decodeOp(raw) {
      if (!raw || typeof raw !== 'object') return null;
      if (raw.tool === 'sticker') {
        const data = typeof raw.data === 'string' ? raw.data : '';
        // 存档可能被改过：只认位图 data URL，坐标尺寸也必须是有效数字
        if (!SAFE_IMAGE_DATA.test(data)) return null;
        const x = Number(raw.x);
        const y = Number(raw.y);
        const w = Number(raw.w);
        const h = Number(raw.h);
        if (![x, y, w, h].every(Number.isFinite) || !(w > 0) || !(h > 0)) return null;
        const img = new Image();
        img.onload = () => render();
        img.src = data;
        trackImage(img);
        const srcW = Number(raw.srcW);
        const srcH = Number(raw.srcH);
        return {
          tool: 'sticker',
          x,
          y,
          w,
          h,
          aspect: Number(raw.aspect) > 0 ? Number(raw.aspect) : w / h,
          srcW: Number.isFinite(srcW) && srcW > 0 ? srcW : 0,
          srcH: Number.isFinite(srcH) && srcH > 0 ? srcH : 0,
          data,
          img
        };
      }
      if (raw.tool !== 'patch') {
        if (!KNOWN_TOOLS.has(raw.tool)) return null;
        if ((raw.tool === 'pen' || raw.tool === 'highlighter') && !Array.isArray(raw.points)) return null;
        return { ...raw };
      }
      const op = { ...raw };
      delete op.snap;
      if (typeof op.snapData === 'string' && SAFE_IMAGE_DATA.test(op.snapData)) {
        const img = new Image();
        img.onload = () => render();
        img.src = op.snapData;
        trackImage(img);
        op.snap = img;
      } else {
        delete op.snapData;
      }
      return op;
    }

    /** 标注一变就顺手存一份：面板被收起、被关掉都不会白做 */
    function saveAnnotations() {
      const box = store();
      if (!box || !imageKey) return;
      const dump = () => JSON.stringify(ops.map(encodeOp));
      try {
        box.setItem(STORE_PREFIX + imageKey, dump());
      } catch {
        // 配额满了：先清掉别的图留下的旧存档再试，实在不行也只影响存档，不打断编辑
        try {
          const others = [];
          for (let at = 0; at < box.length; at += 1) {
            const key = box.key(at);
            if (key && key.startsWith(STORE_PREFIX) && key !== STORE_PREFIX + imageKey) others.push(key);
          }
          others.slice(0, Math.max(1, Math.ceil(others.length / 2))).forEach((key) => box.removeItem(key));
          box.setItem(STORE_PREFIX + imageKey, dump());
        } catch {
          /* 存不下就只保留当前会话 */
        }
      }
    }

    function loadAnnotations(key) {
      const box = store();
      if (!box || !key) return;
      let raw = '';
      try {
        raw = box.getItem(STORE_PREFIX + key) || '';
      } catch {
        return;
      }
      if (!raw) return;
      let list;
      try {
        list = JSON.parse(raw);
      } catch {
        return;
      }
      if (!Array.isArray(list) || !list.length) return;
      const restored = list.map(decodeOp).filter(Boolean);
      if (!restored.length) return;
      ops = restored;
      undoStack = [];
      redoStack = [];
      discardHistory();
      clearSelections();
      render();
      syncBar();
      onChange(getOps());
    }

    /** 外部直接写入操作列表（PDF 按页加载）：不触发 onChange 回写 */
    function setOps(list) {
      cancelTextInput();
      ops = (Array.isArray(list) ? list : []).map(decodeOp).filter(Boolean);
      undoStack = [];
      redoStack = [];
      discardHistory();
      clearSelections();
      draft = null;
      drawing = null;
      eraseDrag = null;
      render();
      syncBar();
    }

    /* ------------------------------ 导出 ------------------------------ */

    function makeCanvas(imageLike) {
      const board = document.createElement('canvas');
      board.width = Math.max(1, width);
      board.height = Math.max(1, height);
      const boardCtx = board.getContext('2d');
      if (!boardCtx) return null;
      boardCtx.drawImage(imageLike, 0, 0, width, height);
      return board;
    }

    /** 把原图与标注合成到一块画布：导出、复制、笔记插图都用它 */
    async function composeCanvas() {
      if (!width || !height) throw new Error('图片还没加载好');
      await ready();
      const mixed = document.createElement('canvas');
      mixed.width = Math.max(1, width);
      mixed.height = Math.max(1, height);
      const g = mixed.getContext('2d');
      if (!g) throw new Error('画布创建失败');
      // 截图常见透明底，合成成 PNG 后铺白更接近看到的画面
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, width, height);
      let source = image;
      if (typeof opts.loadSource === 'function') {
        try {
          const loaded = await opts.loadSource();
          if (loaded) source = loaded;
        } catch {
          /* 跨域取不到就退回元素本身，导出时会再报错给用户 */
        }
      }
      if (!source) throw new Error('取不到原图');
      g.drawImage(source, 0, 0, width, height);
      const needsPixels = ops.some((op) => op.tool === 'mosaic');
      const sourceBoard = needsPixels ? makeCanvas(source) : null;
      drawAll(g, sourceBoard);
      return mixed;
    }

    function drawAll(g, source) {
      for (const op of ops) paintOp(g, op, source);
    }

    async function composeBlob() {
      const mixed = await composeCanvas();
      return new Promise((resolve, reject) => {
        try {
          mixed.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error('图片合成失败'));
          }, 'image/png');
        } catch {
          reject(new Error('这张图片来自外部站点，浏览器不允许合成'));
        }
      });
    }

    async function copyImage() {
      try {
        const blob = await composeBlob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        onToast('图片已复制，可直接粘贴');
      } catch (error) {
        onToast(`复制失败：${error?.message || '浏览器拒绝'}`);
      }
    }

    async function saveImage() {
      try {
        const blob = await composeBlob();
        const url = URL.createObjectURL(blob);
        const link = h('a', { href: url, download: getName() });
        link.style.display = 'none';
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
        onToast('已保存为 PNG');
      } catch (error) {
        onToast(`保存失败：${error?.message || '浏览器拒绝'}`);
      }
    }

    async function insertImage() {
      if (typeof opts.onInsert !== 'function') return;
      try {
        const blob = await composeBlob();
        await opts.onInsert(blob);
        onToast('已插入到笔记');
      } catch (error) {
        onToast(`插入失败：${error?.message || '浏览器拒绝'}`);
      }
    }

    /* ------------------------------ 文字浮动工具条 ------------------------------ */

    /**
     * 选中文字（或正在输入）时，在它上方浮一条小工具条。
     * 拖手柄调大小对手小屏用户太费劲，给两个字号按钮一键加减更顺手。
     */
    function buildTextBar() {
      if (textBar || !overlayHost) return;
      const label = h('span', { class: 'rb-gip-anno-size', 'data-role': 'anno-size' });
      textBar = h('div', {
        class: 'rb-gip-anno-textbar',
        'data-role': 'anno-textbar',
        role: 'toolbar',
        'aria-label': '文字属性',
        hidden: 'true'
      }, [
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-action': 'fontMinus', title: '字号调小（[）' }, 'A−'),
        label,
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-action': 'fontPlus', title: '字号调大（]）' }, 'A+'),
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-action': 'textEdit', title: '改这段文字（双击文字同效）' }, '编辑'),
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-action': 'textRemove', title: '删除这段文字（Delete）' }, '删除')
      ]);
      // 按住这条工具条不能把输入框顶掉：阻止默认行为就不会失焦
      textBar.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      textBar.addEventListener('click', onTextBarClick);
      overlayHost.append(textBar);
    }

    /** 图片坐标换屏幕坐标，跟着当前缩放 / 旋转走 */
    function imageToScreenPoint(x, y) {
      const rect = layer ? layer.getBoundingClientRect() : null;
      if (!rect) return null;
      const scale = viewScale();
      const rad = ((Number(getView()?.rotation) || 0) * Math.PI) / 180;
      const dx = (x - width / 2) * scale;
      const dy = (y - height / 2) * scale;
      return {
        x: rect.left + rect.width / 2 + dx * Math.cos(rad) - dy * Math.sin(rad),
        y: rect.top + rect.height / 2 + dx * Math.sin(rad) + dy * Math.cos(rad)
      };
    }

    function activeTextOp() {
      return selectedText == null ? null : ops[selectedText] || null;
    }

    function syncTextBar() {
      if (!textBar) return;
      const op = activeTextOp();
      const show = active && (Boolean(input) || Boolean(op));
      if (!show) {
        if (!textBar.hidden) textBar.hidden = true;
        return;
      }
      textBar.hidden = false;
      const size = input ? inputSize : op.size;
      const label = textBar.querySelector('[data-role="anno-size"]');
      if (label) label.textContent = String(Math.round(size));
      // 已经在输入框里时不需要"编辑"按钮
      const editBtn = textBar.querySelector('[data-action="textEdit"]');
      if (editBtn) editBtn.hidden = Boolean(input);
      let anchor = null;
      if (input && inputBox) {
        const rect = inputBox.getBoundingClientRect();
        anchor = { x: rect.left + rect.width / 2, y: rect.top };
      } else if (op) {
        const box = selectionRect(op);
        anchor = imageToScreenPoint(box.x + box.w / 2, box.y);
      }
      if (!anchor) return;
      const barRect = textBar.getBoundingClientRect();
      const left = Math.min(
        window.innerWidth - barRect.width - 8,
        Math.max(8, anchor.x - barRect.width / 2)
      );
      const top = Math.max(8, anchor.y - barRect.height - 16);
      textBar.style.left = `${left}px`;
      textBar.style.top = `${top}px`;
    }

    function changeTextSize(delta) {
      const maxSize = Math.min(width, height) * 0.6 || 200;
      if (input) {
        inputSize = Math.max(8, Math.min(maxSize, inputSize + delta));
        input.style.fontSize = `${inputSize}px`;
        syncInputBox();
        render();
        return;
      }
      const op = activeTextOp();
      if (!op) return;
      const next = Math.max(8, Math.min(maxSize, op.size + delta));
      if (next === op.size) return;
      recordHistory();
      op.size = next;
      render();
      changed();
    }

    function removeActiveText() {
      if (input) {
        cancelTextInput();
        return;
      }
      if (selectedText == null) return;
      recordHistory();
      ops.splice(selectedText, 1);
      selectedText = null;
      render();
      changed();
    }

    function onTextBarClick(event) {
      const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      const action = target.getAttribute('data-action');
      if (action === 'fontPlus') changeTextSize(Math.max(2, Math.round((input ? inputSize : activeTextOp()?.size || 20) * 0.15)));
      else if (action === 'fontMinus') changeTextSize(-Math.max(2, Math.round((input ? inputSize : activeTextOp()?.size || 20) * 0.15)));
      else if (action === 'textEdit') {
        if (selectedText != null) openTextInput(null, selectedText);
      } else if (action === 'textRemove') removeActiveText();
    }

    /* ------------------------------ 片段浮动工具条 ------------------------------ */

    /** 选中抠下来的块或贴图时，在它上方浮一条小工具条：贴图多一组大小调整，复制、删除共用 */
    function buildClipBar() {
      if (clipBar || !overlayHost) return;
      clipBar = h('div', {
        class: 'rb-gip-anno-textbar',
        'data-role': 'anno-clipbar',
        role: 'toolbar',
        'aria-label': '抠图片段',
        hidden: 'true'
      }, [
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-clip': 'smaller', title: '缩小贴图（[）' }, '缩小'),
        h('span', { class: 'rb-gip-anno-size', 'data-role': 'anno-sticker-size' }),
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-clip': 'larger', title: '放大贴图（]）' }, '放大'),
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-clip': 'copy', title: '照着这块再复制一份（Ctrl+D）' }, '复制'),
        h('button', { type: 'button', class: 'rb-gip-anno-tbtn', 'data-clip': 'remove', title: '删掉这块（Delete）' }, '删除')
      ]);
      // 按住这条工具条不能把选中状态顶掉
      clipBar.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      clipBar.addEventListener('click', onClipBarClick);
      overlayHost.append(clipBar);
    }

    function onClipBarClick(event) {
      const target = event.target instanceof Element ? event.target.closest('[data-clip]') : null;
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      const action = target.getAttribute('data-clip');
      const isSticker = Boolean(activeSticker());
      if (action === 'smaller' || action === 'larger') {
        if (isSticker) resizeStickerBy(action === 'larger' ? 1.1 : 1 / 1.1);
      } else if (action === 'copy') {
        if (isSticker) duplicateSticker();
        else duplicatePatch();
      } else if (action === 'remove') {
        if (isSticker) removeSelectedSticker();
        else removeSelectedPatch();
      }
    }

    function syncClipBar() {
      if (!clipBar) return;
      const sticker = activeSticker();
      const op = sticker || activePatch();
      if (!active || !op) {
        if (!clipBar.hidden) clipBar.hidden = true;
        return;
      }
      clipBar.hidden = false;
      clipBar.setAttribute('aria-label', sticker ? '贴图' : '抠图片段');
      // 大小调整只对贴图有意义，片段选中时收起，别占位置
      clipBar.querySelectorAll('[data-clip="smaller"], [data-clip="larger"]').forEach((node) => {
        node.hidden = !sticker;
      });
      const sizeLabel = clipBar.querySelector('[data-role="anno-sticker-size"]');
      if (sizeLabel) {
        sizeLabel.hidden = !sticker;
        if (sticker) sizeLabel.textContent = stickerScaleLabel(sticker);
      }
      const anchor = imageToScreenPoint(op.x + op.w / 2, op.y);
      if (!anchor) return;
      const barRect = clipBar.getBoundingClientRect();
      const left = Math.min(
        window.innerWidth - barRect.width - 8,
        Math.max(8, anchor.x - barRect.width / 2)
      );
      let top = anchor.y - barRect.height - 16;
      // 片段贴着图片顶部时上方没地方，就翻到片段下面，别压住要拖的东西
      if (top < 8) {
        const bottom = imageToScreenPoint(op.x + op.w / 2, op.y + op.h);
        top = bottom ? bottom.y + 16 : 8;
      }
      clipBar.style.left = `${left}px`;
      clipBar.style.top = `${top}px`;
    }

    /* ------------------------------ 对外接口 ------------------------------ */

    function setTool(next) {
      const changed = next !== tool;
      tool = TOOLS.some((item) => item.id === next) ? next : null;
      // 换工具就收掉片段选中：换了「复印」还按成拖动，跟按钮对不上
      if (changed || (tool !== 'cut' && tool !== 'copy')) selectedPatch = null;
      if (changed || tool !== 'sticker') selectedSticker = null;
      if (tool !== 'sticker') {
        stickerDrag = null;
        stickerResize = null;
      }
      if (tool !== 'eraser') eraseDrag = null;
      if (tool !== 'text') {
        cancelTextInput();
        selectedText = null;
        if (canvas) canvas.style.cursor = '';
      }
      if (canvas) canvas.classList.toggle('is-drawing', Boolean(tool) && active);
      render();
      syncBar();
    }

    function setActive(next) {
      const prev = active;
      active = Boolean(next) && Boolean(width);
      if (bar) bar.hidden = !active;
      if (layer) layer.classList.toggle('is-editing', active);
      // 编辑时把底部信息栏让出来：工具条贴底占一行，别和底栏叠在一起
      if (rootNode) rootNode.classList.toggle('is-annotating', active);
      if (canvas) canvas.classList.toggle('is-drawing', Boolean(tool) && active);
      if (!active) {
        tool = null;
        clearSelections();
        draft = null;
        drawing = null;
        eraseDrag = null;
        discardHistory();
        if (canvas) canvas.style.cursor = '';
        cancelTextInput();
        render();
        syncBar();
      }
      if (active !== prev) onActiveChange(active);
    }

    function setImage(node, imageWidth, imageHeight) {
      buildLayer();
      imageSession += 1;
      image = node || null;
      width = Math.max(0, Number(imageWidth) || 0);
      height = Math.max(0, Number(imageHeight) || 0);
      ops = [];
      undoStack = [];
      redoStack = [];
      discardHistory();
      draft = null;
      drawing = null;
      eraseDrag = null;
      clearSelections();
      cancelTextInput();
      if (layer) {
        layer.hidden = !width;
        layer.classList.toggle('is-editing', active && Boolean(width));
      }
      if (bar) bar.hidden = !active;
      if (canvas) {
        canvas.classList.toggle('is-drawing', Boolean(tool) && active);
        canvas.style.cursor = '';
      }
      // 同一张图重新打开时按存档找回标注：面板被收起不会白做
      imageKey = persist ? imageStorageKey(image && (image.currentSrc || image.src), width, height) : '';
      resizeCanvas();
      render();
      syncBar();
      onChange(getOps());
      if (imageKey) loadAnnotations(imageKey);
    }

    /** 换挂载层（PDF 重绘页面时换到新的画布容器） */
    function setStage(next) {
      stage = next || null;
      if (layer && stage) {
        if (layer.parentNode !== stage) stage.append(layer);
        if (lastTransform) layer.style.transform = lastTransform;
      } else if (!layer) {
        buildLayer();
      }
      scheduleCanvasResize();
      render();
    }

    /** 只更换底图，不动已有标注与历史（PDF 缩放重绘后替换页面图像） */
    function setSource(node, imageWidth, imageHeight) {
      image = node || null;
      const nextW = Number(imageWidth);
      const nextH = Number(imageHeight);
      if (Number.isFinite(nextW) && nextW > 0) width = nextW;
      if (Number.isFinite(nextH) && nextH > 0) height = nextH;
      displaySourceCache = null;
      displaySourceFor = null;
      pickBoard = null;
      imageSession += 1;
      if (layer) layer.hidden = !width;
      resizeCanvas();
      render();
      syncBar();
    }

    function commitEditing() {
      if (input) commitTextInput();
    }

    function setTransform(css) {
      lastTransform = css || '';
      if (layer) layer.style.transform = lastTransform;
      scheduleCanvasResize();
      syncTextBar();
    }

    /** 缩放变化后按新倍率重建画布，抖动太多就等它停一下再建 */
    function scheduleCanvasResize() {
      if (!canvas || !width) return;
      window.clearTimeout(resizeRatioTimer);
      resizeRatioTimer = window.setTimeout(() => {
        if (!canvas || !width) return;
        const next = computeRatio();
        if (Math.abs(next - ratio) / Math.max(0.01, ratio) < 0.15) return;
        resizeCanvas();
        render();
      }, 180);
    }

    function undo() {
      if (!undoStack.length) return;
      cancelTextInput();
      redoStack.push(snapshotOps());
      ops = undoStack.pop();
      clearSelections();
      draft = null;
      drawing = null;
      eraseDrag = null;
      render();
      changed();
    }

    function redo() {
      if (!redoStack.length) return;
      cancelTextInput();
      undoStack.push(snapshotOps());
      if (undoStack.length > MAX_HISTORY) undoStack.shift();
      ops = redoStack.pop();
      clearSelections();
      draft = null;
      drawing = null;
      eraseDrag = null;
      render();
      changed();
    }

    function clear() {
      if (!ops.length) return;
      cancelTextInput();
      recordHistory();
      ops = [];
      clearSelections();
      render();
      changed();
    }

    function handleKeyDown(event) {
      if (!active) return false;
      const target = event.target;
      const tag = target && target.tagName;
      // 焦点在别的输入框（如阅读页搜索框、弹窗表单）时不抢快捷键
      if (input !== target && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable))) {
        return false;
      }
      // 正在输入文字时按键归输入框，只把 Esc 抢回来（取消这次输入）
      if (input && event.target === input) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancelTextInput();
          return true;
        }
        return false;
      }
      const mod = event.ctrlKey || event.metaKey;
      const key = String(event.key || '').toLowerCase();
      // Ctrl+D 复制选中的片段或贴图，和画图软件里「再拉一份」一个意思
      if (mod && key === 'd' && (selectedPatch != null || selectedSticker != null)) {
        event.preventDefault();
        if (selectedSticker != null) duplicateSticker();
        else duplicatePatch();
        return true;
      }
      if (mod && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return true;
      }
      if (mod && key === 'y') {
        event.preventDefault();
        redo();
        return true;
      }
      if (mod && key === 's' && actionCfg.save) {
        // Ctrl+S 直接存 PNG，别让浏览器弹出“网页另存为”
        event.preventDefault();
        void saveImage();
        return true;
      }
      if (event.key === 'Escape') {
        // 选中的文字先取消选中，再往外退：收输入框 → 取消选中 → 退出标注模式
        if (input) {
          cancelTextInput();
          return true;
        }
        if (selectedText != null) {
          selectedText = null;
          render();
          return true;
        }
        if (selectedPatch != null) {
          selectedPatch = null;
          render();
          return true;
        }
        if (selectedSticker != null) {
          selectedSticker = null;
          render();
          return true;
        }
        return false;
      }
      if ((event.key === '[' || event.key === ']') && !input) {
        if (selectedText != null) {
          event.preventDefault();
          const step = Math.max(2, Math.round((activeTextOp()?.size || 20) * 0.15));
          changeTextSize(event.key === ']' ? step : -step);
          return true;
        }
        if (selectedSticker != null) {
          event.preventDefault();
          resizeStickerBy(event.key === ']' ? 1.1 : 1 / 1.1);
          return true;
        }
      }
      // 选中文字按回车直接改字，不用去双击找位置
      if (event.key === 'Enter' && !input && selectedText != null) {
        event.preventDefault();
        openTextInput(null, selectedText);
        return true;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedPatch != null) {
        event.preventDefault();
        removeSelectedPatch();
        return true;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedSticker != null) {
        event.preventDefault();
        removeSelectedSticker();
        return true;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedText != null) {
        event.preventDefault();
        recordHistory();
        ops.splice(selectedText, 1);
        selectedText = null;
        render();
        changed();
        return true;
      }
      // 选中对象时方向键微调位置（按住 Shift 一次走 10 像素），没选中时只拦住翻图
      const arrowStep = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (arrowStep) {
        event.preventDefault();
        if ((selectedSticker != null || selectedPatch != null || selectedText != null) && !input) {
          const distance = event.shiftKey ? 10 : 1;
          nudgeSelected(arrowStep[0] * distance, arrowStep[1] * distance);
        }
        return true;
      }
      // 编辑中 Home / End 不再翻图：辛苦画的标注会跟着换图一起丢
      if (['Home', 'End'].includes(event.key)) {
        event.preventDefault();
        return true;
      }
      return false;
    }

    /** 方向键微调当前选中的贴图、片段或文字，限制在画布内 */
    function nudgeSelected(dx, dy) {
      let op = null;
      if (selectedSticker != null) op = activeSticker();
      else if (selectedPatch != null) op = activePatch();
      else if (selectedText != null) op = activeTextOp();
      if (!op) return;
      const maxX = op.tool === 'text' ? width : Math.max(0, width - op.w);
      const maxY = op.tool === 'text' ? height : Math.max(0, height - op.h);
      const nextX = Math.round(Math.min(maxX, Math.max(0, op.x + dx)));
      const nextY = Math.round(Math.min(maxY, Math.max(0, op.y + dy)));
      if (nextX === op.x && nextY === op.y) return;
      recordHistory();
      op.x = nextX;
      op.y = nextY;
      render();
      changed();
    }

    function destroy() {
      cancelTextInput();
      document.removeEventListener('paste', onDocumentPaste, true);
      if (rootNode) {
        rootNode.classList.remove('is-annotating');
        rootNode.removeEventListener('dragover', onStageDragOver);
        rootNode.removeEventListener('drop', onStageDrop);
      }
      if (stickerInput) {
        stickerInput.removeEventListener('change', onStickerInputChange);
        stickerInput.remove();
        stickerInput = null;
      }
      if (textBar) {
        textBar.remove();
        textBar = null;
      }
      if (clipBar) {
        clipBar.remove();
        clipBar = null;
      }
      if (bar) {
        bar.removeEventListener('click', onBarClick);
        bar.remove();
        bar = null;
      }
      if (layer) {
        layer.remove();
        layer = null;
      }
      canvas = null;
      ctx = null;
      image = null;
      ops = [];
      undoStack = [];
      redoStack = [];
      discardHistory();
      draft = null;
      drawing = null;
      eraseDrag = null;
      clearSelections();
      pendingImages.clear();
      imageKey = '';
      pickBoard = null;
      displaySourceCache = null;
      width = 0;
      height = 0;
      active = false;
      tool = null;
    }

    buildBar();
    // 标注模式下调 Ctrl+V 或把本地图片拖进查看器都能直接贴上去
    document.addEventListener('paste', onDocumentPaste, true);
    if (rootNode) {
      rootNode.addEventListener('dragover', onStageDragOver);
      rootNode.addEventListener('drop', onStageDrop);
    }

    return {
      setImage,
      setSource,
      setStage,
      setTransform,
      setTool,
      setActive,
      commitEditing,
      handleKeyDown,
      undo,
      redo,
      clear,
      getOps,
      setOps,
      ready,
      composeCanvas,
      composeBlob,
      destroy,
      isActive: () => active,
      isEmpty: () => ops.length === 0,
      getTool: () => tool
    };
  }

  root.RuleBoxImageAnnotate = { create, COLORS, TOOLS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
