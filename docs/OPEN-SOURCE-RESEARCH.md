# 开源项目深度调研报告（RuleBox 翻译与阅读方向）

调研日期：2026-12-16（本轮按《开源项目深度调研》规则重新执行，替代第一轮仅看 README/部分源码的结论）

说明：本报告记录的是实际克隆、逐文件阅读、查 issue/发布说明后能核验的事实。许可证边界单独标注：AGPL-3.0 / GPL-3.0 项目只借鉴设计思想与交互，不复制代码；MIT 项目可在保留版权与许可声明的前提下参考实现；闭源产品只观察公开能力。

## 一、本轮核验方式与证据来源

1. 仓库身份核实：通过 GitHub API `repos/{owner}/{repo}` 读取 full_name、license、stars、archived、default_branch、pushed_at；许可证以本地克隆的 `LICENSE` 原文再次核对。
2. 源码获取：使用 `git clone --depth 1` 克隆到临时目录 `本机临时目录`（调研结束后已删除），`PDFMathTranslate` 直连克隆报 `RPC failed; curl 35 Recv failure: Connection was reset`，改用 `https://codeload.github.com/PDFMathTranslate/PDFMathTranslate/zip/refs/heads/main` 下载 zip 解压成功。
3. issue 证据：通过 GitHub API 拉取 6 个核心项目按评论数排序的 issue 列表保存为 JSON，并逐个读取关键 issue 正文与评论。
4. 发布说明：拉取 BabelDOC、PDFMathTranslate、zotero-pdf-translate 的 releases。
5. 已知受阻与未覆盖范围：
   - GitHub 匿名 API 限流 60 次/小时，本轮配额用完后无法继续拉取额外仓库元数据与 issue 评论。
   - WebFetch 输出超过约 15.6KB 会截断，完整目录树改用本地克隆后枚举文件。
   - Compositor（Swift 图像编辑器）、read-frog、FluentRead、sioyek、nextai-translator、pot-desktop、PDFMathTranslate-next 本轮未重新克隆逐文件展开，仍沿用第一轮元数据与 README 观察，报告中会明确标注。
   - 大型仓库并非每个文件都逐行读完：zotero-pdf-translate 的 45 个服务文件只精读了通用框架与 GPT/Claude 关键实现；kiss-translator 精读了翻译协议、流式解析、术语保护、队列与缓存核心；retain-pdf 仓库约 12015 个文件，精读了架构说明、翻译/排版规划文档与关键契约，没有逐行展开全部 Rust 渲染引擎源码；PDFMathTranslate 精读了 translator.py、converter.py、config.py、cache.py、text_spacing.py、pdf2zh.py 及 high_level/ocr/doclayout 的关键流程。

## 二、PDFMathTranslate（AGPL-3.0，39065 stars）

### 2.1 身份与版本

- 仓库：`PDFMathTranslate/PDFMathTranslate`，Python，默认分支 main，未归档，最新 release 为 `v1.9.11`（2025-07-11）。
- v1.9.11 release notes 明确提到 `doc (issue): redirect to new repo`（#983），说明项目已出现后续演进仓库（PDFMathTranslate-next，AGPL-3.0，官网 pdf2zh-next.com）。
- 许可证：AGPL-3.0。只能借鉴算法与设计，不能把代码搬进 RuleBox。

### 2.2 逐文件阅读摘要

- `pdf2zh/translator.py`（约 1056 行）
  - `BaseTranslator`（L40）：统一 `lang_map` 归一化语言码；用 `TranslationCache(self.name, {"lang_in","lang_out","model"})` 包装缓存；`translate()` 先查缓存再调用 `do_translate()` 写缓存；`add_cache_impact_parameters(k,v)` 把 temperature、stop、max_tokens、prompt、thinking、reasoning 等纳入缓存键，避免不同参数共用错误缓存。
  - 占位符设计：`get_rich_text_left_placeholder(id)` / `get_rich_text_right_placeholder(id)` 生成 `<b{id}>` / `</b{id}>` 一类强特征富文本标记；`get_formular_placeholder` 生成公式占位符；默认提示词要求保留占位符与公式。
  - OpenAI 类翻译器：对 `openai.RateLimitError` 使用 tenacity 指数退避；带 `ThinkFilterRegex` 过滤推理模型输出的思考内容。
  - 具体引擎实现都在同一文件：Google（L180 附近把文本直接截断到 `text[:5000]`）、Bing（L212 直接 `text[:1000]`）、DeepL、DeepLX（L280 `verify=False` 关闭 TLS 校验，token 放在 URL 参数）、Ollama、Xinference、Zhipu、AnythingLLM 等。
  - 明确存在的实现缺陷（不可照搬）：
    - `XinferenceTranslator` L366-L372：`self.prompt()` 返回单元素列表，却访问 `xf_prompt[1]["content"]`，必然 `IndexError`，被外层异常吞掉后表现为翻译失败。
    - `ZhipuTranslator`（L580 继承 OpenAITranslator）在 `BadRequestError` 分支里引用了可能尚未赋值的 `response`，异常路径会再抛 `UnboundLocalError`。
    - `AnythingLLMTranslator`（L799）构造父类时把源语言与目标语言顺序传反。
    - DeepLX 关闭证书校验并把 token 放查询串，会被日志/代理记录，安全上不应模仿。
- `pdf2zh/converter.py`
  - `TranslateConverter(PDFConverterEx)`（L134）在 `receive_layout`（L175）中遍历 PDF 排版元素，用 `vflag(font, char)`（L197）按字体名、Unicode 类别、希腊字母、上标字号比例等启发式判断公式/角标。
  - 公式与行内特殊片段被收集成 `v{id}` 占位符并记录纵向偏移 `vfix`（L184、L278-L343），拼回时还原位置。
  - 段落重排：先用字符宽度模拟折行，再按盒高逐步缩小行高/字号（默认行高往下以约 0.05 步长逼近），避免译文溢出原框。这个“逐字符量宽 + 逐步收行高”的思路对 RuleBox 原页覆盖模式的适配有参考价值。
- `pdf2zh/cache.py`
  - peewee + SQLite，数据库 `cache.v1.db`；开启 WAL、`busy_timeout=1000`；唯一约束 `(translate_engine, translate_engine_params, original_text)` 使用 `ON CONFLICT REPLACE`；参数序列化前递归排序字典键，保证缓存键稳定。
- `pdf2zh/text_spacing.py`
  - `_script(char)` 用 `unicodedata.name` 判断拉丁/中日韩文字；`add_cjk_latin_spacing(text)` 在拉丁字母与 CJK 字母相邻处补空格，保留标点、数字和占位符；组合音标（Unicode category M）跟随基字符不拆开。
- `pdf2zh/high_level.py`、`pdf2zh.py`、`ocr.py`、`doclayout.py`
  - 高层入口 `translate()` / `translate_stream()` / `translate_patch()` 组织“解析 PDF → 版面分析（可选 OCR/文档模型）→ 逐页翻译 → 写单语/双语 PDF”的流水线；扫描件依赖 OCR 模式；支持页范围过滤、线程数、忽略缓存等参数。
- `pdf2zh/config.py`
  - 配置与 API Key 保存在本地配置文件（用户目录下），支持环境变量覆盖；Key 以明文形式写入用户本地文件，没有系统级加密。RuleBox 侧必须保持 Key 只在本地存储、导出不包含 Key。
- 其他目录：`docs/`（多语言说明与截图）、`web/`（Gradio 演示/界面）、`tests/`（少量单元测试）、脚本与 Docker/打包配置。

### 2.3 issue 与已知踩坑

- #19（31 评论，开放）：翻译扫描档存在重影，后演进为支持扫描件 OCR。说明“原页叠加译文”在扫描件/双栏 PDF 上容易出现残影与定位偏移。
- #217（20 评论，开放）：数学公式无法翻译/还原，说明启发式公式识别存在边界情况。
- #11（37 评论）：`KeyError: 'china-ss'` 一类语言码映射问题，提示语言码归一化必须集中管理。
- #12（19 评论）：Windows 下 SSL 证书校验失败，反证 DeepLX 示例里关闭校验只是绕过而非解决。
- #488（25 评论）：`invalid syntax (<string>, line 0)`，与生成内容/解析容错有关。

### 2.4 可借鉴与不可照搬

- 可借鉴：
  - 缓存键把影响翻译结果的参数（模型、提示词、温度等）全部纳入并排序序列化。
  - 占位符采用强特征标记，且公式占位符与富文本标记分开管理。
  - 段落适配时同时调整行高与字号，而不是只缩字号。
  - 中西文之间自动补空格（可作为可选排版增强）。
- 不可照搬：AGPL 代码、`verify=False`、URL 传 token、静默截断文本、缺陷翻译器实现。

## 三、BabelDOC（AGPL-3.0，funstory-ai/BabelDOC，约 9970 stars）

### 3.1 身份与版本

- 仓库：`funstory-ai/BabelDOC`（注意不是 `PDFMathTranslate/BabelDOC`，该路径不存在），Python + Rust，官网 funstory-ai.github.io/BabelDOC/，许可证 AGPL-3.0。
- 发布：v0.8.2（2026-12-08）重点是把 SQLite 翻译缓存改为“首次读写时才初始化”，避免导入模块就创建 `cache.v1.db`；v0.8.1 修正 Intel macOS Python 3.14 的 onnxruntime 打包问题。

### 3.2 逐文件阅读摘要

- `babeldoc/translator/translator.py`
  - `RateLimiter`（L28）：基于单调时钟的漏桶限速，默认全局 5 QPS，允许每次调用覆盖参数。
  - `BaseTranslator`（L79）：`add_cache_impact_parameters` 把 temperature、model、prompt、thinking、reasoning 等纳入缓存影响参数；`translate` 先查缓存，未命中调用 `do_translate` 再写缓存。
  - 占位符：除返回给模型的占位符文本外，还返回一条“容错正则”用于事后匹配（例如允许占位符内部出现多余空白）；富文本左右标记用 `<style id='...'>` / `</style>` 这类模型不容易改写的标签。
  - `OpenAITranslator`（L203）：提示词极简，核心是“把下一行当纯文本翻译成目标语言，只输出译文；专有名词、代码、占位符不需要翻译时原样返回；不要解释”；对 `RateLimitError` 指数退避最多约 100 次；捕获内容过滤类 `BadRequestError` 并抛 `ContentFilterError`；记录 prompt cache 命中 token、输出 token 等用量。
  - 代码里存在不可达语句（`return result_text` 前已有 return，约 L368 附近），属于维护遗留，不照搬。
- `babeldoc/translator/cache.py`
  - 与 PDFMathTranslate 同源但更稳：`get/set` 容忍 `database is locked` 并忽略缓存写入错误；以 0.1% 概率触发非阻塞清理，只保留最新 5 万条；缓存文件名带版本 `cache.v1.db`，没有迁移逻辑。
- `babeldoc/translator/glossary.py`
  - `GlossaryEntry(source,target,target_language)`；`_normalize_source` 小写 + 空白折叠；同名术语按出现频次投票选源拼写；`from_csv` 读取 `source,target,tgt_lng` 并按目标语言过滤；`_build_regex_and_lookup` 按长度降序匹配，条目超过 2 万时分块建 Hyperscan 正则，CASELESS + SINGLEMATCH。
- `babeldoc/format/pdf/document_il/utils/formular_helper.py`
  - 同时维护 broad 与 precise 两套字体名正则，并带明确排除表。原因是一味用 `Arial|Times|Calibri` 这类宽匹配会把正文误判为公式；把“疑似字体”和“精确字体”拆开，是踩过误判坑后的折中设计。
- `babeldoc/tools/italic_assistance.py`
  - 用于调试斜体识别的小工具，文件后半段存在无用代码与重复 argparse 调用，属于研究脚本质量。
- `rust/pipeline_stages/src/translation/llm_only.rs`
  - 批次规划：把跨页的最后一段与下一页第一段配对、跨栏相邻段配对；每批约 200 token/最多 5 段，尽量保留上下文连续性。
  - 提示词要求模型输出严格 JSON 数组，元素含 `id` 与 `output`，长度必须与输入一致；附术语表与“最近标题 + 首标题”作为上下文提示。
  - 译文质量校验（非常值得借鉴）：
    - 非法/缺失 id：负数下标、重复 id 必须拒绝；注释里记录了 H8 负下标别名 bug。
    - 去重时后写覆盖先写；数组长度不一致则整批回退为逐段翻译。
    - 译文与原文完全相同且原文 token 数大于约 10 时判定可疑并回退。
    - 输出/输入 token 比例必须在约 0.3 到 3.0 之间。
    - 输入超过约 20 token 时，用编辑距离检查“改动过小”（距离不大于 4）并回退。
  - 过滤规则：纯数字、纯占位符、CID 控制符、不可见元数据、过短文本不送翻译，避免浪费与误翻。
- `rust/pipeline_stages/src/translation/python_semantics.rs`
  - `clean_json_output` 会剥离 Markdown 代码围栏、清理前后杂讯；`collapse_punctuation` 合并重复标点；Levenshtein 距离带最大阈值提前退出。
- `rust/pipeline_stages/src/stages/typesetting.rs`
  - 行宽适配从 scale=1 逐步降到 0.1，必要时检测与邻近段落/底部空白的冲突再扩框；CJK 行距约 1.5、英文约 1.3；带避头尾/标点挤压规则、多语言字体回退；溢出时丢弃溢出行的策略有争议但注释明确。
- 其他：`rust/` 已承担大量流水线与排版，Python 侧主要保留翻译器抽象与工具；`docs/` 与发布说明较完整。

### 3.3 issue 与已知踩坑

- #23（Bug: Bad Case from GitHub downstream project）：维护者汇总下游实际 bad case，包含首字下沉、文字重叠、图片变黑、图表文字消失、行号被误处理等。
- #331（big pdf output file lost / part file missing after translation）：大文件中途失败导致输出不完整。
- #339（出现在最后一个段落翻译中卡住的情况）：批次末尾卡死，说明并发/队列收尾必须有超时与终态。
- #337、#536 等反映混排、部分文本丢失，属于版面重排与占位符一致性问题的典型表现。

### 3.4 可借鉴与不可照搬

- 可借鉴（仅思想）：
  - LLM 批次输出的多层质量闸门（id 合法性、长度一致、比例、编辑距离、原样未改）。
  - 占位符匹配容错正则（允许模型插入空白），而不是要求字节级完全一致。
  - 术语表按目标语言过滤、按长度降序匹配、分块建正则。
  - 精确/宽泛两套公式字体规则 + 排除表。
  - 极简翻译提示词，减少模型解释性输出。
- 不可照搬：AGPL 源码、Rust 排版实现细节；`cache.v1.db` 无迁移方案的问题也应避免。

## 四、zotero-pdf-translate（AGPL-3.0，windingwind/zotero-pdf-translate）

### 4.1 身份与版本

- 仓库：`windingwind/zotero-pdf-translate`，TypeScript，AGPL-3.0，约 12452 stars。
- 发布：v2.5.0-beta.2（2026-11-13）加入 GPT 自定义请求头（#1488）、WordsTalk 学术翻译服务（#1493），修复空翻译结果（#1494）、收紧自动语言推断（#1492）；v2.5.0-beta.1 修复 Claude 已废弃 temperature 的参数发送（#1499）、替换 Zotero 11 移除的 ownerGlobal（#1486）。

### 4.2 逐文件阅读摘要

- `src/modules/services/base.ts`
  - `TranslateService` 接口定义统一服务契约：`id/name/type("word"|"sentence")/helpUrl/defaultSecret/secretValidator/translate/config/requireExternalConfig`；翻译器必须写 `data.result`，失败抛错。`src/modules/services/` 下有约 45 个服务文件，覆盖 GPT、Claude、Gemini、DeepL、Google、Bing、LibreTranslate、Sentence 等。
- `src/utils/llmPrompt.ts`
  - `buildPromptParts` 按 `${sourceText}` 切分用户配置的提示词，拆成 system 与 user 两部分；若用户没有配置则回退内置提示词；论文上下文（标题等）注入 system。
- `src/utils/thinkingParams.ts`
  - 按厂商/模型方言生成思考参数（如 Anthropic thinking、Gemini thinkingConfig、OpenAI reasoning 等），只在实际匹配的端点发送，避免严格服务因不认识参数直接 400。
- `src/modules/services/gpt.ts`（约 614 行）
  - 区分 Chat Completions、OpenAI Responses API、Anthropic 三种响应形态；SSE 流式解析分别处理 `data:` 行与 `event:` 行；Responses API 和 Anthropic 需要缓冲跨 chunk 的半截 JSON（issue #1304 的修复点，流式解析必须按行缓冲而不是直接 `JSON.parse(chunk)`）。
  - `stripThinkingTags` 清除模型思考标签；流式超时在收到数据时重置；非流式与流式分别解析；默认参数与自定义参数合并时过滤掉已定义参数，避免重复；自定义参数里显式过滤 thinking 相关键。
  - 空结果视为失败（对应 #1494），错误信息会脱敏 token。
- `src/network.ts`、`src/utils/request.ts`
  - 统一请求封装、SSE 行缓冲、超时处理、错误信息处理。
- `src/modules/views/`、`reader.ts`、`tabpanel.ts`
  - PDF 阅读器取词/划词翻译、侧栏任务队列与展示；支持把翻译写入标注评论等交互。
- `src/utils/crypto.ts`、`secret.ts`
  - 本地保存密钥的编解码与校验封装，密钥不会发往前端日志。

### 4.3 issue 与已知踩坑

- #1196（25 评论）：选中内容不翻译，反而显示翻译前的内容，典型的状态/竞态与结果覆盖问题。
- #401（24 评论）：所有标签页的翻译都跑到第一个标签页，典型的多标签页共享队列/结果未按 tab 隔离。
- #928：拼接翻译无效，提示批量拼接协议需要可校验的分隔与解析。
- #705 侧栏不显示、#230 谷歌 API 中国区不可用、#1259 标注同时写入条目窗格引起用户不满，说明功能默认行为与权限/隐私边界要谨慎。

### 4.4 可借鉴与不可照搬

- 可借鉴：
  - 服务接口单一定义 + 统一契约（RuleBox 可继续完善 provider registry 的 `type/helpUrl/validate/config` 字段）。
  - SSE 行缓冲与半截 JSON 处理、超时随数据重置。
  - 参数方言隔离（不同端点只发它认识的参数）。
  - 空译文视为失败、错误脱敏。
  - 多标签/多任务结果必须带任务归属，不能共享一个全局最新结果。
- 不可照搬：AGPL 代码；Zotero 特有的 UI 集成实现。

## 五、kiss-translator（GPL-3.0，fishjar/kiss-translator）

### 5.1 身份与文件

- 仓库：`fishjar/kiss-translator`，GPL-3.0（注意是 GPL 不是 AGPL），浏览器扩展，源码在 `src/`。
- 核心文件：`src/apis/trans.js`（约 1715 行）、`src/apis/index.js`（约 1263 行）、`src/libs/terminology.js`、`src/libs/batchQueue.js`、翻译缓存与提示词相关工具。

### 5.2 逐文件阅读摘要

- `src/apis/trans.js`
  - 提示词协议：`PROMPT_PROTOCOL_LINE/XML/JSON`，输入占位符常量包括 `INPUT_PLACE_FROM/TO/TEXT/TONE/TITLE/DESCRIPTION/TO_LANG/FROM_LANG/GLOSSARY/SEGMENTS/SUMMARY/CONTEXT`。
  - `encodePromptSegments(texts, protocol)` 负责把多段文本编码进请求；`mergedGlossary = {...parseAITerms(aiTerms), ...glossary}`。
  - `parseCompleteTranslationSegments(content,{protocol})`：处理 Markdown 围栏、未闭合 JSON、XML、数字列表、无规则换行纠错；注释明确记录这些容错来自实际服务返回。
  - `alignBatchTranslations(items, totalCount)`（L334）：按 id 对齐译文，拒绝负数、越界、重复 id，重复时保留首个，缺项为 null。
  - 流式解析：`parseStreamingSegments` / `createStreamingJsonParser` / `createStreamingSubtitleParser` / `createRealtimeStreamParser` / `detectStreamFormat` / `createSubtitleIndexAligner`；字幕另有 `parseBilingualVtt`。
  - `genTransReq`（L572）、`parseTransRes`（L757）、`handleSubtitle`（L1486）。
  - 关键设计：当协议是 LINE/XML/JSON 且结构化解析失败时，直接返回空数组交给上层回退，而不是猜着拼行号导致错位。
- `src/apis/index.js`
  - 请求封装 `fetchData`/`fetchStream`；翻译缓存键包含提示词签名、协议版本、术语表、文档上下文摘要等，避免改提示词后命中旧缓存。
  - 术语“保护后再还原”流程：先把术语替换成 `__KISS_TERM_0__` 这类占位，让模型原样保留，再还原；保护期间关闭流式输出，防止半截占位符泄露给用户。
- `src/libs/terminology.js`
  - `acceptsTermBoundary`（L72）：拉丁词边界检查，结合字母、组合符号、数字、下划线，避免把 `AI` 匹配进 `said` 这类词内部。
  - `compileTerminology`（L170）、`protectTerminologyText`（L197）：前缀冲突时在占位符前加下划线，还原正则允许占位符内部被模型插入空格、忽略大小写。
- `src/libs/batchQueue.js`
  - 批次队列把短文本合并请求；每个调用方有独立 AbortController，取消一个请求不影响同批其他调用方；不改变已派发任务的下标映射。

### 5.3 issue 与已知踩坑

- #722（20 评论）：字幕句子未合并，按词级展示，原因是流式/分段解析把词级事件直接渲染。
- #1334（17 评论）：图片翻译不能用，涉及图片替换/OCR 叠加链路。
- #124 展开/隐藏内容无法全面翻译，涉及懒加载页面重新扫描与已缓存状态。
- #710 YouTube 视频翻译卡顿，说明大页面/长字幕的增量渲染与节流不足。

### 5.4 可借鉴与不可照搬

- 可借鉴：
  - 批量对齐严格校验 id，解析失败宁可回退也不猜测。
  - 术语占位符保护 + 容错还原（允许空格、忽略大小写），并在保护期间关闭流式显示。
  - 缓存键纳入提示词签名/术语/上下文版本。
  - 批次队列为每个调用方提供独立取消控制。
- 不可照搬：GPL 源码；具体的提取/流式解析实现。

## 六、pdfdeal（MIT，原 Menghuan1918/pdfdeal，现指向 NoEdgeAI/pdfdeal）

### 6.1 身份与接口

- 远程地址为 `https://github.com/NoEdgeAI/pdfdeal`（克隆后 `remote get-url` 确认），API 查询 `Menghuan1918/pdfdeal` 与 `NoEdgeAI/pdfdeal` 返回同一批 issue，属于仓库转移/重命名后的同一项目。
- MIT License（Copyright (c) 2024 Menghuan1918），主要是 Doc2X 云服务的 Python 客户端封装，不是本地排版引擎。

### 6.2 源码阅读摘要

- `src/pdfdeal/doc2x.py`
  - 全局配置 `Config`（api_key、base_url、输出目录等），默认请求间隔、最大页数拆分（例如超过 1000 页自动拆分）、并发任务数、轮询间隔与重试次数。
  - `parse_pdf` 主链路：检查输入类型 → 按页数拆分 PDF → 创建任务 → 上传文件 → 轮询进度 → 下载结果 → 记录失败文件。
  - 使用模块级全局锁/计数（`limit_lock`、`task_limit_lock` 等）控制并发任务数，并维护全局 `failed_files`。
  - 轮询与重试包在多层装饰器里；`RETRY` 按状态码分类，遇到限流/网络错误按配置重试。
  - 存在拼接/导出方法、V1/V2 接口转换、图片上传等辅助函数。
- `src/pdfdeal/Doc2X/Exception.py`
  - 自定义异常：`APIError`、`RateLimit`、`InvalidKey` 等，错误码与 HTTP 状态映射；`InvalidKey`（ValueError 子类）不应重试，其余限流/网络类错误可重试。
- `src/pdfdeal/Doc2X/ConvertV2.py`
  - V2 上传与结果获取流程，包含错误码检查与分页。
- `src/pdfdeal/Doc2X/ConvertV1.py`
  - 旧版接口，内部与 V2 共享异常处理。

### 6.3 坑与不足（不可照搬）

- 模块级全局锁/计数/`failed_files` 被所有 Doc2X 实例共享，多客户端并发时会相互干扰，甚至在异步并发下发生计数错乱；应改为实例级状态或显式上下文。
- 成功与失败结果都往同一个 `failed_files` 追加，且失败项字段结构不统一（路径为空字符串），后续清理/重试易误判。
- 每次调用内部临时创建 `asyncio.Lock()` 保护 CSV 追加、写导出历史，并不能真正跨调用互斥，可能并发写坏文件。
- `full_speed` 模式直接改 `self.request_interval`、`self.max_time`、`self.retry_time`，副作用大，不适合复用实例。
- `for fmt in output_formats: fmt = OutputFormat(fmt)` 只是构造校验，没有写回列表，属于无效赋值；`nomal_retry` 拼写错误说明重试策略命名与实现需要测试覆盖。
- 重试装饰器内部捕获 `RetryError` 后又重新尝试，可能形成双层重试，次数与延迟失控。
- `parse_pdf` 失败路径曾用“按最坏页数模拟容量”来归还并发额度，属于易错补偿逻辑。

### 6.4 issue 与可借鉴

- #8：全图片 PDF / 盖章文件识别选型问题；#34 图像渲染失败；#56 对照翻译接入问题；#57 `$$` 公式支持；#53 上传文件夹组织。
- 可借鉴：按页数自动拆分大文件的阈值思路；异常分类驱动重试（鉴权失败不重试、限流退避）；下载结果落盘命名与失败记录要结构化。
- 结论：pdfdeal 只有 MIT 许可证允许参考，但工程质量不足，只吸收“异常分类 + 页数拆分 + 任务轮询可观测”的骨架思路，不复制它的全局状态实现。

## 七、retain-pdf（MIT，wxyhgk/retain-pdf）

### 7.1 身份与架构

- 仓库：`wxyhgk/retain-pdf`（克隆 remote 确认），MIT License（Copyright (c) 2026 RetainPDF contributors），Python + Rust + Typst，约 12015 个文件。
- 文档非常完整，`docs/` 下有 API、ADR、产品规划与大量复盘文档；`backend/` 包含 `retainpdf_pipeline`、`retainpdf_translation`、`retainpdf-rendering` 等包，翻译提示词在独立包 `prompts/`，渲染支持 Typst 与后续的 rpr 引擎。
- 主链路：PDF → OCR/版面解析 → `document_schema`（块契约：geometry/content/layout_role/semantic_role/structure_role/policy/provenance）→ 翻译（提交冻结上下文，按块/接续组/按节）→ 排版渲染（Typst/rpr）→ PDF。
- 阶段入口 `normalize.stage.v1`、`translate.stage.v1`、`render.stage.v1`、`book.stage.v1`，由 Rust 通过 `<python> -m retainpdf_pipeline.<stage> --spec ...` 拉起。
- 安全设计：凭据存 `secrets/credentials.json`，不进 SQLite、接口不返回明文；服务默认监听回环，非回环监听拒绝默认开发 Key（文档 `20261024-局域网暴露与占位key.md`）。

### 7.2 关键文档与复盘（逐篇阅读）

- `docs/adr/0002-use-typst-for-overlay-rendering.md`：选择 Typst 做覆盖层排版而不是直接放文本，原因是中英文宽度差、换行、字体、公式与避头尾规则靠浏览器/PDF 原生绘制不可控。
- `docs/api/04-翻译/02-并发与批次.md`：并发、批次大小、失败重试与取消的边界约定。
- `docs/api/04-翻译/03-术语表.md`：术语条目、目标语言过滤、匹配优先级。
- `docs/api/04-翻译/04-上下文术语记忆模式.md`：按上下文记忆术语而非整本书强制同一译法，避免一词多义被错误统一。
- `docs/ops/planning/body-typesetting/20261122-排版细节清单.md`：列出中文排版常见坑，包括“图 2.7”“式(2.21)”被断行、单位和数字被拆、化学键/范围号被拆、段尾孤字、两端对齐、引号混用、字号层级、重叠与避头尾。
- `20261122-断行规则和文字规范化.md`：落地了不可断空格（引用词与编号、数字与单位）、引号/括号规范、行内公式上下标不误加空格；实测引用词拆开从 52 处降到 0、孤字从 71 降到 57。并留下“行内公式导致孤字四分之三残留”的诚实结论。
- `20261122-正文填充策略和加宽策略.md`：用“译文/原文宽度比 ρ”动态决定填充率目标与字号/行高，而不是固定规则；记录了两次被用户否决的方案（行高拉到 1.5-1.8 导致段落呼吸感变差、固定上限导致同页松紧不一），并给出“单行且译文更长时向右加宽 bbox（不越栏、不碰邻居、不出页边）”的策略。
- `docs/ops/planning/reader-redesign/20261128-HTML页照排版结果画-后端需求.md`：指出“每块单独二分找字号、依赖浏览器换行、直接用 OCR 框”会导致同页字号不一致、不能做中文避头尾、框重叠/溢出；改为统一正文字号、逐字符宽度表断行、平衡接续组、公式用 MathJax 等。
- 翻译 Agent 复盘：
  - `20261030-接续组切开落在公式里.md`：跨栏段落切分不能切在公式内部。
  - `20261030-接续组断点和共用缓存.md`：接续组断点与缓存共用策略。
  - `20261031-公式不再判对错.md`：不能靠程序比较公式渲染结果判“翻译对错”，应保护公式原样并人工/模型只看语义；否则误杀正确译文。
  - `20261031-单位指数被当成引用.md`：OCR 把单位指数 `ng mL ^-1` 误判成引用角标 `{{fn:-1}}`，程序要求“脚注标记不能丢”导致整段反复被判失败退回原文；修正为角标只认正整数/列表/范围，且“原文没有可翻译英文词”时原样返回不算失败；还发现切分点把角标挪到另一块后标记表未共享导致 `{{fn:...}}` 泄露。
  - `20261031-提示词缓存与思考档位.md`、`20261120-思考档位.md`：提示词缓存与思考档位的取舍。
  - `20261120-意思闸门.md`：程序只查标记/数字/长度抓不住漏句和语气错；尝试用推测词/否定词计数、短句比例做标记并让审校只看可疑段，但埋错评测显示 Haiku 审校只抓 3-4/10，最终保留按节整页审校+提示标记作为默认。这条对 RuleBox 的启示是“自动质量提示有用，但不能把弱模型的审校当唯一保障”。

### 7.3 issue 与已知踩坑

- #39 翻译后的正文字过于小：自动缩字号/塞框的副作用，读者可读性优先于“塞满原框”。
- #24 render_failed：翻译已部分完成但在排版/渲染/PDF 编译阶段中断，说明阶段结果与失败回滚需要持久化。
- #31 Windows 提示“请先完成首次配置”：首次启动/配置检测交互问题。
- #6 翻译效果不好、#27 希望自定义本地 OCR API。

### 7.4 可借鉴与不可照搬

- 可借鉴：
  - 原页覆盖模式的中文断行规则：引用词与编号、数字与单位之间用不可断空格；避免把范围号/化学键/斜杠拆开。
  - 逐字符宽度表 + 统一页面字号 + 必要时仅小幅缩放；不要每块各缩一个字号。
  - 段尾孤字仅在“不改变行数”时用优化断行重排，否则接受。
  - 公式保护优先于“程序判对错”，公式被判丢时宁可回退原文或分段重译，不能把整段判死。
  - 首页/页脚/参考文献不翻；无可翻英文时原样返回不记失败。
  - 凭据与接口返回隔离、非回环监听拒绝默认 Key。
- 不可照搬：具体 Rust/Typst 实现（MIT 可参考但工程量远超 RuleBox 单扩展）；其多角色审校 Agent 成本高，不适合直接塞进扩展。

## 八、额外项目（第一轮元数据 + 本轮未逐文件展开，如实标注）

| 项目 | 许可证 | 语言 | 观察 | 本轮展开程度 |
|---|---|---|---|---|
| mengxi-ream/read-frog | GPL-3.0 | TypeScript | 沉浸式网页/文章翻译扩展，段落对照与 AI 精读交互 | 未重新克隆，沿用第一轮元数据与 README |
| FluentRead/FluentRead | GPL-3.0 | TypeScript | 浏览器双语网页翻译扩展，划词/整页/输入框翻译 | 未重新克隆 |
| pot-app/pot-desktop | GPL-3.0（已归档） | Rust/TS | 桌面划词翻译与插件体系，2026-07 后归档 | 未重新克隆 |
| ahrm/sioyek | GPL-3.0 | C | 学术 PDF 阅读器，键盘导航、跳转历史、标注 | 未重新克隆 |
| nextai-translator/nextai-translator | AGPL-3.0 | TS | 原名 openai-translator，划词/网页/PDF 翻译 | 未重新克隆 |
| PDFMathTranslate-next | AGPL-3.0 | Python | PDFMathTranslate 后续演进仓，官网 pdf2zh-next.com | 未重新克隆 |
| compositor（Swift） | MIT | Swift | macOS 图层/蒙版/混合模式图像编辑器；RuleBox 的截图标注只可借鉴“图层-蒙版-调整层”概念，不涉及其代码 | 未重新克隆 |
| MedPeer 生物医学翻译 | 闭源商业 | - | 公开官网可见术语词库、划词双语、排版还原宣传 | 仅公开页面观察 |
| 沉浸式翻译 | 闭源商业 | - | 旧开源仓 2023-01-17 归档，现仅 Release/Issues 反馈入口 | 仅公开能力观察 |
| UPDF | 闭源商业 | - | PDF 编辑/翻译/OCR 套件 | 仅公开能力观察 |
| 椰子翻译 | 闭源商业 | - | App Store 闭源，AI 双语网页翻译/Safari 扩展 | 仅公开介绍观察 |
| Doc2X | 核心闭源 | - | 公开 PDF 解析/翻译 API，pdfdeal 是其客户端 | 通过 pdfdeal 源码观察接口 |

## 九、横向对照表

| 能力 | PDFMathTranslate | BabelDOC | zotero-pdf-translate | kiss-translator | retain-pdf | RuleBox 当前 |
|---|---|---|---|---|---|---|
| 公式保护 | 字体/Unicode 启发式 + `v{id}` 占位 | 富文本 `<style>` + 容错正则 + 过滤规则 | LLM 提示词保护 + 正则校验 | 提示词占位符协议 | 公式块受保护，不判对错 | 已有 `protectMath` + `⟦M#⟧` + 顺序校验 |
| 在线占位符丢失处理 | 未显式兜底 | 容错匹配 | 失败重试/报错 | 协议解析失败回退 | 回退原文或重译 | 本轮新增：按公式片段回退翻译正文，纯符号不送翻译 |
| 批量译文对齐 | 无批量（逐块） | JSON 数组 id 校验 + 比例/编辑距离闸门 | 按任务下标队列 | id 严格校验，负数/重复拒绝 | 接续组冻结上下文 | 已有批量 + 分隔符数量校验，失败逐条回退 |
| 翻译缓存 | SQLite 参数化键 | SQLite 参数化键 + 容错清理 | 内存任务缓存 | 缓存键含提示词签名/术语/上下文 | 共用缓存文档 | 已有内存 `translatorCache` 与设置校验 |
| 术语表 | 无统一术语 | CSV + 目标语言过滤 + 分块正则 | 服务层提示词拼接 | 关键词保护后还原 | 上下文术语记忆 | 已有 `normalizeGlossary` 与提示词注入 |
| 限速/取消 | 线程 + 重试 | 漏桶 5QPS + 指数退避 | 单请求超时 | 批次队列独立 AbortController | 任务级取消与检查点 | 已有 signal 传递与分块超时 |
| 原页覆盖排版 | 逐字符量宽 + 缩行高/字号 | 多语言行距 + 避头尾 + 缩放/扩框 | 不涉及 | 不涉及 | 统一字号 + 逐字断行 + 加宽策略 | 已有原页覆盖与二分适配，尚未做禁则/统一字号/加宽 |

## 十、RuleBox 现有实现核对与本轮落地改动

### 10.1 本轮实现前的现状（已读源码确认）

- `src/core/translate.js`：`protectMath`/`restoreMath`（`⟦M#⟧`）、`placeholdersIntact`、`splitMathSegments`/`joinMathSegments`、`translateChunkSafe`（配额错误二分）、`translateChunkWithMath`、`translatorCache`（按语言对缓存翻译器实例，失败删除坏缓存）、`normalizeGlossary`、批量翻译与 `planTextBatches`。
- `src/core/translate-providers.js`：Google / DeepL / LibreTranslate 注册；`TranslateProviderError(message, code, status)` 错误分类；`splitOnlineChunks` 返回 `{text, sep}` 且 `sep` 归属后一块，保留换行；`translateOnline` 里先保护公式再分块，拼回后直接 `restoreMath`，没有校验占位符是否被引擎吞掉或改写。
- `src/reader/reader.js`：`#btn-overlay` 原页覆盖模式、`canvasInfo.overlayBoxes`、`estimateOverlayFontSize`/`fitOverlayBox` 二分缩字号、`rebuildOverlay`/`syncOverlayUnit`；批翻译失败时已有逐条回退。
- `src/core/defaults.js`：`mergeSettings` 校验翻译字段，`libreUrl` 必须 `^https?://`，导出配置剔除 Key 但保留 URL。
- 结论：RuleBox 的占位符保护、批量校验、取消信号、Key 导出剔除已经对齐业界做法；差距在在线引擎占位符丢失没有兜底、公式拼回会吞掉两侧空白、纯运算符会被送去翻译。

### 10.2 本轮已落地改动（参考 retain-pdf 公式保护与片段拼接经验，独立实现，未复制第三方代码）

1. `src/core/translate-providers.js`
   - 新增 `translatePlainText` 与 `translateSegmentsOnline`：当在线引擎返回结果通过 `placeholdersIntact` 校验失败（占位符丢失、重复或顺序改变）时，不再静默输出缺公式的译文，而是把原文按公式片段切开，数学片段原样保留，只翻译含字母的正文片段再拼回。
   - 正常通过校验时行为不变，仍走原有 `restoreMath`。
2. `src/core/translate.js`
   - `joinMathSegments` 拼回时保留每个正文片段原有的首尾空白，避免英文译文与公式/符号粘在一起。
   - 新增并导出 `hasTranslatableLetters`（`/\p{L}/u` 测试）；`translateSegmentsLocally` 遇到纯符号/数字片段不再送本地翻译，而是原样占位，既省请求也避免符号被改写。
3. 测试
   - `tests/translate-providers.test.mjs` 新增“占位符被吞掉时退回按公式片段翻译，不丢公式”：首次整句请求返回删掉占位符的结果，随后只对“计算”“的值”两个含字母片段发起请求，`+` 不被送去翻译，最终结果保留 `α + β` 且请求次数为 3。
   - `tests/core.test.mjs` 新增“拼回时保留正文片段两侧空白，避免译文与符号粘连”并覆盖 `hasTranslatableLetters`。
   - 验证：`node --check` 通过；`npm test` 共 134 项全部通过（134 pass / 0 fail）。

### 10.3 第二轮落地改动（覆盖 P1-P3 清单，独立实现，未复制第三方代码）

1. 原页覆盖模式中文断行保护（P1，借鉴 retain-pdf 断行规则思路）
   - `src/core/reader-model.js` 新增并导出 `protectOverlayLineBreaks`：用 `\u00A0` 粘住引用词与编号（图 2.7、表 1、式 (2.21)、Fig. 2.7、第 3 章）、数字与单位（300 K、5 mm）、数字范围（3 - 5）以及化学键（C - H）等，仅在覆盖层显示文本生效，`title`、复制与导出仍使用原文。
   - `src/reader/reader.css` 将覆盖框的 `word-break` 改为 `normal`、`overflow-wrap` 改为 `break-word`，让不换行空格真正生效。
2. 覆盖模式字号与行高适配（P1，借鉴 retain-pdf 统一字号与行高策略）
   - `src/core/reader-model.js` 导出 `OVERLAY_MIN_READABLE_FONT`（7）、`OVERLAY_MAX_FONT`（18）、`OVERLAY_LINE_HEIGHTS`（1.25/1.15/1.05）与 `resolveOverlayBaseFont`：按已翻译段落估算字号取中位数作为整页基准，并有默认下限 10。
   - `src/reader/reader.js` 的 `fitOverlayBox` 改为“先压行高、再小幅缩字号”，最小字号提升到 7；`clearOverlay`/`ensureOverlayBaseFont` 让同一页尽量共用基准字号。
3. 在线引擎瞬时错误重试（P2）
   - `src/core/translate-providers.js` 将单次 fetch 拆为 `fetchOnce`，`requestWithTimeout` 对网络异常（未收到响应）与 429/500/502/503/504 短退避 300ms 重试一次；超时、取消、鉴权与参数错误不重试，避免重复扣费。
4. AI 批量质量闸门与空译文处理（P2）
   - `src/core/translate.js` 新增并导出 `looksUntranslated` 与 `resolveBatchPart`：空字符串/纯空白译文与公式占位符不完整都判失败并交给逐条回退；较长译文若与原文完全一致则用 `logger.warn` 记录长度提示，不记录原文内容。
5. 术语占位保护（P2）
   - `src/core/translate.js` 新增并导出 `protectGlossary` 与 `restoreGlossary`：长术语优先、对 ASCII 词加边界避免拆词、跳过已有 `⟦M#⟧` 公式占位符；还原时允许占位符内部空格、大小写差异与常见括号替换；已接入 `translateAI`、`translateAIBatch` 与提示词规则 7。
6. 本地翻译器缓存上限与过期（P3）
   - `translatorCache` 改为保存 `{ task, createdAt }`，上限 4 个方向、有效期 30 分钟，`pruneTranslatorCache` 清理过期并按插入顺序淘汰最旧条目。
7. 多任务结果隔离（P3）
   - `src/reader/reader.js` 的 `runAi` 改用任务创建时保存的 `task.glossary` 快照，不再读取运行期间可能被修改的全局术语表；已有任务停止标记与页面归属校验保持不变。
8. 回归测试
   - `tests/reader.test.mjs` 新增覆盖断行保护与整页基准字号测试；`tests/core.test.mjs` 新增术语占位/还原、批量结果校验、未翻译检测与本地翻译器缓存淘汰测试；`tests/translate-providers.test.mjs` 新增 503/网络错误重试一次与 401 不重试测试。
   - 验证：`node --check` 全部通过；`npm test` 共 141 项全部通过（141 pass / 0 fail）。

## 十一、后续改进清单（已全部落地）

1. P1：覆盖模式中文断行保护与行高/字号适配——已在 10.3 第 1、2 条实现并补测。
2. P2：在线瞬时错误重试、AI 批量质量闸门、术语占位保护——已在 10.3 第 3、4、5 条实现并补测。
3. P3：翻译缓存容量/过期与多任务结果隔离——已在 10.3 第 6、7 条实现并补测。
4. 后续可继续评估（未实施）：覆盖模式按栏位/图片框加宽或扩框策略、离线长文档的跨页批次合并、更多在线引擎的质量校验差异适配。

## 十二、许可证边界与结论

1. AGPL-3.0（PDFMathTranslate、BabelDOC、zotero-pdf-translate）与 GPL-3.0（kiss-translator、read-frog、FluentRead、pot-desktop、sioyek）：只借鉴思想、架构、协议设计、交互与排错经验，不复制任何代码、提示词原文或资源文件。
2. MIT（pdfdeal、retain-pdf、compositor）：可参考实现思路，若复用需保留版权与许可声明；本轮 RuleBox 改动为独立编写，未复制其代码。
3. 闭源商业产品（MedPeer、沉浸式翻译、UPDF、椰子翻译、Doc2X 核心）：只观察公开功能与交互，不引用代码、素材或私有数据。
4. 调研结论：翻译质量的核心不是“多接几个引擎”，而是三件事——占位符/公式一致性校验与失败回退、批量译文对齐与质量闸门、排版时对中文断行与可读性的克制适配。RuleBox 已在占位符、批量校验、取消与 Key 隔离上打底，本轮补上了在线引擎占位符丢失的兜底与公式旁空白的保留，剩余主要是覆盖模式排版细化与重试/质量闸门。

## 十三、参考与核验入口

- PDFMathTranslate：`https://github.com/PDFMathTranslate/PDFMathTranslate`（本地克隆文件：`pdf2zh/translator.py`、`pdf2zh/converter.py`、`pdf2zh/cache.py`、`pdf2zh/text_spacing.py`、`pdf2zh/config.py`、`pdf2zh/high_level.py`、`pdf2zh/pdf2zh.py`）
- BabelDOC：`https://github.com/funstory-ai/BabelDOC`（文件：`babeldoc/translator/translator.py`、`babeldoc/translator/cache.py`、`babeldoc/translator/glossary.py`、`babeldoc/format/pdf/document_il/utils/formular_helper.py`、`rust/pipeline_stages/src/translation/llm_only.rs`、`rust/pipeline_stages/src/translation/python_semantics.rs`、`rust/pipeline_stages/src/stages/typesetting.rs`）
- zotero-pdf-translate：`https://github.com/windingwind/zotero-pdf-translate`（文件：`src/modules/services/base.ts`、`src/modules/services/index.ts`、`src/modules/services/gpt.ts`、`src/utils/llmPrompt.ts`、`src/utils/thinkingParams.ts`）
- kiss-translator：`https://github.com/fishjar/kiss-translator`（文件：`src/apis/trans.js`、`src/apis/index.js`、`src/libs/terminology.js`、`src/libs/batchQueue.js`）
- pdfdeal：`https://github.com/NoEdgeAI/pdfdeal`（文件：`src/pdfdeal/doc2x.py`、`src/pdfdeal/Doc2X/Exception.py`、`src/pdfdeal/Doc2X/ConvertV2.py`）
- retain-pdf：`https://github.com/wxyhgk/retain-pdf`（文件：`backend/README.md`、`backend/pipeline/README.md`、`docs/adr/0002-use-typst-for-overlay-rendering.md`、`docs/api/04-翻译/*.md`、`docs/ops/planning/body-typesetting/*.md`、`docs/ops/planning/translation-agent/*.md`、`docs/ops/planning/reader-redesign/20261128-HTML页照排版结果画-后端需求.md`）
- 核对过的 issue：BabelDOC #23/#331/#339/#152/#89/#127；PDFMathTranslate #19/#217/#11/#12/#488/#586；zotero-pdf-translate #1196/#401/#928/#705/#230/#1259；kiss-translator #722/#1334/#124/#710/#30/#43；pdfdeal #8/#34/#53/#56/#57；retain-pdf #39/#24/#31/#6/#27。
- 发布说明：BabelDOC v0.8.2 / v0.8.1；PDFMathTranslate v1.9.11 / v1.9.10；zotero-pdf-translate v2.5.0-beta.2 / v2.5.0-beta.1。

## 十四、划选对照高亮专项：开源调研与落地（2026-12-16）

### 14.1 问题定位

1. 对照阅读时划选右侧中文译文，左侧原页需要高亮对应的英文单词。
2. 译文与原文没有词级对齐数据，仅靠句子配对与句内字符比例反推，遇到中英词序不同（如“模型性能”对应 “model performance”、“并行化”对应 “parallelization”）会偏到相邻词甚至错误位置。
3. 词框横向坐标此前按整行均分，实测真实 PDF 页面（arXiv 第 2 页，379 个可配对单词）中心平均误差 2.81pt、最大 12.3pt；改用原始文字块几何区间后平均误差 0.88pt、最大 6.0pt，误差 1em 以内从 98.9% 提升到 100%。

### 14.2 本轮实际调研的开源项目与文档

1. SimAlign（`https://github.com/alshedivat/simalign`，MIT）
   - 实际阅读：`simalign/simalign.py`、`LICENSE`。未展开其余仓库目录（README、notebook、测试与脚本未逐行阅读）。
   - 核心做法：先构造词与词之间的相似度矩阵，再用带单调约束的迭代最大似然求解对齐；其中包含位置失真先验（distortion prior），让对齐结果在相似度接近时优先靠近对角位置。
   - 借鉴点：回译英文与原文做词级对齐时，用单调动态规划约束先后顺序，并用基准选区比例作为位置先验，解决重复词（如多次出现的 model）的消歧。
   - 许可证边界：MIT，仅借鉴思想并独立实现，未复制代码；已在 `src/core/reader-model.js` 的 `matchBackTranslation` 注释中注明思路来源。
2. fast_align（`https://github.com/clab/fast_align`，Apache-2.0）
   - 实际阅读：`README.md`、`LICENSE.txt`。源码目录未逐行展开，BabelDOC 仓库克隆因网络中断未成功，未据此下任何实现结论。
   - 核心做法：基于 IBM 对齐模型的词对齐工具，通过双向对齐与启发式规则提取短语对；说明词对齐本身是统计问题，短文本可用轻量启发式替代。
   - 借鉴点：确认对短片段不需要引入完整统计模型，改用可解释的单调匹配加词形容错更合适，避免引入构建依赖与第三方代码。
   - 许可证边界：Apache-2.0，未复制代码。
3. Chrome 内置 Translator API 官方文档（`https://developer.chrome.com/docs/ai/translator-api`）
   - 实际阅读：官方文档中关于 `Translator.availability()`、`Translator.create()`、语言包按需下载、需要用户激活、翻译调用排队与异常处理的说明。
   - 结论：反向语言对（zh→en）只有在模型已下载时才可用；`downloadable` 状态下不能在拖拽划选期间静默创建，否则会被浏览器拒绝或触发未预期下载。

### 14.3 本轮落地改动（独立实现，未复制第三方代码）

1. `src/core/pdf-text.js`
   - `toLineObject` 为每行生成 `spans`（每个字符所属原始文字块的 x 区间），`cleanLineText` 返回清洗文本与原始下标映射，`pushParagraphLine` 透传 spans，`mergeParagraphs` 同步记录行在段落中的起止偏移。
   - 修复 `isTranslatable` 中残留的 `stripDotLeaders` 调用，改为复用 `cleanLineText`。
2. `src/core/reader-model.js`
   - 新增并导出 `buildWordsForLine`、`matchBackTranslation`、`refineSelectionByBackTranslation`；新增 `tokenizeLatinWords`、`editDistance`、`stemWord`、`tokenSimilarity` 等内部辅助函数。
   - `tokenSimilarity`：精确命中 1；词干一致（屈折变化、英美拼写差异）0.92；共享长前缀高分；其余按编辑距离容错；单字母变量只认精确匹配。
   - `matchBackTranslation`：过滤功能词，按基准区间比例给回译内容词计算期望位置并加权，用单调动态规划做最优匹配；匹配数量或平均分数不达标时返回 null，交给调用方保留基准高亮。
   - `refineSelectionByBackTranslation`：按基准区间中心定位原句，将句内对齐偏移换算为整段字符偏移。
3. `src/reader/reader.js`
   - 划选高亮新增序列号 `highlightSeq` 防止异步结果覆盖新选区；新增回译缓存 `backCache` 与状态缓存 `backStatus`。
   - `renderWordBoxes` 统一词框渲染、吸附与居中逻辑；`scheduleBackRefinement` 在划选后异步回译中文短片段并校正词框，选区变化、翻页或匹配不可信时放弃。
   - `warmReverseTranslator`：反向语言对已可用时复用；用户明确点击下载离线模型时允许一并准备反向模型，避免拖拽划选时静默下载。
4. `tests/reader.test.mjs`
   - 新增 spans 词框几何测试（含无 spans 回退）、回译对齐测试（词形变化、功能词过滤、重复词位置先验、单字母变量、不可信回退）与句内整段偏移测试。
   - 验证：`node --check` 通过；`npm test` 共 148 项全部通过（148 pass / 0 fail）。

### 14.4 局限与后续

1. 回译校正依赖 Chrome 内置翻译器反向语言对可用；不可用时自动退回基准映射，不会报错或打断阅读。
2. 当前单元测试用构造的回译文本验证纯函数，真实浏览器内的反向模型状态与异步渲染仍需实机验证。
3. 若后续需要进一步提升无反向模型场景的准确率，可考虑在翻译时按句子或短句分块并记录句级对齐，降低句内比例映射误差。
