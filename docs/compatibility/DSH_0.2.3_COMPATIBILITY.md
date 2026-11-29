# DSH 0.2.3 兼容

当前源码的主包、正文包和兼容入口均纳入 DSH 0.2.3-alpha.2 起的 0.2.3 系列。沙盒验证使用 DSH 0.2.3-alpha.2、0.2.3-alpha.3 和 Node.js 24.22.3。宿主变更见 [alpha.2 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.2)和 [alpha.3 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)。

DSH 从 0.2.3 起按来源保存系统提示词。一轮可能只追加变化的段落，也可能沿用之前的段落。插件按消息的段落元数据合并这些记录，处理段落撤销和整篇重建，再用有效正文核对本轮组装结果。替换或撤销的通知不会进入可编辑模板。旧宿主继续按整篇系统提示词核对，两个路径都核对本轮工具清单。

0.2.3-alpha.3 的工具服务通过 `getAll(scope)` 提供模型声明。PTC 的模型声明只有 `run_code`，工具工作台还需读取该作用域所选 PTC 注册器的绑定。工具开关和实验性 SPreset 工具在宿主锁定 `ToolStep` 前应用，关闭的 PTC 工具也会从本轮 SDK 声明中移除。旧宿主继续使用 `tools.schemas` 和原有声明准备路径。

alpha.3 将客户端升级至 React 19，并允许按包启用实验性脚本和样式隔离。主包和正文包使用宿主默认的客户端加载方式。正文包仍会读取对话正文节点来渲染替换结果，验证覆盖默认 Web 加载路径。

## 验证

- 在 0.2.3-alpha.2 的独立 Web profile 安装主包和正文包的本地 tarball，确认两个包实际加载，工作台 API、正文包状态及上下文附件可用。
- 在 0.2.3-alpha.2 和 0.2.2-rc.5 上，用回环假端点分别验证系统提示词分段覆盖、禁用、整篇覆盖、宿主 complete 规则、草稿预览以及同轮工具调用后续写。
- 在 0.2.3-alpha.2 上核对动态预填充的实际请求。首请求包含生成前缀和 `prefix: true`，工具续轮包含工具结果，生成器只运行一次。
- 在 0.2.3-alpha.3 的独立 Web profile 安装本地双包，使用回环端点核对 Chat、Messages、动态预填充 `prefix`、工具续轮、Native 与 PTC 开关切换及 SPreset 工具执行。两个本地 MCP 服务在 Native 和 PTC 模式下均可发现并按服务分组。浏览器验证了原生右栏、嵌入工作台、User-Agent 设置和正文正则渲染。
- 在 alpha.2 重跑双包安装、请求和浏览器测试，确认旧版接口仍可正常使用。回归测试覆盖增量系统提示词、声明锁定前应用工具限制和卸载清理。
