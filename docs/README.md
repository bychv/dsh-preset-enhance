# 文档导航

本文对应当前源码。

- **历史版本节点**：外部动态预填充、纯正文历史和闲置标记候选在 `0.3.7-rc.2` 加入；DSH `0.2.3-alpha.2` 适配在该版本发布后加入。
- 主包、正文包和组合入口的 `engines.dsh` 均已覆盖 DSH `0.4.0-alpha.1` 至 `0.4.0`，完整范围见[工作台指南](guides/WORKBENCH.md)。

## 使用与接入

| 目的 | 文档 |
| --- | --- |
| 预设模式的能力、适用场景与任务示例 | [模式说明与如何使用](guides/PRESET_MODE.md) |
| 安装、工作台、预填充与工具管理 | [使用指南](guides/WORKBENCH.md) |
| 请求处理流程、模块分工与生命周期 | [插件架构](ARCHITECTURE.md) |
| 构建、测试与打包命令 | [开发验证](DEVELOPMENT.md) |
| 查看消息、折叠历史、结构化 Raw 与工具续轮 | [请求预览](guides/REQUEST_PREVIEW.md) |
| SPreset 正则编辑、可选正文显示包与配置接口 | [正文正则](api/DISPLAY_REGEX.md) |
| 实验性 SPreset 工具注册、调用消费与脚本边界 | [SPreset 工具](api/SPRESET_TOOLS.md) |
| 按模式分段编辑 DSH 正文、动态宏、输出上限与流式开关 | [系统模板与请求参数](api/DSH_SYSTEM_TEMPLATE.md) |
| 导入、导出和分享字段 | [单文件格式](../PRESET_FORMAT.md) |
| 外部模板注册、纯正文历史、动态预填充与 chatHistory 修改 | [模板 API](api/TEMPLATE_API.md) |
| 内部 agent 查询预设与预填充摘要、HTTP 权限 | [预设只读 API](api/PRESET_READ_API.md) |

## 当前实现范围

- **已实现**：外部静态和动态模板、纯正文历史、闲置标记候选、标记自动关联与冲突选择、`chatHistory` 深度修改；外部插件可为动态预填充标记提供本轮前缀；工作台提供实际请求预览、结构化 Raw、按模式编辑的系统模板和请求参数；已加入 SPreset 附加功能正则编辑器、可选正文正则显示包，以及可开关的实验性 SPreset 纯数据脚本与工具支持。
- **规划中 / 未实现**：通用提示词序列处理链尚未实现；组件、选项栏、MVU 及通用脚本运行时相关设计不代表本分支已有可调用接口。接口调用以 `api/` 为准，规划及交接见 `plans/`。

## 兼容与验证记录

DSH `0.4.0-alpha.1` 的兼容检查会拒绝仅声明到 `0.3.0` 的旧包。更新声明后，沙盒独立 Web 配置无需版本豁免即可安装本地主包和正文包。浏览器验证了会话右侧栏、工作台加载和切页后的滚动位置恢复。使用宿主 AgentLoop 和模拟上游验证了标准模式与预设模式的工具禁用和续轮、系统模板分段编辑与预览、同轮插话、纯图片输入和 Beta 预填充。未调用外部模型。

插件 `0.3.8-rc.2` 在 DSH `0.3.0-rc.3` 沙盒使用真实 AgentLoop 和模拟上游验证了首轮、同轮插话、纯图片以及 Beta 预填充，核对了动态模板、最近用户消息宏和正则替换范围。

插件 `0.3.8-rc.1` 在 DSH `0.3.0-rc.1` 的独立 Web 配置中验证了双包加载、工作台完整与轻量配置接口、正文包可用状态及前端模块加载。另用宿主 AgentLoop 和内存适配器验证了双轮注入、宏计数和历史隔离，未调用外部模型。

| 文档 | 范围 |
| --- | --- |
| [DSH 0.4.0 兼容记录](compatibility/DSH_0.4.0_COMPATIBILITY.md) | 宿主源码对照、输出上限、Chat 响应诊断与沙盒验证 |
| [DSH 0.2.3 兼容记录](compatibility/DSH_0.2.3_COMPATIBILITY.md) | 双包兼容范围、增量系统提示词与沙盒请求验证 |
| [2026-12-11 工具历史缺失思考审计](testing/2026-12-11-MISSING_REASONING.md) | 原版历史来源、输出侧修复、停用插件后的持久历史回放与官方接口验证 |
| [0.3.7 RC 发版前自检](testing/2026-11-04-RC_PREFLIGHT.md) | 新增附件、alpha.3 宿主、双包发布清单与验证边界 |
| [2026-10-28 系统模板验证](testing/2026-10-28-SYSTEM_TEMPLATE_SECTIONS.md) | 分段覆盖、整篇兼容、实际宿主组装复用、工具续轮及模块缺失时的配置加载 |
| [2026-10-28 实验工具验证](testing/2026-10-28-SPRESET_TOOLS.md) | 官方注册与执行、调用消费、失败恢复及非流式预填充 DSML |
| [DSH 0.2.2 兼容记录](compatibility/DSH_0.2.2_COMPATIBILITY.md) | 工具准入、模型选择、真实宿主假接口与旧版核心服务验证 |
| [DSH 0.2.1 兼容记录](compatibility/DSH_0.2.1_COMPATIBILITY.md) | 初始适配基线与后续验证入口 |
| [2026-10-04 接入验证](testing/2026-10-04-ALPHA_INTEGRATION.md) | 真实宿主、HTTP、工具及插件生命周期 |
| [2026-10-04 系统模板验证](testing/2026-10-04-SYSTEM_TEMPLATE.md) | 524 项回归、真实提示词服务及输入后切换模式的页面验证 |
| [2026-10-13 工作台 UI 验证](testing/2026-10-13-WORKBENCH_UI.md) | 折叠偏好、页面实例与滚动保留、正文手柄隐藏与恢复 |
| [2026-10-16 工作台与预填充验证](testing/2026-10-16-WORKBENCH_PREFIX.md) | 跨会话连接释放、模式按钮、思考/正文目标及短请求 |
| [2026-10-14 皮肤与正文正则验证](testing/2026-10-14-SKIN_REGEX.md) | 气泡背景、明暗主题与关闭恢复 |
| [2026-10-14 npm 升级验证](testing/2026-10-14-NPM_UPGRADE.md) | npm 0.3.5 至 0.3.6、依赖安装、配置保留与启停重启 |
| [2026-10-13 包与启停验证](testing/2026-10-13-PACKAGE_LIFECYCLE.md) | TypeScript 文件整理、原主包入口升级、同页分包与正文开关联动 |
| [2026-10-12 正则验证](testing/2026-10-12-DISPLAY_REGEX.md) | 编辑、Worker、流式正文与配置生命周期 |
| [2026-10-12 alpha.2 编辑器验证](testing/2026-10-12-SPRESET_ACTIONS.md) | 真实安装、快捷操作、保存与宿主重启持久化 |

测试数量与结论属于各次记录的代码快照，不应理解为每次文档更新都重新运行。

## 设计与任务

- [分包任务索引](plans/PACKAGE_IMPLEMENTATION_TASKS.md)：本分支交付范围与后续任务。
- [动态模板与请求预览方案](plans/DYNAMIC_TEMPLATE_PREVIEW_PLAN.md)：已实现功能的设计依据及边界。
- [模板、序列处理及脚本接口方案](plans/PLUGIN_TEMPLATE_CONTRACT_PLAN.md)：插件解耦与后续扩展。
- [显示分包方案](plans/DISPLAY_REGEX_PACKAGE_PLAN.md)：显示侧正则、组件和独立状态。
- [工具分组约定](plans/TOOL_GROUPS_IMPLEMENTATION.md)：工具配置分组及保存规则。

## Agent 协作

[工作指引](../AGENTS.md)提供代码入口与验证约定；[Agent Notes](../.agents/notes/README.md)记录跨任务需要保留的决策依据。使用手册与接口契约仍以本目录为准。

压缩兼容的后续扩展已按用户决定[废弃](../.agents/notes/rejected/architecture/2026-10-06-compaction-compatibility.md)，保留已有检查点保护，不再作为待实施任务。
