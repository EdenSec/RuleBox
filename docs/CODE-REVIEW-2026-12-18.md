# RuleBox 代码质量与安全审查报告

- 审查对象：RuleBox（https://github.com/EdenSec/RuleBox，`main`，`manifest.version` 2.11.9）
- 审查日期：2026-12-18
- 审查范围：`manifest.json`、`src/core`（19 个模块）、`src/background`、`src/ui`、`src/popup`、`src/reader`、`src/content`、`src/offscreen`、`src/data`、`docs/`、`PRIVACY.md`、`README.md`
- 代码规模：`src/**/*.js` 约 38,859 行 / 80 个文件；无 npm 运行时依赖，无构建
- 审查方式：静态阅读 + 数据一致性脚本校验 + `npm test`
- **本次只做审查与分析，未修改任何代码**

---

## 一、总体结论

**评级：B（良好，可继续演进，但存在 1 项必须优先处理的合规/声明一致性问题和若干中危设计风险）**

代码质量整体高于同类 MV3 扩展的平均水平，工程约束执行得很到位：

- `src/core` 与 DOM 彻底解耦，Service Worker 与页面共用同一套纯函数，`node:test` 覆盖 148 条用例，**本次运行 `npm test` 全部通过（148 pass / 0 fail）**。
- 存储层有白名单式 `normalizeSettings`（[storage.js](file:///workspace/RuleBox-qgftse78/src/core/storage.js)），字段越界一律回落默认值；导出配置主动剔除 `apiKey`；日志有 `mask()` 脱敏；CSV 导出做了公式注入防护（`'` 前缀），Markdown 导出做了转义；笔记本 HTML 走 `sanitizeNoteHtml()`（DOMParser 白名单）后才进 `innerHTML`。这几条是安全审查里最容易翻车的地方，目前都守住了。
- MV3 生命周期差异处理得很细：`chrome.runtime.getContexts` 判定 POPUP/SIDE_PANEL/TAB（[app.js#L441-L502](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L441-L502)）、`.is-fluid` 布局适配、`storage.session` 承接跳转载荷、Service Worker 每条消息都保证有回落响应（避免端口提前关闭）。
- 代码注释质量高，关键取舍（为什么不能用纯 CSS 媒体查询、为什么在线引擎要回后台发请求）都写在注释里，对后续维护非常友好。

主要问题集中在三类：

1. **“对外声明”与“实际行为”不一致**（隐私政策、开发文档、权限清单三处都与 manifest / 代码对不上），这是上架审核与用户信任层面的高危项。
2. **信任边界过宽**：`<all_urls>` + `scripting` + 自定义 AI 端点无白名单 + 任意 URL 抓取（PDF 探测 / OCR），组合起来具备“把任意站点数据发往任意域名”的能力。
3. **整页翻译是半成品**：重复文本不翻译、替换模式下多文本节点退化成追加、注入的 CSS 永不移除、动态内容不跟进，用户体感是“译了一半、中英混排”。

按严重程度统计：**高 3 项 / 中 12 项 / 低 10 项**。

| 优先级 | 问题 | 位置 |
| --- | --- | --- |
| 高 | 隐私政策声明“不注入页面脚本、不读取网页内容”与实现相反 | PRIVACY.md:47,65 |
| 高 | 权限清单/CSP 文档与 manifest 漂移，`scripting`/`offscreen`/`webRequest` 未披露 | docs/DEVELOPMENT.md:62,64,68 |
| 高 | 全站 host 权限 + 任意自定义端点 + 任意 URL 抓取 = 潜在数据外发通道 | manifest:58-75、ai-client.js、service-worker.js |
| 中 | 整页翻译重复文本漏译、替换模式混排 | page-translate.js:369,469,638 |
| 中 | 整页翻译注入 CSS 从不移除、动态内容不跟进 | app.js:3940、page-translate.js |
| 中 | AI 请求用“总超时”，长回答/长翻译被 60 秒硬切断 | ai-client.js:295-297 |
| 中 | 每页条数对 Shodan 无效，分页语义与其他平台不一致 | search-providers.js:421、app.js:2889 |
| 中 | 聚合查询同一语法发全部平台，UI 无任何提示 | popup.html:192、DEVELOPMENT.md:355 |

---

## 二、高严重度问题

### H1. 隐私政策声称“不注入任何页面脚本、不读取网页内容”，与实际实现相反

**位置**

- [PRIVACY.md#L47](file:///workspace/RuleBox-qgftse78/PRIVACY.md#L47)：`本扩展不注入任何页面脚本，不读取网页内容、浏览历史、书签、密码或本地文件。`
- [PRIVACY.md#L65](file:///workspace/RuleBox-qgftse78/PRIVACY.md#L65)：`…扩展不向页面注入脚本，也不读取网页内容`
- [manifest.json#L29-L45](file:///workspace/RuleBox-qgftse78/manifest.json#L29-L45)：`content_scripts` 在 `https://github.com/*` / `https://gist.github.com/*` 常驻注入 3 个 JS + 1 个 CSS，且 `image-annotate.js` / `github-image-preview.js` 会读取并改写页面图片节点、加 `data-rb-gip` 属性、挂全局监听。
- [app.js#L3940-L3947](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L3940-L3947)：整页翻译通过 `chrome.scripting.insertCSS/executeScript` 向**当前任意标签页**注入脚本。
- [page-translate.js](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js)：`collectUnits()` 遍历全页文本节点、`document.body.innerText` 取正文，随后把文本发往后台翻译。

**问题现象/判断依据**

隐私政策用了“不注入、不读取”这种绝对表述，但实际能力包含：GitHub 页面常驻读取图片 DOM、任意页面按需注入并读取正文文本。另外 [PRIVACY.md#L36-L43](file:///workspace/RuleBox-qgftse78/PRIVACY.md#L36-L43) 的“会向外发起的网络请求”表格里，**没有“整页翻译把网页正文发往 AI 供应商”这一行**——表格只列了“AI 助手对话”和“自定义 AI 端点”。

**影响**

- Chrome Web Store 的“单一用途 / 权限用途 / 数据使用”审核与隐私政策一致性检查会直接命中，属于可导致下架整改的合规问题。
- 用户基于“不读取网页内容”的表述授予 `<all_urls>`，事实上的数据流向与告知不符，属信任风险。

**建议**

1. 改表述为事实描述：列出“GitHub 页面图片预览/标注（常驻）”“整页翻译（用户点击后注入、读取正文、文本按引擎规则发往本地模型或所选在线引擎）”“PDF 阅读（按 URL 抓取文档字节）”。
2. 在 §3 表格新增“整页翻译”一行，明确去向（内置模型则不出机；在线引擎/AI 则出机）与内容（页面正文文本）。
3. 把 `scripting`、`offscreen`、`webRequest`、`alarms` 补进 §5 权限表（当前只列了 6 个权限）。

---

### H2. 开发文档的权限清单与 CSP 与 manifest 不一致，会误导后续改造

**位置**

- [docs/DEVELOPMENT.md#L62](file:///workspace/RuleBox-qgftse78/docs/DEVELOPMENT.md#L62)：`permissions：storage、clipboardWrite、contextMenus、sidePanel、cookies、activeTab`。
- [manifest.json#L46-L57](file:///workspace/RuleBox-qgftse78/manifest.json#L46-L57)：实际还有 `webRequest`、`scripting`、`alarms`、`offscreen` 四个高权限未在文档出现。
- [docs/DEVELOPMENT.md#L68](file:///workspace/RuleBox-qgftse78/docs/DEVELOPMENT.md#L68)：`CSP：script-src 'self'`，而 manifest 实际是 `script-src 'self' 'wasm-unsafe-eval'`（OCR 需要）。
- [docs/DEVELOPMENT.md#L64](file:///workspace/RuleBox-qgftse78/docs/DEVELOPMENT.md#L64)：`扩展不注入内容脚本、不读取页面 DOM` —— 与 H1 同一处事实错误，且这里还少了“聚合查询直接由 SW 发起”之外的 `scripting` 注入说明。

**影响**

新加入的开发者按文档理解权限面，会低估攻击面（尤其 `webRequest` 抓取 `Authorization`、`scripting` 全局注入），也可能为了“符合文档”误删必要权限。

**建议**：以 manifest 为唯一事实源重写该节；建议在 CI 或 `npm test` 里加一条断言，把 `manifest.json` 的 `permissions` 与文档表格做 diff（纯 Node 读取 JSON 即可，零依赖）。

---

### H3. 信任边界过宽：全站 host 权限 + 任意自定义端点 + 任意 URL 抓取

**位置**

- [manifest.json#L58-L75](file:///workspace/RuleBox-qgftse78/manifest.json#L58-L75)：`https://*/*`、`http://*/*` 全站授权，且**没有** `optional_host_permissions`。
- [ai-client.js#L39-L47](file:///workspace/RuleBox-qgftse78/src/core/ai-client.js#L39-L47)：`hasEndpointPermission()` 用 `chrome.permissions.contains({origins})` 校验自定义 Base URL；因为 `<all_urls>` 已授予，**任意 https 域名都会返回 true**，等于没有约束。
- [service-worker.js#L853-L905](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L853-L905)：`detectPdf(url)` 对消息传入的任意 URL 发 `fetch`（`credentials: 'omit'`）。
- [service-worker.js#L811-L819](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L811-L819) 与 [ocr.js#L86-L120](file:///workspace/RuleBox-qgftse78/src/offscreen/ocr.js#L86-L120)：`rb:ocr-image` 接受任意 `http(s)` 图片 URL，交给 offscreen 抓取。
- [reader.js#L556](file:///workspace/RuleBox-qgftse78/src/reader/reader.js#L556)：阅读页对 URL 参数 `src` 直接 `fetch(src, { credentials: 'include' })`，参数可为任意 http(s) 地址。

**问题现象/判断依据**

三个点单独看都“有理由”（任意站点 Cookie 提取、自定义 AI 端点、按 URL 打开 PDF），但组合后：任何能在扩展源执行一次脚本/构造一次导航的漏洞（例如未来某个 `innerHTML` 回归、笔记里的可点击链接），都能借扩展的发网能力访问内网地址或把数据 POST 到攻击者域名，且**没有白名单、没有二次确认**。`localStorage/reader.html` 也不在 `web_accessible_resources` 内，这是当前唯一挡住外部直接调用的一层，属于“靠配置偶然成立”的防护。

**影响**

- 内网探测/SSRF（`http://127.0.0.1/*`、`169.254.169.254` 类地址也被允许抓取）。
- 一旦出现 XSS，密钥与全站 Cookie 能力的杀伤半径被放大到最大。

**建议**（按性价比排序）

1. 自定义 AI 端点改为 `optional_host_permissions` + 用户点击时 `chrome.permissions.request()`，manifest 里保留固定供应商域名，逐步收敛 `<all_urls>`（Cookie 工具可改 `activeTab` + 用户手势后 `permissions.request`）。
2. `detectPdf` / `rb:ocr-image` / reader `src` 加统一 `assertPublicHttpUrl()`：拒绝 `localhost`、`127.0.0.1`、`10/8`、`172.16/12`、`192.168/16`、`169.254/16`、`*.local`、`file:`、`chrome-extension:`，且只允许 `https`（白名单例外走配置）。
3. 消息处理统一加来源分级：`sender.tab` 存在（内容脚本）时只允许 `rb:page-translate` / `rb:ocr-image` 这类必要类型，其余（`rb:cyber-search`、`rb:hash-lookup`、`rb:request-headers`、`rb:sync`）拒绝非扩展页来源。

---

## 三、中严重度问题

### M1. 整页翻译会漏译重复段落，且“替换模式”下退化成中英混排

**位置**：[page-translate.js#L364-L374](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js#L364-L374)、[#L469-L487](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js#L469-L487)、[#L638](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js#L638)

**现象/依据**

```js
// 去重：同一段文本只翻译一次
if (seen.has(key)) return false;
```
去重只是丢弃重复单元，**没有把已有译文复用给重复节点**，所以同样一句话第二次出现时保持原文。

```js
if (state.mode === 'replace' && unit.nodes.length === 1 && unit.nodes[0].isConnected) { ... }
```
替换（replace）模式只在“段落恰好只有一个文本节点”时替换原文，其它情况走追加译文 `<div>`。而 [L638](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js#L638) 对非文章页默认 `state.mode = 'replace'`。

**影响**：用户看到“有些段落翻译了、有些没翻译、有些中英并排”，与面板里“原文对照，可随时隐藏或还原”的描述预期不一致，属于典型半成品体感。

**建议**：去重时把首次译文缓存进 `Map<text, translation>`，重复节点复用同一译文；替换模式下对多文本节点做“只替换第一个非空文本节点、其余节点隐藏或清空”的确定策略，并在状态栏注明当前模式。

---

### M2. 整页翻译注入的样式永不移除，且不跟进动态内容

**位置**：[app.js#L3940-L3947](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L3940-L3947)（`insertCSS`，全仓无对应 `removeCSS`）、[page-translate.js#L1-L32](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js#L1-L32)（注释明确“不做 MutationObserver”）

**现象/依据**：`chrome.scripting.insertCSS` 注入的样式在标签页生命周期内一直存在；关闭翻译工具条只移除 `#rb-pt-root` 与译文节点，样式仍留在页面。SPA 站点（GitHub、Notion 类）后续渲染的内容不会被翻译。

**影响**：样式残留（当前选择器都带 `.rb-pt-` 前缀，视觉无副作用，但属于资源泄漏与“关闭不彻底”）；动态内容漏译让长页面体验割裂。

**建议**：关闭时 `chrome.scripting.removeCSS`；如需跟进动态内容，用 `MutationObserver` 仅监听 `childList` 且带节流（如 500ms）+ 单元数量上限，避免死循环。

---

### M3. AI 请求使用“总超时”，长回答 / 长批量翻译会被 60 秒硬切断

**位置**：[ai-client.js#L295-L302](file:///workspace/RuleBox-qgftse78/src/core/ai-client.js#L295-L302)、[#L430](file:///workspace/RuleBox-qgftse78/src/core/ai-client.js#L430)

**现象/依据**

```js
const timeoutMs = Math.max(5000, Number(profile.timeoutMs) || 60000);
const timer = setTimeout(() => controller.abort(), timeoutMs);
```
定时器从请求开始计一次，流式读取期间不重置，`finally` 才 `clearTimeout`。所以“生成 2000 字语法说明”或“阅读页一次翻 20 段”这类超过 60 秒的流式响应会被中途 abort，前端报 `请求超时`、`流式读取被中断`。

**影响**：能力看起来“有时行有时不行”，用户会把长文本生成失败归因于模型/Key。

**建议**：区分两种超时——连接/首字节超时（如 15s）+ 空闲超时（每收到一个 chunk 重置，如 30s），总时长不设硬上限或放宽到 5 分钟；错误文案区分“连接超时 / 长时间无输出”。

---

### M4. “每页条数”对 Shodan 无效，分页判断逻辑与平台语义不一致

**位置**：[search-providers.js#L421](file:///workspace/RuleBox-qgftse78/src/core/search-providers.js#L421)、`parseShodan`（同文件 L636 起）、[app.js#L2889](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L2889)

**现象/依据**：FOFA…DayDayMap 都把 `size/page_size/pagesize` 拼进请求，Shodan 分支只拼 `page`，`size` 被丢弃；Shodan 官方固定 100 条/页。前端分页判断用 `group.items.length >= size || group.total > page * size`，当用户选“10 条/页”时，Shodan 组永远满足 `items.length(100) >= 10`，“下一页”常亮。

**影响**：多平台聚合时条数不可控、翻页跳变，用户会认为“翻页有 bug”。

**建议**：解析层为每个平台声明 `pageSizeMode: 'client' | 'server'`；`client` 模式（Shodan）在解析后本地 `slice(0, size)` 并把 `total` 标记为 `1210000 (估算)`，分页判断改用 `hasMore = offset + items.length < total`。

---

### M5. 聚合查询把同一段语法发给所有勾选平台，界面没有任何提示

**位置**：[popup.html#L192](file:///workspace/RuleBox-qgftse78/src/popup/popup.html#L192)（`支持所选平台原生语法，Ctrl+Enter 查询`）、[app.js#L2684](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L2684)、[docs/DEVELOPMENT.md#L355](file:///workspace/RuleBox-qgftse78/docs/DEVELOPMENT.md#L355)（明确“平台语法不做跨平台翻译”）

**现象/依据**：这是一个**已知的设计取舍**（文档写明），但 UI 侧只有一句泛化的 hint。FOFA 的 `domain="x"`、Quake 的 `domain: "x"`、Shodan 的 `hostname:x` 互不兼容，用户第一次全选 7 个平台，结果是 6 个红条 + 1 个成功，很容易把“语法不通用”误判为“扩展坏了”。

**影响**：产品的“聚合”卖点首次体验即失败，转化与信任双损。

**建议**（任一即可，成本递增）

1. 最低成本：多选 ≥2 时，在查询按钮下方显示“同一语法将原样发往 N 个平台，语法不通用时请逐个平台查询”，并在平台下拉里给出该平台的语法示例。
2. 中等成本：选中平台后，在输入框上方给出该平台“语法模板”（`domain="{{host}}"` 之类），可一键套用。
3. 较高成本：内置 `domain/title/cert/ip` 等 6~8 个通用维度的“跨平台语法生成器”，把用户输入的结构化条件转成各平台原生语法（这是唯一能让聚合真正可用的方向）。

---

### M6. 测绘平台 Key 走 URL query，且相关错误信息不友好

**位置**：[search-providers.js#L361](file:///workspace/RuleBox-qgftse78/src/core/search-providers.js#L361)（FOFA `params.set('key', …)` 后拼进 `url`）、[#L375](file:///workspace/RuleBox-qgftse78/src/core/search-providers.js#L375)（Hunter `key` 在 query）、[#L421](file:///workspace/RuleBox-qgftse78/src/core/search-providers.js#L421)（Shodan `key` 在 query）、[#L473](file:///workspace/RuleBox-qgftse78/src/core/search-providers.js#L473)、[#L480](file:///workspace/RuleBox-qgftse78/src/core/search-providers.js#L480)（测试连接同样在 URL）

**现象/依据**：代码注释已把它标为 CWE-598 的已知限制，并有 `sanitizeSearchError()` 兜底脱敏，这点做得对。但 Key 依然会出现在浏览器网络面板、代理/公司网关日志、以及错误页 URL 里；Shodan 官方支持 `key` 走 query 之外的调用方式有限，FOFA/Hunter 也支持 `Authorization` 或 POST（需按官方文档确认）。

**影响**：企业内网代理日志会留存测绘平台 Key，属于“用户不可见的泄露面”。

**建议**：能改 header/POST 的平台优先改；不能改的在设置页对该平台文案加一句“该平台仅支持 URL 传参，请避免在公司代理/审计环境使用”；`sanitizeSearchError` 保持现状。

---

### M7. 右键菜单打开面板可能在 `await` 之后丢失用户手势

**位置**：[service-worker.js#L971-L980](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L971-L980)、[#L210-L229](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L210-L229)

**现象/依据**

```js
await setItems({ [STORAGE_KEYS.pendingSearch]: text });
await openPanel(tab.id);   // 内部先 await getSettings() 再 chrome.sidePanel.open()
```
`chrome.sidePanel.open()` 要求处于用户手势上下文；跨过两次 `await`（存储写 + 读设置）后手势大概率失效，会抛错然后降级到 `chrome.action.openPopup()`（同样要手势），最终可能落到“新建标签页打开 popup.html”。

**影响**：用户右键“在 RuleBox 中搜索”有时弹出侧边栏，有时开新标签页，行为不稳定（**待确认**：依赖 Chrome 版本对手势的保留策略，建议在 Chrome 116 / 最新稳定版各验一次）。

**建议**：把 `chrome.sidePanel.open({ tabId })` 挪到 `onClicked` 回调的最前面同步调用（`getSettings()` 结果提前缓存到内存），存储写入放在 `void …` 之后异步执行；失败再走降级链。

---

### M8. “加载更多”的条数会持久化累加，重开面板一次性渲染上千张卡片

**位置**：[app.js#L1171-L1180](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L1171-L1180)（`state.limit += 60`）、[#L940](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L940)（写入 `uiState`）、[#L994](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L994)（恢复 `saved.limit`，无上限）

**现象/依据**：每次点“加载更多” +60 且持久化到 `rb.uiState`，下次打开直接 `list.slice(0, limit)` 全量渲染（963 条语法 / 541 条 Payload，每条卡片含多个按钮与图标）。恢复逻辑只校验 `>= 60`，没有上限。

**影响**：重度用户翻过几轮后，popup 首屏要构建数百上千 DOM 节点，popup 打开变慢、滚动卡顿；也拖慢每次 `renderAll()`（侧边栏/弹窗同时打开时更容易感知）。

**建议**：`limit` 只保存在内存（会话内），持久化值上限压到 `120~180`；列表改为“虚拟滚动或分页加载”，至少在恢复时 `Math.min(saved.limit, 180)`。

---

### M9. 内容脚本常驻注入，未跟随功能开关动态注册

**位置**：[manifest.json#L29-L45](file:///workspace/RuleBox-qgftse78/manifest.json#L29-L45)

**现象/依据**：`content_scripts` 静态声明，无论用户是否开启“GitHub 图片预览 / 图片标注”，每个 GitHub 页面都会加载 `image-preview-core.js` + `image-annotate.js` + `github-image-preview.js`（合计约 5,300 行）+ CSS，脚本内部再读 `rb.settings` 决定是否退出。

**影响**：性能与隐私双输（未启用功能仍运行在第三方页面；与 H1 的“不注入”表述冲突也更明显）。

**建议**：改用 `chrome.scripting.registerContentScripts`（在 `onInstalled` 与设置变更时按开关注册/注销），或至少拆成“核心轻量脚本常驻 + 重脚本按需 `executeScript`”。

---

### M10. 提供商返回非 JSON 时，报错信息会掩盖真实原因

**位置**：[service-worker.js#L285-L295](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L285-L295)

**现象/依据**

```js
const raw = await response.text();
try { data = raw ? JSON.parse(raw) : {}; }
catch { throw new Error(`返回内容不是 JSON（HTTP ${response.status}）`); }
```
平台被 WAF 拦截、域名被代理劫持、Key 失效返回 HTML 错误页时，用户只看到“返回内容不是 JSON（HTTP 403）”，无法区分“Key 过期 / 被风控 / 网络被劫持”。

**影响**：排障成本高，用户会反复重填 Key。

**建议**：非 JSON 时按状态码分类提示（401/403 → “Key 无效或无权限，可能被平台风控拦截”；5xx → “平台服务异常”；其余 → “响应不是 JSON，可能被网络代理拦截”），并把 `content-type` 与响应前 80 字符（脱敏后）写进日志。

---

### M11. `webRequest` 对全站、全标签页捕获 `Authorization`，超出隐私政策“仅同域”描述

**位置**：[service-worker.js#L590-L616](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L590-L616)（监听器 `urls: ['http://*/*','https://*/*']`，只按 `tabId` 存最近一条，**不区分站点**）、[PRIVACY.md#L30](file:///workspace/RuleBox-qgftse78/PRIVACY.md#L30)、[PRIVACY.md#L64](file:///workspace/RuleBox-qgftse78/PRIVACY.md#L64)（“仅读取发往当前站点同域接口请求中的 Authorization”）

**现象/依据**：读取侧确实做了同域 + 10 分钟 TTL 校验（[L651-L656](file:///workspace/RuleBox-qgftse78/src/background/service-worker.js#L651-L656)），但**捕获侧是全站全量**：用户访问网银/后台管理时产生的 `Authorization` 也会被写进 `storage.session`（按标签页覆盖，最多 1 条/标签页）。用户从未打开 Cookie 工具时也在捕获。

**影响**：与“仅同域、仅在你打开该工具时读取”的表述不符；一旦扩展上下文被攻破，可直接读到最新令牌。属于隐私范围超授权。

**建议**：把捕获改为惰性——Cookie 工具打开时通过消息告知“当前 tabId + host”，后台只为该 tab 启用捕获（用 `Map` 过滤 `details.url` 的 host）；或至少在首次使用该工具时弹一次明确告知。同步修订 PRIVACY §2/§5 的措辞。

---

### M12. 在线翻译的“文字将发送给第三方”提示只在阅读页存在，面板翻译没有

**位置**：[app.js#L4202-L4210](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L4202-L4210)（引擎切换只改状态 + `renderTranslateNotice('')` 清空提示）、[reader.js#L162-L163](file:///workspace/RuleBox-qgftse78/src/reader/reader.js#L162-L163)（阅读页有“每次切换引擎后只弹一次”的提示）、[README.md](file:///workspace/RuleBox-qgftse78/README.md) 也写了“切换到在线引擎时会提示待翻译文字将发送给对应服务”

**现象/依据**：面板内把引擎从“内置”切到 Google/DeepL/Libre 时，没有任何隐私提示，用户可能直接把含内部域名的文本贴进去。

**影响**：隐私告知不一致；文档承诺的行为在主要入口缺失。

**建议**：把阅读页的提示抽成 `src/core/translate.js` 里的共享文案 + `showNotice`，面板与阅读页共用；首次切换在线引擎时提示一次，并在文字区域上方常驻一个“将发往 {服务名}”的小标签。

---

## 四、低严重度问题

### L1. 日志脱敏规则覆盖不足
[logger.js#L11-L15](file:///workspace/RuleBox-qgftse78/src/core/logger.js#L11-L15) 的 `SECRET_PATTERN` 只匹配 `sk-…`、`Bearer …`、`api_key=…`。测绘平台的 Key（32 位 hex / uuid）、`cookie: …`、`token=…`、`?key=` 都不在覆盖范围。当前调用点基本不打印这些值，但规则本身太窄，未来新增日志容易漏。建议扩展为 `/(cookie|authorization|token|key)\s*[:=]\s*\S+/i` + 32/40 位 hex 兜底，并加一条单测。

### L2. 每日额度计数非原子，可能少计
[storage.js#L361-L367](file:///workspace/RuleBox-qgftse78/src/core/storage.js#L361-L367) 的 `bumpUsage()` 是“读-改-写”，弹窗与侧边栏同时发 AI 请求时会互相覆盖，导致当天计数偏小、额度校验被轻微绕过。建议串行化（复用 storage 的写队列）或把计数迁移到 `storage.session` + 单写者（Service Worker）。

### L3. 死代码 + 规则重复
[ai-client.js](file:///workspace/RuleBox-qgftse78/src/core/ai-client.js) 导出的 `extractCodeBlocks()` 全仓无引用；[app.js](file:///workspace/RuleBox-qgftse78/src/ui/app.js) 的 `renderRichText()` 自己又实现了一遍 ```` ``` ```` 代码块正则。两套规则未来必然漂移，建议保留一处（core 实现，UI 只负责渲染）。

### L4. `formatBytes` 同名不同义
[utils.js#L161](file:///workspace/RuleBox-qgftse78/src/core/utils.js#L161) 是“字节数 → 人类可读”，[symmetric.js#L55](file:///workspace/RuleBox-qgftse78/src/core/symmetric.js#L55) 是“字节 → hex/base64 文本”，`tools-panel.js` 同时用到两者，极易 import 错。建议把后者改名 `encodeBytesToText`。

### L5. `uid()` 使用 `Math.random`
[utils.js#L80-L84](file:///workspace/RuleBox-qgftse78/src/core/utils.js#L80-L84)。自定义条目与笔记 ID 用它生成，理论上可碰撞（笔记 ID 冲突会互相覆盖）。建议 `crypto.randomUUID()`（MV3 扩展页与 SW 均可用）。

### L6. 剪贴板兜底依赖已废弃 API
[utils.js#L179-L192](file:///workspace/RuleBox-qgftse78/src/core/utils.js#L179-L192) 使用 `document.execCommand('copy')`。popup/sidePanel 都有用户手势，`navigator.clipboard.writeText()` 足够；保留兜底可以，但建议只在主路径 reject 时走，并加注释说明。

### L7. Cookie 工具 5 秒轮询，重建列表会打断操作
[cookie-view.js#L601](file:///workspace/RuleBox-qgftse78/src/ui/cookie-view.js#L601) 起 `setInterval(..., 5000)`，侧边栏常开时持续 `chrome.tabs.query` + `chrome.cookies.getAll`；检测到变化会整体 `renderList()`，正在搜索/勾选时列表被重建、焦点丢失、滚动归零。建议改为“仅在面板可见 + 有变化时做增量 diff”，或把轮询降到 15s 并提供手动刷新。

### L8. 文档与数据数字漂移
- [README.md#L26](file:///workspace/RuleBox-qgftse78/README.md#L26)、[#L34](file:///workspace/RuleBox-qgftse78/README.md#L34) 写“540 条 Payload”，实际 20 类共 **541 条**（`src/data/payloads/*.json` 计数）。
- [docs/DEVELOPMENT.md#L62-L68](file:///workspace/RuleBox-qgftse78/docs/DEVELOPMENT.md#L62-L68) 权限与 CSP 清单与 manifest 不符（见 H2）。
数字类声明建议由一个 `scripts/check-data.mjs` 生成而非手写，避免每次加数据都要改三处文案。

### L9. `utils.el()` 提供通用 `html` 注入口
[utils.js#L27](file:///workspace/RuleBox-qgftse78/src/core/utils.js#L27)：`if (html !== undefined) node.innerHTML = html;`。当前调用方只传静态图标/模板，属“可用但危险”的 API 设计；建议改名为 `elUnsafeHtml()` 或在开发模式加断言（非静态字符串时告警），防止后续把条目内容顺手传进去。

### L10. 缺少跨设备的可选同步与更显性的更新提醒
- `chrome.storage.sync` 全仓未使用：收藏、变量历史、笔记本只能留在单机，换设备即丢。可以做成“可选开启、默认关闭”的同步（注意 sync 配额与密钥剔除）。
- 更新提醒只渲染在面板顶部，而 `chrome.action.setBadgeText` / `chrome.notifications` 全仓未使用；从不打开面板的用户永远看不到更新。建议 `checkForUpdate` 有新版本时给 action 加角标（`setBadgeText('NEW')`），点击面板后再清除。

---

## 五、专题结论（对应提问 1~6）

### 1）代码质量整体怎么样

**良好。** 分层清晰（`core` 纯函数 / `ui` 界面 / `background` 编排），错误码体系统一（`AIError` 的 `timeout/auth/rate/quota/...` 在 UI 与阅读页共用），无 `console.log` 残留（grep 仅 19 处 `console.error/warn`，均在异常分支），无硬编码密钥（`sk-*/ghp_*/AKIA*` 扫描为空），`npm test` 148/148 通过。

短板在**可维护性而非正确性**：

- 巨型单文件：`reader.js` 6,046 行、`app.js` 4,410 行、`image-annotate.js` 2,314 行、`github-image-preview.js` 2,353 行、`notebook.js` 2,203 行、`options.js` 2,162 行。单个 IIFE 内 100+ 个函数，靠注释分区，重构与 review 成本高。
- 明显的复制式实现：`renderSnippets()` / `renderPayloads()`、`renderSnippetsFilters()` / `renderPayloadsFilters()`、两处“加载更多”、两处导出按钮状态机几乎逐行同构（约 300+ 行可合并为一个 `renderList(view)`）。
- UI 层零测试：148 条用例全在 `src/core`，`app.js` 的搜索/筛选/分页/复制引导等状态机完全靠手测。

建议下一步（不改架构）先做两件小事：把 `app.js` 的“列表渲染”抽成一个参数化函数；把 `reader.js` 的“页 → 单元 → 译文”状态机抽出独立模块。两者都是可回滚的小步改造。

### 2）有没有 bug、安全漏洞、信息泄露

- **确认的安全问题**：H1（声明与实际不符）、H3（信任边界过宽 + 任意 URL 抓取）、M11（`Authorization` 全站捕获）、M6（Key 走 URL）。
- **信息泄露面**：导出链路是干净的——配置导出剔除 `apiKey`（[storage.js](file:///workspace/RuleBox-qgftse78/src/core/storage.js) 的 `exportConfig`），笔记本导出/打印走 `sanitizeNoteHtml`，CSV 有公式注入防护；`storage.session` 默认只对受信任上下文开放，内容脚本读不到令牌；全仓无 `onMessageExternal`。主要风险不在“导出把密钥带出去”，而在“捕获/外发的范围比告知的大”。
- **功能 bug**：M1、M2、M4、M8 是用户可感知的功能缺陷；M3 是“长任务必失败”的稳定性缺陷；M7 需实测确认。
- **未见的问题**（值得肯定）：没有 `eval`/`new Function`；CSP 只放开 `wasm-unsafe-eval`（OCR 必需）；`innerHTML` 全仓仅 7 处，且都是静态模板或已脱敏内容。

### 3）有没有重复造轮子

整体**没有滥用**，几个“手写”都有正当理由：MD5/RC4/XXTEA 属 Web Crypto 不提供；DOCX 导出用自写 `zipStore` + `crc32` 是为守住“零依赖、不引第三方库”；PDF 用 vendor 的 PDF.js、OCR 用 vendor 的 Tesseract，没有自研。

可以收敛的地方：

| 位置 | 现状 | 更合适的做法 |
| --- | --- | --- |
| [ai-client.js](file:///workspace/RuleBox-qgftse78/src/core/ai-client.js) SSE 解析 | 手写 `data:` 行切分 | 保留（`EventSource` 不支持 POST + Header），但建议抽成 `parseSSE()` 供阅读页与面板共用 |
| [retrieve.js](file:///workspace/RuleBox-qgftse78/src/core/retrieve.js) 中文召回 | 自造 bigram 分块 | 可用 `Intl.Segmenter`（Chrome 87+）做中文分词，提升“本地召回示例”的相关性 |
| [utils.js](file:///workspace/RuleBox-qgftse78/src/core/utils.js) `formatTime` / 时间格式化 | 手写相对时间 | `Intl.RelativeTimeFormat` / `Intl.DateTimeFormat` |
| [app.js](file:///workspace/RuleBox-qgftse78/src/ui/app.js) 代码块解析 | 与 core `extractCodeBlocks` 重复 | 见 L3 |
| [codec.js](file:///workspace/RuleBox-qgftse78/src/core/codec.js) Base64 | 手写表 | 可保留（需要 URL-safe/严格校验且 `toBase64()` 要 Chrome 133+，与 `minimum_chrome_version: 116` 冲突），无需改 |
| [translate-providers.js](file:///workspace/RuleBox-qgftse78/src/core/translate-providers.js) Google 通道 | 依赖 `translate.googleapis.com` 未公开接口 | 非“造轮子”但属外部契约风险：建议标注“非官方接口，可能随时失效”，并在失败时自动回落内置模型（现已有回落逻辑） |

### 4）有没有功能异常 / 半成品

- **整页翻译（半成品，中）**：漏译重复段落、替换模式混排、CSS 不回收、SPA 动态内容不跟进、样式/翻译器在 `close` 后仍驻留内存。它目前的能力边界（“只翻首屏静态文本”）没有在 UI 里说清。
- **PDF 对照阅读**：整体完整度高（`destroy()`、页级 Promise 缓存、渲染令牌防串页、IndexedDB 缓存与配额降级都有），未发现明显半成品分支。
- **聚合查询（能力受限，中）**：语法不通用是设计取舍，但 UI 未传达，导致“看起来能用、实际多数平台报错”。
- **Shodan 分页（M4）**：功能语义未对齐，属“参数没接上”的遗漏。
- **更新检查**：4 个来源里 Gitee / GitCode 若仓库不存在会静默失败（有容错，不算 bug），但结果只在面板顶部展示（L10）。

### 5）交互体验 / 交互逻辑

**做得好的**：`Ctrl+Enter` 提交、`Esc` 清空/停止、`Ctrl+K` 聚焦搜索（且会先切回语法库避免“focus 静默失败”）、复制成功后 1.5s 状态复位、复制引导“去查询”不抢滚动、切 tab 记住滚动位置、弹窗/抽屉打开时禁用全局快捷键（[app.js#L817-L833](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L817-L833)）。这些细节说明作者确实按“高频键盘操作”的使用场景打磨过。

**需要调整的**：

1. `Ctrl+1..6`（[app.js#L829-L831](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L829-L831)）与浏览器“切到第 N 个标签页”冲突。在 popup 里或许抢不到，但在侧边栏/标签页宿主（`popup.html` 也可以开成独立标签页）里，用户按 `Ctrl+2` 期待切浏览器标签，却切了 RuleBox 的 tab。建议改 `Alt+1..6`（页脚提示同步改，[app.js#L4342](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L4342)）。
2. `Ctrl+K` 在侧边栏里会抢掉 Chrome“聚焦地址栏搜索”的默认行为；建议冲突时优先用 `/`（常见于列表型工具）或 `Ctrl+Shift+K`。
3. “复制后关闭弹窗”默认开启、520ms 延迟（[app.js#L1744-L1745](file:///workspace/RuleBox-qgftse78/src/ui/app.js#L1744-L1745)）：批量复制多条时非常烦，需要反复重开。建议默认关闭，或按“连续复制 N 次后不再自动关闭”的自适应。
4. Cookie 工具 5s 轮询会重建列表（L7），在搜索/勾选时体验断裂。
5. “加载更多”累加且持久化（M8），二次打开首屏明显变慢。
6. 整页翻译默认在非文章页用“替换原文”（[page-translate.js#L638](file:///workspace/RuleBox-qgftse78/src/content/page-translate.js#L638)），与面板文案“原文对照，可随时隐藏或还原”的第一印象不一致；建议默认“对照”，替换作为显式选项。

### 6）需要补充 / 拓展 / 优化的辅助能力

按“投入小、感知强”排序：

1. **更新提醒显性化**：`chrome.action.setBadgeText('NEW')` + 点击后清除（配合已有的 `alarms` 与 `checkForUpdate`，几乎零成本）。
2. **粘贴即用**：`navigator.clipboard.readText()`（需用户手势）——面板打开时若剪贴板是域名/IP/哈希/编码串，直接给出“翻译这一段 / 查这个 IP / 反查这个哈希 / Base64 解码”的行动条，把 6 个工具串成一条“粘进来就知道下一步”的路径。
3. **聚合查询的语法引导**（见 M5 建议 1、2）。
4. **AI 结果一键联动**：AI 生成的查询语法目前只能复制，缺少“填入聚合查询并执行”的按钮，与“生成→查询”的主流程差最后一步。
5. **收藏/变量/笔记本跨设备可选同步**（`storage.sync`，默认关闭）。
6. **i18n**：README 是英文优先，界面全中文且无 `chrome.i18n`；若面向海外安全社区，这是必要投入。
7. **可访问性与键盘可见性**：当前大量按钮只有 `title`/`aria-label`，缺少可见焦点环统一规范与 `:focus-visible` 检查，键盘用户在长列表里容易丢位置（切 tab 的滚动恢复已有，列表内焦点恢复没有）。
8. **Omnibox 快捷入口**（`chrome.omnibox`）：输入 `rb fofa` 直接在地址栏跳查询，适合高频用户。

---

## 六、建议的改造分期（每步可回滚、可验证）

| 阶段 | 改动 | 影响范围 | 验证方式 |
| --- | --- | --- | --- |
| P0（合规，先做） | 重写 PRIVACY §2/§3/§5 与 DEVELOPMENT §2 权限/CSP 清单（H1、H2）；面板补在线翻译隐私提示（M12） | 仅文档 + `app.js:4202` | 逐条对照 `manifest.json` 复核；手工加载扩展后切引擎看提示 |
| P1（安全收敛） | `assertPublicHttpUrl()` 统一校验（H3-2）；消息来源分级（H3-3）；`Authorization` 惰性捕获（M11） | `service-worker.js`、`ai-client.js`、`cookie-view.js` | `npm test` + 手工：Cookie 工具读取本页令牌；对 `http://127.0.0.1` 触发 PDF 探测应被拒绝 |
| P2（功能修复） | 整页翻译去重复用 + 替换策略 + `removeCSS`（M1、M2）；AI 空闲超时（M3）；Shodan 客户端分页（M4） | `page-translate.js`、`app.js:3940`、`ai-client.js`、`search-providers.js` | `npm test`（translate 相关 20+ 用例）+ 手工：对含重复段落的中文/英文页翻译后检查一致性 |
| P3（体验） | 快捷键改 `Alt+1..6`、复制后关闭默认关、`limit` 上限、聚合多选提示（M5、M8、交互 1~3） | `app.js`、`popup.html` | 手工加载扩展，popup / 侧边栏 / 标签页三种宿主各点一遍 |
| P4（结构） | `renderList(view)` 合并语法库/Payload 列表；`reader` 状态机下沉 core；新增 `scripts/check-data.mjs` 校验文档数字 | `app.js`、`reader.js`、新增脚本 | `npm test` 全绿 + 脚本对 index.json/README 数字做 diff |

手工验证通用步骤（涉及 UI / 扩展 API 的改动都必须做）：

1. `chrome://extensions` → 打开“开发者模式” → “加载已解压的扩展程序” → 选择仓库根目录。
2. 分别验证三种宿主：点工具栏图标（popup 420×580）、右键“在 RuleBox 中搜索”（侧边栏）、`chrome-extension://<id>/src/popup/popup.html`（标签页）。
3. 修改权限相关代码后必须“移除扩展再重新加载”，否则新旧权限并存，测试结论不可信。

---

## 附录：本次审查用到的校验命令

```bash
# 单元测试（仅覆盖 src/core）
npm test                     # 148 pass / 0 fail

# 数据注册表一致性（本次结果：17 语法库 / 963 条语法 / 20 类 Payload / 541 条 / 17 个平台）
node -e "
const fs=require('fs');const idx=JSON.parse(fs.readFileSync('src/data/index.json','utf8'));
let p=0,s=0;for(const e of idx.payloads)p+=JSON.parse(fs.readFileSync('src/data/'+e.path,'utf8')).items.length;
for(const e of idx.snippets)s+=JSON.parse(fs.readFileSync('src/data/'+e.path,'utf8')).items.length;
console.log({libs:idx.snippets.length,snippets:s,cats:idx.payloads.length,payloads:p});
"

# 硬编码密钥扫描（结果为空）
grep -rnE "(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})" src

# 危险 DOM 注入点（结果 7 处，均为静态或已脱敏）
grep -rn "innerHTML\s*=" src
```
