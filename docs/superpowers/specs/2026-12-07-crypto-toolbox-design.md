# RuleBox 加解密工具箱设计（v2.3）

- 日期：2026-12-07
- 状态：待评审
- 目标版本：2.3.0

## 1. 背景与目标

RuleBox 目前覆盖语法库、Payload 库、测绘聚合查询、AI 助手和中英翻译。安全测试过程中还会频繁遇到编码转换、哈希计算、对称加解密、哈希反查和 Cookie 提取，这些操作现在需要在多个网站和工具之间来回切换。

本版本新增一个本地优先的「工具」标签，集中提供：

1. 编码 / 解码合集：Base64、Base64URL、URL、Hex、HTML 实体、Unicode 转义、JWT、Base32、Base58、ROT13、Caesar、时间戳、进制转换、JSON/JS 转义。
2. 哈希计算与识别：MD5、SHA-1、SHA-256、SHA-384、SHA-512、HMAC-MD5/SHA1/256/512，支持批量计算，以及常见哈希格式识别。
3. 对称加解密：AES-CBC、AES-CTR、AES-GCM、RC4、XOR、ROT13、Caesar；支持 PBKDF2 口令派生与 CryptoJS/OpenSSL Salted 兼容。
4. 哈希反查：内置 md5decrypt.net 与 hashes.com 两个平台，用户自填 Key，显式点击才发送。
5. Cookie 提取：只读当前标签页站点的 Cookie，支持复制为请求头、JSON、逐行 name=value 或 curl 命令。

设计原则：能本地算的绝不上传；必须调用第三方时，由用户显式触发，并在发送前提示数据会离开本机。

## 2. 非目标

首版明确不做：

- DES / 3DES、AES-ECB。浏览器原生 Web Crypto 不支持，需要额外纯 JS 分组加密实现，代码量和出错风险明显更高。
- RSA 等非对称加密、证书解析、密钥交换。
- 本地彩虹表、字典破解、GPU 加速。
- 全浏览器 Cookie 导出、读取 localStorage / sessionStorage、Cookie 编辑与写入。
- 自定义哈希反查接口。首版只做两个预设平台，适配器结构为后续扩展预留。
- 文件哈希、大文件流式处理。首版只处理文本输入。

## 3. 现状与约束

- Chrome MV3 原生扩展，无构建工具，ES Modules；popup、侧边栏、标签页共用 `src/popup/popup.html`，入口为 `src/ui/app.js`。
- 现有 5 个主标签：snippets / payloads / cyber / ai / translate；`TAB_IDS` 在 `src/ui/app.js` 和 `src/core/defaults.js` 两处维护。
- popup 宽 420px，`.rb-tabs` 当前是 5 列 grid；增加到 6 列后每列约 70px，四字标签仍可容纳，但需要在 360px 以下做字号和间距降级。
- Web Crypto 支持 SHA-1/256/384/512、HMAC、AES-CBC/CTR/GCM，不支持 MD5、DES、3DES。
- `chrome.cookies` 需要 `cookies` 权限加目标站点 host 权限；`activeTab` 在用户调用扩展时授予当前标签页的临时 host 权限。
- API Key 只存 `chrome.storage.local`，导出配置时剔除；现有 AI 与测绘查询已按此规则处理，新模块必须沿用。
- 项目已有 UI 模块拆分（`src/ui/components.js`、`src/ui/icons.js` 等），新界面不再往 `app.js` 里堆。

## 4. 方案选择

### 4.1 界面结构

| 方案 | 做法 | 问题 |
| --- | --- | --- |
| A（采用） | 新增第 6 个主标签「工具」，工具内用 5 个分段切换子工具；顶部加 Cookie 快捷图标 | 需要新增一层子导航，但主标签数量可控 |
| B | 每个工具各占一个主标签 | 9 个主标签，420px 下每个约 46px，标签被挤压或截断 |
| C | 工具标签内纵向长滚动 | 编码、加密、反查都需要输入区和结果区同屏，长滚动体验差 |

采用 A。顶部的 Cookie 图标不是独立弹窗，点击后切到「工具 → Cookie」并自动读取当前站点，保证只有一套 Cookie 渲染逻辑。

### 4.2 加密实现

| 方案 | 做法 | 结论 |
| --- | --- | --- |
| A（采用） | Web Crypto 负责 SHA/HMAC/AES/PBKDF2；MD5（同时支撑 HMAC-MD5 与 Salted 派生）、RC4、XOR、Base32、Base58 用小型纯 JS 实现 | 体积小、无第三方依赖、可审计 |
| B | 引入 CryptoJS 等第三方库 | 需要额外 vendored 文件，体积大，算法范围超出实际需要 |

采用 A。纯 JS 实现只保留必要的算法，并全部用公开测试向量校验。

## 5. 信息架构与交互

### 5.1 主入口

1. 主标签顺序：语法库、Payload、聚合查询、AI 助手、翻译、工具。
2. 快捷键扩展为 `Ctrl+1` 到 `Ctrl+6`，对应上述 6 个标签。
3. 顶部栏新增 Cookie 图标按钮，固定在设置按钮左侧；点击后：
   - 切到工具标签；
   - 激活 Cookie 分段；
   - 自动读取当前标签页站点 Cookie。
4. 工具内部记住上次使用的子工具，存 `uiState`，不写设置。
5. 工具标签不显示全局搜索框，底部提示改为当前子工具的操作提示。

### 5.2 编码 / 解码

布局：

- 窄屏（popup / 窄侧边栏）：输入框在上，输出区在下。
- 宽屏（侧边栏 ≥ 680px）：左右两栏，输入和输出同屏。
- 顶部一行控制：方法下拉、编码/解码切换、自动识别、清空。
- 输出区右上角：复制、回填到输入、交换输入输出。

方法：

| 方法 | 正向（编码 / 转换） | 反向（解码 / 还原） | 说明 |
| --- | --- | --- | --- |
| Base64 | UTF-8 文本转标准 Base64 | 标准 Base64 转 UTF-8 | 自动补齐 `=`，忽略换行和空格 |
| Base64URL | URL 安全字符集 | URL 安全字符集 | `-` `_` 与标准字符集互转，补齐 padding |
| URL | `encodeURIComponent` | `decodeURIComponent` | 解码失败时提示非法百分号转义 |
| Hex | 字节转小写十六进制 | 十六进制转字节 | 接受空格、逗号、`0x` 前缀 |
| HTML 实体 | `& < > " '` 转实体 | 常见命名实体与数字实体 | 支持 `&amp;`、`&#39;`、`&#x27;` |
| Unicode 转义 | 非 ASCII 转 `\uXXXX` | `\uXXXX` / `\u{...}` 转文本 | 正确处理代理对 |
| JWT | 不做签名生成 | 解析 header / payload | 只解析不校验签名，显示 exp/iat/nbf 本地时间 |
| Base32 | RFC 4648 | RFC 4648 | 支持无 padding 输入 |
| Base58 | Bitcoin 字母表 | Bitcoin 字母表 | 纯 JS 大数除法实现 |
| ROT13 | 字母位移 13 | 同编码 | 只处理英文字母 |
| Caesar | 字母位移 N | 同编码 | N 范围 1–25，非字母原样保留 |
| 时间戳 | 日期时间转 Unix 秒 / 毫秒 | Unix 秒 / 毫秒转本地时间与 UTC | 双向转换，自动识别 10 位秒 / 13 位毫秒 |
| 进制转换 | 源进制转目标进制 | 同左 | 双向转换，2–36 进制，支持大整数与负数 |
| JSON/JS 转义 | 文本转 `\"`、`\\`、`\n`、`\uXXXX` | 转义串还原文本 | 分 JSON、JS 两个子模式，双向转换，不执行代码 |
| URL 整段 | `encodeURI` | `decodeURI` | 整段 URL 模式，保留 `:/?#[]@` 等结构字符 |

时间戳、进制转换、JSON/JS 转义使用单个“转换”按钮，隐藏编码/解码切换，方向由方法本身决定。URL 方法增加“组件 / 整段”模式切换。

自动识别规则（本地，不发网络）：

- 匹配三段式 `xxx.yyy.zzz` 且前两段可 Base64URL 解码为 JSON：选中 JWT。
- 10 位或 13 位纯数字，且换算后的年份在 1970–2100 之间：选中时间戳。
- 以 `\"`、`\\`、`\n`、`\u` 为主：选中 JSON/JS 转义。
- 以 `%` 加两位十六进制为主：选中 URL 解码。
- 纯十六进制且长度为偶数：选中 Hex 解码。
- 只含 Base64 字符集且长度合理：选中 Base64 解码。
- 无法判断时保持当前方法，并提示“未识别出明确编码”。

JWT 输出使用等宽字体展示格式化 JSON，并附加提示“签名未校验，仅用于查看声明内容”。

### 5.3 哈希

布局：

- 输入框、算法下拉、输出格式（Hex / Base64）、计算按钮、复制按钮。
- 单条 / 批量模式切换：批量模式一行一条，结果按行输出；提供“仅输出哈希”开关，关闭时输出 `原值 <TAB> 哈希`。
- 选择 HMAC 时显示密钥输入框和密钥格式（UTF-8 / Hex / Base64）。
- 输入内容本身像哈希时，在输入框下方显示识别结果徽标。

算法：

- MD5（纯 JS）
- SHA-1、SHA-256、SHA-384、SHA-512（Web Crypto）
- HMAC-MD5（纯 JS，HMAC 构造复用 md5.js）
- HMAC-SHA1、HMAC-SHA256、HMAC-SHA512（Web Crypto）

哈希识别规则（本地）：

| 特征 | 可能类型 | 备注 |
| --- | --- | --- |
| 8 位十六进制 | CRC32 / 截断哈希 | 仅提示，可能是截断结果 |
| 16 位十六进制 | MySQL323 / 截断 MD5 | 标注歧义 |
| 32 位十六进制 | MD5 / NTLM / MD4 | 无法仅凭长度区分，必须标注歧义 |
| 40 位十六进制 | SHA-1 / MySQL5 | MySQL5 常见 `*` 前缀，可单独提示 |
| 56 位十六进制 | SHA-224 | |
| 64 位十六进制 | SHA-256 / SHA3-256 / Keccak-256 | 标注“可能是” |
| 96 位十六进制 | SHA-384 | |
| 128 位十六进制 | SHA-512 / SHA3-512 / Whirlpool | 标注“可能是” |
| `$2a$` / `$2b$` / `$2y$` | bcrypt | 识别成本参数 |
| `$argon2id$` / `$argon2i$` | Argon2 | |
| `$1$` / `$5$` / `$6$` | md5crypt / sha256crypt / sha512crypt | |

识别只做提示，不自动发起反查。

### 5.4 对称加密

模式：AES-CBC、AES-CTR、AES-GCM、RC4、XOR、ROT13、Caesar。

通用控件：

- 加密 / 解密切换。
- 数据输入框。
- 输入格式：UTF-8 / Hex / Base64。
- 输出格式：UTF-8 / Hex / Base64。
- Key 来源：原始 Key / 口令派生（PBKDF2-SHA256）。
- 原始 Key 输入框与 Key 格式：UTF-8 / Hex / Base64。
- 口令派生时显示口令、盐与盐格式（UTF-8 / Hex / Base64）、迭代次数、派生长度（16 / 24 / 32 字节）。
- IV 输入框与 IV 格式：UTF-8 / Hex / Base64（ROT13、Caesar 不显示）。
- 生成随机 IV、复制 IV。
- 执行、复制结果、结果回填输入、清空。
- 工具顶部统一提供“清空当前工具”，清空输入、输出和临时 Key / IV，Cookie 段等同清空列表。

AES 细节：

- Key 长度必须为 16 / 24 / 32 字节，对应 AES-128 / 192 / 256；长度不符时直接提示，不发请求。
- CBC / CTR 的 IV 必须为 16 字节；GCM 推荐 12 字节，兼容 16 字节。
- 加密时 IV 为空则生成随机 IV 并回填到界面，避免同一 Key 重复使用固定 IV。
- CBC 使用 Web Crypto 内置的 PKCS#7 填充，界面上标注“自动 PKCS#7”。
- CTR 是流模式，无填充。
- GCM 的加密结果按“密文 + 16 字节 tag”输出；解密时要求输入同样包含 tag，界面上明确说明。
- 解密失败统一提示“解密失败：请检查 Key、IV、模式和输入格式”，不输出底层异常细节。

Key 派生：

- PBKDF2 使用 `PBKDF2` + `HMAC-SHA256`，盐至少 8 字节；盐为空时生成随机 8 字节并回填到界面；迭代次数默认 100000，允许 1000–1000000。
- 派生结果长度必须为 16 / 24 / 32 字节，派生后按原始 Key 处理。
- 派生参数不写入存储，界面重新打开时只用默认值；Key、口令、盐都只存在当前页面内存。

CryptoJS / OpenSSL 兼容：

- 识别 Base64 解码后以 `Salted__`（`53 61 6c 74 65 64 5f 5f`）开头的密文格式。
- 口令 + 8 字节盐，使用 OpenSSL `EVP_BytesToKey` 的 MD5 变体派生 key 与 16 字节 IV；默认按 AES-256-CBC 解密。
- 加密时可勾选“输出 OpenSSL Salted 格式”（仅在 AES-CBC + 口令派生时可用），自动生成 8 字节随机盐；该模式下 IV 输入框隐藏，IV 由口令和盐派生。
- 只兼容 CBC 的 Salted 格式，不做 ECB；解密失败统一提示“解密失败：请检查口令或密文格式”。

RC4 与 XOR：

- RC4 使用纯 JS 实现，Key 长度至少 1 字节。
- XOR 使用重复密钥，Key 至少 1 字节。
- 两者都支持 UTF-8 / Hex / Base64 输入输出，便于处理二进制抓包内容。

ROT13 / Caesar：

- 只处理文本，按字母表位移，非字母原样保留。
- Caesar 的位移量输入 1–25。

### 5.5 哈希反查

布局：

- 平台下拉：md5decrypt.net、hashes.com。
- 平台状态：已配置 / 未配置 Key / 未授权。
- 哈希输入框：一行一个，也接受逗号或分号分隔。
- 发送前固定显示隐私提示：“哈希会发送到第三方平台，请确认内容不含敏感信息。”
- 查询按钮、清空按钮。
- 结果列表：每条显示原哈希、状态（成功 / 未找到 / 错误）、算法、明文；支持复制单条明文、复制 `hash:plaintext` 对照、复制全部成功结果为 JSON。
- 未配置或未启用时，查询按钮禁用，并显示“去设置 → 工具”的入口。

批量与计费提示：

- 单次最多 20 条，去重后提交。
- md5decrypt.net：免费账户每月 100 次操作，每批最多 10 条；无论是否命中都消耗额度。
- hashes.com：单批最多 250 条；每成功解出 1 条扣 1 积分，请求本身不扣费。
- 界面按当前平台显示对应提示，不写死价格。

交互约束：

- 不自动反查，不在粘贴时发请求，不在后台轮询。
- 连续点击有 2 秒冷却。
- 请求串行执行，避免同时打多个平台。
- 平台返回的明文只作为纯文本渲染，不插入 HTML。

### 5.6 Cookie

数据范围：

- 只读取当前标签页 URL 对应的站点 Cookie。
- 不读取 localStorage、sessionStorage、IndexedDB。
- 不做全浏览器 Cookie 导出。
- 不写入任何存储，不联网，面板关闭即清空。

界面：

- 顶部显示当前站点 origin 和页面标题。
- 刷新按钮、搜索框（按名称、域名、路径过滤）。
- Cookie 列表：name、value、domain、path、HttpOnly、Secure、SameSite、过期时间。
- 值默认明文显示，提供“隐藏值”开关，仅当前会话有效。
- 复制操作：
  - 复制 Cookie 请求头：`name=value; name2=value2`
  - 复制 JSON：保留 name、value、domain、path、secure、httpOnly、sameSite、expirationDate、session
  - 复制逐行 name=value：每行一条，便于喂给脚本
  - 复制 curl 命令：`curl '<页面 URL>' -H 'Cookie: ...'`，URL 与 Cookie 值中的单引号按 shell 规则转义
- 工具顶部“清空当前工具”会清空 Cookie 列表；刷新或切换标签页后同样先清空再重新读取。
- 空状态：当前站点没有 Cookie 时显示“当前站点没有可读取的 Cookie”。
- 受限页面：`chrome://`、`edge://`、`about:`、`chrome-extension://`、扩展商店、`view-source:`、无法识别的 PDF 页面等，显示“当前页面不允许读取 Cookie，请切换到普通网页后重试”。

权限与授权：

- popup 打开时，`activeTab` 通常已授予当前标签页，直接读取。
- 侧边栏切到其他标签页后，`activeTab` 不覆盖新标签页，`tab.url` 可能不可见。此时不静默失败，显示：“当前站点未授权：请点击工具栏的 RuleBox 图标，或从图标重新打开侧边栏”。
- 不为了侧边栏场景申请全站 host 权限，也不新增 `tabs` 权限，避免“读取浏览历史”这类过宽授权。用户点击工具栏图标即可重新授予当前标签页的临时权限。
- 如果 `tab.url` 可见但 Cookie 读取仍失败，按普通错误处理，显示具体原因和重试按钮，不假装已经授权。

### 5.7 视觉与布局约束

- 复用现有 `rb-*` 样式与深浅色 CSS 变量，不引入渐变、彩色卡片、新字体或装饰性图标。
- 分段切换沿用现有的标签 / 下拉交互，不再造第二套导航。
- 输出区统一等宽字体，`white-space: pre-wrap`、`overflow-wrap: anywhere`，长哈希和 Base64 不撑破容器。
- flex / grid 子项加 `min-width: 0`，输入框、按钮、结果行在 360px 下不横向溢出。
- 断点：popup 420px 单列；侧边栏 680px 起左右两栏；900px 以上只放宽间距，不新增第三栏。
- 浅色和深色主题下边框、占位符、禁用态对比度一致，禁用按钮不能靠降低透明度到看不清。

## 6. 技术设计

### 6.1 模块划分

| 文件 | 职责 |
| --- | --- |
| `src/core/md5.js` | 纯 JS MD5，输入 Uint8Array，输出十六进制和字节 |
| `src/core/hash.js` | SHA / HMAC 封装、输出格式转换、哈希类型识别 |
| `src/core/codec.js` | Base64 / Base64URL / URL / Hex / HTML 实体 / Unicode / JWT / Base32 / Base58 / ROT13 / Caesar / 时间戳 / 进制转换 / JSON-JS 转义 |
| `src/core/symmetric.js` | Key/IV 解析、PBKDF2 派生、AES-CBC/CTR/GCM、CryptoJS/OpenSSL Salted、RC4、XOR、数据格式转换 |
| `src/core/hash-lookup.js` | 两个平台的适配器、请求构造、响应解析、错误映射；不做 fetch |
| `src/core/cookie.js` | 当前标签页查询、Cookie 读取、格式化（请求头 / JSON / 行 / curl） |
| `src/ui/tools-panel.js` | 工具标签外壳、子工具切换、编码 / 哈希 / 加密 / 反查界面 |
| `src/ui/cookie-view.js` | Cookie 分段渲染、搜索、隐藏值、复制、未授权提示 |
| `src/background/service-worker.js` | 新增 `rb:hash-lookup` 消息处理，读取本地 Key、检查授权、发请求、脱敏错误 |
| `src/ui/app.js` | 挂载工具面板、标签切换、Cookie 快捷按钮、快捷键、uiState 持久化 |
| `src/options/options.html` / `src/options/options.js` | 新增「工具」设置分区，反查开关与 Key |
| `src/ui/icons.js` | 新增 Cookie 图标 |

核心模块不直接操作 DOM，不直接读 `chrome.storage`，便于用 Node 做纯函数测试。

### 6.2 数据模型

设置新增：

```js
tools: {
  lookup: {
    enabled: false,
    provider: 'md5decrypt',
    providers: {
      md5decrypt: { apiKey: '' },
      hashes: { apiKey: '' }
    }
  }
}
```

`mergeSettings` 中做逐项归一：

- `enabled` 只接受布尔值。
- `provider` 只接受 `md5decrypt` / `hashes`。
- 两个 Key 只接受字符串，去除首尾空格，长度上限 512。
- 旧配置没有 `tools` 时补默认值，不重置其他字段。

`uiState` 新增：

```js
tools: {
  activeTool: 'codec',        // codec | hash | cipher | lookup | cookie
  lookupProvider: 'md5decrypt'
}
```

导出配置时清空 `tools.lookup.providers.md5decrypt.apiKey` 和 `tools.lookup.providers.hashes.apiKey`，与 AI / 测绘 Key 同等处理。

### 6.3 编解码实现

- 所有文本与字节转换统一走 `TextEncoder` / `TextDecoder('utf-8')`。
- Base64 编码按 32KB 分块拼接，避免大字符串 `String.fromCharCode(...bytes)` 触发参数上限。
- Base64 解码先去掉空白，把 `-` `_` 还原为 `+` `/`，按长度补 `=`；非法字符直接报错。
- URL 解码捕获 `URIError`，提示“不是合法的 URL 编码”。
- Hex 解码接受 `0x`、空格、逗号、换行；出现非十六进制字符时报错。
- HTML 实体解码先处理数字实体，再处理命名实体；未知实体原样保留。
- Unicode 解码支持 `\uXXXX` 与 `\u{XXXXX}`，代理对按字符串拼接。
- JWT 只接受 2 段或 3 段；header / payload 使用 Base64URL 解码后 `JSON.parse`，失败时提示“不是合法的 JWT”。
- Base58 使用字节数组做 58 进制除法，保留前导零。
- 时间戳：10 位按秒、13 位按毫秒；其余位数直接报错。日期输入用 `Date` 解析，输出本地时间和 UTC ISO 字符串。
- 进制转换：用 `BigInt` 解析源进制并输出目标进制，支持 2–36 进制、负数与零；非法字符报错，不静默截断。
- JSON 转义：编码用 `JSON.stringify` 去掉首尾引号；解码用 `JSON.parse` 处理包裹后的字符串。
- JS 转义：编码把非 ASCII 字符转成 `\uXXXX`，并保留常用控制字符转义；解码用手写状态机处理 `\xXX`、`\uXXXX`、`\n` 等，不使用 `eval`。
- URL 整段模式使用 `encodeURI` / `decodeURI`；组件模式仍用 `encodeURIComponent` / `decodeURIComponent`，两种模式的错误提示分开。

### 6.4 哈希实现

- MD5：纯 JS 实现，按 512 位分组，处理 UTF-8 字节，输出 16 字节摘要。
- SHA：`crypto.subtle.digest('SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512', bytes)`。
- HMAC：`crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash }, false, ['sign'])`，再 `sign`。
- HMAC-MD5：用 md5.js 做压缩函数，按 RFC 2104 的 HMAC 构造实现；密钥超过 64 字节时先 MD5。
- 批量模式：按行读取，跳过空行，保留输入顺序；默认输出 `原值 <TAB> 哈希`，“仅输出哈希”时只输出摘要列。
- 输出：Hex 小写；Base64 标准字母表。
- 哈希识别是纯正则与长度判断，不发网络请求。

### 6.5 对称加密实现

Key / IV 解析：

```js
parseKeyMaterial(text, format) -> Uint8Array
```

- `utf8`：`TextEncoder`
- `hex`：与 Hex 解码共用逻辑
- `base64`：与 Base64 解码共用逻辑

AES 参数：

- CBC：`{ name: 'AES-CBC', iv }`，加密自动 PKCS#7。
- CTR：`{ name: 'AES-CTR', counter: iv, length: 64 }`。
- GCM：`{ name: 'AES-GCM', iv, tagLength: 128 }`。
- 导入 Key：`crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' | 'AES-CTR' | 'AES-GCM' }, false, ['encrypt', 'decrypt'])`。

PBKDF2 与 Salted：

- `crypto.subtle.importKey('raw', passphraseBytes, 'PBKDF2', false, ['deriveBits'])`，再用 `deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, bits)`。
- Salted 解析：Base64 解码后校验前 8 字节为 `Salted__`，第 9–16 字节为盐，其余为密文。
- `EVP_BytesToKey`：反复计算 `MD5(上一块 + 口令 + 盐)` 拼接，直到长度满足 key + IV；只使用 MD5，不引入新算法。
- 派生出的 key / IV 只放在局部变量，用完不写入任何存储。

格式转换：

- 加密前：按输入格式把文本转为字节。
- 加密后：按输出格式把字节转为 Hex 或 Base64；输出 UTF-8 时用 `TextDecoder('utf-8', { fatal: true })`，失败则提示“输出不是合法 UTF-8，请改用 Hex 或 Base64”。
- 解密后同理。

错误处理：

- Key 长度、IV 长度、数据格式错误在本地拦截，给出具体原因。
- Web Crypto 抛出的异常统一转换成用户可读提示，不展示堆栈。

### 6.6 哈希反查适配器

适配器接口：

```js
{
  id,
  name,
  origin,            // 用于权限检查与申请
  endpoint,
  docsUrl,
  batchLimit,
  buildRequest(hashes, apiKey),   // -> { url, init }
  parseResponse(json, requestedHashes) // -> { results: [...] }
}
```

统一结果结构：

```js
{
  hash: string,
  found: boolean,
  plaintext: string,
  algorithm: string,
  error: string
}
```

#### md5decrypt.net

- 地址：`https://api.md5decrypt.net/`
- 授权：`Authorization: Bearer <API_KEY>`，也接受 `X-API-Key`。
- 请求：`POST` JSON

```json
{
  "action": "lookup",
  "hashes": ["5f4dcc3b5aa765d61d8327deb882cf99"]
}
```

- 响应：

```json
{
  "success": true,
  "action": "lookup",
  "count": 1,
  "found": 1,
  "unfound": 0,
  "results": [
    {
      "index": 0,
      "ok": true,
      "found": true,
      "type": "md5",
      "hash": "5f4dcc3b5aa765d61d8327deb882cf99",
      "plaintext": "password"
    }
  ]
}
```

- 解析：按 `results[]` 映射；`found=false` 或缺少 `plaintext` 视为未找到；`ok=false` 时读取条目的错误信息。
- 限制：免费账户 100 次操作 / 月，每批 10 条；每次查询都消耗额度。

#### hashes.com

- 地址：`https://hashes.com/en/api/search`
- 请求：`POST` `multipart/form-data`

```
key={API_KEY}
hashes[]=e10adc3949ba59abbe56e057f20f883e
hashes[]=06a943c59f33a34bb5924aaf72cd2995:salt
```

- 响应：

```json
{
  "success": true,
  "cost": 4,
  "count": 4,
  "founds": [
    {
      "hash": "e10adc3949ba59abbe56e057f20f883e",
      "salt": "",
      "plaintext": "123456",
      "algorithm": "MD5"
    }
  ],
  "unfounds": [
    {
      "hash": "32caacc7b51bdfe758e670a6cff1bbdceab62b611c0cb80df754dd580b694c05"
    }
  ]
}
```

- 解析：`founds[]` 标记成功并带上 `algorithm`；`unfounds[]` 标记未找到；请求中带 `:salt` 时按原样回填。
- 限制：单批最多 250 条；每成功解出 1 条扣 1 积分。

#### 后台消息

```js
{ type: 'rb:hash-lookup', provider: 'md5decrypt', hashes: ['...'] }
```

后台处理：

1. 读取设置，校验 `tools.lookup.enabled`。
2. 校验平台、Key、哈希数量（1–20）和格式。
3. 用 `chrome.permissions.contains({ origins: [adapter.origin + '/*'] })` 检查授权。
4. 请求前做 2 秒冷却检查，避免连点。
5. 发起 `fetch`，超时 30 秒。
6. 把 HTTP 状态和平台业务错误映射成统一错误码。
7. 返回结果时不带 Key、不带请求头、不带原始响应体。

错误映射：

| 情况 | 提示 |
| --- | --- |
| 401 / 403 | Key 无效或当前账号无权限 |
| 429 | 平台额度用尽或触发限流 |
| 400 | 哈希格式不正确，或平台不支持该类型 |
| 网络失败 / 超时 | 网络请求失败，请稍后重试 |
| 未授权 | 未授权访问该平台，请到设置页重新保存并授权 |
| 未启用 / 未填 Key | 请先在设置 → 工具中启用并填写 Key |

### 6.7 Cookie 实现

读取流程：

```js
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
if (!tab || !/^https?:/i.test(tab.url || '')) throw new Error('RESTRICTED_PAGE');
const cookies = await chrome.cookies.getAll({ url: tab.url });
```

- 返回字段：`name`、`value`、`domain`、`path`、`secure`、`httpOnly`、`sameSite`、`expirationDate`、`session`。
- 按 `domain`、`path`、`name` 排序。
- 格式化函数为纯函数，放在 `core/cookie.js`，便于测试：

```js
formatCookieHeader(cookies)   // name=value; name2=value2
formatCookieJson(cookies)     // JSON.stringify(..., null, 2)
formatCookieLines(cookies)    // name=value 每行一条
formatCookieCurl(cookies, url) // curl '<url>' -H 'Cookie: ...'
```

授权失败与侧边栏：

- 只用 `activeTab`，不申请全站 host 权限，也不调用 `chrome.permissions.request` 申请 Cookie 读取权限。
- `tab.url` 不可见（侧边栏切到其他标签页后）时，显示“当前站点未授权：请点击工具栏的 RuleBox 图标，或从图标重新打开侧边栏”，不提供无效的重试按钮。
- `tab.url` 可见但 `chrome.cookies.getAll` 仍失败时，显示脱敏后的具体错误和“重试”按钮。
- 侧边栏监听 `chrome.tabs.onActivated` 和 `chrome.tabs.onUpdated`，更新当前标签页信息；切换标签后清空旧 Cookie 列表，避免把上一个站点的数据留在界面上。

### 6.8 主标签、快捷键与默认标签

- `TAB_IDS` 增加 `tools`，两处同步。
- `popup.html` 增加 `data-tab="tools"` 按钮和 `panel-tools` section。
- `.rb-tabs` 改为 `grid-template-columns: repeat(6, 1fr)`；360px 以下减小字号与左右 padding。
- 快捷键处理增加 `Digit6` / `Numpad6`，`Ctrl+6` 切到工具。
- 设置页「默认标签页」下拉增加“工具”，`mergeSettings` 的白名单同步。
- `switchTab` 进入工具时调用 `toolsPanel.activate()`；离开时不销毁状态，保留输入内容。
- Cookie 快捷按钮调用 `switchTab('tools')` 后激活 Cookie 分段并刷新。

### 6.9 设置页

新增左侧导航「工具」，内容：

- 哈希反查总开关。
- md5decrypt.net：API Key 输入、获取 Key 链接、配额说明。
- hashes.com：API Key 输入、获取 Key 链接、计费说明。
- 每个平台一个“保存并授权”按钮：保存 Key 与申请该平台 origin 的 host 权限在同一次点击手势中完成；拒绝授权时提示“Key 已保存，但未授权访问该平台，反查将不可用”。
- 权限申请只在“保存并授权”按钮的点击事件里执行，不在页面加载或输入时触发。
- Key 使用密码框或掩码显示，提供显示/隐藏切换。
- 说明文案：Key 只存本机、导出配置时自动剔除、反查只在显式点击时发送。

## 7. 权限与安全

权限：

- `permissions` 增加 `cookies`、`activeTab`。
- 不新增静态 `host_permissions`；两个反查平台使用现有 `optional_host_permissions`（`https://*/*`、`http://*/*`），在用户点击“保存并授权”时按需申请具体 origin。
- CSP 保持不变。

Cookie：

- 只读当前标签页 URL 范围，不读其他站点。
- 值只进入 DOM，使用 `textContent`，不拼 `innerHTML`。
- 不写 `chrome.storage`、不写 localStorage、不打印日志。
- 不联网。
- 复制动作必须由用户点击触发。
- 侧边栏切换标签后立即清空列表。

哈希反查：

- Key 只存 `chrome.storage.local`，导出配置时剔除。
- 请求只在用户点击查询时发起，不自动、不轮询、不重试。
- 单次最多 20 条，2 秒冷却。
- 错误信息不包含 Key、请求头或完整响应体。
- 第三方返回内容按纯文本渲染。

通用：

- 所有用户输入和第三方返回都当作文本处理，不插入 HTML。
- 不使用 `eval`、`new Function`、`innerHTML`。
- 日志中不打印 Cookie、Key、口令、盐、完整哈希列表。
- 口令、盐和派生出的 Key 只在内存中使用，不写 `chrome.storage`；Salted 盐不是密钥，但仍按敏感数据处理。
- curl 命令包含完整 Cookie，只在用户点击复制时写入剪贴板，不落盘、不回显到日志。
- 新增依赖为零；纯 JS 算法代码需要注释来源或算法标准编号，不复制带许可证风险的实现。

## 8. 错误处理与降级

| 场景 | 处理 |
| --- | --- |
| 浏览器不支持 Web Crypto AES | 提示“当前浏览器不支持该加密模式”，禁用执行按钮 |
| 非扩展环境（本地 HTTP 预览） | Cookie 段显示“Cookie 提取需在扩展环境中使用”；其他工具正常 |
| 受限页面 | 显示说明，不抛错 |
| 侧边栏未授权当前站点 | 提示点击工具栏的 RuleBox 图标重新授权，不显示无效重试按钮 |
| Key / IV 长度错误 | 输入框下方就地提示 |
| PBKDF2 参数错误 | 提示盐长度、迭代次数或派生长度不合法 |
| Salted 格式错误 | 提示“不是合法的 OpenSSL Salted 密文” |
| 时间戳位数错误 | 提示仅支持 10 位秒或 13 位毫秒 |
| 进制字符非法 | 指出非法字符位置，不静默丢弃 |
| 解密失败 | 统一提示检查 Key、IV、模式和输入格式 |
| 反查平台额度用尽 | 显示平台返回的限流/额度提示，不自动重试 |
| 网络失败 | 显示“网络请求失败，请稍后重试” |
| 用户拒绝权限 | 保持功能不可用，给出设置页入口 |

## 9. 测试计划

### 9.1 纯函数测试

用 Node 临时脚本测试，不提交测试文件：

- MD5：空串、`abc`、`password`。
- SHA-1 / SHA-256 / SHA-512：`abc` 标准向量。
- HMAC-SHA256：RFC 4231 测试向量。
- HMAC-MD5：RFC 2202 测试向量。
- PBKDF2-SHA256：标准测试向量，校验迭代次数与输出长度。
- OpenSSL Salted：构造带 `Salted__` 前缀的示例密文，校验派生与解密。
- AES-GCM：NIST 已知向量，校验密文与 tag。
- AES-CBC：与 Node `crypto` 生成的 PKCS#7 密文对比，并做加密解密往返。
- AES-CTR：标准向量或与 Node `crypto` 对比。
- Base64 / Base64URL：Unicode、缺省 padding、URL 安全字符。
- URL / Hex / HTML 实体 / Unicode：正常值、空值、畸形值。
- JWT：标准三段式、两段式、非法 JSON、过期时间显示。
- Base32 / Base58：已知向量与往返。
- 时间戳：10 位 / 13 位、边界年份、非法位数。
- 进制转换：2 / 8 / 10 / 16 / 36 进制、负数、大整数、非法字符。
- JSON/JS 转义：引号、反斜杠、换行、非 ASCII、代理对、畸形转义。
- 批量哈希：空行、重复行、仅输出哈希开关。
- curl 格式化：普通 Cookie、含单引号的值、空列表。
- 哈希识别：32 / 40 / 64 / 96 / 128 位、bcrypt、argon2、crypt 格式。
- Cookie 格式化：空列表、单条、多条、含特殊字符的值。
- 反查适配器：用文档示例 JSON 校验请求构造与响应解析。

### 9.2 扩展内手动测试

- 加载未打包扩展，打开普通 HTTPS 页面，点击顶部 Cookie 图标，确认能读到 HttpOnly Cookie。
- 打开 `chrome://extensions/`、扩展商店、PDF，确认显示受限页面提示。
- 侧边栏打开后切换标签页，确认旧 Cookie 被清空，并显示“点击工具栏 RuleBox 图标重新授权”的提示。
- 在设置页填入测试 Key，确认权限申请、保存、导出配置后 Key 被清空。
- 反查用无效 Key 测试 401 提示；不提交真实哈希到第三方做自动化测试。
- 用 CryptoJS 生成的 `Salted__` 密文做解密往返，确认口令派生与解密结果正确。
- 测试 PBKDF2 的盐长度、迭代次数、派生长度边界和错误提示。
- 复制 curl 命令到终端，用测试站点验证命令可用；不使用真实账号的 Cookie。
- 对每个工具执行“清空当前工具”，确认输入、输出和临时 Key / IV 都被清空。
- 420px popup、680px / 900px 侧边栏、浅色 / 深色主题下检查布局，确认文字不溢出。

### 9.3 回归

- 现有 5 个标签切换、搜索、复制、变量填充、聚合查询、AI、翻译不受影响。
- `Ctrl+1` 到 `Ctrl+6` 与 `Ctrl+K`、`Ctrl+Enter`、`Escape` 不冲突。
- 设置导入导出、默认标签页、主题切换正常。

## 10. 发布与兼容

- `manifest.json` 版本升到 2.3.0，描述补充“编码 / 哈希 / 加解密 / Cookie 提取”。
- README 增加工具章节、快捷键 `Ctrl+6`、版本徽标与 v2.3 更新列表；工具章节写明时间戳、进制转换、JSON/JS 转义、PBKDF2、OpenSSL Salted 和 curl 复制。
- 新增 `cookies`、`activeTab` 权限会在安装或更新时产生权限提示；README 中说明用途仅为读取当前站点 Cookie，不联网、不落盘。
- 反查平台的 host 权限走运行时申请，不扩大安装时的静态权限。
- 无构建步骤，加载源码目录即可。

## 11. 涉及文件

修改：

- `manifest.json`
- `src/popup/popup.html`
- `src/popup/popup.css`
- `src/ui/app.js`
- `src/ui/icons.js`
- `src/core/defaults.js`
- `src/core/storage.js`
- `src/background/service-worker.js`
- `src/options/options.html`
- `src/options/options.js`
- `README.md`

新增：

- `src/core/md5.js`
- `src/core/hash.js`
- `src/core/codec.js`
- `src/core/symmetric.js`
- `src/core/hash-lookup.js`
- `src/core/cookie.js`
- `src/ui/tools-panel.js`
- `src/ui/cookie-view.js`

## 12. 已决事项

1. 加密首版范围：AES-CBC / AES-CTR / AES-GCM + RC4 / XOR / ROT13 / Caesar，不做 DES/3DES。
2. 哈希反查首版只做 md5decrypt.net 与 hashes.com 两个预设，不做自定义接口。
3. 入口采用「工具」主标签 + 顶部 Cookie 快捷按钮。
4. Cookie 只读当前站点，不读 localStorage / sessionStorage，不做全浏览器导出。
5. 反查默认关闭，Key 用户自填，显式点击才发送。
6. 编码补齐时间戳、进制转换、JSON/JS 转义与 URL 整段模式。
7. 加密补齐 PBKDF2 口令派生与 CryptoJS/OpenSSL Salted 兼容，仅支持 CBC 的 Salted 格式。
8. 哈希补齐批量计算与 HMAC-MD5；反查结果支持 `hash:plaintext` 对照和 JSON 复制。
9. Cookie 支持 curl 命令复制；每个工具提供一键清空。
10. 仍不做 DES/3DES、AES-ECB 和自定义反查接口。
