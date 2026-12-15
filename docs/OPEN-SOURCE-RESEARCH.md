RuleBox 开源同类项目调研报告

调研日期：2026-12-16
调研范围：用户指定的 11 个项目，以及清单外额外检索的 7 个同类项目。
核验方式：通过 GitHub API 查询仓库元数据，通过 raw.githubusercontent.com 阅读关键源码文件，通过项目官网、应用商店页面和公开报道核实闭源产品定位。所有仓库的 stars、最近推送时间均为 2026-12-16 查询结果，会随时间变化。
合规声明：本次调研没有把任何第三方源码复制进 RuleBox。MIT 项目仅作架构与交互参考；AGPL-3.0 与 GPL-3.0 项目只借鉴接口设计、算法思想和测试思路，不搬用代码；商业闭源产品只做能力与交互观察。

一、用户指定项目逐项核查

1.1 retain-PDF（wxyhgk/retain-pdf）

仓库地址：https://github.com/wxyhgk/retain-pdf
许可证：MIT
语言与规模：Python + Rust + Typst，stars 2786，最近推送 2026-12-11，默认分支 main
核心代码位置：
- backend/README.md、backend/pipeline/README.md
- backend/api：Rust HTTP API
- backend/jobs：任务持久化
- backend/packages：含 worker_command/entrypoints.rs，负责用 Python 拉起各阶段任务
- backend/pipeline/retainpdf_pipeline：ocr/、translate/、render/ 三个阶段包
- backend/translation/retainpdf_translation：独立翻译包，提示词在 prompts/ 目录
- backend/contracts：阶段契约

实现方式：
- 主链路是 PDF -> OCR provider -> document_schema -> translate -> render -> PDF。
- 阶段固定为 normalize.stage.v1、translate.stage.v1、render.stage.v1、book.stage.v1，阶段之间以 JSON spec 和文档契约传递数据。
- 文档块级契约包含 geometry、content、layout_role、semantic_role、structure_role、policy、provenance，版式、语义、结构、策略和来源分开记录。
- 渲染阶段输出 Typst 中间产物 rendered/typst/，再由 Typst 生成最终 PDF，避免直接在原 PDF 上做不可控改写。
- Rust 持有持久状态和凭据保险库，secrets/credentials.json 不进入 SQLite，也不向接口返回明文；SSE 只用于通知刷新；启动器默认 dev key 在非回环监听时会被拒绝。
- 产品文档列出：原文与译文 PDF 并排对照、PDF 与 Markdown 同屏、自定义术语表、译文可编辑、表格控制、代码不误翻、版本对比、Docker/桌面端/API。

对 RuleBox 的启发：
- 规则、术语、公式保护应当作为独立契约，而不是混在渲染字符串里。
- 凭据与业务数据隔离、日志不吐出明文，与 RuleBox 现有安全基线一致。
- 原页覆盖模式已经是 RuleBox 的现有能力，retain-PDF 进一步提示可以把“块角色”（正文、标题、表格、代码、公式）纳入覆盖层判断，减少误翻代码和表格。

许可证边界：MIT，允许参考与复用，但需保留版权与许可声明；本项目当前未复制其任何代码。

1.2 Zotero 生态（zotero/zotero 与 windingwind/zotero-pdf-translate）

仓库地址：
- https://github.com/zotero/zotero
- https://github.com/windingwind/zotero-pdf-translate

许可证：
- zotero/zotero：GitHub API 标记为 Other/NOASSERTION，不能按标准 MIT/Apache 处理，二次使用前必须核对仓库 LICENSE 原文。
- zotero-pdf-translate：AGPL-3.0

语言与规模：
- zotero/zotero：JavaScript，stars 11376，最近推送 2025-04-16。
- zotero-pdf-translate：TypeScript，stars 12452，最近推送 2026-12-06。

核心代码位置（zotero-pdf-translate）：
- src/modules/services/base.ts：TranslateService 服务接口
- src/modules/services/：45 个服务实现文件，包含 _template.ts、base.ts、index.ts，以及 google.ts、deepl.ts、deeplx.ts、libretranslate.ts、microsoft.ts、bing.ts、gpt.ts、gptPrompt.ts、claude.ts、gemini.ts、qwenmt.ts、nllb.ts、niutrans.ts、huoshan.ts、tencent.ts、youdao 系列、baidu.ts、caiyun.ts，还有 bingdict、iciba、cnki、collinsdict、gramotadict、haici、haicidict、webliodict、wordstalk、freedictionaryapi 等词典类服务。
- src/modules/reader.ts、preferences、settings、shortcuts、popup、menu

实现方式：
- TranslateService 接口声明 id、name、type（word 或 sentence）、helpUrl、defaultSecret、secretValidator、translate（TranslateTaskProcessor，必须写入 data.result，失败抛错）、config(settings)、requireExternalConfig。
- 每个翻译服务是独立文件，通过统一接口注册；词典与整句翻译用 type 区分。
- 密钥校验单独暴露 secretValidator，配置 UI 通过 config 返回可选表单，服务可以声明必须依赖外部配置。
- 任务处理器统一处理结果写回与异常传播，调用方不感知具体服务细节。

对 RuleBox 的启发：
- RuleBox 的 src/core/translate-providers.js 已有统一注册表和 TranslateProviderError 错误码，但缺少按服务声明的能力字段（如短词翻译、整句翻译、是否支持术语）、独立密钥校验器和可描述的配置表单。
- 词典类服务与整句翻译服务的交互差异值得在面板里明确区分，避免用户拿整句引擎去查单词时体验割裂。
- 45 个服务的组织方式说明“引擎列表可以持续扩展”，关键是接口稳定与错误处理统一。

许可证边界：zotero-pdf-translate 为 AGPL-3.0，只能借鉴接口拆分和交互流程，不能复制代码；zotero/zotero 许可证状态未明，不引用其代码。

1.3 Doc2X（NoEdgeAI/pdfdeal 与闭源 Doc2X 服务）

仓库地址：https://github.com/NoEdgeAI/pdfdeal
许可证：MIT（仅 pdfdeal 封装库）；Doc2X 核心服务闭源，通过开放 API 提供
语言与规模：Python，stars 288，最近推送 2026-11-13
核心代码位置：
- src/pdfdeal/Doc2X/ConvertV1.py、ConvertV2.py、Exception.py、Pages.py、Types.py
- src/pdfdeal/Doc2X/CLI/doc2x.py
- src/pdfdeal/FileTools/dealmd.py、dealpdfs.py、extract_img.py、html2md.py
- src/pdfdeal/Watch/
- src/pdfdeal/doc2x.py、doc2x_img.py、doc2x_legacy.py、v3_media.py
- tests/test_client.py、test_pdf2file.py、test_type.py 等

实现方式：
- pdfdeal 是 Doc2X API 的 Python 封装，负责鉴权、页面与图片处理、Markdown 后处理和批量目录监听，目标是提升 RAG 召回效果。
- 文档解析、OCR 和版面模型在云端闭源服务中完成，客户端只消费结构化结果。
- 异常、页面、类型各自独立文件，API 版本通过 ConvertV1、ConvertV2 分开。

对 RuleBox 的启发：
- 解析结果后处理（HTML 转 Markdown、清理、图片抽取）可以独立成纯函数，便于复用和测试。
- 异常类型独立定义、按版本隔离接口，与 RuleBox 的错误码体系一致。
- RuleBox 默认坚持本地阅读与翻译，不应默认把 PDF 上传到第三方云服务；如果未来接入外部 OCR，只能作为用户显式开启的可选适配器。

许可证边界：pdfdeal 为 MIT，可参考；Doc2X 云端服务闭源，受其服务条款约束，不复制也不默认调用。

1.4 PDFMathTranslate（含 pdf2zh CLI）

仓库地址：https://github.com/PDFMathTranslate/PDFMathTranslate
许可证：AGPL-3.0
语言与规模：Python，stars 39063，forks 3504，最近推送 2026-12-15，主页 https://pdf2zh.com
关系说明：pdf2zh 是该项目的命令行命令和 Python 包名；2.0 分支位于 https://github.com/PDFMathTranslate-next/PDFMathTranslate-next，许可证同为 AGPL-3.0，stars 3237，最近推送 2026-11-07，主页 https://pdf2zh-next.com。

核心代码位置：
- pdf2zh/translator.py：BaseTranslator 及各引擎适配
- pdf2zh/cache.py：SQLite 翻译缓存
- pdf2zh/text_spacing.py：CJK 与拉丁字符间距
- pdf2zh/converter.py、high_level.py、pdfinterp.py、doclayout.py：版式分析、渲染与流程编排
- pdf2zh/config.py、backend.py、gui.py、mcp_server.py、ocr.py、pdf2zh.py、ultrafast.py

实现方式：
- translator.py 的 BaseTranslator(name, envs, lang_map, CustomPrompt) 在初始化时创建 TranslationCache(self.name, {"lang_in": ..., "lang_out": ..., "model": ...})。
- add_cache_impact_parameters(k, v) 把 temperature、stop、max_tokens、prompt、think_filter_regex 等会影响翻译结果的参数加入缓存键，避免同引擎不同参数互相命中。
- translate(text, ignore_cache=False) 先查缓存，命中直接返回；未命中调用 do_translate 后写缓存；no_cache 可禁用缓存。
- 默认提示词要求保留公式记号 {v*} 不变；富文本占位符左标签为 <b{id}>、右标签为 </b{id}>，由 get_rich_text_left_placeholder、get_rich_text_right_placeholder、get_formular_placeholder 统一生成。
- OpenAI 类服务使用 tenacity 的 retry，仅对 RateLimitError 做指数退避并记录等待秒数；ThinkFilterRegex 用于过滤思考内容。
- cache.py 用 peewee + SQLite，表 _TranslationCache 的唯一约束是 translate_engine、translate_engine_params、original_text，冲突时 REPLACE；参数递归按键排序后序列化为 JSON；数据库使用 WAL 与 busy_timeout，文件名带版本号 cache.v1.db。
- text_spacing.py 的 add_cjk_latin_spacing 通过 unicodedata 名称判断拉丁与 CJK 字母，在相邻异类字符之间补空格，保留标点、数字、公式占位符，组合音标跟随基字符。
- README 还说明 --ultrafast 模式用启发式版面跳过 ONNX/OCR，--mode precise 用于精细模式。

对 RuleBox 的启发：
- RuleBox 的 src/core/translate.js 已经实现了本地模型翻译器缓存、公式占位符 ⟦M1⟧、占位符顺序校验、失败分段重试和术语提示词，这些方向与 pdf2zh 一致。
- 可补充的是翻译结果级缓存：当前 translatorCache 缓存的是翻译器实例，不是“原文到译文”的结果；在线翻译也未做结果缓存。若引入，缓存键必须包含引擎、语言方向、模型、提示词版本、术语表版本等影响输出的参数，并限定为本地存储、可一键清理、不随导出泄露。
- CJK 与拉丁混排间距是译文覆盖排版时容易出现的问题，可以借鉴其判断规则，用纯 JavaScript 自实现，不引入 Python 依赖。

许可证边界：AGPL-3.0，只借鉴设计思想，不复制代码；RuleBox 不引入 Python/ONNX 侧车进程。

1.5 BabelDOC（funstory-ai/BabelDOC）

仓库地址：https://github.com/funstory-ai/BabelDOC
许可证：AGPL-3.0
语言与规模：Python 包 + Rust 组件，stars 9970，forks 838，最近推送 2026-12-08，主页 https://funstory-ai.github.io/BabelDOC/
核心代码位置：
- babeldoc/main.py、const.py、progress_monitor.py
- babeldoc/glossary.py：术语表
- babeldoc/docvision/、format/：版面与格式
- babeldoc/rust_parser_service.py、rust_layout_service.py、rust_translation_service.py、rust_writer_service.py、rust_scan_service.py、rust_run_context.py、rust_callback_bridge.py、rust_debug_service.py：Rust 侧服务桥接
- babeldoc/asynchronize/、babeldoc_exception/

实现方式：
- 定位是可嵌入的 PDF 科技论文翻译与双语对照库，论文标题说明其核心方法是基于中间表示做保留版式的 PDF 翻译；PDFMathTranslate 2.0 基于 BabelDOC。
- glossary.py 定义 GlossaryEntry(source, target, target_language) 与 Glossary。
- 术语归一化：源词转小写并折叠空白，去重；可选 _prefer_frequent_source_spelling 通过投票选择更常见的源词拼写。
- from_csv 读取 source,target,tgt_lng 三列并按目标语言过滤，to_csv 导出。
- _build_regex_and_lookup 按源词长度降序构建匹配，用 Hyperscan 预编译多模式正则，每 20000 条分块，使用 CASELESS + SINGLEMATCH；get_active_entries_for_text 在归一化文本上扫描命中的 (source, target)。
- 支持 --use-alternating-pages-dual 双页交替对照。

对 RuleBox 的启发：
- RuleBox 当前的术语表由 src/core/translate.js 的 normalizeGlossary 清洗后注入 AI 提示词，缺少 CSV 导入导出、目标语言过滤、去重冲突优先级和最长匹配。
- 可以借鉴“按长度降序优先匹配”避免短词覆盖长词，“归一化去重 + 冲突提示”避免同一术语多套译法。
- Hyperscan 是外部依赖，RuleBox 不引入；在扩展里用纯 JavaScript 的正则或字典匹配即可，规模控制在用户本地术语条数上限内。

许可证边界：AGPL-3.0，只借鉴思路，不复制代码。

1.6 MedPeer

性质：商业闭源平台，运营主体为北京迈迪培尔信息技术有限公司；官网产品页与公开报道可核实，但未发现公开源码仓库。
公开能力：
- 面向生物医学的文献翻译，强调专业术语词库和术语严谨性。
- 划词呼出双语词典，便于边读边积累专业词汇。
- 页面声称排版整齐、精准还原，并展示计算机软件著作权登记作为版权保障。
- 平台还包含文献数据库、科研绘图、综述与标书辅助等模块。

对 RuleBox 的启发：
- “划词双语词典 + 术语库”是阅读场景的高频交互，可以在 RuleBox 阅读页划词翻译结果里增加术语释义区，而不是只给整句译文。
- 领域术语库的维护入口应放在设置页，支持导入导出，方便长期积累。

许可证边界：闭源商业产品，仅观察其公开产品能力与交互思路，不引用其代码、数据或界面素材。

1.7 沉浸式翻译（immersive-translate/immersive-translate）

性质：商业闭源产品。GitHub 仓库 https://github.com/immersive-translate/immersive-translate 目前仅用于发布 Release 与收集 Issues；旧版开源项目已于 2023-01-17 归档。
公开能力：
- 网页双语对照显示，支持仅译文模式。
- 正文识别与站点规则。
- 接入十余种翻译服务，支持 PDF 翻译与多种显示样式。

对 RuleBox 的启发：
- 阅读页的“原文 + 译文对照”“仅译文覆盖”属于两种明确模式，RuleBox 已有覆盖模式，可继续补齐对照视图的滚动同步和显示密度。
- 站点规则和引擎切换应尽量数据化、可配置，避免写死在界面逻辑里。

许可证边界：闭源，未获得代码使用授权，只做产品交互观察。

1.8 UPDF

性质：商业闭源 PDF 编辑器，未发现公开源码仓库。
公开能力：
- PDF 编辑、批注、OCR、翻译与 AI 助手等一体化能力。
- 注重页面级编辑与标注体验，支持跨平台。

对 RuleBox 的启发：
- PDF 阅读页的批注、划词和覆盖译文要保持“工具不遮挡正文”的原则。
- 图片与文档编辑的交互应提供清晰的撤销、取消和关闭入口，RuleBox 现有返回与关闭按钮规范需要继续执行。

许可证边界：闭源，仅观察产品能力，不引用代码或素材。

1.9 椰子翻译

性质：闭源 App Store 应用，未发现公开源码仓库。公开页面显示其定位为 AI 驱动的双语网页翻译工具，支持作为 Safari 扩展使用，提供多种 AI 翻译服务，强调无广告与全平台适配。
对 RuleBox 的启发：
- 双语网页翻译的核心是阅读流畅度与低打扰，翻译触发方式、对照样式、取消操作要轻量。
- 多 AI 服务可选但应把凭据与隐私边界说清楚，与 RuleBox “密钥只存本地、导出剔除 Key”的约定一致。

许可证边界：闭源，仅做产品观察。

1.10 Compositor（robbietilton/Compositor）

仓库地址：https://github.com/robbietilton/Compositor
许可证：MIT
语言与规模：Swift，stars 19124，最近推送 2026-12-10，定位是 macOS 上的 Photoshop 替代品
核心文档：README.md、docs/mcp.md
实现方式（公开 README）：
- 图层与图层文件夹。
- 完整 Photoshop 混合模式。
- 图层蒙版支持绘制、填充、反相、模糊、羽化，支持链接与取消链接。
- 剪贴蒙版、调整图层（色相/饱和度、色阶、曲线、曝光等）、滤镜图层（高斯模糊、锐化等）、图层效果（描边、阴影、外发光等）。
- GPU 渲染，并提供 MCP 控制接口。

对 RuleBox 的启发：
- 图片编辑与标注可以从“直接改像素”升级为“非破坏性图层”思路：原图保留，标注、遮挡、调整作为独立层，可开关、可排序、可撤销。
- 即使不做完整图层系统，也可以先实现撤销重做栈、裁剪旋转、压缩导出等基础能力，避免改坏原图。
- RuleBox 是 MV3 Web 扩展，只借鉴交互模型，不引入 Swift/macOS 代码。

许可证边界：MIT，可参考与复用需保留许可声明；本项目当前未复制其代码。

二、重点技术专题横向结论

2.1 翻译引擎抽象与错误处理

各项目做法：
- zotero-pdf-translate：TranslateService 接口统一服务元数据、密钥校验、配置表单和任务处理器，45 个服务按文件拆分，失败抛错，结果写回 data.result。
- PDFMathTranslate：BaseTranslator 统一语言映射、提示词、缓存和 do_translate，按服务子类实现具体请求；对限流错误使用指数退避重试。
- KISS Translator：src/builtin-plugins/ 下按 definitions、fields、presets、credentials、capabilities、discovery、openai-compat 等拆分，引擎能力与凭证校验数据化。
- RuleBox 现状：src/core/translate-providers.js 已注册 Google、DeepL、LibreTranslate，定义 TranslateProviderError(message, code, status)，错误码覆盖 config、auth、quota、network、timeout、server、request、empty、response；checkProviderReady 统一检查必填配置；translateOnline 统一保护公式、分块、还原与进度回调。
- 差距：未见按引擎声明的能力字段、逐引擎的 secretValidator、429/5xx 的统一退避重试、结果显示缓存；在线翻译目前主要覆盖整段翻译，词典式短词翻译能力未单独声明。

2.2 长文本分块与公式占位符保护

各项目做法：
- PDFMathTranslate：默认提示词要求保留公式记号 {v*}；用 <b{id}> 和 </b{id}> 作为富文本左右占位符，由统一函数生成，减少模型误改。
- RuleBox 本地翻译：src/core/translate.js 的 protectMath 把公式片段替换为 ⟦M1⟧ 形式的占位符，restoreMath 还原；placeholderOrder 与 placeholdersIntact 检查模型是否丢符号或调换顺序；丢失时降级为按公式分段翻译；splitText 与 translateChunkSafe 处理长度与配额超限时的二分拆分。
- RuleBox 在线翻译：src/core/translate-providers.js 的 splitOnlineChunks 返回 {text, sep}，sep 属于后一块，保证换行与硬切位置拼回时不丢分隔符；分块避开占位符边界；空白输入不发请求。
- KISS Translator：src/apis/trans.js 定义输入占位符常量（INPUT_PLACE_FROM、TO、TEXT、TONE、TITLE、DESCRIPTION、TO_LANG、FROM_LANG、GLOSSARY、SEGMENTS、SUMMARY、CONTEXT），支持 LINE、XML、JSON 三种批量协议编码 encodePromptSegments，配合 parseCompleteTranslationSegments 容错解析、alignBatchTranslations 对齐数量；还实现流式增量解析与字幕 VTT 对齐。
- retain-PDF：块级契约带 policy 与 provenance，阶段契约固定，适合把“哪些块不翻译”显式声明。
- 差距：RuleBox AI 翻译已有多段批量思路，但可进一步把批量协议容错（未闭合 JSON、Markdown 包裹、编号列表）做成稳定函数并补测试；在线引擎目前没有对 429/5xx 的重试策略。

2.3 PDF 原页覆盖与版式还原

各项目做法：
- retain-PDF：不直接改原 PDF，而是通过 document_schema 与 Typst 中间产物重建版面，块级记录 geometry 与角色，强调可编辑译文与版本对比。
- PDFMathTranslate：doclayout 做版面分析，pdfinterp 与 converter 处理段落和渲染，ultrafast 用启发式跳过重型模型，text_spacing 处理 CJK 与拉丁混排间距。
- BabelDOC：基于中间表示做保留版式翻译，支持双页交替对照。
- RuleBox 现状：src/reader/reader.js 已有原页覆盖模式，包含 #btn-overlay、prefs.overlay、.rb-reader-overlay、canvasInfo.overlayBoxes、estimateOverlayFontSize、fitOverlayBox、syncOverlayUnit、rebuildOverlay、toggleOverlay 等实现；src/core/reader-model.js 管理阅读数据，src/core/pdf-text.js 负责 PDF 文本提取。
- 差距：覆盖层的混排间距、字号下限与行高策略、表格与代码块跳过规则仍可细化；与 retain-PDF 的块角色契约相比，RuleBox 可以增加更明确的块类型判断，减少代码、公式、表格被误翻。

2.4 划词对照交互

各项目做法：
- zotero-pdf-translate：src/modules/reader.ts、shortcuts、popup、menu 把阅读区划词、快捷键、弹窗和菜单分开组织；服务接口以 word 与 sentence 区分查询类型。
- nextai-translator：浏览器划词翻译插件与桌面端共用习惯，强调选中即译。
- FluentRead：整页、悬停、划词三种触发方式，支持仅译文与双语模式。
- 沉浸式翻译与椰子翻译：以低打扰的双语对照阅读为主。
- RuleBox 现状：src/reader/reader.js 提供阅读页划词翻译与批注，src/ui/notebook.js 与 src/core/notebook-bridge.js 负责笔记联动。
- 差距：划词结果可以增加“词典释义 / 整句译文”分区，提供对照样式切换，并让快捷键在阅读页与设置页说明一致。

2.5 标注与图片编辑

各项目做法：
- Compositor：图层、蒙版、剪贴蒙版、调整图层、滤镜图层、图层效果，非破坏性编辑与 GPU 渲染。
- sioyek：学术 PDF 阅读器的跳转、高亮和引用查看交互。
- RuleBox 现状：src/core/annotation-model.js、src/core/reader-store.js 负责批注模型与存储；src/ui/image-viewer.js 负责图片查看；src/core/notebook-store.js、src/core/notebook-export.js 负责笔记存储与导出。
- 差距：图片编辑还缺少图层式非破坏性编辑、完整撤销重做、裁剪旋转和压缩导出；阅读批注可以借鉴 sioyek 的跳转与定位体验。

2.6 术语表与缓存策略

各项目做法：
- BabelDOC glossary.py：CSV 三列导入、目标语言过滤、源词小写与空白归一化、去重、可选常见拼写投票、最长匹配优先、Hyperscan 批量预编译。
- KISS Translator trans.js：mergedGlossary = {...parseAITerms(aiTerms), ...glossary}，用户术语覆盖 AI 自动术语，再注入提示词；配套有 index.dictCache.test.js、index.translateCache.test.js 等测试。
- PDFMathTranslate cache.py：缓存键包含引擎名、参数 JSON、原文；参数递归排序保证键稳定；SQLite 唯一约束冲突替换；数据库文件版本化。
- RuleBox 现状：src/core/translate.js 的 normalizeGlossary 已清洗术语（去控制字符、限制长度与条数、防止拼成指令），并在 AI 精翻提示词中注入；本地翻译有 translatorCache 缓存翻译器实例；设置页支持本地凭据与配置导出剔除密钥。
- 差距：缺少持久化翻译结果缓存、术语表导入导出与语言过滤、用户术语与自动术语的优先级规则、长文本匹配测试。

三、清单外同类项目横向对比

3.1 项目清单

1. read-frog（mengxi-ream/read-frog）
仓库地址：https://github.com/mengxi-ream/read-frog
许可证：GPL-3.0
语言与规模：TypeScript，WXT 浏览器扩展，stars 10719，最近推送 2026-12-15，主页 https://www.readfrog.app
定位：AI 语言学习与沉浸式翻译替代，包含双语字幕、Anki 等方向。
可借鉴：浏览器扩展的主题化交互、双语字幕与学习辅助结合。
限制：GPL-3.0，只借鉴产品思路。

2. KISS Translator（fishjar/kiss-translator）
仓库地址：https://github.com/fishjar/kiss-translator
许可证：GPL-3.0
语言与规模：JavaScript，stars 13752，默认分支 dev，最近推送 2026-12-12
核心代码位置：
- src/apis/trans.js：批量翻译、协议编码、流式解析、字幕对齐
- src/apis/index.js、history.js、baidu.js、deepl.js、opencode.js、vision.js、zdic.js
- src/builtin-plugins/：definitions.js、fields.js、index.js、presets.js、messages.js、requests、responses、streamResponses、credentials.js、capabilities.js、discovery.js、languageMappings.js、openai-compat.js、chat.js、claude.js、gemini.js、openai.js、google.js、deepl.js、deepl-free.js、baidu.js、microsoft.js、cloudflare.js、ollama.js、local.js 等
- src/background.js、src/subtitle/vtt.js
- 测试：trans.batchLine.test.js、trans.dict.test.js、trans.explicitPrompts.test.js、trans.subtitle.test.js、index.dictCache.test.js、index.translateCache.test.js、index.batchCancellation.test.js、index.openaiXml.test.js 等
实现重点：
- 提示词占位符统一常量，支持 LINE、XML、JSON 三种批量协议。
- parseCompleteTranslationSegments 针对模型输出混杂 Markdown、未闭合 JSON、XML、数字列表、无规换行做纠错解析；alignBatchTranslations 处理批量结果数量不对齐。
- mergedGlossary 合并 AI 术语与用户术语；流式解析覆盖 JSON、字幕与实时格式；有批量取消与缓存测试。
可借鉴：批量协议与容错解析、术语合并优先级、流式解析与取消机制、对应测试写法。
限制：GPL-3.0，不复制代码。

3. FluentRead（FluentRead/FluentRead）
仓库地址：https://github.com/FluentRead/FluentRead
许可证：GPL-3.0
语言与规模：TypeScript，stars 11463，最近推送 2026-12-15
定位：开源浏览器双语翻译插件，支持 20+ 翻译引擎与 AI 大模型、整页/悬停/划词翻译、仅译文/双语模式。原 Bistutu/FluentRead 已迁移到该组织。
可借鉴：触发方式分层与对照显示模式。
限制：GPL-3.0，不复制代码。

4. pot-desktop（pot-app/pot-desktop）
仓库地址：https://github.com/pot-app/pot-desktop
许可证：GPL-3.0
语言与规模：Tauri + JavaScript，stars 19295，最近推送 2026-07-04，仓库已标记 archived
定位：跨平台划词翻译和 OCR 软件。
可借鉴：划词与 OCR 的快捷入口设计。
限制：GPL-3.0，且仓库已归档，不适合作为长期依赖参考。

5. sioyek（ahrm/sioyek）
仓库地址：https://github.com/ahrm/sioyek
许可证：GPL-3.0
语言与规模：C，默认分支 development，stars 10087，最近推送 2026-12-10
定位：专注教材与研究论文的 PDF 阅读器。
可借鉴：论文跳转、高亮、引用查看等学术阅读交互。
限制：GPL-3.0，不复制代码。

6. nextai-translator（nextai-translator/nextai-translator）
仓库地址：https://github.com/nextai-translator/nextai-translator
许可证：AGPL-3.0
语言与规模：TypeScript，stars 25132，最近推送 2026-12-12
定位：基于 ChatGPT API 的划词翻译浏览器插件和跨平台桌面应用。原 yetone/openai-translator 已重定向到该组织。
可借鉴：划词即译的交互与多端一致性。
限制：AGPL-3.0，不复制代码。

7. PDFMathTranslate-next（PDFMathTranslate-next/PDFMathTranslate-next）
仓库地址：https://github.com/PDFMathTranslate-next/PDFMathTranslate-next
许可证：AGPL-3.0
语言与规模：Python，stars 3237，最近推送 2026-11-07，主页 https://pdf2zh-next.com
定位：PDFMathTranslate 2.0 线，基于 BabelDOC 的保留版式 PDF 翻译。
可借鉴：BabelDOC 内核与版本演进方式。
限制：AGPL-3.0，不复制代码。

3.2 横向对比表

项目 | 许可证 | 语言 | stars | 定位 | 最适合借鉴 | 主要限制
read-frog | GPL-3.0 | TypeScript | 10719 | AI 语言学习与沉浸式翻译替代 | 扩展交互与字幕学习 | 只借鉴思路
KISS Translator | GPL-3.0 | JavaScript | 13752 | 简约双语对照翻译扩展 | 批量协议、容错解析、术语合并、流式与缓存测试 | 只借鉴思路
FluentRead | GPL-3.0 | TypeScript | 11463 | 开源双语翻译插件 | 触发方式与显示模式 | 只借鉴思路
pot-desktop | GPL-3.0 | Tauri/JS | 19295 | 跨平台划词翻译与 OCR | 快捷入口 | 已归档
sioyek | GPL-3.0 | C | 10087 | 学术 PDF 阅读器 | 论文阅读交互 | 只借鉴思路
nextai-translator | AGPL-3.0 | TypeScript | 25132 | ChatGPT 划词翻译 | 划词即译体验 | 只借鉴思路
PDFMathTranslate-next | AGPL-3.0 | Python | 3237 | 保留版式 PDF 翻译 2.0 | 中间表示与内核演进 | 只借鉴思路

四、RuleBox 现有实现对照

4.1 翻译链路
- src/core/translate-providers.js：isOnlineProvider、getOnlineProvider、splitOnlineChunks、checkProviderReady、translateOnline、TranslateProviderError。已实现 Google、DeepL、LibreTranslate 统一注册，错误码 config/auth/quota/network/timeout/server/request/empty/response。
- src/core/translate.js：translatorCache 缓存本地翻译器实例；protectMath、restoreMath、placeholderOrder、placeholdersIntact 保护公式占位符；splitText 与 translateChunkSafe 处理长文本与配额超限；translateChunkWithMath 在占位符错乱时按公式分段降级；normalizeGlossary 清洗术语并注入 AI 提示词。
- src/core/defaults.js：DEFAULT_SETTINGS.translate 保存 deeplApiKey、libreUrl、libreApiKey；mergeSettings 限制字段长度，并校验 libreUrl 必须是 http(s) 链接；这些凭据只存本地，导出配置时剔除 Key、保留 libreUrl。
- src/core/storage.js：配置读写与默认值合并。

4.2 阅读与标注链路
- src/reader/reader.js：原页覆盖模式与划词翻译、批注交互，包含 #btn-overlay、prefs.overlay、.rb-reader-overlay、canvasInfo.overlayBoxes、estimateOverlayFontSize、fitOverlayBox、syncOverlayUnit、rebuildOverlay、toggleOverlay。
- src/core/reader-model.js：阅读数据模型。
- src/core/pdf-text.js：PDF 文本提取。
- src/core/annotation-model.js、src/core/reader-store.js：批注模型与阅读数据存储。
- src/ui/notebook.js、src/core/notebook-bridge.js、src/core/notebook-store.js、src/core/notebook-export.js：笔记联动、存储与导出。
- src/ui/image-viewer.js：图片查看。

4.3 v2.11.9 已落地的调研对应项（commit c38c2a7）
- 新增 Google / DeepL / LibreTranslate 在线翻译引擎，统一注册与错误码，对应 zotero-pdf-translate 的服务抽象思路。
- splitOnlineChunks 返回 {text, sep} 且 sep 归属后一块，公式占位符 ⟦M1⟧ 保护与空白输入不发请求，对应 PDFMathTranslate 的占位符与分段思路。
- 设置页新增在线翻译配置，密钥只存本地、导出剔除 Key，保留 libreUrl，对应各项目的凭据隔离实践。
- 阅读页新增原页覆盖译文模式（#btn-overlay 与 overlay 相关函数），对应 retain-PDF、PDFMathTranslate、沉浸式翻译的对照与覆盖思路。
- 测试覆盖新增在线引擎、错误码、分块与占位符、覆盖层相关用例；调研时 npm test 为 node --test "tests/*.test.mjs"，当时 132 项通过。

五、按优先级排序的 RuleBox 改进清单

说明：以下为待决策清单，尚未改动代码；每项都标注了现状、借鉴来源、涉及文件、风险与许可证边界。确定优先级后应逐项确认再实现。

P1 级（直接提升翻译可靠性与可维护性）

1. 在线翻译结果缓存与参数化缓存键
现状：本地翻译只缓存翻译器实例，没有缓存原文到译文的结果；在线翻译每次重新请求。
借鉴：PDFMathTranslate 的 TranslationCache 唯一键（引擎、参数 JSON、原文）、参数递归排序、SQLite 版本化；KISS Translator 的 translateCache 测试思路。
改动方向：在 src/core/translate-providers.js 或 src/core/translate.js 增加轻量结果缓存，键包含 provider、source/target、model、prompt 或 glossary 版本、原文摘要；缓存只存本地、设条数与过期上限、提供清理入口，不进入导出。
风险与边界：涉及本地缓存键与默认配置时需要先确认是否已有可用存储键，遵守“不随便新开字段/接口”原则；缓存原文可能包含敏感内容，必须本地存储且可清理。
许可证：只借鉴思路，AGPL/GPL 代码不复制。

2. 术语表能力升级
现状：normalizeGlossary 只做清洗并注入 AI 提示词，缺少导入导出、目标语言过滤和匹配优先级。
借鉴：BabelDOC glossary.py 的 CSV 导入导出、目标语言过滤、归一化去重、最长匹配优先；KISS Translator 的 mergedGlossary 用户术语覆盖自动术语。
改动方向：支持 CSV 导入导出（source,target,tgt_lng 结构可做兼容映射），在 AI 提示词注入前按目标语言过滤、按源词长度降序匹配、用户术语优先；继续复用 normalizeGlossary 做安全清洗；示例和文档只使用通用占位，不写真实企业或个人术语。
涉及文件：src/core/translate.js、src/core/defaults.js、src/ui/options.js、src/options/options.html、tests/translate*.test.mjs。
风险与边界：CSV 解析需防超大文件与恶意内容；术语表导入导出不得包含密钥；GPL/AGPL 代码不复制。

3. 在线引擎能力声明与重试策略
现状：translate-providers.js 已有 needsKey、needsUrl 与错误码，但没有按引擎的能力描述与统一重试退避。
借鉴：zotero-pdf-translate 的 TranslateService 接口（type、secretValidator、config、requireExternalConfig）；PDFMathTranslate 对 RateLimitError 的指数退避。
改动方向：在现有注册表补充能力字段（如是否支持短词、是否支持术语、最大文本长度），增加 429/5xx/网络错误的有限次指数退避，保持 TranslateProviderError 错误码不变；配置校验继续集中在 checkProviderReady，避免各调用点重复判断。
涉及文件：src/core/translate-providers.js、src/core/defaults.js、src/ui/options.js、tests/translate-providers.test.mjs。
风险与边界：重试需尊重用户取消信号，避免重复扣费或刷额度；需要给重试设置总超时并保持日志脱敏。

P2 级（提升译文质量与阅读体验）

4. AI 批量翻译协议与容错解析
现状：AI 翻译已有多段处理思路，但批量输出容错和数量对齐还可加强。
借鉴：KISS Translator 的 LINE/XML/JSON 批量协议、encodePromptSegments、parseCompleteTranslationSegments、alignBatchTranslations；RuleBox 自己的 protectMath 与 splitOnlineChunks。
改动方向：把批量编码与解析抽成无 DOM 纯函数，处理 Markdown 代码块包裹、未闭合 JSON、编号列表、段落缺失等异常；数量不一致时回退逐段翻译；复用占位符完整性校验。
涉及文件：src/core/translate.js、tests/translate*.test.mjs。
风险与边界：不引入第三方解析库，保持无构建无依赖；提示词与术语仍走现有 normalizeGlossary。

5. 原页覆盖排版细化
现状：已有 estimateOverlayFontSize、fitOverlayBox、syncOverlayUnit、rebuildOverlay 等能力。
借鉴：PDFMathTranslate text_spacing.py 的 CJK 与拉丁字母间距规则；retain-PDF 的块角色区分（正文、标题、代码、表格、公式）；BabelDOC 的中间表示思路。
改动方向：用纯 JavaScript 实现可选的 CJK/拉丁混排间距，细化字号下限与行高，标记代码块、表格和公式块避免误翻；保持覆盖层不溢出、不遮挡阅读工具。
涉及文件：src/reader/reader.js、src/reader/reader.css、src/core/reader-model.js、tests/reader.test.mjs。
风险与边界：只借鉴算法思想，不复制 AGPL 代码；修改后需在三端尺寸下检查防穿模与返回/关闭入口。

6. 划词对照与词典分区
现状：阅读页已有划词翻译与批注联动。
借鉴：zotero-pdf-translate 的 word/sentence 服务类型区分与阅读器模块拆分；nextai-translator 的划词即译；沉浸式翻译与椰子翻译的低打扰双语展示。
改动方向：划词结果区分短词释义与整句译文，提供对照展示与关闭入口，保持工具条在小屏不溢出；快捷键说明统一到设置页。
涉及文件：src/reader/reader.js、src/reader/reader.css、src/core/translate-providers.js。
风险与边界：新增外部调用仍须遵循用户显式选择在线引擎才外发文本的原则。

P3 级（体验增强，按需推进）

7. 图片与标注的非破坏性编辑
现状：src/ui/image-viewer.js 提供图片查看，批注与笔记已有独立存储。
借鉴：Compositor 的图层、蒙版、调整层、滤镜层与撤销重做思路；sioyek 的高亮与定位交互。
改动方向：先做撤销重做、裁剪旋转、压缩导出与标注层开关；如果后续做图层，需要先评估现有 annotation-model.js 与 reader-store.js 的数据结构，避免重复造模型。
风险与边界：MIT 项目可参考但当前不复制代码；图片导出前清理临时数据，不能把密钥或配置写进导出文件。

8. 学术阅读辅助
借鉴：sioyek 的论文跳转、高亮、引用查看。
改动方向：先评估 src/core/pdf-text.js 与阅读页现有跳转能力，避免重复实现。
风险与边界：GPL-3.0，仅借鉴交互。

9. 外部闭源服务边界
现状：RuleBox 默认本地阅读与翻译，在线翻译只在用户明确切换引擎时使用。
结论：Doc2X、MedPeer、沉浸式翻译、UPDF、椰子翻译均为闭源产品或服务，不引入其代码、不默认上传文档；如果未来增加外部 OCR 或解析适配器，必须是可选配置、说明外发范围、密钥本地保存、日志脱敏。

六、许可证与合规边界汇总

许可证 | 项目 | RuleBox 处理方式
MIT | retain-PDF、pdfdeal、Compositor | 可参考与复用，需保留许可声明；当前未复制代码
AGPL-3.0 | zotero-pdf-translate、PDFMathTranslate、PDFMathTranslate-next、BabelDOC、nextai-translator | 只借鉴接口、算法和测试思路，不复制代码
GPL-3.0 | read-frog、KISS Translator、FluentRead、pot-desktop、sioyek | 只借鉴思路，不复制代码
Other/NOASSERTION | zotero/zotero | 不引用代码，后续如需要先核对许可证原文
闭源商业 | MedPeer、沉浸式翻译、UPDF、椰子翻译、Doc2X 核心服务 | 仅观察产品能力与交互，不使用其代码、数据或服务

七、调研方法与未决项

核验方法：
- 仓库元数据通过 https://api.github.com/repos/{owner}/{repo} 查询，源码原文通过 https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{path} 读取。
- 已核验的源码文件包括：zotero-pdf-translate 的 src/modules/services/base.ts；PDFMathTranslate 的 pdf2zh/translator.py、pdf2zh/cache.py、pdf2zh/text_spacing.py；BabelDOC 的 babeldoc/glossary.py；KISS Translator 的 src/apis/trans.js；retain-PDF 的 backend/README.md 与 backend/pipeline/README.md；Compositor 的 README.md。
- 已核验的目录清单包括：zotero-pdf-translate 的 src/modules/services/、BabelDOC 的 babeldoc/、PDFMathTranslate 的 pdf2zh/、pdfdeal 的 src/pdfdeal/、KISS Translator 的 src/apis/ 与 src/builtin-plugins/。

未决项与说明：
- PDFMathTranslate/BabelDOC 的早期错误路径已更正为 funstory-ai/BabelDOC；yetone/openai-translator 已重定向为 nextai-translator/nextai-translator，许可证确认为 AGPL-3.0。
- UPDF、MedPeer、椰子翻译未发现公开源码仓库，结论基于产品官网、应用商店页面与公开报道；沉浸式翻译 GitHub 仓库仅保留发布与 Issue 用途，旧开源项目已归档。
- GitHub API 在本次调研后段触发匿名速率限制，read-frog 的深层目录未全部展开；其定位与许可证已确认，后续需要具体模块时再单独读取。
- zotero/zotero 的许可证字段为 Other/NOASSERTION，后续如果要参考其阅读器或批注模块，必须先核对仓库 LICENSE 原文。
- 本报告所有改进项均为建议，尚未实施；实施时按开发纪律先查现有实现，再补测试、做安全检查和回归验证。
