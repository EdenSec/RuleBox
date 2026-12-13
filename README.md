# RuleBox · 安全语法与 Payload 速取

<div align="center">

![Version](https://img.shields.io/badge/version-2.8.1-blue) ![Chrome](https://img.shields.io/badge/Chrome-116%2B-green) ![Edge](https://img.shields.io/badge/Edge-116%2B-green) ![Manifest](https://img.shields.io/badge/Manifest-V3-3fb950) ![License](https://img.shields.io/badge/license-MIT-3fb950) ![Build](https://img.shields.io/badge/build-none-3fb950) ![Backend](https://img.shields.io/badge/backend-none-3fb950) ![PRs](https://img.shields.io/badge/PRs-welcome-brightgreen)

**面向网络安全工程师的浏览器速取面板** — 测绘语法、安全测试 Payload、聚合查询、AI 助手、中英翻译、加解密工具箱，六者合一，一键复制。

<sub>RuleBox — a local-first browser panel for security recon syntax, payloads, and AI-assisted query generation.</sub>

</div>

---

> 如果 RuleBox 对你有帮助，欢迎点一个 Star；发现语法过期或有更好的写法，欢迎提 Issue / PR。

---

## ✨ 这是什么？

做安全的都懂：`domain="example.com" && title="后台"` 这种 FOFA 语法、`' AND IF(1=1, SLEEP(5), 0) --` 这种 SQL Payload，每次做测试都在脑子里记、浏览器里搜。

**RuleBox 把这些变成了一个可搜索、可筛选、可变量填充的面板** — 装到 Chrome / Edge 里，按一下快捷键就弹出来，搜一下、填变量、点复制，直接粘到测试工具里。

- 🗂️ **17 个语法库**：13 个测绘与态势平台（FOFA / Hunter / Quake / ZoomEye / Shodan / DayDayMap / 0.zone / 奇安信天眼 / 安恒 AiLPHA / 华为云安全云脑 / 深信服 SIP / 长亭全悉 T-Answer / 新华三 SecCenter CSAP）+ Google / 百度 + 常用命令行工具 + Wireshark 显示过滤
- 💣 **20 类安全测试 Payload / 541 条**：SQLi / XSS / SSRF / CSRF / RCE / LFI / XXE / SSTI / Deserialization / JWT / NoSQL / LDAP / CRLF / Redirect / Upload / JNDI / Shell / Webshell / Sensitive / WAF
- 🔎 **测绘聚合查询**：填入 FOFA / Hunter 鹰图 / Quake / ZoomEye / Shodan / DayDayMap / 0.zone 的 API Key 后，在面板内用同一语法并行检索多个平台，结果可跳转、可复制、可翻页、可导出
- 🤖 **AI 助手**（可选）：6 家预设 + 任意 OpenAI 兼容端点，自然语言生成定制语法与 Payload
- 🌐 **翻译**：粘贴请求包 / 响应包 / 代码 / 文档里的英文，即时给出中文；Chrome 138+ 使用内置本地模型，离线、不上传原文，也可切换 AI 精翻
- 🧰 **加解密工具箱**：Base64 / URL / Hex / Base32 / Base58 / JWT / ROT13 等编码解码，MD5 / SHA / HMAC 哈希，AES / RC4 / XOR 加解密，支持哈希格式识别与可选的反查平台对接；另有公网 IP 查询（附内网 IP 查看指引）与当前站点 Cookie / Authorization 请求头提取
- 📝 **笔记本**：面板顶部一键打开，随手记录知识点与研究笔记；默认阅读模式防误删，可切换编辑并撤销 / 重做，编辑内容自动草稿、弹窗关闭后也不丢；支持富文本、图片粘贴/上传/拖拽，内容存本机 IndexedDB，可搜索、阅读、删除，支持一键备份与恢复，并导出为 TXT / DOCX / PDF

目前内置 **963 条语法、541 条 Payload、20 条 AI 提示词**，全部可搜索、可筛选、可收藏。

### v2.8.1 修复

- **设置按钮不再新开标签页**：面板右上角齿轮原本把点击事件当成分区参数传给打开设置页的函数，结果每次都新建一个地址里带无效锚点的设置页；现在点击复用浏览器已有的设置页
- **今日用量按本地日期重置**：AI 每日限额与设置页「今日 N 次」原先用 UTC 日期判断，东八区会在早上 8 点清零，与界面写的「今日」对不上；现在统一按本地日期，本地零点重置

### v2.8.0 调整

- **哈希页合并反查**：把原来独立的「哈希反查」标签并入「哈希」页，用「计算 / 反查」分段切换，顶部工具标签由 7 个减为 6 个；旧版本保存的「哈希反查」标签会自动迁移到哈希页的反查模式，无需重新选择
- **算法实时识别**：反查输入框会实时统计每条哈希的位数并提示可能的算法（32 位可能是 MD5 / NTLM / MD4，40 位 SHA-1，64 位 SHA-256 等），同时说明 32 位无法仅凭长度区分
- **平台限制提前拦截**：当前平台不支持的长度会即时警告；查询时直接跳过超出范围的条目并说明跳过数量，全部不支持时不再发出请求，提示切换到 md5decrypt.net 或 hashes.com（需在设置中填写 Key），避免用户以为每条都查过

### v2.7.2 修复

- **IP 查询补齐 IPv4**：原来每个协议族只探测一个海外接口，部分网络下该接口被阻断，会误显示「未查询到 IPv4」。现在 IPv4 / IPv6 各配置多个固定探测接口并发查询，拿到第一个合法结果即用并取消其余请求，接口不可达时自动切换

### v2.7.1 修复

- **设置保存不再丢 Key**：设置页、面板、后台都会「读取-修改-写回」同一份设置，并发写入时会互相覆盖，导致刚填好的 API Key 被旧数据抹掉；现在所有设置写入统一走跨页面写锁串行执行，后台初始化也改为锁内读改写
- **AI Key 立即落盘**：AI 档案的 API Key 除输入防抖保存外，失焦与粘贴后会立即保存，填完就关页或切窗口也不会漏存
- **保存失败可见**：自动保存失败时会明确提示，不再静默；扩展刚更新或重新加载导致本页失效时，会常驻提示刷新页面后重新填写

### v2.7.0 新增

- **Authorization 请求头**：Cookie 工具新增读取当前标签页最近一次 XHR / fetch 请求里的 `Authorization`，与 Cookie 一起显示在请求头预览中；「复制请求头」会同时输出两行，「复制 curl」会自动追加 `-H 'Authorization: ...'`，并在捕获到接口地址时直接用该地址拼接命令，方便重放接口
- **内存态存储**：Authorization 只写浏览器会话内存（`chrome.storage.session`），不落盘、不上传；超过 10 分钟、页面顶层导航或标签页关闭时自动清除，读取时还会校验来源标签页与域名
- **仅观察不拦截**：通过 `webRequest` 只观察带 Authorization 的请求头，不修改、不阻断任何请求；未捕获到时给出引导提示，触发一次接口请求即可出现
- **隐藏值覆盖全部出口**：勾选「隐藏值」后，预览、复制请求头、curl 中的 Cookie 与 Authorization 都统一使用掩码，避免截图或录屏泄露登录态

### v2.6.2 修复

- **哈希反查**：修正 gromweb 结果解析。真实结果页里的明文链接不带 `class="String"`，旧正则因此匹配不到，会把已查到的明文误判成「未找到」；现在先排除未命中页，再按固定提示语定位其后的第一个链接，并兼容提示语与链接之间的空白符、换行与行内标签，命中即可正常显示明文

### v2.6.1 新增

- **阅读 / 编辑分离**：打开笔记默认进入阅读模式，正文不可编辑，避免误按 `Ctrl+A` 加 `Delete` 一次性清空；需要修改时点顶部「编辑」进入编辑态，写完点眼睛图标或保存回到阅读模式
- **撤销 / 重做**：编辑工具栏新增撤销、重做按钮，也支持 `Ctrl/Cmd + Z` 与 `Ctrl/Cmd + Shift + Z`，误删可逐步恢复
- **草稿自动恢复**：编辑中的内容会防抖写入草稿表，并在面板失焦、切后台、关闭前立即落库；浏览器弹窗因点击页面外部被关闭后，再次打开笔记本会自动恢复上次未保存的内容并提示
- **不再自动打开上次笔记**：打开笔记本时展示笔记列表和引导文案，由用户自己选择新建或查看，不再强行定位到最近编辑的那条
- **未保存确认三选一**：关闭、切换笔记或新建时若有未保存修改，弹窗提供「取消 / 保存并继续 / 放弃修改」，默认焦点在「保存并继续」，误触也不会直接丢内容

### v2.6 新增

- **整库备份与恢复**：侧栏底部新增「备份 / 恢复」，把所有笔记导出为一个 JSON 文件；换电脑、换浏览器或重装扩展后导入即可还原，导入前校验文件格式并二次确认，重复条目自动另存副本
- **图片拖拽**：从文件管理器把图片直接拖进编辑区即可插入，拖拽时有明确的落点提示；拖到面板其他位置不会触发浏览器打开文件
- **快捷键**：`Ctrl/Cmd + S` 保存、`Ctrl/Cmd + Alt + N` 新建、`Ctrl/Cmd + F` 定位搜索；`Esc` 按「收起导出菜单 → 清空搜索 → 关闭笔记本」逐层返回
- **焦点与存储**：面板内 Tab 循环不会跑到被遮挡的区域，关闭后焦点回到打开按钮；打开时申请持久化存储，降低浏览器清理笔记的概率
- **存储位置说明**：笔记由浏览器按扩展源存放在当前配置文件内，代码里没有任何本机绝对路径，不依赖作者电脑的环境；卸载扩展或清理站点数据会删除笔记，长期保存请定期备份

### v2.5 新增

- **笔记本**：面板顶部新增书本按钮，打开即可写；支持富文本、图片粘贴与上传、自动保存与条目管理，适合随手记录知识
- **本机存储与搜索**：笔记放在独立的 IndexedDB 数据库，按更新时间排序，支持关键词搜索、二次确认删除，与扩展设置数据互不影响
- **导出 TXT / DOCX / PDF**：TXT 与 DOCX 可自选保存路径，PDF 走系统打印另存；导出文件不写入作者、设备、路径等元数据
- **粘贴内容清洗**：富文本按白名单清洗，脚本、事件属性与远程图片一律剥离，图片仅接受本地 `data:` 地址

### v2.4.5 新增

- **编码 / 解码交互重做**：方向不再用「文字既是状态又是动作」的切换按钮，改为「编码 / 解码 / 自动识别」分段控件，选中段高亮显示；执行按钮直接写明当前动作（编码 / 解码 / 自动识别并执行），输出区同步标注结果类型
- **自动识别更透明**：执行后在提示里说明识别到的方法与方向，识别失败时提示手动选择，不再静默改动设置
- **单向工具自适应**：JWT、时间戳、进制转换等没有编码 / 解码之分的工具自动隐藏方向选择，执行按钮改为对应动作

### v2.4 新增

- **版本更新提醒**：扩展安装、浏览器启动时各检查一次，之后每 6 小时自动检查发布仓库的版本号
- **面板顶部横幅**：发现新版本时在面板顶部显示「发现新版本 vX.Y.Z」，可直接打开发布页，点「忽略」后不再提示该版本（出现更高版本会重新提醒）
- **多个检查来源**：GitHub raw、jsDelivr 镜像、Gitee、GitCode 并行读取 `manifest.json`，取版本号最高的一个；单个来源失败不影响其他来源
- **只读版本号**：检查过程只读取 `manifest.json` 里的版本字段，不下载、不执行任何远端代码
- **设置页更新分区**：可关闭自动检查、手动点「检查更新」、查看当前版本与上次检查时间，并提供 GitHub / GitCode 项目地址
- **手动检查更新**：面板打开时若距上次检查超过 24 小时，会顺手补查一次
- **IP 查询**：工具页新增 IP 查询，同时查询 IPv4 与 IPv6 出口地址；有 IPv6 时显示两条并分别标注归属地，没有 IPv6 时只显示 IPv4。内网 IP 附 Windows / macOS / Linux 查看命令，可一键复制

> 新版本只在面板顶部以横幅提示，工具栏图标不做任何改动，避免图标变化造成困惑。

### v2.3 新增

- **工具标签页**：新增编码 / 哈希 / 对称加密 / 哈希反查 / Cookie 五个子工具；编码、哈希与对称加密在扩展内本地计算，哈希反查只在手动点击时联网，Cookie 只读取当前标签页
- **编码解码**：Base64、Base64URL、URL、Hex、HTML 实体、Unicode 转义、JWT 解析、Base32、Base58、ROT13、Caesar、时间戳与进制转换
- **哈希与 HMAC**：MD5、SHA-1 / 256 / 384 / 512，以及 HMAC-MD5 / SHA1 / SHA256 / SHA512，支持批量按行计算和十六进制 / Base64 输出
- **对称加密**：AES-CBC / CTR / GCM 支持口令 PBKDF2 派生与 OpenSSL Salted 兼容格式，另有 RC4、XOR、ROT13、Caesar
- **哈希反查**：默认使用 gromweb 免费库，输入 MD5 即可查明文，无需 Key；也可选配 md5decrypt.net 与 hashes.com 提升命中率，Key 只存本机，导出配置时剔除；只在手动点击时联网，单批最多 20 条并做冷却限制
- **Cookie 提取**：顶部新增快捷按钮，读取当前标签页 Cookie，支持隐藏值、搜索与复制为请求头 / JSON / 逐行 / curl 命令；不读取 localStorage、不落盘、不外传

- **翻译模块**：新增「翻译」标签页，粘贴英文立即翻译；自动识别中英文方向，支持整段请求包 / 响应包 / 代码 / 文档
- **双引擎**：默认自动模式，优先使用 Chrome 138+ 内置的本地翻译模型，无需 Key、离线可用、原文不上传；版本不支持或模型不可用时自动降级到 AI 精翻
- **安全术语约束**：AI 精翻内置安全术语表，漏洞利用、暴力破解、载荷等按行业习惯翻译，协议名、工具名、CVE 编号、字段名、URL、IP、哈希等保持原样
- **长文本分块**：本地引擎按行分块、流式输出，粘贴后约 120ms 自动开始翻译，单次最多 20000 字符

### v2.1 新增

- **Wireshark 显示过滤语法库**：新增 161 条显示过滤表达式，覆盖比较与逻辑组合、地址与端口、TCP 排障、HTTP / DNS / DHCP / ARP、TLS 与证书、邮件与文件传输、性能分析等场景，复制后粘贴到过滤器栏即可筛选报文

### v2.0 新增

- **聚合查询**：面板内直接查询 7 家测绘平台，支持单选 / 多选、分页、结果快照恢复
- **多格式导出**：聚合结果一键导出为 JSON / CSV / Markdown / TXT
- **默认打开方式**：可跟随上次使用的标签页（默认），也可固定为指定标签页
- **设置更稳**：修复了部分操作会把整份配置重置为默认值的问题，密钥不会再被误清空

---

<a id="preview"></a>

## 🖼️ 界面预览

以下均为深色主题（默认）。

<br>

### 演示：四个标签页

语法库 → Payload 库 → 聚合查询 → AI 助手，一键切换。

<p align="center">
  <img src="assets/demo-tabswitch.gif" alt="四个标签页切换演示" width="420">
</p>

<table align="center">
  <tr>
    <td align="center"><img src="assets/screenshot-popup-dark.png" alt="语法库" width="200"><br><sub>语法库</sub></td>
    <td align="center"><img src="assets/screenshot-payloads-dark.png" alt="Payload 库" width="200"><br><sub>Payload 库</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshot-cyber-dark.png" alt="聚合查询" width="200"><br><sub>聚合查询</sub></td>
    <td align="center"><img src="assets/screenshot-ai-dark.png" alt="AI 助手" width="200"><br><sub>AI 助手</sub></td>
  </tr>
</table>

<br>

### 语法库

按平台归类，支持关键词搜索与分类筛选，卡片内直接显示语法与说明。

<p align="center">
  <img src="assets/screenshot-popup-dark.png" alt="主面板 · 语法库搜索" width="420">
</p>

<br>

### Payload 库

按 Payload 类型分组，可按分类过滤，列表可连续滚动浏览全部条目。

<p align="center">
  <img src="assets/demo-payload-scroll.gif" alt="Payload 库 · 向下滚动浏览更多条目" width="420">
</p>

<p align="center">
  <img src="assets/screenshot-payloads-dark.png" alt="Payload 库 · 静态界面" width="420">
</p>

<br>

### 聚合查询

一条语法 `domain="example.com"`，同时检索已配置密钥的多个平台，结果可复制、可导出、可翻页。

<p align="center">
  <img src="assets/demo-cyber-query.gif" alt="聚合查询 · 输入语法并同时检索 FOFA 与 Hunter 鹰图" width="420">
</p>

<p align="center">
  <img src="assets/screenshot-cyber-dark.png" alt="聚合查询 · 多平台查询结果" width="420">
</p>

<br>

### 变量填充

搜索语法 → 点复制 → 填写 `example.com` → 预览确认 → 一键复制；带变量的条目会弹出填写框，下方实时预览填充后的最终语句。

<p align="center">
  <img src="assets/demo-varfill.gif" alt="搜索条目、填写变量并一键复制的完整流程" width="420">
</p>

<p align="center">
  <img src="assets/screenshot-varfill-dark.png" alt="变量填充 · 实时预览最终语法" width="420">
</p>

<br>

### AI 助手

内置平台上下文与提示词库，用自然语言描述需求即可生成语法或 Payload，回复中的代码块可直接复制。

<p align="center">
  <img src="assets/demo-ai-ask.gif" alt="AI 助手 · 自然语言生成 FOFA 语法" width="420">
</p>

<p align="center">
  <img src="assets/screenshot-ai-dark.png" alt="AI 助手 · 自然语言生成语法" width="420">
</p>

<br>

### 笔记本

面板顶部书本按钮打开，随手记录知识点。左侧列表可搜索、切换、新建，右侧默认阅读模式防误删；编辑内容自动存草稿，底部可一键备份 / 恢复全部笔记。

<p align="center">
  <img src="assets/screenshot-notebook-dark.png" alt="笔记本 · 阅读模式与笔记列表" width="880">
</p>

<br>

### 设置页

主题、复制格式、默认标签页、AI 档案、数据导入导出与自定义条目管理。

<p align="center">
  <img src="assets/screenshot-settings-dark.png" alt="设置页 · 通用设置" width="880">
</p>

<br>

测绘查询分区：逐个平台填写 API Key，可点「测试连接」先校验连通性（截图中密钥已掩码显示）。

<p align="center">
  <img src="assets/screenshot-settings-cyber-dark.png" alt="设置页 · 测绘查询与平台密钥" width="880">
</p>

<br>

<details>
<summary><b>浅色主题预览</b>（点击展开）</summary>

<br>

#### 语法库 · 浅色

<p align="center">
  <img src="assets/screenshot-popup-light.png" alt="主面板 · 语法库搜索 · 浅色" width="420">
</p>

<br>

#### Payload 库 · 浅色

<p align="center">
  <img src="assets/screenshot-payloads-light.png" alt="Payload 库 · 浅色" width="420">
</p>

<br>

#### 聚合查询 · 浅色

<p align="center">
  <img src="assets/screenshot-cyber-light.png" alt="聚合查询 · 浅色" width="420">
</p>

<br>

#### 变量填充 · 浅色

<p align="center">
  <img src="assets/screenshot-varfill-light.png" alt="变量填充 · 浅色" width="420">
</p>

<br>

#### AI 助手 · 浅色

<p align="center">
  <img src="assets/screenshot-ai-light.png" alt="AI 助手 · 浅色" width="420">
</p>

<br>

#### 笔记本 · 浅色

<p align="center">
  <img src="assets/screenshot-notebook-light.png" alt="笔记本 · 浅色" width="880">
</p>

<br>

#### 设置页 · 浅色

<p align="center">
  <img src="assets/screenshot-settings-light.png" alt="设置页 · 浅色" width="880">
</p>

<br>

#### 测绘查询 · 浅色

<p align="center">
  <img src="assets/screenshot-settings-cyber-light.png" alt="设置页 · 测绘查询 · 浅色" width="880">
</p>

</details>

> 主题可在设置页切换：跟随系统 / 深色 / 浅色；也可点击面板右上角的主题按钮快速切换。

---

## 🚀 快速安装

本项目是标准的 Manifest V3 扩展，**无需构建、无需打包**，直接加载源码目录即可。

```bash
# GitHub
git clone https://github.com/EdenSec/RuleBox.git

# GitCode 镜像（国内访问更快）
git clone https://gitcode.com/EdenSec/RuleBox.git
```

也可以直接下载仓库 ZIP 后解压。

- GitHub：https://github.com/EdenSec/RuleBox
- GitCode：https://gitcode.com/EdenSec/RuleBox

### Chrome

1. 打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点击「加载已解压的扩展程序」，选择本项目根目录（包含 `manifest.json` 的目录）
4. 点击工具栏的拼图图标，把 RuleBox 固定到工具栏（可选，但建议固定，方便随时打开）

### Edge

1. 打开 `edge://extensions/`
2. 打开「开发人员模式」
3. 点击「加载解压缩的扩展」，选择本项目根目录（包含 `manifest.json` 的目录）
4. 点击工具栏的拼图图标，把 RuleBox 固定到工具栏

> Edge 与 Chrome 扩展的存储互不共用 — 同一份源码可以同时装进两个浏览器，设置、收藏、最近使用按浏览器隔离。

### 更新

RuleBox 以源码方式分发，没有应用商店的自动更新，拉到新代码后需要手动重新加载扩展：

- 通过 Git 使用：`git pull` 后，在扩展管理页点击 RuleBox 卡片上的刷新按钮（重新加载）
- 通过 ZIP 使用：重新下载并解压覆盖原目录，再点击刷新按钮
- 如果界面没有变化，关闭并重新打开面板；修改 `manifest.json` 后必须重新加载扩展才会生效
- 自动检查到新版本时，面板顶部会出现横幅；也可以到「设置 → 更新」手动点「检查更新」
- 更新完成后横幅会按新的版本号自动消失，不需要手动清理

---

<a id="shortcuts"></a>

## ⌨️ 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+Shift+Y` / `Cmd+Shift+Y` | 打开 RuleBox 面板 |
| `Ctrl+K` / `Cmd+K` | 聚焦搜索框 |
| `Ctrl+1` / `2` / `3` / `4` / `5` / `6` | 切换 语法库 / Payload / 聚合查询 / AI 助手 / 翻译 / 工具 |
| `Ctrl+Enter` | AI 输入框内发送请求；聚合查询中执行查询；翻译中立即翻译 |
| `Ctrl+S` / `Cmd+S` | 笔记本编辑模式下保存当前笔记 |
| `Ctrl+Alt+N` / `Cmd+Alt+N` | 笔记本内新建笔记（`Ctrl+N` 被浏览器占用） |
| `Ctrl+F` / `Cmd+F` | 笔记本内定位到搜索框 |
| `Escape` | 清空搜索 / 关闭弹窗 |

> 如果 `Ctrl+Shift+Y` 与其它扩展冲突，可在 `chrome://extensions/shortcuts` 中修改。

---

## 🧭 功能一览

### 语法库 / Payload 库

- **多维筛选**：平台 → 分类 → 关键词，三级组合快速定位
- **变量填充**：`{{domain}}`、`{{ip}}`、`{{target}}` 这类占位符复制时弹窗填写，填过的值自动记忆
- **复制格式**：仅代码 / Markdown 代码块 / 标题 + 代码，设置页一键切换
- **存为文件**：11 条 WebShell 样本支持填完变量后一键下载为文件，直接用于授权测试
- **收藏 / 最近使用**：高频条目收藏后只看收藏；最近 20 条自动记录（可在设置中调整）
- **隐藏内置条目**：暂时用不到的点眼睛图标隐藏，不删除任何数据；设置页可恢复
- **自定义条目**：筛选行的 `+` 可就地新增；自定义卡片支持直接编辑、删除，跟内置的一样用
- **右键搜索**：选中网页文本后右键「在 RuleBox 中搜索」，关键词直接带入
- **Wireshark 显示过滤**：内置 161 条显示过滤表达式，支持字段比较、逻辑组合、`contains` 与 `matches` 正则匹配，复制后直接粘贴到 Wireshark 过滤器栏；示例地址统一使用文档保留段与示例域名
- **默认标签页**：可跟随上次使用（默认），也可在设置里固定为语法库 / Payload / 聚合查询 / AI 助手 / 翻译 / 工具，常用哪个就停在哪
- **侧边栏模式**：Chrome 116+ / Edge 116+ 固定常驻；低版本或侧边栏不可用时自动降级到弹窗 / 标签页

### 聚合查询（v2.0）

- **一个搜索框**：在面板内直接使用平台的原始语法检索，不必再逐个打开 FOFA / Hunter / Quake 等网站
- **平台选择**：默认是单选下拉，选一个平台直接查；需要同时查多个平台时点旁边的「多选」切换成复选面板
- **记住上次选择**：下次打开自动恢复上次用的平台；没有历史记录时优先选中已配置 Key 的平台，不会强行回到 FOFA
- **保留上次结果**：查询结果会存一份本地快照，点开结果跳转后重新打开面板仍能看到同一批结果（状态栏标注「上次查询」），不必为了复查再消耗一次额度
- **多平台并行**：切到多选后，同一语法会同时发往各平台，结果按平台分组展示
- **分页浏览**：每页 10 / 20 / 50 条可切换，上一页 / 下一页连续翻页
- **结果操作**：标题可直接在新标签页打开资产地址，右侧按钮一键复制地址
- **批量复制 / 导出**：结果状态行右侧提供「复制全部」（当前页所有资产地址，每行一条并去重，直接喂给扫描器或脚本）和「导出」，导出格式可选 JSON / CSV / Markdown / TXT：
  - **JSON**：保留语法、平台、页码与全部字段，方便二次处理
  - **CSV**：带 BOM，可直接用表格软件打开筛选
  - **Markdown**：表格形式，便于写报告或贴进文档
  - **TXT**：每行一条资产地址，最方便交给脚本或 AI
- **复制即查询**：在语法库复制测绘语法后，底部会出现「去查询」提示，一键带入聚合查询；可在设置 → 测绘查询中关闭此提示
- **密钥安全**：API Key 只保存在本机 `chrome.storage.local`，请求由扩展后台直接发往对应平台，导出配置时自动剔除
- **已知限制**：FOFA / Hunter 鹰图 / Shodan 的官方接口只支持把 Key 放在查询参数中，扩展无法改为请求头；Key 仅存本地、请求由后台发起、日志与错误信息自动脱敏，排障截图或录屏请自行对请求 URL 打码
- **测试连接**：设置页每个平台都有「测试连接」，先用本地保存的 Key 校验一次，确认能打通再使用；FOFA / Shodan 走账号信息接口不消耗查询额度，其余平台只发一次最小探测（Hunter 受接口限制为 10 条，其他为 1 条），同一平台有 3 秒冷却

### AI 助手

- **自然语言生成**：「查询响应码为 200 的告警」→ 直接生成完整语法
- **提示词库**：内置 5 个场景、20 条提示词（资产测绘 / 暴露面排查 / 告警与研判 / Payload 定制 / 语法解释），也可以自己写
- **多供应商**：6 家预设 DeepSeek / 通义千问 / Kimi / 智谱 GLM / OpenAI / Ollama（本地），也支持任意 OpenAI 兼容端点
- **流式输出**：token 一个接一个出，不用等整批
- **本地召回示例**：请求前从库内检索最相关的少量条目作为参考，让生成风格贴近库内写法；只发送命中的少量示例，不上传全库
- **安全**：API Key 仅保存在本地 `chrome.storage.local`，请求时只发往你选择的供应商，导出配置时自动剔除；请求有域名校验、每日限额、最小间隔三重防护
- **错误即时提示**：额度不足、鉴权失败、限流等在对话里直接显示原因

### 翻译（v2.2）

- **粘贴即译**：在输入框粘贴请求包 / 响应包 / 代码 / 文档片段，约 120ms 后自动开始翻译，无需点按钮
- **首用预热**：第一次点击翻译标签或聚焦输入框时就开始下载本地语言模型并显示进度，下载完成后单次翻译通常几十毫秒，不必等粘贴后才开始下载
- **自动识别方向**：根据中英文字符占比自动判断中译英还是英译中，也可手动选引擎
- **双引擎**：自动模式优先使用 Chrome 138+ 内置的本地翻译模型，离线、免 Key、原文不上传；不满足条件时自动降级到 AI 精翻，AI 精翻流式输出、质量更高
- **术语保真**：HTTP 报文、代码、字段名、URL、IP、哈希、正则、占位符保持原样；安全术语按行业习惯翻译
- **便捷操作**：Ctrl+Enter 立即翻译、Esc 取消、一键复制译文、清空重来；长文本按行分块，单次最多 20000 字符

### 工具（v2.3）

- **编码 / 解码**：Base64、Base64URL、URL、Hex、HTML 实体、Unicode 转义、JWT、Base32、Base58、ROT13、Caesar、时间戳、任意进制互转、JSON 字符串转义；方向用「编码 / 解码 / 自动识别」分段控件显式选择，可一键交换输入输出
- **哈希**：MD5、SHA-1 / 256 / 384 / 512 与 HMAC-MD5 / SHA1 / SHA256 / SHA512；支持批量按行计算、仅输出哈希、Base64 输出；输入形似哈希时会识别类型，并可一键切到同页的「反查」模式
- **对称加密**：AES-CBC / CTR / GCM，密钥可直接输入或由口令经 PBKDF2 派生，支持 OpenSSL `Salted__` 兼容格式；另有 RC4、XOR、ROT13、Caesar
- **哈希反查**：哈希页内切到「反查」即可使用；默认 gromweb 免费库只支持 32 位 MD5，输入时会实时标出各哈希的位数与平台限制，超出范围的条目会被跳过并提示，全部不支持时不会联网。可选接入 md5decrypt.net 与 hashes.com 提升命中率，单批最多 20 条并在前端做冷却限制；Key 只存本机，导出配置时剔除，未启用付费平台时不会向它们发出请求
- **IP 查询**：点「查询公网 IP」同时查询 IPv4 与 IPv6 出口地址，有 IPv6 时显示两条、没有时只显示 IPv4，两条可分别复制；请求只发往 `api.ipify.org`、`api6.ipify.org` 与 `ipwho.is` 三个固定接口，只带 `Accept` 头、显式禁用凭据，不读取也不发送 API Key、Cookie、设置或收藏。内网 IP 因浏览器不提供网卡枚举能力，改为提供 Windows `ipconfig`、macOS `ifconfig`、Linux `ip addr` 的查看说明与复制按钮
- **Cookie 提取**：顶部 Cookie 按钮读取当前标签页 Cookie，可搜索、隐藏值，复制为请求头 / JSON / 逐行 / curl 命令；同时展示最近一次接口请求的 `Authorization`，复制请求头与 curl 会一并带上。只读取当前标签页、不读 localStorage、不落盘、不外传。Cookie 列表会自动跟随站点刷新令牌更新

### 笔记本（v2.5 起，v2.6 增强）

- **随手记**：面板顶部书本按钮打开，默认阅读模式；点「编辑」进入编辑态，支持加粗 / 斜体 / 下划线 / 标题 / 列表 / 代码块，工具栏提供撤销 / 重做，写完点眼睛图标或保存回到阅读模式
- **防丢失**：编辑中的内容会防抖写入草稿并在失焦、切后台、关闭前立即落库；浏览器弹窗被点击外部关闭后，再次打开会自动恢复上次未保存的内容
- **图片**：支持粘贴、选择与拖拽图片，统一转为本地 data URL，大图自动压缩并限制尺寸，超出单条上限时给出提示
- **本机存储**：内容保存在独立的 IndexedDB 数据库 `rulebox-notebook` 中，与设置、收藏等 `chrome.storage` 数据完全隔离，图片不会占满同步配额；不上传任何服务器。存储位置由浏览器按扩展源管理，代码里没有硬编码路径，任何用户安装后都会在自己的电脑上自动创建，不依赖原作者的环境
- **管理与备份**：左侧列表按更新时间排序，支持关键词搜索；打开时不自动定位上次的笔记，由用户自行选择；关闭或切换时若有未保存修改，会弹出「取消 / 保存并继续 / 放弃修改」三选一，删除前二次确认。侧栏底部可把全部笔记备份为 JSON，换设备或重装后在同一个入口导入恢复
- **导出**：TXT / DOCX 通过系统「另存为」对话框自选路径，不支持时退回浏览器下载；PDF 走系统打印，在打印窗口选择「另存为 PDF」即可保存到任意位置。导出的文件不写入作者、设备、路径等元数据
- **内容清洗**：粘贴的富文本按白名单清洗，剥离脚本、事件属性与远程图片，图片只接受本地 `data:` 地址，避免触发外部请求。恢复备份时同样重新清洗正文，防止备份文件被篡改后注入脚本

### 深色终端风主题

- 深色 / 浅色 / 跟随系统三档
- 无渐变、无花哨装饰，信息密度高、长时间看不累
- 原生控件（下拉框等）随主题着色，深浅一致

---

<a id="cyber-config"></a>

## 🔎 测绘查询配置（可选）

1. 打开面板右上角「设置」→「测绘查询」
2. 在对应平台行填入 API Key（FOFA 个人中心、Hunter 个人中心、Quake 密钥管理、ZoomEye 个人中心、Shodan Account、0.zone 个人中心、DayDayMap 个人中心均可获取）
3. 回到面板「聚合查询」，选择平台（需要多平台时点「多选」）、输入语法即可查询
4. 不同平台语法不完全通用，例如 FOFA 的 `domain="example.com"` 与 Hunter 的 `domain="example.com"` 语义接近，但 Quake 使用 `domain: "example.com"`；建议只选择与语法匹配的平台
5. 填完 Key 可以点该行的「测试连接」：FOFA / Shodan 走账号信息接口，不消耗查询额度；其余平台会发起一次最小检索，消耗一次额度

**配额与计费**：查询会消耗各平台账号额度，RuleBox 不做任何中转或缓存，也不绕过平台限流；额度与频率限制以各平台账号为准。

---

## 🤖 AI 配置（可选）

1. 打开面板右上角「设置」→「AI 助手」
2. 打开「启用 AI 助手」总开关
3. 选择供应商（6 家预设：DeepSeek / 通义千问 / Kimi / 智谱 GLM / OpenAI / Ollama，或自定义任意 OpenAI 兼容端点），填入 API Key
4. 非内置域名端点填写完整 Base URL 即可，扩展已具备全站 host 权限，无需单独授权
5. 可调：模型、温度、超时、流式、历史条数、每日限额、系统提示词等

**接口异常时**：对话里立即显示错误原因与控制台入口；错误只在本机展示，不写入记录、不上传、不推送。

---

## 🔐 权限与隐私

RuleBox 没有后端服务，不上传语法库、Payload、收藏、历史，也没有遥测或统计上报。

| 权限 | 用途 |
| :--- | :--- |
| `storage` | 保存设置、收藏、最近使用、自定义条目 |
| `clipboardWrite` | 点击复制时写入剪贴板 |
| `contextMenus` | 提供「在 RuleBox 中搜索」右键菜单 |
| `sidePanel` | 侧边栏常驻模式 |
| `alarms` | 每 6 小时定时检查一次新版本，只读取发布仓库 `manifest.json` 的版本号 |
| `cookies` | 读取当前标签页 Cookie，供「工具 → Cookie 提取」使用；仅在你打开工具时读取，不写入、不删除 |
| `webRequest` | 只观察当前站点 XHR / fetch 请求的 `Authorization` 请求头，用于 Cookie 工具展示与复制；不修改、不拦截请求，捕获值只存浏览器会话内存，10 分钟或切页后自动清除 |
| `activeTab` | 点击扩展图标时临时获得当前标签页访问权限，用于读取当前站点地址 |
| `host_permissions` | 所有 http / https 站点（Cookie 提取需要任意站点可读；同时用于自定义 AI 端点与哈希反查域名），以及各测绘平台与本地 Ollama 的 API 域名 |

> Cookie 提取需要读取任意站点的 Cookie，因此声明了全站 host 权限，安装或更新时浏览器会提示「读取和更改您在所有网站上的数据」。扩展不注入脚本、不读取页面内容，只有在你打开 Cookie 工具时才调用 `chrome.cookies` 读取当前标签页的 Cookie。`webRequest` 仅用于在后台观察带 `Authorization` 的请求头，观察结果只保存在浏览器会话内存，不上传、不写磁盘，页面导航或标签页关闭即清除。

测绘查询、AI 与哈希反查的 API Key 一样只保存在本机，不会发送给 RuleBox 作者或任何第三方中转；请求直接从扩展后台发往你选择的平台。导出配置时所有密钥都会被清空。哈希反查还会把待查哈希发给所选平台，只有在你手动点击「反查」时才会发生。

---

## ❓ FAQ

**数据保存在哪里？卸载会丢吗？**

设置、收藏、最近使用、自定义条目都保存在浏览器本地 `chrome.storage.local`。卸载扩展或清除扩展数据会丢失，建议定期在设置页导出配置备份。

**会把我的数据上传吗？**

不会。只有在你启用 AI 并主动发起请求时，才会把当前输入、对话历史和命中的少量示例发给你选择的 AI 供应商；只有在你手动点击哈希反查时，才会把待查哈希发给所选反查平台；只有在你执行测绘查询时，才会把语法发往所选平台。除此之外，更新检查会定期请求发布仓库的 `manifest.json`，只读取版本号，不上传本地任何数据。不启用这些功能时，编码、哈希与加解密均在本地完成，扩展不会向外部服务器发起请求。

**有 Chrome 应用商店版本吗？**

当前主要通过源码方式分发，方便审计、修改和二次开发；应用商店版本暂未提供。

**快捷键冲突怎么办？**

在 `chrome://extensions/shortcuts` 中修改。

**更新源码后要做什么？**

在扩展管理页点击 RuleBox 卡片上的刷新按钮；如果界面没有变化，关闭并重新打开面板。

**AI 必须配置吗？**

不必须。语法库、Payload 库、复制、收藏、自定义等核心功能完全离线可用。

**聚合查询必须配置吗？**

不必须，也不影响其它功能。未配置密钥时聚合查询页只做引导，不会发出任何请求。

**支持 Firefox / Safari 吗？**

当前仅支持 Chromium 系浏览器（Chrome / Edge 116+），未适配 Firefox / Safari。

---

## 🤝 帮助、反馈与贡献

- **遇到问题**：[提交 Issue](../../issues/new/choose)，尽量附上浏览器与扩展版本、复现步骤、控制台报错
- **想加语法 / Payload**：可以直接在面板或设置页新增，随加随用；也可以提 PR 修改 `src/data/` 下的 JSON（开发约定见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)）
- **提交代码前**：请先读 [DEVELOPMENT.md](docs/DEVELOPMENT.md)，保持无构建、纯原生 ES Module 的结构，不要在代码或数据里写入真实密码、Key、真实单位与个人的信息
- **贡献流程**：Fork → 新建分支 → 修改并本地加载验证 → 提交 PR；数据和代码贡献都欢迎

---

## 📖 数据来源与免责声明

- 语法与字段依据各平台**公开文档**与公开技术资料整理，条目内标注 `source` 来源；平台语法可能随官方改版而变化，欢迎纠错
- 奇安信天眼、安恒 AiLPHA、华为云安全云脑、深信服 SIP、长亭全悉、新华三 SecCenter CSAP 的字段与运算符依据公开技术资料/官方手册整理，不同版本、不同数据源的可检索字段存在差异，示例 IP 均为文档保留地址，实际以平台帮助文档为准
- Wireshark 语法依据官方显示过滤参考与公开文档整理，涉及 `tcp.analysis.*` 的条目需要开启 TCP 流分析；HTTPS 报文需配置 `SSLKEYLOGFILE` 或服务器私钥后才能用 `http.*` 字段解析；示例地址为文档保留段与示例域名
- 本插件提供语法与 Payload 的速查、复制、生成与样本导出能力，所有内容仅供**已授权的安全测试与防御研究**使用。使用者在未授权目标上使用相关内容所产生的一切后果自行承担。

---

## 🗂️ 目录结构

```
RuleBox/
├─ manifest.json              # MV3 清单
├─ LICENSE                    # MIT 开源协议
├─ icons/                     # 扩展图标（16/32/48/128）
├─ assets/                    # README 截图与动图
├─ src/
│  ├─ background/             # Service Worker（右键菜单 / 侧边栏 / 聚合查询 / 更新检查）
│  ├─ core/                   # 核心逻辑（存储、数据、搜索、模板、AI、平台适配…）
│  ├─ data/                   # 内置 JSON 数据（平台 / 语法 / Payload / 提示词）
│  ├─ options/                # 设置页（HTML/CSS）
│  ├─ popup/                  # 弹窗与侧边栏（HTML/CSS）
│  ├─ shared/                 # 设计令牌与基础样式
│  └─ ui/                     # 界面逻辑（面板 / 设置页 / 组件库）
└─ docs/DEVELOPMENT.md        # 开发与维护文档
```

---

## 📜 License

本项目基于 [MIT License](LICENSE) 开源。

---

如果这个项目帮你省下了翻文档、拼 Payload 的时间，欢迎点一个 Star 支持一下。
