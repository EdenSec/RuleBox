# 开源项目深度调研报告（RuleBox 翻译与阅读方向）

调研日期：2026-12-16（本轮按《开源项目深度调研》规则重新执行，替代第一轮仅看 README/部分源码的结论）

说明：本报告记录的是实际克隆、逐文件阅读、查 issue/发布说明后能核验的事实。许可证边界单独标注：AGPL-3.0 / GPL-3.0 项目只借鉴设计思想与交互，不复制代码；MIT 项目可在保留版权与许可声明的前提下参考实现；闭源产品只观察公开能力。

## 一、本轮核验方式与证据来源

1. 仓库身份核实：通过 GitHub API `repos/{owner}/{repo}` 读取 full_name、license、stars、archived、default_branch、pushed_at；许可证以本地克隆的 `LICENSE` 原文再次核对。
2. 源码获取：使用 `git clone --depth 1` 克隆到本机临时目录（调研结束后已删除），`PDFMathTranslate` 直连克隆报 `RPC failed; curl 35 Recv failure: Connection was reset`，改用 `https://codeload.github.com/PDFMathTranslate/PDFMathTranslate/zip/refs/heads/main` 下载 zip 解压成功。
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

## 十五、安全与仿冒软件官网钓鱼检测专项调研

调研日期：2026-12-19。
调研起因：此前对仿冒软件官网类钓鱼站点的判断只参考了界面截图、项目简介和 RuleBox 自身实现，没有按《开源项目深度调研与借鉴规则》逐文件核对竞品源码。本轮补做源码级调研，并把可核验结论、借鉴取舍和既有落地改动记录在这里。
隐私边界：本文只记录公开仓库、公开源码路径和通用技术做法，不写入触发本轮调研的具体仿冒站点地址、真实受害者案例、个人设备路径或任何第三方密钥。读到第三方仓库中的公开硬编码配置时，只在本文说明风险，不抄录其值。

### 15.1 调研方法与取证范围

1. 获取方式：优先把仓库克隆到临时目录后逐文件阅读；对克隆失败或体积较大的仓库改用 raw 源码下载；补充查看 GitHub 仓库页面、提交 Atom 源和 issues 搜索接口。临时目录在取证和文档完成后清理，不纳入项目。
2. 元数据核对：逐个核对官方仓库路径、许可证、默认分支、最近提交日期、是否归档；用本地 git 分支、HEAD 提交和仓库页面互相校验。GitHub 匿名 API core 额度在核对期间耗尽，普通 Releases 页面没有逐项拉取；本地克隆也没有拉取到版本标签，因此下文只写实际核对到的提交与归档状态，不编造版本号和发布说明。
3. 源码阅读深度：核心项目按入口、检测引擎、后台服务、页面脚本、守卫、评分器和测试文件阅读；辅助项目有的只读了 README、清单和单个入口文件，下文逐项标明未展开范围，不把没读过的目录说成读过。
4. issues 与文档：用 `https://api.github.com/search/issues` 按仓库检索过 issue 标题，能确认的 issue 编号在对应项目中列出；GitHub core API 额度不足，未逐条拉取全部 issue 正文、PR 讨论和 discussion。
5. 许可证边界：MIT、Apache-2.0、BSD-3-Clause 项目只在保留版权与许可声明的前提下参考实现思路，必要时注明来源；GPL-3.0 项目只借鉴架构、交互和防坑经验，不复制代码；PolyForm Noncommercial 1.0.0 不是 OSI 认可的开源许可证，只借鉴规则思想；无许可证仓库按默认保留全部权利处理，只看论文和实现思路，不复制代码或素材。

### 15.2 仓库身份与元数据总表

| 仓库 | 许可证 | 默认分支 | 最近提交（核对日期） | 归档状态 | 本轮实际阅读范围与未展开项 |
| --- | --- | --- | --- | --- | --- |
| `chidhu07/phishclean-extension` | PolyForm Noncommercial 1.0.0（非 OSI 开源） | main | `b90350d`，2026-11-18 | 未归档 | 重点阅读 `extension/riskEngine.js` 约 1280 行、`guards.js`、`searchBadges.js`、`contentScript.js`；未逐行展开全部弹窗页面、其余内容脚本与测试 |
| `OspreyProject/Osprey` | GPL-3.0 | main | `b0210f1`，2026-12-16 | 未归档 | 阅读 `src/main/platform/domain-intel.js`、`src/main/background/blocking-service.js`、`src/main/state/policy-service.js`、`docs/remote-config.md`、警告页 HTML/JS；未逐行展开全部 threat-intelligence provider 适配器、构建配置和测试 |
| `elceef/dnstwist` | Apache-2.0 | master | `3413953`，2025-04-15 | 未归档 | 阅读 `dnstwist.py` 中 `class Fuzzer` 及各类域名变体方法；未逐行展开全部字典、数据文件和测试 |
| `atenreiro/opensquat` | GPL-3.0 | master | `8476845`，2026-10-27 | 未归档 | 阅读 `README.md`、`opensquat/homograph.py`、`squatting_detector.py`、`phishing.py`、`validations.py`、`tests/test_phishing.py`；未逐行展开其余模块 |
| `google/password-alert` | Apache-2.0 | master | `3c967a1`，2025-03-14 | 未归档 | 阅读 `chrome/manifest.json.template`、`content_script.js`、`service_worker.js` 关键段、`phishing_warning.html/js`、`CHANGELOG.md`；未逐行展开全部测试与打包脚本 |
| `DikaArdnt/safesurf-php` | MIT | master | 页面 Atom 更新于 2026-12-18 | 未归档 | 仓库 README 自述为 `urlvet/urlvet` 的 PHP 原生重写，本轮按重写项目看待；阅读 `src/Analyzer/ResultScorer.php`、`src/Checks/Homograph.php`、`src/Checks/Brand.php`、`src/Service/Typosquat.php`、`docs/checks.md`、README；其余 `src/Checks/` 检查类、测试和 assets 数据未逐行展开 |
| `UTA-SPRLab/phishlang` | 仓库页面未声明许可证，源码树无 LICENSE 文件（按默认保留全部权利处理） | main | 页面 Atom 更新于 2024-12-28 | 未归档 | 阅读 `src/patched_parser_prediction.py`、`src/adversarial_choose_primary_attack/manipulations.py`、同目录 `extract_features_html.py` 和论文 arXiv:2408.05667；`phishlang_clientside_app` 下仅见 `README.txt`、`.deb` 安装包和 `.crx` 扩展包，二进制未逆向 |
| `codeesura/Anti-phishing-extension` | MIT | main | `11a1311e`，2026-02-03 | 未归档 | 作为反面案例阅读 `extension/manifest.json`、`extension/js/background.js`、`content.js`、`popup.js`、README；未展开全部资源文件 |
| `duo-labs/phinn` | BSD-3-Clause | master | `e6a8b70`，2017-07-25 | 未归档 | 阅读 README、`chrome-ext/manifest.json` 和扩展结构；截图、裁剪与卷积网络推理代码未逐行复读，下文只引用 README 明示的模型结构和限制 |
| `phishai/phish-protect` | GPL-3.0 | master | `9b19f36`，2018-06-22 | 未归档 | 阅读 `js/background.js`、`manifest.json` 和 issue 记录；其余前端文件未逐行展开 |

### 15.3 各项目源码要点与借鉴

#### 15.3.1 phishclean-extension

别人怎么做：这是一个以内容脚本和本地风险引擎为主的浏览器扩展。`extension/riskEngine.js` 顶部集中定义信号与权重：`SIGNALS`（约第 6 行）、`WEIGHTS`（约第 38 行）、`FREE_SIGNALS`（约第 101 行），并用 `BRAND_SLDS`（约第 213 行）、`REGIONAL_BRAND_SLDS`（约第 242 行）维护品牌词表。它不只做关键词匹配，还把仿冒场景拆成多个检测器：
1. `detectLookalikeDomain`（约第 321 行）用 `HOMOGLYPH_SWAPS`（约第 297 行，含 rn→m、vv→w、0→o、3→e、5→s 等）和编辑距离识别近似域名；同时收紧短品牌词，品牌长度要求至少 7 或 8 才启用更宽松的容错，Punycode 混合脚本只有在页面存在密码框时才判高危，目的是避免把 kotak/kodak、phonepe/phoneme 这类正常词误伤。
2. `detectFakeShop`（约第 581 行）要求折扣比例、价格数量和多个折扣条件组合，不靠单个“低价”词直接定罪。
3. `detectFakeBrowserUpdate`（约第 729 行）针对短页面、可执行文件或更新按钮且缺乏厂商链接的组合；`detectFakeMeetingApp`（约第 783 行）覆盖仿冒会议软件；`detectBrowserInBrowser`（约第 819 行）识别“浏览器里再套一个登录窗口”；`detectDeviceCodePhish`（约第 846 行）识别设备验证码钓鱼。
4. `analyzeBacklinkRefs`（约第 961 行）看外链回指和表单提交，要求密码框、可信站点表单或品牌热链资源等组合条件，并设置最低总分和回链数量门槛。
5. `classifyPaste`（约第 1083 行）、`classifyDownload`（约第 1113 行）负责粘贴与下载场景，`scoreSignals`（约第 1138 行）按总分阈值 40 汇总。
6. `extension/guards.js` 在约第 189 行监听粘贴、约第 241 行监听点击与下载，拦截助记词、银行卡号、密码粘贴，并识别双重扩展名（如 `invoice.pdf.exe`）、blob/data 形式夹带 HTML 以及从可疑页面下载程序脚本。
7. `extension/searchBadges.js` 从约第 75 行 `surfaceLinks`、约第 106 行 `unwrap`、约第 124 行 `resultUrl`、约第 175 行 `verdict`、约第 211 行 `badge`、约第 237 行 `mark` 到约第 279 行 300ms 防抖的 `MutationObserver`，会解开 Google、Bing、DuckDuckGo、Brave 及邮件/社交链接包装，在搜索结果标题旁标注风险；广告结果中标题品牌与落地域名不匹配会提示，邮件和聊天场景禁止标绿色，避免把高风险环境误标成安全。
8. `extension/contentScript.js` 维护白名单、组织可信域和约 5 分钟冷却（约第 20 行起），`isWhitelisted`（约第 59 行）支持精确主机与组织后缀，`addToWhitelist`（约第 77 行），`detectReportedPhishing`（约第 94 行），约第 676 行提供“忽略一次/信任该域”，约第 757 行有误报上报，约第 930 行 `MutationObserver` 与约第 933 行 `popstate` 处理单页应用重扫。

解决什么问题：把“仿冒官网/假下载站/假更新/假会议/假登录框”拆成可解释的本地信号，在用户粘贴凭据、下载文件、浏览搜索结果时提前拦截，并给误报留出可撤回的放行路径。

坑与不足：代码中专门规避过引号内引用文本、logo/隐私政策链接、帮助页 checkbox 的 label 等误报来源，说明品牌相似和文案匹配很容易误伤正常站点；白名单和“忽略一次”本身会成为攻击面，必须由扩展隔离存储，不能放在页面可写的存储里。

许可证限制：PolyForm Noncommercial 1.0.0 不是开源许可证，不能复制其代码、权重表或文案，只能借鉴“多检测器组合、短词收紧、误报豁免、搜索场景品牌与标题不匹配提示、误报可撤回”等设计思想。

可借鉴点：
1. RuleBox 的 `phish-detect.js` 已有品牌词表、同形字折叠、编辑距离、页面品牌冒充、诱导话术和凭据表单分析，与它的核心方向一致；后续可参考“短品牌词不单独按编辑距离定罪”和“Punycode 混合脚本需要密码框等上下文才定高危”的收紧策略，继续降低误报。
2. 搜索结果只看 href 不够，应把结果标题、广告标识和标题中出现的品牌与落地域名是否一致纳入后续搜索页扫描。
3. 下载守卫、粘贴守卫属于独立能力，需要扩大权限并处理大量交互状态，本轮没有直接强行加入，列为未来独立需求评估。

#### 15.3.2 Osprey

别人怎么做：
1. `src/main/platform/domain-intel.js`：`editDistance`（约第 66 行）在计算编辑代价时，把 QWERTY 键盘相邻键误击的替换代价降为 0.5（约第 82 行），并支持 Damerau 相邻换位（约第 86 行）。约第 176 行处理 Punycode 解码异常。约第 220 行 `dgaScore` 用信息熵、数字比例、元音比例、连续辅音等启发式组合，得分达到 0.6 才输出 DGA 结论。约第 289 行 `analyze` 统一输出 `protected_lookalike`、`mixed_script`、`dga` 等本地域名情报。
2. `src/main/background/blocking-service.js`：约第 62 行 `getBlockingThreshold` 规定开启的 provider 达到 4 个及以上时需要 2 个 provider 同意才拦截，否则 1 个即可；约第 34 行 `suppressedNavDuration = 2500`，拦截后 2.5 秒内抑制重复导航；约第 417 行 `failClosed`，检测链路异常时按拦截处理而不是默认放行；约第 425 行 `withoutCredentials` 展示 URL 时去掉凭据；白名单按规范主机及子域匹配并支持过期时间，且不能覆盖托管黑名单；异步检测返回后会再次核对策略，避免等待期间用户已放行或策略已变化的 TOCTOU 问题；跳转目标用 `isAllowedNavigationUrl` 校验；警告页是独立扩展页面且限制来源，报告链接由 provider 目录构造，不随意附带用户数据。
3. `src/main/state/policy-service.js`：约第 29 行限制远程配置最大 512KB；约第 458 行 `verifyRemoteDocument`；约第 472 至 478 行使用 ECDSA P-256/SHA-256 验签；约第 488 至 504 行要求单调递增 `sequence` 防重放、`audience` 必须等于 `ManagedConfigUrl`、`sequence` 必须是非负整数；约第 520 至 557 行做原子校验与失败关闭；托管存储中的配置优先级最高。`docs/remote-config.md` 专门说明签名与防重放约定。
4. `src/main/pages/warning/warning-page.html/js`：独立警告页、监听 BFCache 的 `pageshow`、提供返回/继续/允许/报告按钮，继续和允许按钮有延迟，托管黑名单不可绕过，页面设置 `referrerpolicy="no-referrer"`。

解决什么问题：把多个外部情报源、本地域名分析和策略管理组合成一套可解释、可失败关闭的拦截链路，并解决白名单竞态、重复弹窗、远程配置被篡改或重放等实际问题。

坑与不足：issue `OspreyProject/Osprey#94` 指出检测需要 10 至 30 秒，不是瞬时拦截，说明纯异步外部查询存在用户已打开页面的窗口；issue `#81` 反映用户需要限制/排除特定网站的配置；issue `#101` 记录 URLhaus 不可用时的 provider 故障。这些问题说明多引擎聚合必须处理延迟、单点失效和用户逃生入口，否则会造成体验和可用性问题。

许可证限制：GPL-3.0，只能借鉴架构、策略和交互，不复制源码、文案或资源。

可借鉴点：
1. QWERTY 邻键低代价编辑距离、Damerau 换位，可作为 RuleBox 近似域名判定的补充；但应只在品牌语境下作为组合证据，不能单独判高危。
2. 多 provider 投票阈值、失败关闭、异步等待后二次校验、展示 URL 去凭据、白名单带过期并让托管黑名单优先，这些是 RuleBox 后续做外部情报合并和多引擎时的现成清单。
3. 若未来需要远程配置或远程规则，必须采用签名、防重放、大小上限和失败关闭，不能直接拉取未签名的远端 JSON。
4. Osprey 的 issue 提醒我们：在 RuleBox 这种页面加载后扫描的架构里，必须如实说明检测不是瞬时拦截，重要提示要尽早出现且可撤回。

#### 15.3.3 safesurf-php

别人怎么做：README 说明它是 `urlvet/urlvet` 的 PHP 原生重写，提供可解释的 URL 风险报告。
1. `src/Analyzer/ResultScorer.php`：定义 `SAFE_THRESHOLD=65`、`RISKY_THRESHOLD=30`、`WELL_KNOWN_RANK=100000`；分别累加 trust 和 risk，各自限制在 0 到 100，最终 `final = clamp(50 + round((trust - risk) * 0.5))`；最终分数大于等于 65 判 Safe，30 到 64 判 Suspicious，小于 30 判 Risky。输出包含 `risk_score`、`trust_score`、`final_score`、`verdict` 和可读理由。单个弱信号不能直接判 Risky，必须靠组合或强信号；`confirmed`、`capAtSuspicious` 可以强制限制结论上限。
2. 规则里有多组强信号和组合规则：裸 IP、通配 IP 主机服务、Punycode、同形字、短链跳转到未知目标、路径过深、URL 过长、子域过多、敏感关键词、未排名域名、风险 TLD、非 ICANN 后缀、缺 NS、缺 MX（只作中性理由）、新注册域名、注册状态异常、跨域多跳、TLS 问题、主机名不匹配、新/未排名站点登录表单、假加密平台标题、免费建站平台邮箱登录、支付字段、隐藏 iframe、非营销跨域含密码/支付/个人数据表单、跨域邮箱表单、HTTP 密码表单、品牌不匹配、登录表单搭配非官方域名文本品牌、品牌官方 favicon 热链、meta refresh 跨域、脚本跳转裸 IP、provider 封禁或下架、WordPress 系统目录藏登录页、URL 含受害者邮箱、用户上传站下载程序、JS 注入凭据表单、重度混淆 JS、加密钱包 API hooks；组合类覆盖抢注、typosquat、嵌入式域名、子域品牌、路径品牌；威胁情报按来源区分 PhishTank 已验证与未验证、其他 feed 的 phishing/malware、blocked、unwanted 等级；信任项覆盖 gov/edu、Tranco 排名区间、HSTS、域名年龄、DNSSEC、已验证品牌匹配。
3. 误报抑制：`applyExceptions` 对 Top-1M、可信 TLD、短链、云存储 provider 继承排名、同品牌合法跳转（如 `wa.me` 到 `api.whatsapp.com`、Google、Blogger ccTLD）、已排名目标、Mailchimp/HubSpot/Klaviyo/Brevo/ConvertKit 等非密码非支付外发表单做豁免；`Brand::withoutOwnAddress` 会把页面标题里的站点自身域名去掉，避免 `某托管域名` 自称某品牌时误判。
4. `src/Checks/Homograph.php`：用 `idn_to_utf8` 或 `Pdp\Idna` 解码 `xn--`，`scriptOf` 按码点分 latin、cyrillic、greek、armenian、han-kana、hangul、arabic、devanagari、thai；拉丁加西里尔/希腊/亚美尼亚判同形字，全角 `U+FF01` 到 `U+FF5E`、不可见字符和 bidi 字符命中，单一脚本 IDN 不误报。
5. `src/Checks/Brand.php`：页面标题品牌与官方域匹配，输出 `brand_found`、`official_domain`、`is_mismatch`、`detected_names`，并用 `withoutOwnAddress` 去自指。
6. `src/Service/Typosquat.php`：`TOP_N=5000`、`MIN_SLD_LEN=4`、`MIN_COMBO_LEN=6`、`EMBEDDED_RANK=100000`；维护 `genericBrandNames` 排除常见普通词，已排名域名不参与 typosquat；未排名域名与 top-5000 SLD 比较编辑距离，双方长度达到 6 时允许 2，否则 1；combo-squatting 要求品牌长度至少 6；`checkUrlParts` 检查子域拼出的嵌入式域名、子域品牌、路径和查询品牌；`extractSld` 处理托管后缀和公共后缀列表。
7. `docs/checks.md` 列出 URL、排名、TLD、子域、同形字、随机性、DNS、重定向、TLS、内容、根域关联和 feed 检查；其中 `isWordPressSystemPage` 只在 WordPress 系统页面检测后台登录，跳过静态资源和合法 admin 入口。

解决什么问题：用透明可解释的 trust/risk 双分和大量误报例外，把“高召回”和“少误伤”同时做进评分体系。

坑与不足：规则数量大、依赖 DNS、RDAP、证书和 HTTP 抓取，适合服务端分析，无法原样搬进离线浏览器扩展；双分体系和例外顺序容易互相覆盖，维护成本高。它的 PHP 重写身份也说明调研时必须分清原仓、重写仓和镜像，不能把 README 链接当成原仓库直接引用。

许可证限制：MIT，可在保留版权与许可声明的前提下参考，但本项目目前没有直接复制其代码，只借鉴评分思想与例外设计。

可借鉴点：
1. RuleBox 当前只有风险分，没有正向信任分；未来可考虑在内部保留“官方/高可信证据”项，用于抵消部分弱信号，但不宜重构当前已稳定的 `classifyRisk` 阈值。
2. 误报例外要显式建模：内容平台、官方域、同品牌合法跳转、营销表单、短链、托管站自称品牌等，都应有单独的豁免理由而不是悄悄跳过。
3. 短品牌词、通用词、编辑距离限制、全角/不可见字符/混合脚本的区分规则，以及“只有密码框等上下文才升级 Punycode 风险”的思路，可直接补强 RuleBox 的域名和页面分析。

#### 15.3.4 phishlang

别人怎么做：这是学术论文配套仓库，浏览器扩展本体没有公开源码，只有客户端安装包，能核验的是训练/对抗代码：
1. `src/patched_parser_prediction.py` 的 `fetch_website_content`、`apply_parser_modifications` 会移除带 `hidden` 和 `display: none` 的元素，把非 http(s) 表单 action 改为 `#invalid-action`，对脚本字符串尝试 Base64 解码或删除；`generate_text_representation` 只抽取 h1/h2/h3/p/a/ul/ol/li/title/footer/form/script/input/button/iframe/meta/map/area 并输出带标签的文本，如 LINK、INPUT、CHECKBOX、BUTTON、FORM、FOOTER_LINKS；`predict_with_sliding_window` 用 MobileBERT，窗口 128、步长 64，取各窗口最大钓鱼概率，大于 0.5 判钓鱼。旧版 transformers API 存在兼容问题。
2. `src/adversarial_choose_primary_attack/manipulations.py` 列出多种页面扰动：`InjectIntElem`（约第 14 行）、`InjectIntLinkElem`（约第 82 行）、`InjectExtElem`（约第 90 行）、`InjectExtElemFoot`（约第 153 行）、`UpdateForm`（约第 161 行，修改 action 为 `_none.php`、`#none`、`#!`）、`ObfuscateExtLinks`（约第 179 行，在 `window.onload` 时才给元素写入外链）、`UpdateHiddenDivs`（约第 236 行，区分 `display:none` 与 `visibility:hidden`）、`UpdateIFrames`（约第 415 行）、`InjectFakeFavicon`（约第 480 行）、`ObfuscateJS`（约第 494 行）、`InjectHiddenForms`（约第 566 行）、`UpdateInputPasswd`（约第 597 行）、`InjectJS`（约第 613 行）。`extract_features_html.py` 则包含 URL 长度阈值、十六进制 IP 解码、短链列表等传统特征。
3. 论文 arXiv:2408.05667（NDSS 2026）摘要称在 3.5 个月实测中检出 25,796 个钓鱼 URL；这里按论文自述记录，未独立复现实测数据。

解决什么问题：用页面文本语义和页面结构检测钓鱼，同时研究攻击者如何用隐藏元素、延迟脚本写链接、隐藏表单和混淆脚本躲避检测。

坑与不足：隐藏元素和延迟注入会污染训练与特征提取，单纯依赖页面静态文本容易被绕过；论文模型依赖较重的机器学习环境和模型文件，仓库没有公开扩展源码，也缺少明确许可证。

许可证限制：仓库页面未声明许可证、源码树没有 LICENSE 文件，按默认保留全部权利处理，不复制其代码、模型或数据集，只借鉴“采集页面特征时要防对抗噪声”的设计思想。

可借鉴点：
1. RuleBox 的页面特征采集应避免把隐藏元素、隐藏表单、延迟写入的外链当成可信证据；对 meta refresh、iframe、表单 action、脚本混淆的判断要继续以结构化摘要和组合规则为准，不上传整页内容。
2. 可以在文档中明确：隐藏 iframe 跨站提交、延迟 JS 写入的外链、隐藏表单属于高风险组合；普通用户可见的导航和下载链接另行判断。

#### 15.3.5 dnstwist

别人怎么做：`dnstwist.py` 约第 503 行 `class Fuzzer` 内置多种域名变体生成方法：`_bitsquatting`（约第 715 行）、`_homoglyph`（约第 733 行）、`_hyphenation`（约第 751 行）、`_insertion`（约第 754 行）、`_omission`（约第 765 行）、`_replacement`（约第 771 行）、`_transposition`（约第 784 行）、`_vowel_swap`（约第 787 行），并支持 TLD 替换、字典和相似度扩展。issue `#241` 指出 unicode confusables 只覆盖了少数西里尔字母，说明同形字表本身不完整。

解决什么问题：批量生成品牌域名的近似拼写，用于品牌保护、抢注监测和钓鱼域名发现。

坑与不足：生成的变体数量大，误报面也大；作为离线检测器不能把生成列表直接当成黑名单。

许可证限制：Apache-2.0，可在保留声明的前提下参考，但 RuleBox 目前不需要引入完整生成器。

可借鉴点：bitsquatting、元音替换、键盘邻键、插入/删除/换位这些变体类型，可作为 RuleBox 后续扩展近似品牌匹配的候选特征；应只作为辅助证据并与品牌词、可执行文件、页面特征等组合计分，避免单独造成误报。

#### 15.3.6 opensquat

别人怎么做：GPL-3.0 的 Python 域名抢注监测工具。`opensquat/phishing.py` 把第三方恶意域名列表当作不可信输入：约第 27 至 34 行定义 `MAX_DB_BYTES = 256 * 1024 * 1024`、`MAX_LINE_LENGTH = 2048`、`CHUNK_SIZE = 64 * 1024`、`MIN_VALID_RATIO = 0.5`，并拒绝内容类型包含 html、xml、json 的响应；`LINE_RE` 只允许合法主机/URL 字符；`redact_url` 展示 URL 时去掉 userinfo、查询串和片段，避免泄露用户提供的凭据；约第 185 行 `download_db` 只接受 HTTPS，检查每一跳重定向仍为 HTTPS，校验响应声明大小与实际流式累计大小，拒绝空内容；约第 263 行要求有效行比例至少 0.5；约第 277 至 287 行先写临时文件再 `os.replace` 原子替换，失败不会留下半个数据库。`opensquat/homograph.py`、`squatting_detector.py` 负责同形字和域名变体监测，`validations.py` 做关键字和域名输入校验。

解决什么问题：安全工具本身会从外部下载数据，必须防止被投毒源用超大文件、HTML 错误页、非 HTTPS 跳转、恶意行内容拖垮或污染本地数据库。

坑与不足：阈值偏宽松（例如 256MB 和 0.5 的有效比例），面向大列表下载场景；RuleBox 目前并不需要新增远端恶意列表，因此不能为了“借鉴”而凭空引入新数据源。

许可证限制：GPL-3.0，只借鉴安全下载与校验策略，不复制代码。

可借鉴点：RuleBox 已有 `readGuardedResponse`、`fetchGuardedBytes` 等带超时、大小上限和地址校验的抓取封装；若未来真的新增规则或情报下载，应沿用“仅 HTTPS、逐跳校验、内容类型白名单、行长度和有效比例限制、流式大小上限、原子写入、展示去凭据”的完整清单。

#### 15.3.7 password-alert

别人怎么做：Google 的密码复用与泄露提醒扩展。`chrome/content_script.js` 只在受保护的 Google 登录域启用，按 origin 后缀匹配本地 allowlist 覆盖子域；通过登录页 HTML 指纹识别仿冒页面，处理 `history.pushState` 路由变化；`chrome/service_worker.js` 约第 74 至 86 行定义盐值和 `HASH_BITS_ = 37`，约第 1169 至 1197 行 `hashPassword_` 计算加盐部分哈希，用于密码复用比对，不保存明文密码，泄露查询采用部分哈希减少泄露面；CHANGELOG 记录修复过用户输入密码时 URL 变化导致的竞态、使用 `evt.isTrusted` 过滤伪造事件和节流；`chrome/phishing_warning.html/js` 是独立完整警告页，不是页面内覆盖层，有“仍要访问”和“报告网络钓鱼”，并使用较严格的 CSP（`default-src 'none'`、`connect-src https://*` 等）。issues 中确认的有 `#136` 请求升级 MV3、`#151` 商店支持问题、`#44` 希望覆盖 Google 之外的凭据钓鱼、`#56` 请求跳过特定端点。

解决什么问题：在不收集用户明文密码的前提下发现密码复用和凭据泄露，并在受保护登录域给出高可信警告。

坑与不足：范围非常窄，只覆盖 Google 登录域，缺少通用品牌规则；模板仍是 Manifest V2，迁移到 MV3 需要处理服务和生命周期变化；严格 CSP 和独立警告页提高了安全性，但也增加了扩展权限和架构成本。issue `#44` 正好说明只覆盖单一厂商无法满足通用钓鱼防护需求。

许可证限制：Apache-2.0，可参考设计但未复制代码。

可借鉴点：
1. 本地 allowlist、受保护域范围、事件 `isTrusted` 过滤、异步竞态和节流处理，都能用于 RuleBox 的可信站点与自动扫描逻辑。
2. 若未来做密码泄露查询，应坚持加盐部分哈希、最小化上传数据、明确用户授权，不在本地保存明文密码；本轮不实现该功能。
3. 独立警告页配合严格 CSP 适合需要高强度阻断的场景，而 RuleBox 当前采用 Shadow DOM 警告条加高危 `alertdialog`，两者各有适用场景，暂不改动现有交互。

#### 15.3.8 Anti-phishing-extension（反面案例）

别人怎么做与问题：README 宣称提供钓鱼防护，但实际源码质量很差。`extension/js/background.js` 第 1 至 28 行中，`chrome.webRequest.onBeforeRequest` 的逻辑写成 `if (!isEnabled) return {cancel: true}`，导致禁用时反而取消请求、启用时什么都不拦截；Manifest V3 下 webRequest 阻塞式取消请求本身权限模型也不匹配；把访问域名大量输出到控制台；依赖外部 GitHub raw 列表；`content.js` 用页面可写的 `localStorage` 中的 `"safe"` 永久放行，恶意网站可以自己写入绕过；站点集合逻辑只取末级标签和前两个字符拼接，遇到 `co.uk` 这类多级后缀会出错；README 宣称与源码不符。

可借鉴点：这是本轮最重要的反面证据。必须核实 README、权限声明、实际拦截代码和存储边界是否一致；安全判断不能依赖页面可写存储，不能用错误逻辑做“安全开关”；同时说明调研不能只看 stars、简介或功能清单。

#### 15.3.9 phinn

别人怎么做：Duo Labs 2017 年的离线 Chrome 扩展工具链，用卷积神经网络对登录页截图做品牌样式相似度检测。README 说明：先遍历页面输入元素并做可见性检查定位登录表单，再用截图 API 截屏、缩放到 50% 并裁剪到表单边界，输入 96x96 像素、3 通道，经三组卷积加池化层和 softmax 输出；当 96x96 窗口中有超过 3 个置信度超过 50% 的强激活时判定为该品牌并告警。README 明示限制：不支持被 frame 包裹的表单；V8 优化器偶尔导致推理很慢；没有 GPU 加速限制检查数量；误报需要重新训练网络。

可借鉴点：登录表单定位前做可见性检查、页面截图只在本地处理、对视觉仿冒与文本/域名规则互补，这是思路上的启发；但模型重、可解释性弱、误报需要重新训练，不适合直接搬进 RuleBox。RuleBox 继续以本地结构化特征为主，不使用联网模型和整页上传。

许可证限制：BSD-3-Clause，未复制其代码或训练数据。

#### 15.3.10 phish-protect

别人怎么做与问题：2018 年的 GPL-3.0 旧项目。`js/background.js` 中直接把 Firebase 配置写在源码里，并通过 `chrome.tabs.captureVisibleTab` 截图后上传到第三方服务；issue `#3` 记录了对 IDN/非 ASCII 域名的误报问题。其平台和机制已经过时，而且涉及用户页面截图外传和硬编码凭据，不符合本项目的零信任与隐私最小化原则。

可借鉴点：仅作为反例：不硬编码任何第三方配置或密钥，不把用户页面内容或截图发送到远程服务；本项目即使以后接入外部情报，也应只发送必要的域名或哈希，并明确告知用户。

### 15.4 RuleBox 现有实现对照

本轮核对时，RuleBox 已经通过提交 `03a179c`（2026-12-19，`feat(security): 新增打开网页自动钓鱼检测与同形字/凭据表单分析`）和 `9aa6445`（2026-12-19，`fix(security): 修复仿冒远程控制品牌官网漏报并新增高危弹窗`）落地了主要能力，本次调研文档不重复改代码，只把已有实现与竞品逐项对照。

1. `src/core/phish-detect.js`
   - 第 1 至 47 行 `BRANDS`：覆盖 WPS、Chrome、Edge、搜狗、微信、QQ、钉钉、飞书、腾讯会议、有道、迅雷、百度网盘、阿里云盘、夸克、火绒、360、ToDesk、向日葵、AnyDesk、TeamViewer、RustDesk、深信服、用友、金蝶、畅捷通、金山毒霸、剪映、抖音、支付宝、淘宝、京东、拼多多、顺丰等品牌；`official` 保存官方域，`aliases` 保存中文名和别名，`weakKeywords` 只在有下载/可执行文件/可疑后缀等上下文时才计入。
   - 第 50 至 71 行：`SUSPICIOUS_TLDS`、`EXECUTABLE_EXTS`、`ARCHIVE_EXTS`、`REDIRECT_HOSTS`。
   - 第 74 至 100 行 `matchDownloadWords`：英文下载词按词边界匹配，避免 showdown 等普通词命中 down。
   - 第 103 至 114 行 `LURE_GROUPS`：按关闭杀毒、解压密码/管理员运行、破解版、加群客服分级计分，避免多个普通营销词叠加误判高危。
   - 第 131 至 139 行 `classifyRisk`：高危 55、可疑 30、低风险 12；外部情报命中 2 个直接高危，命中 1 个且低于高危阈值判可疑；不输出“安全”结论。
   - 第 166 至 226 行：`decodeBase64Url`、`extractBingTarget`、`classifyRedirect`，本地解码 Bing `/ck/a` 跳转，识别其他搜索跳转。
   - 第 260 至 362 行：`CONFUSABLE_CHAR_MAP`、自实现 RFC3492 `decodePunycodeLabel`、`decodePunycodeHost`、`foldConfusables`、`hasMixedScript`。
   - 第 366 至 446 行：`editDistanceAtMost`、`matchBrands`、`decoratedBrandToken`（wps-2024、chrome-download、wpscn、mobile-oray 等带装饰后缀的品牌 token）、`skeleton`、`looksLikeTypoBrand`（品牌词和标签都至少 5 字符，品牌词长度达到 10 才允许编辑距离 2，否则 1）。
   - 第 456 至 533 行：`siteOfHost`、`unwrapNestedUrl`，处理多段后缀与 query/hash/编码路径里包裹的真实 URL。
   - 第 553 至 715 行 `analyzeDomain`：零宽字符、裸 IP、Punycode、混合脚本、非标准端口、超长主机、userinfo `@` 伪装、可疑 TLD、多连字符、fake-www、品牌命中、品牌拼接、近似拼写、同形字折叠匹配；其中 `hl.cn` 权重 26、普通可疑后缀 12、混合脚本 30、userinfo 34、IP 18、Punycode 14。
   - 第 717 至 751 行 `analyzePathAndQuery`：可执行文件链接 32、压缩包 14、query 里的可执行文件名 22、下载词 10、URL 过长 6、百分号编码命中过多 8。
   - 第 785 至 874 行 `analyzeUrl`：先解跳转和嵌套 URL，再汇总域名、路径、品牌、`officialSites`、风险分、等级、命中理由和建议。
   - 第 877 至 944 行：`PAGE_BRAND_KEYWORD_SKIP`、`CONTENT_PLATFORMS`、`findPageBrand`，支持中文名和别名，英文按词边界，通用词和平台词跳过，内容平台和教程页在对应场景下不按品牌冒充计分。
   - 第 967 至 1183 行 `analyzePageFeatures`：非官方站点且非内容平台时，标题中的“官网/官方网站/官方下载/正版下载/唯一官网”计 14；页面品牌 22、非官方域名冒充官方品牌 30；诱导话术按组计分；页面文件链接按可执行文件或压缩包计分；常见统计脚本站点伴随品牌 8；meta refresh 指向文件 26；内联脚本含 eval/atob/unescape/fromCharCode 且超过 600 字符计 10；凭据表单区分 HTTP 明文密码 32、异常 action 24、跨域高风险 26、非官方且有风险上下文跨域 22、非官方品牌收集密码 18、密码页隐藏跨站 iframe 14；iframe 直接指向文件 22。页面采集只读取结构化摘要，不读取输入内容，也不上传整页。
   - 第 1186 至 1199 行 `analyzeSearchResults`：对每个搜索结果 href 调用 `analyzeUrl`；第 1202 至 1212 行 `summarizeResults` 统计 high/suspicious/low/none/invalid。
2. `src/background/service-worker.js`
   - 第 1332 行 `collectPageFeatures` 采集页面特征；第 1462 行 `handlePhishPageScan` 接收页面扫描结果；第 1541 行 `applyTabBadge` 更新角标。
   - 第 1596 行 `syncTabWarning` 同步页内警告条；第 1634 行 `renderPhishWarning` 创建 Shadow DOM 警告界面；第 1704 行处理 `rb:phish-trust-host` 可信站点消息；第 1762 行创建 `role="alertdialog"` 的高危居中弹窗。
   - 第 1862 行 `scheduleAutoPhishScan` 防抖调度；第 1876 行 `runAutoPhishScan` 执行自动扫描；第 1937 行 `syncPhishGuard`；第 1975 行 `handlePhishGuardStatus`；第 2012 行 `handlePhishTrustHost`；第 2327 行消息入口处理 `rb:phish-trust-host`。
   - 已有 TTL 缓存、打开标签页监听、判定结果裁剪和可信站点清洗。
3. `src/core/tab-guard.js`：`buildGuardVerdict` 构建展示判定，对官方站点链接做消毒，并负责警告展示状态和安全文案，避免把本地风险提示说成绝对安全结论。
4. `tests/phish-guard.test.mjs`：17 项与钓鱼守卫相关的测试，覆盖 Punycode 解码与同形字折叠、西里尔域名、官方域名冒充加权、长词容错两字符和短词不误伤、普通 HTTPS 登录页不误报、HTTP 明文与异常 action、非官方品牌收集密码/跨站提交/隐藏 iframe、第三方站点提交、iframe 指向文件、可信主机规范化与增删、页面特征裁剪、判定裁剪与角标映射、仿冒远程控制软件官网根路径与官方下载页判高危、官方域与内容平台教程豁免、默认设置清洗可信站点白名单。

与竞品的对应关系总结：RuleBox 的强项是本地离线评分、中文软件与远程控制品牌覆盖、Punycode 自解析、混合脚本、品牌拼接、页面冒充、凭据表单和隐藏 iframe、meta refresh 文件下载、脚本混淆、搜索跳转解码、搜索页结果扫描、可信站点、警告条与高危弹窗；这些已经在上述两个提交中落地，并由 293 项全量测试覆盖。对照竞品后仍存在的缺口和取舍如下。

### 15.5 未直接落地的能力与原因

1. 搜索结果的标题/广告与落地域名不匹配提示：`analyzeSearchResults` 目前只分析 href，要补这项需要搜索页解析结果标题、广告标识和标题中的品牌，并处理各搜索引擎 DOM 变化，属于搜索页扫描的独立增强，本轮不混入文档调研提交。
2. 下载守卫与粘贴守卫：需要新增下载监听、剪贴板/输入事件权限和大量交互确认，权限面明显扩大；本轮不加入，后续如用户需要再单独立项评估。
3. bitsquatting、元音替换、插入/删除/换位等生成式近似域名：容易扩大误报面，且当前已有编辑距离、skeleton、品牌拼接和同形字折叠；后续只作为组合证据，不单独判高危。
4. trust/risk 双总分体系与大规模例外规则：会改变现有评分口径并带来回归风险；当前保留已稳定的风险阈值，仅借鉴其“弱信号不单独定罪”和显式误报豁免思想。
5. 多引擎投票、fail-closed、异步等待后的策略二次校验、独立警告页、BFCache 处理、托管策略与签名远程配置：RuleBox 目前主要是本地检测和单一 VirusTotal 查询，没有多 provider 编排和远程配置；未来引入外部情报或远程规则时，应按 Osprey 的签名、序列号、受众绑定、大小上限和失败关闭清单实现。
6. 密码泄露 k-anonymity 查询：涉及密码处理和外部请求，合规与隐私成本高，当前不实现；未来若做，需坚持加盐部分哈希、最小上传和用户明确授权。
7. 远端恶意列表或规则下载：当前没有此需求，不新增数据源；若未来新增，直接复用项目已有的受保护抓取封装，并参考 opensquat 的 HTTPS、逐跳校验、内容类型拒绝、大小与行长度上限、有效比例和原子写入清单。
8. 机器学习页面截图识别：不作为默认能力，避免重模型、不可解释、误报重训和隐私争议；RuleBox 继续使用本地结构化特征。

### 15.6 验证结果

1. `node --check src/core/phish-detect.js`、`node --check src/core/tab-guard.js`、`node --check src/background/service-worker.js`、`node --check tests/phish-guard.test.mjs` 均通过。
2. `npm test`：共 293 项测试，293 通过、0 失败、0 跳过。
3. `npm run audit:privacy`：检查 205 个项目文件，文本规则未命中；截图和二进制文件仍需独立复核。
4. 本次只追加调研文档，未改动任何业务源码；文档中不含触发调研的具体仿冒站点、个人路径、真实案例细节、密钥或第三方硬编码配置值。
5. 临时调研仓库和原始文件在文档与验证完成后清理，不进入项目仓库。

### 15.7 局限说明

1. GitHub 匿名 API core 额度耗尽，未逐项核对每个仓库的 Releases 页面、全部 PR 和 discussion；能确认的仅是本轮克隆、仓库页面、提交 Atom 和 issue 搜索返回的内容。
2. `safesurf-php` 其余检查类、`Osprey` 的全部 provider 适配器、`phishclean` 的全部界面文件和测试、`phinn` 的模型推理源码、`phishlang` 的客户端安装包未逐行展开；这些项目只按已读文件和 README 下结论，未把未读内容当作已核实事实。
3. 本次是对竞品源码和架构的静态调研，除项目自身测试外没有在真实浏览器中逐个复现竞品行为；竞品效果评估不应只看其 README 或界面截图。
