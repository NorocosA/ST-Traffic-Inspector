# ST-Traffic-Inspector（请求透视镜）

> 专为 SillyTavern、**Luker**、**TauriTavern** 等多端 AI 角色扮演客户端打造的**完整输入 & 原始未美化回复**实时审查工具。提供 **「零配置酒馆前端扩展」** 与 **「方案 B：零依赖本地 HTTP 观测反代网关」** 双模式，自动脱敏密钥并透明展示目标域名，全面适配桌面宽屏、分屏窄窗与手机竖屏。

## 双模式怎么选？

| 模式 | 适用场景 | 优点 | 边界 |
| :--- | :--- | :--- | :--- |
| **模式一：酒馆前端扩展（默认推荐）** | SillyTavern / TauriTavern 日常排错 | GitHub 一键安装、**不改任何 API 地址**、不多开进程、带 **JS 调用栈** 精准区分主对话 / 柏宝书 / 龙血数据库 | 捕获「浏览器 → 酒馆后端」中间层（已自动提示后端二次转换）；直连外部 API 则为最终报文 |
| **模式二：本地 HTTP 观测反代（方案 B）** | **Luker / TauriTavern / SillyTavern / 手机局域网** 进阶抓包 | **免 TLS 证书**，捕获 **100% 后端格式转换后的最终真实上游报文**，跨客户端通用，支持 JSONL 脱敏落盘不丢记录 | 需本地启动 `node proxy/server.mjs` 并修改客户端 Base URL 指向反代 |

---

## 核心特性

1. **查看 100% 原始未美化回复（流式 SSE 实时拼接）**
   - 跳过前端正则美化与隐藏标签，原样还原模型输出；
   - 分栏展示 **思考过程（`reasoning_content` / `thinking` / `thought` / `<think>` / `<think_nya>`）**、**原始正文**、**工具调用（`tool_calls`）** 与 **上游报错原文**。
2. **专治大卡截断，完整保留全部输入**
   - 几十万字大卡完整保留所有 `messages` 与 `tools` 定义，绝不折叠 `[Object]`、绝不截断；
   - 每条消息带字符数占比进度条、按角色筛选、全文关键词检索、一键展开与单条复制。
3. **非正文请求全捕获 & 热门生态兼容**
   - **柏宝书（`ST-BaiBai-Book`）**：自动识别单楼摘要、重摘要压缩、Query 重写、向量嵌入；
   - **龙血玄黄·数据库（`AlbusKen/shujuku`）**：`loading_order: 1` 链底零冲突，零层接管取消不误报，兼容 `pristineFetch` 及 OpenAI Chat / Responses / Messages / Gemini 四种直连协议与向量/重排；
   - **酒馆助手（`JS-Slash-Runner`）**：记录预设脚本改写后实际发出的最终报文。
4. **手机端深度适配 & 按当前页面宽高比动态布局**
   - 实时监听 `visualViewport` 与窗口宽高比，自动在 **桌面宽屏双栏**、**分屏紧凑双栏** 与 **手机竖屏全屏单栏抽屉（列表 ↔ 详情带「← 返回列表」）** 之间平滑切换；
   - 自动适配移动端 `100dvh`、刘海屏/底部安全区（`safe-area-inset-*`），并规避酒馆 `<=1000px` 移动端 `html` 零高度塌缩导致的浮层偏移。
5. **隐私安全自动脱敏 & 目标域名透明可查**
   - 强制打码 `Authorization`、`x-api-key`、`x-goog-api-key`、`proxy_password`、`custom_include_headers`、URL `key=` 参数、URL 内嵌账密及常见 `sk-` / `AIza` 密钥；
   - **透明保留目标请求域名**，方便核查是否存在异常第三方请求；支持一键导出脱敏 **Markdown / JSON** 报告。

---

## 模式一：酒馆前端扩展（一键安装）

1. 打开 SillyTavern → 右上角 **扩展（积木图标）** → **安装扩展（Install Extension）**。
2. 粘贴本仓库地址并安装：
   ```text
   https://github.com/NorocosA/ST-Traffic-Inspector
   ```
3. 刷新页面后，点击右下角可拖拽的 **「透视」悬浮球**（或左下角 **魔杖菜单 → 请求透视镜**）即可使用。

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

## 本地运行测试

```bash
node --test tests/inspector.test.mjs tests/proxy.test.mjs
```
