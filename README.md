# DSH Preset Enhance

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

在 DeepSeek Harness 中使用 SillyTavern 预设，管理提示词、预填充、正则与工具开关。

- **预设编辑**：工作台与 SPreset 编辑器，支持顺序、深度注入、变量宏、自动保存和单文件分享。
- **正则处理**：同一面板配置提示词与正文规则；正文分包只替换显示，不改写聊天记录。
- **请求调试**：消息预览、紧凑 Raw JSON、完整工具字段，以及按模式编辑的 DSH 系统模板。
- **预填充与工具**：Assistant 前缀续写、DSML 转换、实验性正文提取、逐工具开关与分组。
- **插件接入**：动态模板、酒馆 marker 关联、历史消息处理与预设只读 API。

> 当前源码（包版本 **0.3.9-alpha.1**）支持 DSH **0.2.1、0.2.2、0.2.3（从 alpha.2 起）、0.3.0 和 0.4.0（从 alpha.1 起）**。npm 已发布包的兼容范围以各自的 `engines.dsh` 为准。详见[兼容记录](docs/README.md#兼容与验证记录)。

## 安装与升级

按需选择 npm 安装通道（不写 `@标签` 默认安装 `latest`）：

| 通道 | 插件包名（插件页填写） | 命令行安装 |
| --- | --- | --- |
| 默认发布 `latest` | `dsh-preset-enhance`（或 `dsh-preset-enhance@latest`） | `dsh plugin --profile web add dsh-preset-enhance@latest` |
| RC 预览 `next` | `dsh-preset-enhance@next` | `dsh plugin --profile web add dsh-preset-enhance@next` |
| 实验版本 `alpha` | `dsh-preset-enhance@alpha` | `dsh plugin --profile web add dsh-preset-enhance@alpha` |

### 方式一：DSH 插件页安装（桌面端 / Web 推荐）

适用于 DSH 桌面端与内置 Web 界面，无需打开终端或手动运行 pnpm（DSH `0.2.0+` 内置插件页）：

1. 在 DSH 侧边栏打开「插件」，点击「添加插件」。
2. 在「包名或地址」中填入上表对应的插件包名（例如 `dsh-preset-enhance` 或 `dsh-preset-enhance@next`）。如果默认源访问较慢或失败，可展开「安装源」切换为「中国大陆镜像源」或「npm 官方源」。
3. 点击「安装」；完成后点击「立即启用」（或在插件列表中手动启用）。若页面提示需要重启，按提示重启 DSH 即可。
4. **页内升级 / 切换通道**：支持版本检查的 DSH 可在插件详情页「版本」区直接点击「更新」（勾选「显示预发布版本」可查看 RC / alpha）；若提示插件已安装无法覆盖，先在插件详情页「卸载」再重新添加即可（预设和工作台配置保存在独立数据目录中，卸载重装不会删除已有预设）。

### 方式二：命令行安装

使用 CLI 管理 profile 时，直接运行上表中的 `dsh plugin --profile web add ...` 命令，完成后重新启动 `dsh web`。本地构建与分包安装见[开发验证](docs/DEVELOPMENT.md)。

### 初次使用与注意事项

- **初次使用**：插件启用后，在侧边栏打开「预设工作台」；导入预设后，新建「预设模式」对话即可使用，已有会话可用 `/preset on` 或 `/preset off` 控制注入。输入 `/preset save [名称]` 可将当前会话的正文、思考和工具记录另存为预设。
- **主包与正文分包**：从 `0.3.6-alpha.1` 起沿用 `dsh-preset-enhance` 安装入口，由主包携带正文分包，同一插件页可分别启停。原有预设和配置保留，正文替换默认关闭，无需换装 `bundle`。
- **预填充与分享边界**：当前源码导入分享文件时会恢复其中的**全局预填充设置**，工具配置仍需单独导入。预填充需使用支持 Chat Completions 的连接（如 `DeepSeek-预设增强`）；`Messages` 不支持预填充。

## 文档

| 内容 | 入口 |
| --- | --- |
| 工作台、协议、预填充与工具管理 | [使用指南](docs/guides/WORKBENCH.md) |
| 正则配置、正文分包与升级 | [正文正则](docs/api/DISPLAY_REGEX.md) |
| 消息预览与原始请求 | [请求预览](docs/guides/REQUEST_PREVIEW.md) |
| 模式系统模板、宏与请求参数 | [系统模板](docs/api/DSH_SYSTEM_TEMPLATE.md) |
| 预设导入导出 | [分享格式](PRESET_FORMAT.md) |
| 外部插件与内部 agent 接入 | [模板 API](docs/api/TEMPLATE_API.md) · [只读 API](docs/api/PRESET_READ_API.md) |
| 架构与开发 | [插件架构](docs/ARCHITECTURE.md) · [开发验证](docs/DEVELOPMENT.md) |

文档对应当前源码。完整索引及各版本兼容记录见[文档导航](docs/README.md)。

[MITNC-1.0 许可证](LICENSE)（MIT 条款，但排除 Anthropic PBC 及其关联方）
