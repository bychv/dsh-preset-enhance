# 工具历史缺失思考审计

## 输出侧修复与独立回放

后续修复将边界移到插件输出交给宿主持久化之前：[tool-history](../../src/lib/tool-history.mts)保留工具回复已有的真实 reasoning；正常完成的工具回复没有 reasoning 块时，才增加一个 `text: ""` 的 reasoning 块。它不读取其他轮次的思考，也不根据工具参数生成思考。原始思考通道中的 DSML 调用仍按既有规则转为工具块，纯工具标记不当作需要虚构的自然语言思考。

主包 Chat 适配器在原生与预填充回复上执行此处理，不受请求补全开关控制。请求拦截也覆盖官方 Messages 转 Chat，以及通过其他 Chat 适配器接回的预填充工具转换、正文提取输出。仅在正常 `stop` / `tool-calls` 完成且已有完整工具块时补空；失败、取消、截断及纯正文不新增块。正文和真实思考不等待整条响应结束。新增块使用未占用的索引；发生补全时移除按原块数生成的回放元数据，让后续适配器从持久化内容读取，避免签名错位。已有 reasoning 块时，原块和元数据保持不变。

使用当前沙盒 DSH `0.2.3-alpha.4` 的真实 Cordis、Agent Loop、原生工具注册器与 JSONL 持久化验证了七种会话：普通 Chat 的空思考与真实思考、流式及非流式预填充各自的空思考与真实思考，以及思考通道只有 DSML 的预填充。实际执行七次无副作用工具后，卸载插件、关闭宿主，再启动没有加载本插件的宿主，由官方 Messages 适配器恢复并续聊。七种历史均保留对应 reasoning 块，工具 ID 与结果对应；这组使用本地假接口，并校验出站文本与工具结果的字段类型。

另用官方接口完成一次真实工具轮次：将模型第一条工具回复的原始 `reasoning_content` 与 Session 内容做哈希比对，178 字符真实思考完整保留。新进程只加载宿主及官方适配器，没有导入或启用本插件；从 JSONL 恢复后，实际出站 `thinking` 与原始思考哈希相同，官方返回 200 并写入新助手回复。该链路为两次 Chat 请求、一次 Messages 请求。另有两次官方字段探针确认空 thinking 放在工具块前后均接受。探索阶段一次模型未返回非空思考、以及测试工具 render 夹具误把对象当作文本造成的 422，均不计为真实思考链路通过；修正夹具后按上述链路重新验证。

本次不批量改写旧 Session 日志。修复前已经持久化、又没有 reasoning 块的旧工具历史仍可能在切到原生 Messages 时触发下述错误；新的输出规则防止插件继续写出这类历史。既有 Chat 请求补全保留为旧历史兼容功能。

## 原版是否会产生缺失思考的工具历史

2026-12-11 另外取 `ec3d5f5` 的原版发布产物，独立加载适配器、预设编译器和 Beta 桥接，对官方 `deepseek-flash` 接口做来源审计。这份代码尚未加入 `chatFillMissingReasoning` 开关和本次保留历史思考的调整。使用模型实际返回的工具调用，按原 ID 添加无副作用的虚构工具结果，再回放后续请求；没有删掉模型的思考字段制造历史。

结论：**插件可以产生没有 reasoning 块的工具调用历史，但原版 Chat 发送时已有补空处理，不能把这种 Session 形状直接判为损坏。跨到官方 Messages 思考模式仍存在实际 400 风险。**

| 来源与回放路径 | 实际产生的助手内容块 | 官方结果 |
| --- | --- | --- |
| 普通 Chat，开启思考生成工具回复 | reasoning、tool-call | 原版回放 200；关闭新增补全后仍为 200，真实思考未丢失 |
| 普通 Chat，关闭思考生成工具回复，再开启思考 | tool-call，没有 reasoning | 原版补空后 200；关闭新增补全后缺字段，400 |
| 思考目标预填充，流式及非流式 DSML 转换 | reasoning、tool-call；流式还产生 text 块 | 原版回放及关闭新增补全后的回放均为 200 |
| 正文目标预填充，流式 DSML 转换 | text、tool-call，没有 reasoning | 原版 Chat 回放 200；关闭新增补全后 400 |
| 将上一行的真实历史切到官方 Messages 思考模式 | tool_use，没有 thinking | 400，`The content[].thinking in the thinking mode must be passed back to the API.` |
| 非预填充预设，编译普通 user/assistant 示例后发送 | 示例 assistant 为纯 text，没有工具调用块 | 原版 Chat、官方 Messages 均为 200 |

关闭新增补全的对照使用当前适配器的 `fillMissingReasoning: false`，这用于定位出站字段要求，**不代表原版行为**。原版 `serializeAssistant` 已无条件发送 `reasoning_content`，没有 reasoning 块时发送空字符串。Beta 匹配请求也已有 `thinkingMessages` 归一化。新增开关控制的是原有的 Chat 补空行为。

### 历史产生与持久化边界

- [Chat 响应转换](../../src/vendor/deepseek-chat/translate.mts)只为非空 `reasoning_content` 建立 reasoning 块。非思考模型回复，以及思考内容为空的工具回复，都可能只有 tool-call。
- [DSML 转换](../../src/lib/toolcall-prefill.mts)从正文和思考中恢复工具调用。若思考内容仅有工具标记，恢复后 JSON 路径可能留下 `reasoning_content: null`，流式路径也可能没有 reasoning 分片；这不是调用没有被捕获。
- 宿主将最终 `block-end` 内容保存为 `assistant/message`。插件没有在持久化前为这类回复加入空 reasoning 块，因此无思考的工具内容可以保留到下一轮、会话重载及协议切换之后。
- [Chat 序列化](../../src/vendor/deepseek-chat/serialize.mts)在发送副本中补空；[Messages 转 Chat](../../src/lib/messages-translate.mts)也会生成空 `reasoning_content`。但原生 Messages 由宿主序列化，仅将已有 reasoning 映射为 thinking，没有对应块就不会生成 thinking。
- [Messages 适配](../../src/lib/messages.mts)保留工具和思考块，[提示词正则](../../src/lib/prompt-regex.mts)、[历史文本修改](../../src/lib/history-patches.mts)及[上下文附件](../../src/lib/preset-context.mts)没有发现会批量清除真实思考再写回 Session 的路径。正文显示子包不写 Session。实验性工具消费成功时移除工具块并输出正文，不会单独留下一条没有思考的原生工具调用。

所以，“正文预填充生成工具回复 → 同会话切到官方 Messages → 开启思考续聊”是已复现的边界问题。关闭预填充不会清除旧工具历史；Chat 的补全开关也不能修复原生 Messages 请求。相同历史经原版 Chat 成功回放，说明 Session 并非永久损坏。

当前沙盒 pi-ai 的 Chat 序列化对识别为 DeepSeek 且声明支持 reasoning 的模型也会补空，这是源码检查结果，未做独立真实调用。不能据此保证任意中转、自定义模型声明及其他适配器都具备相同保护。

上述官方调用经过原版插件代码和沙盒已安装的官方适配器，记录了真实出站字段及 HTTP 状态。预填充生成的内容块做过临时 JSON 写入与读回，**这部分不是完整 DSH session 的真实接口端到端测试**；真实宿主持久化、重启和多轮工具执行由下节的本地假接口验证覆盖。两次未得到工具调用的试探不计为工具链通过；一次使用错误 Messages 根地址返回的 404 也不计为兼容性结论，修正为官方 `/anthropic` 根地址后才复现上述 400。临时响应、历史和原版代码副本在检查结束后删除。

官方要求参见 [思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)及 [Anthropic API 兼容说明](https://api-docs.deepseek.com/guides/anthropic_api/)。本节保留修复前的来源审计结果；后续输出侧修复见首节。

## 新增补全开关的沙盒验证

沙盒会话验证使用 DSH `0.2.3-alpha.4`、Node.js `24.22.3` 和独立 Web profile。本地打包主包与正文包，向回环假接口发送虚构消息。接口在携带工具历史的思考请求缺少 `reasoning_content` 时返回 400，用于检查最终出站字段。另用官方接口核对该条件，结果见下节。

### 结果

| 场景 | 实测结果 |
| --- | --- |
| Chat 自动补全默认开启 | 工具调用历史缺失思考时发送空字符串，已有思考完整回传 |
| 设置页关闭并保存 | 出站副本省略缺失字段，假接口返回相应 400 |
| 刷新设置页后重新开启 | 配置持久保存，下一请求恢复补全 |
| Raw 消息预览 | 与开关对应的实际请求字段一致 |
| 普通 Chat | 同轮两次原生工具调用、第二轮回复均正常 |
| 流式预填充 | DSML 转换、同轮两次调用、空的工具后前缀及第二轮回复均正常 |
| 非流式预填充 | 同样通过上述调用与续轮检查 |
| 宿主重启 | 三种会话均从持久历史恢复并继续完成工具调用 |
| 关闭预填充后续聊 | 先前 DSML 生成的工具历史可继续走原生 Chat |

测试确认持久历史确实包含没有 reasoning 块的工具调用助手消息。DSH 保存的是内容块，Chat 请求需要的是 `reasoning_content` 字段，两者在序列化时转换。补全发生在发送副本，无需为这类历史写入虚构思考。历史中工具调用 ID 与工具结果仍保持对应。

### 官方接口字段对照

2026-12-11 使用沙盒凭据库中的官方 Key，对 `deepseek-flash` 做了五次短请求，每次上限 128 个输出 token。输入为虚构的工具调用历史与固定工具结果。只记录 HTTP 状态、结束原因、长度和用量，不保留模型思考全文。

| 请求 | 官方结果 |
| --- | --- |
| 思考模式带工具历史，助手消息缺少 `reasoning_content` | HTTP 400，`The reasoning_content in the thinking mode must be passed back to the API.` |
| 相同历史补 `reasoning_content: ""` | HTTP 200，正常结束 |
| 相同历史回传非空思考 | HTTP 200，正常结束 |
| 插件普通 Chat 序列化缺失思考的历史 | HTTP 200，正常结束 |
| 插件 Beta 预填充及工具兼容转换 | HTTP 200，正常结束 |

普通 Chat 与 Beta 两条实测都使用插件的适配器代码、请求作用域和 fetch 桥接。真实 DSH session 持久化与重启回放由前一节的回环测试覆盖。环境文件中的旧凭据已失效，成功测试使用与插件一致的凭据库优先级。

### 回归覆盖

请求补全阶段 `npm run verify` 的 667 项测试通过，覆盖文本与图片请求、开关两种状态、显式空思考块、原有思考保留、原生设置字段及 Raw 的配置接线。另覆盖预填充历史已有真实思考且正文以思考标签开头的情况。输出侧修复后再次执行 `npm run verify`，672 项通过，新增持久内容、晚到的真实思考、多工具与稀疏索引、流式与幂等、回放元数据失效、错误与取消，以及插件转换接线的回归用例。
