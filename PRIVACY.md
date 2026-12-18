# RuleBox 隐私政策

最后更新：2026-12-18

RuleBox（以下简称“本扩展”）是一款在浏览器本地运行的安全语法与 Payload 速取面板。本政策说明本扩展如何处理你的数据。

## 1. 我们不收集任何数据

本扩展没有账号体系，不含统计、埋点、遥测或广告 SDK，也不会把你的任何数据回传到开发者或第三方服务器。开发者无法看到你的查询内容、API Key、收藏或对话记录。

## 2. 仅保存在本机的数据

以下数据通过浏览器提供的 `chrome.storage.local` 保存在你本机的浏览器配置目录中：

- 面板设置（主题、每页条数、导出选项等）
- 收藏与最近使用记录
- 自定义语法与自定义 Payload
- 变量填写历史
- 上一次聚合查询的结果快照
- AI 对话记录
- 你在设置页填写的各平台 API Key 与 AI 接口档案

这些数据不会离开你的设备。卸载本扩展或在设置页清除数据后即被删除。

其中 API Key 以明文形式保存在浏览器的本地存储中（浏览器扩展没有更安全的密钥保管机制，加密所需材料同样只能存在本机）。请勿在公用或共享设备上保存长期有效的密钥。

以下数据只存在于本次浏览会话（`chrome.storage.session`），关闭浏览器即清除：

- Cookie 工具读取到的当前站点 Cookie 副本
- 最近一次与当前标签页**同主机**的接口请求的 `Authorization` 请求头（仅同主机、最长保留 10 分钟，切换或关闭标签页即清除）

## 3. 会向外发起的网络请求

只有在**你主动操作**时，本扩展才会发起请求，且请求直接发往你选择的服务：

| 场景 | 去向 | 发送内容 |
| --- | --- | --- |
| 聚合查询 / 测试连接 | 你选中的网络空间测绘平台官方 API | 查询语法、该平台的 API Key |
| AI 助手对话 | 你在设置中配置的 AI 供应商 | 你的提问、面板注入的语法库上下文 |
| 自定义 AI 端点 | 你填写的接口地址 | 同上，需在设置页对该地址勾选确认后才会使用 |
| 整页翻译（网页） | 内置翻译引擎在本机完成；只有你选择在线引擎（Google / DeepL / LibreTranslate）或 AI 精翻时才发往对应服务 | 网页正文段落。内置引擎不上传；在线引擎 / AI 精翻只发送段落文本 |
| PDF 对照阅读 | 文档所在站点（读取 PDF 原文）与翻译引擎（范围同上） | PDF 原文只在本机解析；翻译时按段落发送，范围与上一行一致 |
| PDF 类型识别 | 当前标签页地址 | 只读取响应头与首个数据块判断是否为 PDF，不下载整份文件 |
| 公网 IP 查询 | 公共 IP 查询服务（ipify、ip.sb、ipwho.is 等，依次尝试） | 仅你的公网出口 IP 查询请求，不携带任何本地数据 |
| 哈希反查 | 你选中的反查平台（gromweb、md5decrypt.net、hashes.com） | 你提交的哈希值与反查平台的 API Key |
| 图片文字识别（OCR） | 仅本机离屏页，不上传 | 图片只在本机内存中识别，结果不落盘 |
| 检查更新 | GitHub、jsDelivr、Gitee、GitCode 的公开文件地址 | 仅拉取版本清单，不上传任何数据 |

更新检查只比较版本号，不会下载或执行远端代码。

本扩展不读取你的浏览历史、书签、密码或本地文件，也不会把你的查询内容、网页内容回传到开发者服务器。为提供阅读与预览能力，以下两种情况会接触网页内容，且都由你主动触发：

- **整页翻译**：你在面板点击「翻译整页」后，扩展会按需向当前标签页注入一个临时内容脚本，读取正文段落生成对照译文，并把译文写回页面；你可以随时「隐藏译文」或「还原原文」，关闭工具条时扩展还会移除注入的样式。使用内置翻译引擎时文本不离开本机；只有你选择在线引擎或 AI 精翻时，段落文本才会发往对应服务。
- **GitHub / Gist 图片预览**：扩展在这两个站点常驻一个内容脚本，只在你点开图片时读取该图片并就地渲染预览、标注；图片文字识别与图片文字翻译也只在你点击对应按钮时进行，页面内容不会上传。

除上述场景外，扩展不会在任何其他页面注入脚本或读取页面 DOM。

## 4. 数据共享与出售

不共享、不出售、不转让任何数据。除上述你主动触发的请求外，本扩展不与任何服务器通信。

## 5. 权限用途

| 权限 | 用途 |
| --- | --- |
| `storage` | 保存上述本地设置与记录；`storage.session` 用于本次会话的临时数据 |
| `clipboardWrite` | 把语法或 Payload 复制到剪贴板 |
| `contextMenus` | 提供右键菜单快捷入口 |
| `sidePanel` | 提供侧边栏常驻模式 |
| `activeTab` | 在你打开工具面板时识别当前标签页，用于 Cookie 工具与 IP 查询 |
| `alarms` | 定时检查扩展版本更新；图片 OCR 闲置后关闭离屏页 |
| `cookies` | Cookie 工具：读取**当前标签页所属站点**的 Cookie，仅在你打开该工具时读取，仅存本次会话 |
| `webRequest` | Cookie 工具：只捕获发往**当前标签页同主机**接口请求中的 `Authorization` 请求头（其他站点的请求一律不记录），仅存本次会话、最长 10 分钟 |
| `scripting` | 仅在你点击「翻译整页」时向当前标签页注入整页翻译脚本与样式，关闭工具条时移除；不在其他页面常驻 |
| `offscreen` | 图片文字识别：在离屏页运行本机 OCR 引擎，图片与识别结果都不离开本机 |
| `https://*/*`、`http://*/*` | 在扩展后台发起你触发的查询与反查请求（测绘平台、AI、哈希反查、IP 查询、在线翻译）；按需注入整页翻译；PDF 阅读页读取你指定的文档；OCR 读取你点选的图片；PDF 识别只读取响应头 |
| 测绘平台、AI 供应商、反查平台域名 | 仅在对应功能被使用时发出请求 |
| `https://github.com/*`、`https://gist.github.com/*` | 内容脚本：GitHub / Gist 图片就地预览与标注，仅在你操作图片时读取图片 |

关于全站域名权限：这些权限在安装时即授予，扩展因此可以在后台访问任意站点。实现上只有四类用途——你主动触发的平台 / AI / 反查 / 翻译请求、你指定的 PDF 与图片读取、当前站点 Cookie 与 `Authorization` 的读取、整页翻译的按需注入；扩展不会遍历或上传其他站点的数据。

针对回环与内网地址的保护：

- 「翻译整页」前的 PDF 类型识别会跳过 `localhost`、`127.0.0.1` 与私有网段，不向这些地址发起探测请求；
- PDF 阅读页遇到本机 / 内网地址时不会自动读取，会先显示提示，由你点击「继续读取」后才载入；
- 图片 OCR 只接受公网图片；本机 / 内网图片需要与来源页面同主机（例如在公司内网站点里识别该站点自己的图片）才会读取；
- 自定义 AI 端点必须在设置页勾选「确认向该地址发送对话内容」，请求前还会再次校验该确认记录。

## 6. 数据删除

卸载扩展即清除全部本地数据；也可在设置页使用“清除数据”功能单独清除。本扩展不保留任何云端副本。

## 7. 政策变更

本政策更新时会同步修改本页顶部的日期；涉及数据处理方式的重大变更会在版本更新说明中提示。

## 8. 联系方式

如有疑问，请在本项目仓库提交 Issue：<https://github.com/EdenSec/RuleBox/issues>

---

# Privacy Policy (English summary)

RuleBox runs entirely in your browser. It does **not** collect, transmit, share, or sell any personal data, and contains no analytics, telemetry, or advertising SDKs.

All settings, favorites, custom items, API keys, query snapshots, and AI chat history are stored locally via `chrome.storage.local` and never leave your device. API keys are stored in plaintext, since browser extensions have no secure keystore. Cookies of the current site and the latest **same-host** `Authorization` header are kept only in `chrome.storage.session` for the current browser session (at most 10 minutes for the header) and are cleared when the browser closes. Network requests occur only when you explicitly trigger a feature, and go directly to the service you selected: cyberspace-mapping platform APIs (your query and that platform's key), the AI provider you configured (your prompt and built-in syntax context; custom endpoints must be explicitly confirmed in settings first), a public IP lookup service (only the lookup request), a hash-lookup service (your hashes and that service's key), or a version manifest on GitHub / jsDelivr / Gitee / GitCode (update check, version number only).

To provide reading features, the extension touches page content only when you ask it to:

- **Translate page**: clicking "Translate page" injects a temporary content script into the current tab, reads body paragraphs, and writes bilingual translations back. Text stays on your device with the built-in engine; it is sent to the online engine or AI provider you selected only if you choose one. Closing the toolbar restores the page and removes the injected stylesheet.
- **GitHub / Gist image preview**: a content script runs on these two sites only, and reads an image only when you open it for preview, annotation, OCR, or in-image translation. Page content is never uploaded.
- **PDF reader / OCR**: the PDF you open is parsed locally; OCR runs in a local offscreen page. Requests to loopback or private-network addresses are skipped, require an explicit confirmation (PDF reader), or are limited to the originating host (OCR).

Uninstalling the extension deletes all locally stored data. Contact: <https://github.com/EdenSec/RuleBox/issues>
