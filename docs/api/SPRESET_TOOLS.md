# 实验性 SPreset 工具

在预设工作台的「工具预设」面板开启「当前预设的 SPreset 工具（实验性）」，随后保存或等待自动保存。开关按预设存储、默认关闭（分享文件导入后也默认关闭，需接收者自行开启）；关闭后，下次工具准入会移除该预设注册的工具。

## 支持范围

- **工具注册与管线**：读取 `extensions.SPreset.ToolBindings`，以关联条目在当前顺序表中的启用状态及绑定开关为条件，运行 `code` 取得工具名称、说明、JSON Schema 和 `action`（`code` 为权威定义，`form` 仅为编辑镜像；工具名称冲突会报错，不覆盖宿主或其他插件工具）。工具通过 DSH 官方工具注册与执行管线工作，支持调用、返回值、原生工具历史及续轮，已有工具开关仍生效。
- **输出预处理与调用消费**：支持 `OutputPreprocessing` 的纯函数 `script`，以及 `consumeToolCalls` 和 `toolCallFormatter`。输出预处理开启且消费开启时，原生工具模式下所有工具调用均转交 `formatter`，成功后成为 `assistant` 正文（跳过 `action` 与工具续轮）；`formatter` 未开启时使用默认参数转文本，失败时恢复原工具调用交回 DSH 处理（沿用 SPreset 规则，不自动推断哪些工具属于正文）。
- **流式与持久化**：原有正文继续流式输出，工具参数等待调用完整后再格式化；`state`/`hold` 按本次请求独立保存并在结束时刷新暂存文本。错误、取消、长度截断和未完成调用不会转成成功正文；生成的正文由宿主保存，不依赖正文显示分包。

## PTC 模式

在「PTC」或「预设模式（PTC）」中，模型通过 `run_code` 调用 SDK 中的预设工具。关闭消费时，`action` 的返回值交给程序，随后由模型续写。

开启消费时，DSH 仍执行程序并保留工具记录。插件只格式化实际分派给预设工具的参数，逐次运行格式化和输出脚本，跳过对应的 `action`。程序成功后，下一步在本地将结果按完成顺序换行拼接为助手正文，省去一次模型请求。普通宿主工具照常执行。程序失败、同批存在未消费的其他顶层调用或用户插话时，交回正常续轮。格式化失败时恢复执行该工具的 `action`。

## 脚本环境

### 隔离边界与限额

脚本在 QuickJS 中执行，只传 JSON 数据，支持同步函数及可在引擎内完成的 `Promise`；不提供 Node、SillyTavern、DOM、文件、网络、计时器或远程模块。输出脚本需用显式 `state` 传递状态，不能依赖跨调用全局变量或闭包持久化；`console` 为空实现，避免打印预设正文或参数。

| 资源项 | 限制 |
| --- | --- |
| 单次执行超时 | 约 `150ms` |
| 引擎内存 | `16 MiB` |
| 源码大小 | `256 KiB` |
| 输入 / 输出 | `2 MiB` |
| 工具数量与调用分片 | 额外限制（工具上限 `32` 个） |

### 回调输入与输出

- **工具 `code`**：返回对象须包含 `name`、`description`、`parameters`、`action`；`action(args)` 返回可序列化值（原始字符串保持字符串）。
- **`formatter`**：接收 `calls`（`arguments` 已解析）、`defaultText`、`provider`、`stream`、`final`、`channel`；返回文本或 `{ output / text / content }`。
- **输出脚本**：接收 `buffer`/`chunk`/`hold`/`output`/`raw`/`state`/`final`/`stream`/`channel`；返回文本或包含 `output`/`emit`/`text`/`content`、`hold`、`state` 的对象。

## 当前限制与调试

- **未支持范围**：`stealth`和条目条件脚本暂不支持（触发时明确报错）；`formatMessage` 自定义通知尚未接入，宿主使用默认工具卡片；`FinalRequestProcessing`、`ChatSquash` 后处理及其他酒馆脚本阶段不在本实验范围（配置仍保留，工作台提示已开启的最终请求脚本暂不执行）。
- **预览与诊断**：请求预览的 Raw 仍显示真实出站请求；普通工具执行可通过 DSH 工具记录核对，消费成功后历史保存正文（不产生虚假工具执行记录）。失败诊断写入宿主日志（不自动记录源码或参数），首轮请求准备失败也会进入请求预览错误状态。
- **源码与验证**：实现见[工具注册与消费](../../src/lib/spreset-tools.mts)、[隔离执行](../../src/lib/spreset-script.mts)及[调研笔记](../../.agents/notes/proposed/architecture/2026-10-28-spreset-custom-tools.md)；验证范围见[2026-10-28 记录](../testing/2026-10-28-SPRESET_TOOLS.md)。
