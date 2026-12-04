# MeteorAgent 上游更新检查

核对日期为 2026-12-04。Pi 官方稳定版为 1.8.0。本次在 MeteorAgent v0.1.33 源码上更新 `pi-agent-core`、`pi-ai`、`pi-coding-agent` 和 `pi-tui`，继续使用 Node.js 22.19.0 或更新版本。 [Pi 1.6.1](https://github.com/earendil-works/pi/releases/tag/v1.6.1) · [Pi 1.7.0](https://github.com/earendil-works/pi/releases/tag/v1.7.0) · [Pi 1.8.0](https://github.com/earendil-works/pi/releases/tag/v1.8.0)

## Pi SDK

- 新增 MCP 2026-07-28 协议兼容。并发提示词排队、长历史读取、部分临时 SSE 故障重试，以及 Claude 推理签名和 Gemini 工具续轮修复随 SDK 更新纳入。实际中转效果取决于使用的协议和服务端响应。
- 恢复已有会话时显式沿用其记录目录，派生分支仍写入原存储位置。Magent 提前保存新草稿时会创建目录，适配 Pi 延迟创建会话目录的行为。
- 中转仍按实际授权分组和配置解析模型。补齐上游目录移除的 Claude Sonnet 4.5 旧别名能力，DeepSeek Flash 0731 按新版目录支持 low、high 和 max，继续使用文本输入。
- Windows 的命令启动依赖沿用 cross-spawn 7.1.2，Pi 的 minimatch 采用上游 11.0.9。Pi 新增的 `appendUsage()` 暂未接入 Magent 的用量汇总，以免重复合计已有的子代理和图像账单。

## 内置插件

| 软件内名称 | 此前推荐 | 核对后版本 | 上游 |
| --- | ---: | ---: | --- |
| 网页访问 | 0.30.0 | 0.48.0 | [pi-web-access](https://github.com/nicobailon/pi-web-access/releases/tag/v0.48.0) |
| 文档处理 | 4.0.0 | 4.0.0 | [pi-docparser](https://www.npmjs.com/package/pi-docparser/v/4.0.0) |
| 图片生成 | 0.1.17 | 0.1.46 | [pi-image-gen](https://www.npmjs.com/package/@amaster.ai/pi-image-gen/v/0.1.46) |
| 电脑操作 | 0.1.17 | 0.1.46 | [pi-computer-use](https://www.npmjs.com/package/@amaster.ai/pi-computer-use/v/0.1.46) |

网页访问新增可选搜索渠道，并改善超时切换和正文提取。生图结果按插件新版报告的实际生成数量汇总，展示截短时也可计入完整用量。电脑操作更新了平台驱动，沿用会话工具模式和启用状态。

自动准备插件时使用上述版本。低于推荐版本的全局内置插件可自动升级，用户自行固定的版本及已经安装的更高版本继续由用户管理。
