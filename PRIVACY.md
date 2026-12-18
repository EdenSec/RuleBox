# RuleBox 隐私说明

最后更新于 2026-12-19。

## 1. 数据存放在哪里

扩展没有开发者账号系统、统计埋点或广告 SDK。在线功能直接请求对应服务。服务方能够获得网络请求的来源 IP、请求时间及发送给它的内容。

- 浏览器扩展的 `storage.local` 保存设置、收藏、最近使用、变量记忆、自定义内容、查询快照、AI 历史、术语表和更新检查结果等。用户填写的服务密钥也以明文保存在本机，使用服务时会将相应密钥发送给它。请勿在共享设备上保存长期密钥。
- 「筛选结果」只处理当前页或导入的记录，不上传清单、文件、图片或 JSON。按图标 / 图片筛选时，若当前页结果缺少平台返回的图标摘要，扩展会在本机按结果页地址请求对应站点的图标并在内存中计算指纹；该请求会像普通访问一样向结果站点发送本机 IP。关闭面板后清除导入内容。当前页保留筛选后的显示范围和已应用的字段条件，翻页或重新查询时清除。查询快照和结果 JSON 可包含平台返回的图标、截图或文本文件的内容摘要，不保存这些附件的原文。
- 笔记、草稿、PDF 阅读进度、译文缓存和批注使用 IndexedDB。图片标注可能写入当前页面所属来源的 localStorage。在 GitHub 网页上编辑敏感图片时，请注意同一来源的页面脚本有机会访问这些存档。
- Cookie 工具打开时读取当前站点 Cookie。后台会在工具未打开时监听 HTTP 和 HTTPS 请求，将每个标签页最近一条符合条件的 Authorization 及请求地址暂存在浏览器会话内存。页面导航、关闭标签页时会清理。展示前检查站点并拒绝超过 10 分钟的记录，过期记录在检查时删除。扩展不把这些记录发送给开发者。
- 复制操作会写入系统剪贴板。导出文件、剪贴板历史和用户主动分享的副本受所在系统或应用管理。

## 2. 哪些操作会联网

| 功能 | 目标与内容 |
| --- | --- |
| 版本检查 | 默认开启。安装、启动、定时或打开面板时可能请求 GitHub、jsDelivr、Gitee 和 GitCode 的公开版本清单。可在设置的「关于」中关闭自动检查。不会执行远程代码。 |
| 查询与连接测试 | 选定平台接收对应密钥和查询参数。部分服务要求将密钥放在请求网址中，请勿公开网络调试记录。 |
| AI 助手和 AI 翻译 | 所选供应商或自定义接口接收相应输入、上下文及凭据。上下文可能含历史消息、提示词、库内示例和选中的文档段落。自定义接口地址必须在设置页勾选确认后才会使用，地址变更后需要重新确认。 |
| 平台资料 | 浏览、筛选、展开条目和查看「收录概览」均在本地完成，不写入对话历史。概览只统计随包模板和资料，不含自定义内容。点「本地查资料」或使用 `/docs` 提问只在本机处理。直接发送匹配到的单平台释义问题时，已启用且可用的模型会收到当前问题、选择规则与至多三条候选释义。资料问答和条目编号保存在本地对话历史，不带入后续模型请求。点击出处才打开对应站点。 |
| 可选的资料目录 MCP | 由本地客户端单独启动，通过标准输入输出传递平台名称与编号、文档标题、快照日期和出处统计。服务不读取浏览器设置、聊天历史或桌面原稿，不监听网络端口。客户端可能把返回内容发送给其配置的模型。扩展不会自动安装或连接此服务。 |
| 文本、网页、图片和 PDF 翻译 | 浏览器内置翻译可能需要先下载语言模型。自动模式在本地翻译不可用时可能使用已配置的 AI。选择在线引擎后，相关文字会发给 Google、DeepL、LibreTranslate 或 AI 服务。 |
| 图片预览、OCR、PDF 阅读 | 读取网络图片、探测文档类型或加载网络 PDF 会访问资源地址。加载 PDF 可能使用原站点登录状态。PDF 解析与 OCR 在本机完成。 |
| 公网 IP 查询 | IP 回显服务可见出口地址，归属地服务会收到待查询的 IP。 |
| 哈希反查 | 选中的服务接收提交的哈希值以及所需凭据。 |

## 3. 浏览器权限

扩展申请 HTTP 和 HTTPS 站点访问权限，以支持站点工具、自定义服务和跨站资源加载。`cookies` 与 `webRequest` 用于站点工具。`activeTab` 与 `scripting` 用于当前标签页和按需整页翻译。GitHub 和 Gist 的图片预览使用清单声明的内容脚本，可在设置里关闭预览。

`storage` 用于本机存储，`clipboardWrite` 用于复制，`contextMenus` 与 `sidePanel` 用于菜单和侧边栏，`alarms` 用于定时任务，`offscreen` 用于离线识别。

针对回环与内网地址的保护：

- 「翻译整页」前的 PDF 类型识别会跳过 `localhost`、`127.0.0.1` 与私有网段，不向这些地址发起探测请求；
- PDF 阅读页遇到本机或内网地址时不会自动读取，会先显示提示，由你点击「继续读取」后才载入；
- 图片 OCR 只接受公网图片；本机或内网图片需要与来源页面同主机才会读取；
- 自定义 AI 端点必须在设置页勾选「确认向该地址发送对话内容」，请求前还会再次校验该确认记录，导出或导入配置时会清空确认状态。

## 4. 导出和清理

导出配置会清除各服务的 API Key 以及能识别的凭据字段。普通变量、接口地址、提示词和自定义文本仍可能包含个人信息，分享前请自行检查。请不要将含有敏感信息的网页、文档或图片交给在线服务翻译。

设置页可清除部分使用记录或重置配置。重置配置不涵盖独立的笔记、阅读数据库和网站存储。卸载扩展不会删除已导出的文件、网页来源的存档或服务商收到的数据。

## 5. 联系

如有疑问，请在[项目问题页](https://github.com/EdenSec/RuleBox/issues)反馈。提交前请遮盖所有凭据和私人内容。

## Privacy summary

RuleBox stores settings, API keys in plain text, and history in the browser. Notes and reading data use IndexedDB. Image annotations may use the website's local storage. The site tool can read cookies and temporarily record authorization headers in browser session storage. Automatic version checks are enabled by default. Online services receive submitted content, applicable credentials and network metadata. Automatic translation may use a configured AI provider. PDF parsing and OCR run locally, while loading remote resources requires network access. Review exported files before sharing.
