# RuleBox 资料目录 MCP

供支持本地 [MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports) 的桌面客户端查看资料收录情况。服务随客户端启动，不监听端口，不依赖模型密钥。浏览器扩展不会自动启动它。

## 能查到什么

- 工具 `guide_inventory` 无需参数，一次返回离线快照日期、平台、收录标题、带官方出处的条数和待复核条数。
- [资源](https://modelcontextprotocol.io/specification/latest/server/resources) 列表中每个平台有一个固定地址，例如 `rulebox://guide/google`。读取单个平台可以少传其他平台的标题。
- 数据来自仓库内的 [catalog.json](../../skills/rulebox-platform-guide/references/catalog.json)。替换目录后重启服务即可更新快照。带有官方出处不等于目前仍然有效，未收录也不能推断平台不支持。
- 服务仅输出目录元数据，不返回语法、示例、原稿、链接或问答正文，不接受文件路径和网址。现有目录无法证明已经收齐原始资料。对外分享前请检查平台名称和条目标题，客户端可能把工具输出转发给它使用的模型。

## 安装与验证

使用 Node.js 22 或更高版本，在仓库根目录执行以下命令。首次安装需要访问 npm，安装完成后可离线验证。依赖只安装在这个子项目内。

```sh
npm ci --prefix tools/guide-mcp --ignore-scripts --no-fund --no-audit
npm test --prefix tools/guide-mcp
```

测试通过官方 SDK 启动独立服务进程，核对工具返回的目录和每个平台的资源，并检查未登记的地址无法读取。根项目的 `npm test` 不需要安装 MCP 依赖。

## 接入本地客户端

在支持 stdio 的客户端将启动程序设为 `node`，唯一参数填本仓库中 `tools/guide-mcp/server.mjs` 的绝对路径。可用以下命令在本机显示该参数。

```sh
node -p "require('node:path').resolve('tools/guide-mcp/server.mjs')"
```

请直接运行 Node 入口，避免 npm 的启动日志进入协议输出。无需配置环境变量、API Key 或浏览器权限。连接后可要求客户端调用 `guide_inventory`，按平台汇总“哪些文档主题有官方出处，哪些尚待复核”。客户端是否自动调用工具取决于宿主和模型配置。

## 与扩展的关系

插件和服务分别读取同一份资料目录。扩展的现有模型请求不会自动访问 stdio 进程。Chrome 的 [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) 有单独的宿主注册、权限和消息格式要求。此原型没有安装浏览器原生宿主或修改扩展权限。官方 SDK 及其依赖不在扩展发布清单内。
