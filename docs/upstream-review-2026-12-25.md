# MeteorAgent 上游更新检查（2026-12-25）

核对日期为 2026-12-25。本次对比了 Pi 官方 [v1.9.0](https://github.com/earendil-works/pi/releases/tag/v1.9.0) · [v1.9.1](https://github.com/earendil-works/pi/releases/tag/v1.9.1) · [v1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0) · [v1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0)、上游 [agegr/pi-web](https://github.com/agegr/pi-web/releases/tag/v0.25.0)（v0.10.0–v0.25.0 及 12-25 主线）以及内置插件最新版本。

## 已合并项

### 1. Pi SDK 1.8.0 → 1.11.0 与运行时安全依赖

- 将全部 8 个 `@earendil-works/*` 包（`pi-agent-core`、`pi-ai`、`pi-codemode`、`pi-coding-agent`、`pi-mcp`、`pi-schema`、`pi-telemetry`、`pi-tui`）精确钉在 `1.11.0`，防止传递依赖混装。
- 纳入新模型目录与能力修复：`gpt-6.3-astra`、`claude-opus-5-6`、`claude-sonnet-5-6`、`gemini-helium`、Claude 5.6 非严格工具 schema 自动重试、Qwen/DeepSeek 思维开关 `off` 修复、系统提示词 `model` 段与切模型同步、Windows `powershell`/`bash` shell 查找缓存与 `POWERSHELL_TELEMETRY_OPTOUT=1`、MCP stdio 退出防挂死、`ModelRuntime.dispose()` 等。
- 适配 Pi 1.11.0 的文件工具路径语义（不再剥离前导 `@`）：`@` 补全菜单、文件树提及、行号引用与保存图片路径均改为纯路径格式（含空格或 `/single` 加引号、`!cmd` 加 `./` 前缀）；目录钻取通过 `nextAtQuery()` 无 `@` 延续；`lib/file-attachments.ts` 兼容读取历史 `@path` 与新版纯路径两种图片附件记录。
- 升级 `next` 到 `16.5.3`、`eslint-config-next` 到 `16.5.3`、`katex` 到 `0.19.1`、`semver` 到 `7.8.6`（修复 `GHSA-rfgr-cjwv-66j6` ReDoS），并将 `semver` 纳入 `bin/prepare-runtime.js` 校验。

### 2. 上游 `agegr/pi-web` 安全与核心运行时修复

- **Next.js 预览密钥启动轮换**（`0f36ef55` + 桌面端只读适配）：新增 `bin/rotate-preview-secrets.js`；桌面端 `desktop/server.cjs` 采用纯内存 `prepareInMemoryPreviewSecrets()` 轮换 `.next/server/preview-props.json` 与 `.next/prerender-manifest.json`，不修改已签名的只读 macOS `.app` 或 Windows 安装目录，任一缺失/损坏则拒绝启动。
- **防点击劫持响应头**（`#1827`）：新增 `lib/frame-ancestors.ts` 并在 `proxy.ts` 为页面响应添加 `Content-Security-Policy: frame-ancestors 'self'` 与 `X-Frame-Options: SAMEORIGIN`（支持 `PI_WEB_FRAME_ANCESTORS` 配置）。
- **Next.js 上传与图片优化收口**：`next.config.ts` 增加 `experimental.proxyClientMaxBodySize: "128mb"` 与 `images: { unoptimized: true }`。
- **全链路子进程环境变量脱敏与中止防挂死**（`#647`、`#1235`、`#1676`、`#1686`、`#1693`、`#1732`、`#2175`、`#2191`、`7d7d209a`）：
  - `lib/project-command-env.ts` 统一剥离 `PORT`、`NODE_ENV`、`NEXT_*`、`PI_WEB_PASSWORD` 以及 MeteorAgent 注入的 `MAGENT_RELAY_IMAGE_KEY_*`。
  - 补充 `createProjectCommandPowerShellExtension`、`defaultActive: false`、shell operations 复用缓存、以及 `ABORT_SETTLE_GRACE_MS` 孤儿进程句柄释放保护。
  - 将 `bash`/`powershell` 脱敏适配同步接入主会话、子代理新建与子代理重开（开启扩展时同时预挂两个非激活适配器，并过滤隐藏宿扩展避免误授工具权限），同时脱敏终端、git（worktree / status）与 `npx` 子进程环境。
- **子代理上下文截断修复**（`#2017`）：`inherit_context` 超长截断时改为保留最近消息，而非旧消息。
- **Worktree 与文件路径边界加固**（`#1867`、`#1972`）：`/api/worktrees` 仅在仓库/worktree 根目录放行工作树白名单及增删操作；文件上传与删除拒绝 NTFS 流语法（`:`）及 `.git` / `GIT~1` 路径段。

### 3. 内置插件推荐版本更新

| 软件内名称 | 原推荐版本 | 更新后版本 | 变更要点 |
| --- | ---: | ---: | --- |
| 网页访问 | 0.48.0 | 0.49.0 | 支持自定义搜索/抓取 provider、本地 PDF 读取、Gemini Web/DDG 修复、answer 模式用量上报（注意移除 14 个转售 SERP 内置源，改为自定义 recipe） |
| 文档处理 | 4.0.0 | 4.0.0 | 已是最新 |
| 图片生成 | 0.1.46 | 0.1.48 | 升级 Pi 1.10 基线、支持 Gemini Nano Banana 3、更准确的 provider 错误上报与尺寸能力过滤 |
| 电脑操作 | 0.1.46 | 0.1.48 | 升级 Pi 1.10 基线、空闲超时配置、懒加载 MCP 客户端、绑定来源会话的确认授权加固与截图溯源 |

## 已合并的推荐机制（Phase 2：A1–A5、B1–B2）

### A1. 侧聊 Prompt Cache 复用与主会话历史折叠（`#1894`、`#2072`、`#2163`）
- 侧聊不再在构建会话时剔除工具声明，保持与父会话一致的工具定义前缀以最大化命中提示词缓存；改为通过执行期 `tool_call` 拦截禁用子代理控制工具（`lib/side-tool-policy.ts`）。
- 侧聊面板自动在分界条目处将继承的父会话历史默认折叠，提供一键展开/收起按钮（`lib/session-side-question.ts`、`lib/session-reader.ts`、`components/ChatWindow.tsx`）。

### A2. MCP 设置界面 + Code Mode + `/mcp` 与 Codemode 卡片（`agegr/pi-web` v0.10–v0.22 + Pi 1.11）
- 新增全局/项目 `mcp.json` 管理后端（`lib/mcp-config.ts`、`app/api/mcp/route.ts`、`app/api/mcp/test/route.ts`）：支持粘贴 JSON、`pi mcp add`、`claude mcp add`、`npx` 命令或 URL 智能导入、密钥脱敏与编辑保留、项目级 `mcp.json` 禁止设置 `auth`、全局服务项目级覆盖、真实 `McpClient` 连接测试（回显工具列表与 `readOnlyHint`）以及 Code Mode 模式/内联预算配置。
- 新增 `lib/mcp-runtime.ts` 并接入主会话与子代理运行时：内置挂载 `builtin:tool-search`、`builtin:codemode`、`builtin:mcp`，为 stdio MCP 注入脱敏环境变量，并在 Plan 模式、Read-only 工具预设与只读子代理中自动拦截未标注 `readOnlyHint: true` 的 MCP 工具；支持 `PI_WEB_DISABLE_MCP` 运维开关。
- 新增 `Settings › MCP` 面板（`components/McpConfig.tsx`）、`/mcp` 内置斜杠命令以及 `codemode` 工具调用卡片（展示执行脚本、嵌套工具调用、耗时与费用，`lib/codemode-view.ts`、`components/MessageView.tsx`）。

### A3. 子代理协作增强（`#2033`、`#1742`、`#1448`、`#1187`）
- 新增 `stop_subagent` 工具（仅允许中止归属于当前父会话的运行中子代理），并为 `get_subagent_result` 支持 `wait_timeout`（默认 1800 秒）。
- 后台子代理完成结果在父会话运行期间直接通过 `steer` 在当前轮边界送入，已消费结果不重复通知；支持 `model:thinkingLevel` 组合解析（兼容 Ollama `qwen3:latest` 标签）。
- 子代理配置新增 `mcp` 开关（`lib/subagents.ts`、`app/api/subagents/profiles/route.ts`、`components/AgentsConfig.tsx`），允许特定 profile 按需启用受只读策略约束的 MCP 工具。

### A4. 性能优化、载荷裁剪与 SSE 断线补齐（`#2308`、`#1193`、`#1306`、`#2294`、`#2295`、`#2070`）
- 新增 `/api/sessions/[id]/entries/[entryId]/user-image`（`deferUserImages`），历史用户消息中的 base64 图片改为按 URL 懒加载，编辑历史消息时自动异步回填图片草稿。
- 剥离浏览器侧无用的 `thinkingSignature` 载荷（会话读取与 SSE 实时事件），并为轻量状态轮询提供 `?slim=1` 省略 `systemPrompt`。
- `MermaidBlock.tsx` 与 `FileViewer.tsx` 改为 Prism 主题子路径按需导入（仅打包 `vs` 与 `vsc-dark-plus`）；`lib/markdown.ts` + `hooks/useLazyMarkdownPlugins.ts` 对不含原生 HTML 的 Markdown 完全跳过 `rehype-raw`（`parse5`）解析并按需懒加载。
- `lib/agent-event-connection.ts` 与 `hooks/useAgentSession.ts` 增加 `onResumed` 断线重连检测，在流中断恢复后自动重拉会话与运行状态、补齐漏收的工具结果并在后台已结束时平稳结算 UI。

### A5. 吸顶折叠头、` ```diff ` 补丁视图与 FileViewer 内联编辑（`#2271`–`#2274`、`#2173`、`#1936`）
- 新增 `lib/scroll-parent.ts`、`hooks/useFoldInPlace.ts` 与吸顶折叠头样式：展开的长代码块、思考块与工具卡片在滚动阅读时表头吸顶，点击收起后锚定原视口位置不跳屏。
- 升级 `lib/patch.ts`（清理 `a/`/`b/` 与 `/dev/null`、无 `@@` 头时不伪造行号）并新增 `components/DiffCodeBlock.tsx`，在聊天回复与 Markdown 预览中将 ` ```diff ` / ` ```patch ` 渲染为带行号、增删统计与原始切换的结构化补丁视图。
- 新增 `lib/text-edit.ts` 与 `PUT /api/files/[...path]`（ADR 0009），并在 `components/FileViewer.tsx` 增加文本内联编辑、`Cmd/Ctrl+S` 保存、SHA-256 乐观锁并发冲突横幅（保留草稿并支持重新加载或覆盖）及原始 UTF-8 BOM / CRLF 换行符保留，严格拒绝符号链接、`.git`/`GIT~1` 与越界路径。

### B1. Extension Web Cards（ADR 0008，与 `meteoragent_ask_user` 并存）
- 新增 `lib/web-plugins.ts`、`lib/web-card-shell.ts`、`app/api/web-plugins/route.ts`、`hooks/useWebCards.ts`、`components/WebCardFrame.tsx`、`components/PluginToolCard.tsx`、`components/PluginUiCard.tsx`，完整接入 `pi-web/v1/tool-card` 与 `pi-web/v1/claim-ui`（`float` / `panel`）事件总线协议。
- 卡片在零网络严格 CSP 沙箱 iframe 中执行，模块读取严格限制在扩展自身目录（防路径穿越与符号链接逃逸）并支持 Node 原生 TypeScript 去类型，出错或超时自动回退原生工具卡片或终端面板；现有零配置 `meteoragent_ask_user` 原生问答完全保留。

### B2. Electron 桌面端增强（`#2164`、`#2195`、`#2231`、`#2275`）
- 新增 `desktop/shell-env.cjs` 与 `desktop/desktop-settings.cjs`（并同步加入 `desktop/package-macos.sh` / `desktop/package-windows.sh` 打包清单）。
- macOS GUI 启动自动读取用户 login shell 环境变量（带哨兵分隔与 3 秒超时回退），确保 `nvm`/`conda`/`cargo`/`brew` 工具链可用。
- 支持持久化自定义端口（默认 `30341`，启动冲突检测并引导切至空闲端口）、应用菜单「本地端口…」「登录时启动（后台静默启动）」「检查更新…」。

## 刻意不替换的机制（Category C）

1. **Pi 1.11 原生 `models.json` `type: "image"`**：当前仅内置 `openrouter-images`/`openrouter-chat-images`/`pi-image` 且仅限 codemode/扩展调用，不替代流星中转 OpenAI `/v1/images/generations` + `@amaster.ai/pi-image-gen@0.1.48` 方案；已通过全链路子进程环境变量脱敏消除 `MAGENT_RELAY_IMAGE_KEY_*` 泄露风险。
2. **Pi `appendUsage()` 统一用量统计**：未与现有 `turn-relay-billing.ts` / `relay-image-billing.ts` 强行叠加，避免在未完成去重前出现重复计费显示。
