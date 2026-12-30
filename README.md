# ST-Traffic-Inspector（请求透视镜）

> 专为 SillyTavern、**Luker**、**TauriTavern** 等多端 AI 角色扮演客户端打造的**完整输入 & 原始未美化回复**实时审查工具。提供 **「零配置酒馆前端扩展」** 与 **「方案 B：零依赖本地 HTTP 观测反代网关」** 双模式，按 **7 大业务大类 + 动态活跃来源** 双层归集全部流量，自动按凭证类型脱敏密钥并透明展示目标域名，全面适配桌面宽屏、分屏窄窗与手机竖屏。

## 双模式怎么选？

| 模式 | 适用场景 | 优点 | 边界 |
| :--- | :--- | :--- | :--- |
| **模式一：酒馆前端扩展（默认推荐）** | **SillyTavern / Luker / TauriTavern** 日常排错 | GitHub 一键安装、**不改任何 API 地址**、不多开进程、带 **JS 调用栈** 精准区分主对话与各插件后台调用（深度兼容 Luker `ws-delivery` 与 TT 原生拦截器及同源 `iframe`） | 捕获「浏览器 → 宿主后端」中间层（已自动提示二次转换）；外部直连与 TT 原生 Rust Agent 流量建议用模式二 |
| **模式二：本地 HTTP 观测反代（方案 B）** | **Luker / TauriTavern（含 Agent）/ SillyTavern / 手机局域网** 进阶抓包 | **免 TLS 证书**，捕获 **100% 后端格式转换后的最终真实上游报文**，跨客户端通用，支持二进制媒体无损透传与 JSONL 脱敏落盘 | 需本地启动 `node proxy/server.mjs` 并修改客户端 Base URL 指向反代 |

---

## 核心特性

1. **查看 100% 原始未美化回复（流式 SSE 实时拼接）**
   - 跳过前端正则美化与隐藏标签，原样还原模型输出；
   - 分栏展示 **思考过程（`reasoning_content` / `thinking` / `thought` / `<think>` / `<think_nya>` / `<think_fox>` / `<lk_cot>` / `<fix_think>`）**、**原始正文**、**工具调用（`tool_calls`）** 与 **上游报错原文**。
2. **专治大卡截断，完整保留全部输入**
   - 几十万字大卡完整保留所有 `messages` 与 `tools` 定义，绝不折叠 `[Object]`、绝不截断；
   - 每条消息带字符数占比进度条、按角色筛选、全文关键词检索、一键展开与单条复制；
   - 自动折叠超长 Base64 图像与高维向量数组（如 1024 维 Embedding），安全跳过二进制图片 ZIP / 语音 `audio/*` 响应不卡死浏览器。
3. **7 大业务大类 + 动态活跃来源（`v1.2.0` 全新模块化架构）**
   - **第一行 · 固定业务大类栏**：`全部` · `主对话` · `记忆/数据库` · `剧情/变量` · `改写/润色` · `生图/语音` · `向量/重排` · `探针/其他` · `仅报错`，支持实时角标计数与左侧 3px 大类色边。
   - **第二行 · 动态活跃来源栏**：仅在当前会话出现多来源且含非主对话插件时按需显现，不占空位；支持跨大类点击某插件自动防死胡同回切，单插件全链路一键聚焦。
   - **任务级精准分流**：全能型插件的不同请求自动落入对应大类（例如柏宝书摘要→`记忆/数据库`、嵌入→`向量/重排`；故事神谕校正→`改写/润色`、剧情参谋→`剧情/变量`；小手机语音/生图→`生图/语音`、聊天/日记→`剧情/变量`）。
   - **三层识别引擎（`core/recognizers/`）**：
     - **Tier 1（高优核心，15 个）**：深度适配且优先级最高，绝不被后续插件抢流量；
     - **Tier 2（热门社区，14 个）**：基于公开仓库源码精准适配；
     - **L2 通用启发式兜底**：未专项适配的社区新插件/静默脚本（如闭源脚本）开箱即可按目录名与提示词语义自动归入 7 大类。
4. **手机端深度适配 & 按当前页面宽高比动态布局**
   - 实时监听 `visualViewport` 与窗口宽高比，自动在 **桌面宽屏双栏**、**分屏紧凑双栏** 与 **手机竖屏全屏单栏抽屉（列表 ↔ 详情带「← 返回列表」）** 之间平滑切换；
   - 自动适配移动端 `100dvh`、刘海屏/底部安全区（`safe-area-inset-*`），并规避酒馆 `<=1000px` 移动端 `html` 零高度塌缩导致的浮层偏移。
5. **按凭证类型自动脱敏 & 目标域名透明可查**
   - 不依赖 Key 前缀，按 Header / Query / JSON 字段 / 文本上下文 / 请求级回显统一打码（涵盖 `Authorization`、`x-api-key`、`x-goog-api-key`、`X-Api-Access-Key`、`X-Api-App-Key`、`X-Subscription-Token`、`proxy_password`、`custom_include_headers` 及任意无前缀中转 Key）；
   - **透明保留目标请求域名**，方便核查异常偷跑与第三方转发；支持一键导出脱敏 **Markdown / JSON** 排查报告。
6. **缓存前缀 Diff、流式耗时与会话开销透视（`v1.3.0` 扩展端 + 反代端同步）**
   - **缓存对比（Prompt Cache Diff）**：详情页新增「缓存对比」标签，自动挑选同来源上一条请求作为基准（支持下拉切换任意记录），直接计算 **有效前缀一致度**、高亮 **首次破坏前缀缓存的消息序号与字符偏移**、识别 `tools` 工具定义变动与模型切换，并提供行级红绿 Diff 展开。
   - **流式时间轴 & 缓存命中率**：实时采集 **首包延迟**、**首字延迟（TTFT）**、**思考阶段耗时 / 首正文延迟**、**吐字速度（tok/s 或 字/s）** 及服务端返回的 **缓存命中率 / 缓存写入 Token**。
   - **可折叠「📊 统计」开销汇总条**：按需展开查看当前会话累计调用次数、成败统计、总输入/输出字数、总 Token 与平均缓存命中率，支持点击各插件来源胶囊一键聚焦。
   - **一键「复制求助卡」（防剧透脱敏）**：生成 10 余行精简 Markdown 诊断卡片（含模型、耗时、TTFT、缓存对比结论、报错原文，**不含任何聊天正文与角色卡隐私**），可直接贴进 Discord 帖子求助。
7. **Luker & TauriTavern 深度兼容（`v1.3.1`–`v1.3.3`）**
   - **同源 `iframe` 拦截顺序自适应**：兼容 Luker `ws-delivery.js` 与 TauriTavern 生产混淆版 `interceptors.js`，确保插件/脚本沙箱内请求永远位于宿主代理之上，不丢正文、不绕过抓包；穿透 `SPreset` / `JS-Slash-Runner` / **红鸟工具箱** 透明包装层不误抢来源；
   - **宿主协议与异常细节补齐**：识别 Luker 合并 `Content-Type` 头、HTTP 499 中止状态及内置 AI 扩展（`Luker 记忆图谱` / `编排器` / `角色助手` / `预设助手` / `工作台`）；精准区分 HTTP 200 开流后断流（`断流`）与流内/响应体报错（不再误标 `失败 200`）；
   - **全量端点与二进制零阻塞保护**：补齐单数 `/api/vector/*`（`query` / `query-multi` / `insert` / `rerank`）、全量 `/api/sd/*`、生图/语音/Caption 端点，双端跳过二进制解码不卡死内存。
8. **离线 JSON 回放、断点归因、自动体检条、单次干跑与自定义规则（`v1.4.0` 三端同源）**
   - **离线 JSON / JSONL 导入回放 & 静态查看器（`viewer/`）**：扩展面板与反代面板均支持点击「📂 导入」或**直接拖入脱敏 JSON / JSONL 文件**离线回放（不覆盖本机后台实时录制，一键切回实时模式）；附带零后端纯静态离线查看页 `viewer/index.html`（100% 本地解析绝不上传，支持 GitHub Pages 或反代 `/viewer/` 直接打开），把脱敏导出文件变成社区排错标准病历！
   - **缓存断点归因点名 + 自动体检预警条**：只读旁听 `WORLD_INFO_ACTIVATED` / `CHAT_COMPLETION_PROMPT_READY` 并结合报文结构分析，在「缓存对比」中直接点名疑似破坏源（世界书条目新增/失效、发包前防路由/改写脚本改动前缀、上下文触顶滑动窗口裁切、动态时间/状态宏、tools 增减）；详情页顶部新增纯本地**自动体检预警条**（秒抓思考耗尽 `max_tokens` 致空正文、安全拦截、开流断流、30 秒高频偷跑、连续破缓存、疑似假流式），并自动同步进防剧透求助卡。
   - **网络层单次干跑抓包（`🧪 干跑一包`）**：点击武装后照常点一次发送，等全部预设、世界书、正则与防路由/转义脚本执行完毕后，在发往上游前拦截中止（**0 Token 消耗**）并自动弹开完整输入预览，拦截后自动复位。
   - **用户自定义归类规则（`🏷️ 规则`）**：支持按插件目录名、URL 域名或关键词（含 `/正则/i`）自由归入 7 大业务大类并覆盖显示名，实时重归类已有记录与导入回放记录。

---

## 7 大业务大类与已适配插件/预设清单（共 29 个 L1 识别器）

| 业务大类 | 核心职责 | Tier 1 高优已适配（15 个） | Tier 2 社区热门已适配（14 个） |
| :--- | :--- | :--- | :--- |
| **主对话** | 角色扮演正文生成（含流式/非流式/工具回复） | 酒馆原生主对话（兼容 **双马尾** / **TRANS-AM** / **Meowssiah** / **Ny-Gemini** / **泉此方** 等主流预设，穿透 `SPreset` / `JS-Slash-Runner` / **红鸟工具箱** 不误归） | — |
| **记忆 / 数据库** | 长期记忆、摘要压缩、表格、世界书百科、防全知图谱 | **龙血数据库 (`shujuku`)**、**柏宝书 (`ST-BaiBai-Book`)**、**记忆表格 (`st-memory-enhancement`)**、**Horae 时光记忆**（及小白X/构画/Amily2/狐神抚记忆子任务） | **鱼忆 (`fish-memory`)**、**LoreCodex (`st-tree-lore`)**、**千千结 (`ST-MyriadKnots`)**、**哈罗记忆库 (`st-epistemic-graph-rag`)**、**世界引擎·知情边界 (`world-engine`)**、**ST-WikiCore**、**ChronoWeave** |
| **剧情 / 变量** | 剧情推进、小剧场、导演、小手机、MVU 变量更新 | **小白X (`LittleWhiteBox`)**、**故事神谕 (`story-oracle`)**、**构画 (`ST-SevenDaysCal`)**、**Amily2号助手**、**狐神抚**、**MVU 变量更新 (`MagVarUpdate`)**（及龙血数据库剧情推进） | **柚月手机 (`yuzuki-phone`)**、**iPhonie (`ST-iPhonie`)**、**初月导演 (`random-event-director`)**（及世界引擎暗线推演） |
| **改写 / 润色** | 段落精修、去 AI 味、审校盲审、前置清洗/去清水化 | **柏宝砚 (`ST-BaiBai-Inkwell`)**、**墨韵校样 (`Auto-Rewrite-Studio`)**、**卢克之光 (`subApi`)**、**故事神谕-校正** | L2 通用润色/杀八股插件自动归类 |
| **生图 / 语音** | ComfyUI / NovelAI / OpenAI 生图、分镜提示词、TTS 语音合成 | **柏宝绘 (`ST-BaiBai-Image`)**（及小白X生图/TTS） | **月声TTS (`st-moonvoice-tts`)**、**魔女画匣 (`witch-paintbox`)**、**智库 / NAI神插件 (`zhiku-tavern-helper`)**、**SceneWeave**（及千千结/柚月手机/iPhonie 生图与 TTS 子任务） |
| **向量 / 重排** | Embedding 向量化、Rerank 召回重排 | 自动捕获所有 `/embeddings`、`/rerank`、`/api/vector/*`（含 `query` / `query-multi` / `insert` / `rerank` / `kobold/embed` 及硅基流动）并标注归属插件 | 同步覆盖上述插件及 **Luker 记忆图谱** 的向量/重排请求 |
| **探针 / 其他** | 缓存探针、副 API 连通性测试、未知后台脚本 | **GG缓存-探针**（隐藏 `about:blank` iframe 同步捕获）、各插件连通测试 | 未命中语义的通用后台请求（及 **Luker 工作台**） |

> **覆盖协议与端点**：OpenAI Chat Completions / Responses / Anthropic Messages / Gemini `generateContent` / NovelAI & Horde 文本补全 / Decisions & SystemOne (`/decisions`, `/systemone`) / Embeddings & Rerank (`/api/vector/*`, `/embeddings`, `/rerank`) / 全量 `/api/sd/*` & Google/OpenAI/OpenRouter/NovelAI 生图与 Caption 图生文 / OpenAI, Google, Azure, ElevenLabs, MiniMax, 火山引擎, Breeze TTS 2, Grok/MiMo 等语音端点。

---

## 模式一：酒馆前端扩展（一键安装）

1. 打开 SillyTavern → 右上角 **扩展（积木图标）** → **安装扩展（Install Extension）**。
2. 粘贴本仓库地址并安装：
   ```text
   https://github.com/NorocosA/ST-Traffic-Inspector
   ```
3. 刷新页面后，点击右下角可拖拽的 **「透视」悬浮球**（或左下角 **魔杖菜单 → 请求透视镜**）即可使用。

> 扩展使用 `loading_order: -9999` 挂载在 `window.fetch` 最底层，并同步监听同源 `<iframe>`，与 `shujuku`、柏宝箱、故事神谕、柚月手机等自带 `fetch` 包装层的扩展零冲突。

---

## 模式二（方案 B）：独立本地 HTTP 观测反代网关（适配 Luker / TauriTavern / 手机局域网）

纯 Node.js 原生实现（**零 `npm install` 依赖、无需任何 TLS 自签证书**）：

### 1. 启动反代服务
- **Windows**：直接双击 `proxy/Start-Proxy.bat`（如需手机局域网连接，命令行运行 `proxy\Start-Proxy.bat --lan`）。
- **macOS / Linux / Termux**：
  ```bash
  # 仅本机监听（默认 127.0.0.1:18090）
  node proxy/server.mjs

  # 开启局域网监听（供手机端 Luker / TauriTavern / 手机酒馆连接）
  node proxy/server.mjs --lan --port 18090 --token 你的访问密码
  ```
- 启动后浏览器打开 `http://127.0.0.1:18090/`（或手机打开 `http://<电脑局域网IP>:18090/`）即可进入自适应独立 Web 审查面板。

### 2. 客户端接入方式（二选一）
- **动态多上游前缀（最推荐，一个端口同时抓多个不同中转站）**：
  直接在任意客户端（SillyTavern / Luker / TauriTavern / 柏宝书 / 龙血数据库）的 API Base URL 前加上 `http://127.0.0.1:18090/proxy/`（手机局域网换成电脑 IP）：
  ```text
  http://127.0.0.1:18090/proxy/https://你的中转站或官方API地址/v1
  ```
  *(Web 面板右上角「接入指南 / 配置」内置了一键拼接与复制生成器。)*
- **默认上游模式**：
  在 Web 面板填写默认上游并点击「保存生效」（或启动时加 `--upstream https://...`），客户端直接填：
  - OpenAI 兼容格式：`http://127.0.0.1:18090/v1`
  - Gemini 原生格式：`http://127.0.0.1:18090`

---

## 模块结构与本地测试

```text
core/
  analytics.js         # Prompt Cache 前缀 Diff、断点归因、自动体检规则、TTFT/速度、统计与求助卡
  classify.js          # 端点匹配、调用栈溯源、7 大业务大类归类与调度器
  recognizers/         # 可插拔 L1 识别器注册中心（memory / plot / rewrite / media / probe）
  render-shared.js     # 三端（扩展/反代/离线查看器）共享渲染与 JSON/JSONL 回放导入归一化
  rules.js             # 用户自定义归类规则引擎与实时重归类
  interceptor.js       # 浏览器 fetch + 同源 iframe 旁路抓包、单次网络层干跑与安全导出
  parser.js            # 多协议流式/非流式输入与回复还原
  redact.js            # 按凭证类型脱敏与向量/Base64 大图折叠
ui/panel.js            # 酒馆内响应式双栏/手机单栏两级筛选面板
proxy/                 # 零依赖独立本地 HTTP 反代网关与配套 Web 面板
viewer/                # 零后端纯静态离线脱敏 JSON / JSONL 查看器（支持 GitHub Pages / 反代 /viewer/）
```

运行全量单元测试：
```bash
node --test tests/inspector.test.mjs tests/proxy.test.mjs tests/analytics.test.mjs tests/host-compat.test.mjs
```
