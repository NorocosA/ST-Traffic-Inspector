# ST-Traffic-Inspector（请求透视镜）

> 专为 SillyTavern 打造的**完整输入 & 原始未美化回复**实时审查扩展，自动脱敏 API Key，兼容大卡、流式/非流式、记忆/摘要扩展与多协议直连。

## 核心特性

1. **查看 100% 原始未美化回复（含流式 SSE 自动拼接）**
   - 不经过前端正则、HTML 美化与隐藏标签过滤，原样还原模型输出。
   - 独立分栏展示 **思考过程（`reasoning_content` / `thinking` / `thought` / `<think>` / `<think_nya>`）**、**原始正文**、**工具调用（`tool_calls`）** 与 **上游报错原文**。
2. **彻底解决 PowerShell 玩大卡显示不全的问题**
   - 完整保留几十万字大卡的所有 `messages` 与 `tools` 定义，绝不因 Node `util.inspect` 折叠成 `[Object]` 或被终端缓冲区截断。
   - 每条消息带字符数占比进度条、按角色筛选、全文关键词检索、一键展开/折叠与单条复制。
3. **非正文请求全捕获 + 智能来源标注**
   - 除主对话外，同步捕获并自动标注各类记忆/摘要/填表/召回请求：
     - **柏宝书（`ST-BaiBai-Book`）**：单楼摘要、重摘要压缩、Query 重写、向量嵌入。
     - **龙血玄黄·数据库（`AlbusKen/shujuku`）**：零层接管、填表/更新、剧情推进、上下文工具传输、向量/重排、以及 OpenAI Chat / Responses / Messages / Gemini 四种直连协议。
     - **酒馆助手（`JS-Slash-Runner`）** 改写后的最终真实报文及其他第三方扩展。
4. **隐私安全自动脱敏 & 目标域名透明可查**
   - 实时自动打码 `Authorization`、`x-api-key`、`x-goog-api-key`、`proxy_password`、`custom_include_headers`、URL `key=` 参数、URL 内嵌账密及常见 `sk-` / `AIza` 密钥；
   - **保留目标请求域名透明可见**，方便安全审计与核查是否存在异常第三方请求；支持一键导出脱敏 **Markdown** 或 **JSON** 报告。

## 安装方式（通过 GitHub 链接一键安装）

1. 打开 SillyTavern → 右上角 **扩展（积木图标）** → **安装扩展（Install Extension）**。
2. 输入本仓库链接并点击安装：
   ```
   https://github.com/NorocosA/ST-Traffic-Inspector
   ```
3. 刷新页面后即可通过以下任意入口打开面板：
   - 页面右下角可拖拽的 **「透视」悬浮按钮**；
   - 输入框左下角 **魔杖菜单 → 请求透视镜**；
   - 扩展设置页 → **请求透视镜 (Traffic Inspector)**。

## 兼容说明（`AlbusKen/shujuku` / `ST-BaiBai-Book` / 酒馆助手）

- 本扩展设置 `loading_order: 1`，以纯只读旁路方式挂载在 `window.fetch` 最底层：
  - 透传原始 `(input, init)` 及 `Symbol.for('acu.internal-generation-fetch')` 等内部标记，绝不篡改请求体或吞掉 `AbortError`；
  - 对响应流使用 `response.clone()` 独立异步读取，不阻塞、不消耗业务流；
  - `shujuku` 零层接管取消的宿主原请求不会误产生报错记录，`pristineFetch_ACU` 绕过自身包装后发出的真实请求会被完整记录。

## 本地运行测试

```bash
node --test tests/inspector.test.mjs
```
