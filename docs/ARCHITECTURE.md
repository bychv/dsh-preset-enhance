# 插件逻辑架构

本文对应当前源码，宿主版本见[兼容记录](README.md#兼容与验证记录)。安装入口是 `dsh-preset-enhance`，主包精确依赖 `dsh-preset-display-regex`，并由根目录 `cordis.patch.yml` 在同一插件详情页注册两个可分别启停的运行条目；`packages/bundle` 保留为兼容入口。

## 包边界与数据流

```mermaid
flowchart LR
    UI[工作台 / SPreset] --> API[主包 Web API]
    API <--> STORE[预设库 / 会话绑定 / 工具策略]
    EXT[外部模板提供者] --> REG[主包模板注册表]
    REG --> PREP[请求准备与预设编译]
    STORE --> PREP
    PREP --> WIRE[适配器 / 预填充桥接]
    WIRE --> MODEL[模型接口]
    WIRE --> SNAP[请求快照]
    SNAP --> UI
    STORE --> CONFIG[有效正文正则配置]
    READY[正文包就绪能力] --> CONFIG
    CONFIG --> DISPLAY[正文包客户端]
    CHAT[DSH ChatSnapshot 原文] --> DISPLAY
    DISPLAY --> WORKER[正则 Worker]
    WORKER --> MD[宿主 MarkdownText 显示副本]
```

- **主包**：负责预设存储、配置 API、请求准备、提示词编译、预填充桥接与工具策略。
- **正文包**：只替换展示层的助手正文，不写回会话、模型上下文或宿主导出；两包共用正则规则与计算模块，但发送提示词与显示正文分别从各自原文计算。
- **外部模板提供者**：通过公开服务参与编译与动态解析，不直接控制正文显示包。

## 请求处理

预设注入和工具策略独立生效：即使关闭预设注入，模式或会话的工具策略仍然有效。

```mermaid
flowchart TD
    UI[侧边栏 / 会话中的预设工作台] --> API[插件 API]
    CMD[本地 /preset 命令] --> STATE[全局状态与会话绑定]
    API <--> STATE
    HOST[DSH 模式注册表与实时工具目录] --> API
    STATE --> POLICY[解析模式默认 / 会话工具覆盖]
    POLICY --> SCOPE[工具准入与提示词收集前更新作用域限制]
    SCOPE --> REQUEST[DSH 构造模型请求]
    STATE --> PRESET[预设顺序表 / 深度注入 / 宏展开]
    REQUEST --> STREAM[llm/stream 请求处理]
    PRESET --> STREAM
    POLICY --> STREAM
    STREAM --> PROTOCOL{会话实际连接协议}
    PROTOCOL -->|Messages| MSG[有限消息适配]
    PROTOCOL -->|Chat Completions| CHAT[对话补全请求]
    CHAT --> MATCH{是否匹配已启用的预填充}
    MATCH -->|是| BRIDGE[前缀兼容 / 可选 DSML 转换]
    MATCH -->|否| MODEL[模型接口]
    MSG --> MODEL
    BRIDGE --> MODEL
    MODEL --> RESPONSE[按请求配置转换响应]
    RESPONSE --> OUTPUT[正文 / 思考 / 标准工具调用]
    OUTPUT --> HISTORY[插件生成工具回复保留真实或空 reasoning 块]
    HISTORY --> DSH[DSH 展示或执行工具]
    DSH -->|工具执行后继续请求| REQUEST
```

### 工具准入、守卫与 SPreset 工具

- **准入前刷新**：`src/lib/tool-restrictions.mts` 在宿主固定本步工具声明前刷新 Agent 工具限制和 SPreset 注册（旧版通过 `tools.resolve` 或系统提示词组装准备工具，DSH `0.2.3-alpha.3` 在 Agent 的 `preStep` 前准备）。桥接保留宿主调用方，随 Agent 或插件释放。
- **目录与出站范围**：工作台按模式和会话作用域枚举工具，PTC 目录还会读取所选注册器的绑定；出站工具仍以宿主本步的模型声明为准。
- **预设模式（PTC）**：复制宿主的 PTC 模式声明，保留工具注册器。出站请求去除常规宿主系统提示，按实际工具集合保留宿主生成的 `tools:ptc-only` 和 `tools:sdk`。由于宿主按段落提交增量，保留逻辑按重置、更新和撤销折叠历史。
- **执行守卫**：工具执行守卫是独立的最后一道校验，即使历史中已有工具调用或模型自行生成调用，也会检查当前工具策略。编辑器保留完整工具目录，不会因某工具被关闭而从可编辑列表中隐藏。
- **实验性 SPreset 工具**：在同一准入准备阶段按 Agent 注册，通过官方工具管线执行；调用消费在 `llm/stream` 中处理统一事件并生成宿主持久化的正文。脚本运行于受限 QuickJS，详见 [SPreset 工具](api/SPRESET_TOOLS.md)。

### 工具回复思考块保留

`src/lib/tool-history.mts` 在插件 Chat 适配器及插件转换输出的边界保留工具回复的 `reasoning`。详见[工具历史审计](testing/2026-12-11-MISSING_REASONING.md)。

- **跨适配器判定**：通过请求作用域记录本次 HTTP 响应的转换标记，不凭 provider 名称或预设开关推断。
- **补全与回放规则**：已有真实思考时原样交付；正常完成且缺失 `reasoning` 块的工具回复补一个空块交由 DSH 持久化，使后续回放不再依赖插件启用；新增块导致原生回放元数据块索引失效时撤回该元数据；纯正文、错误、取消和截断不新增块。
- **范围边界**：原生 Messages 响应不经此处理，旧 Session 日志不批量改写。

### 动态解析、编译与宿主组装

- **请求入口 (`injectStream`)**：`src/index.mts` 读取实际会话、模式、连接和绑定；无会话、专用 `purpose` 请求及已路由请求不重复注入。启用预设时，先取得宿主本轮最终组装的 DSH 系统模板，再解析外部动态模板并进入 Store 事务编译。
- **异步解析与一致性**：异步解析不占用状态写队列；提交前核对预设、变量及相关会话依赖，期间发生变化则拒绝使用过期结果。
- **宿主组装复用 (`dsh-assembly.mts`)**：`src/lib/dsh-assembly.mts` 在已有准备桥接返回后记录最终 `assembly`，按 Agent、`turn`/`step` 和请求信号关联并核对原系统正文与 `schemas` 后复用（DSH `0.2.3` 按来源提交变更时根据段落元数据还原本轮有效正文）。预览带独立标记，不覆盖本轮；在 `step`/`turn` 结束、模式切换及停用时清理，不保留 `toolSet` 所有权，也不重新执行 `tools.resolve`。无关联的手工或旧式调用保留独立组装路径，模型选择读取 live Agent 与公开 `projection` 快照并显式传入 `modelSelection`。
- **编译与正则预筛选**：编译负责模板关联、`marker`、`chatHistory` 深度修改、宏、提示词正则和末条预填充；模式系统模板按预设、模式和段落保存局部覆盖，其余段落跟随宿主默认（旧整篇模板优先使用，恢复默认不改其他模式）。发送前先筛选启用、作用于提示词且查找式可编译的规则，再按角色与深度选择送往 Worker 的文本，规则顺序与宏状态仍由 Worker 管理。
- **编译缓存键**：缓存键包含预设、消息、协议、模板引用、动态正文和本次 DSH 系统模板，命中时直接复用结果，避免重复提交宏变量变更。

### 预填充、HTTP 桥与实际请求

预填充目标保存在预设的 `dsh_prefill_target`（默认 `reasoning`，可切换为 `content`），接口兼容开关为全局设置。配置与协议边界见[预填充指南](guides/WORKBENCH.md#预填充与工具调用兼容)，字段见[分享格式](../PRESET_FORMAT.md)，验证记录见[工作台与预填充验证](testing/2026-10-16-WORKBENCH_PREFIX.md)。

- **请求物化与观察**：`src/index.mts` 按本次会话和最终前缀激活桥接；`src/lib/deepseek-beta.mts` 将宿主传入的 `Request` 或其他请求体形态读取为可检查内容（兼容宿主请求检查插件先包装为 `Request` 的情况，不假定只存在 `fetch(url, init)`），随后进行协议观察、前缀改写与实际请求捕获。
- **单次解析复用**：HTTP 桥对单个请求复用解析后的 JSON 正文，顺序完成协议转换、预填充、请求参数和审核设置处理后再序列化，实际 Raw 快照记录最终出站正文；未捕获到 HTTP 请求时保留「适配器输入」标记。

### 预览与工作台刷新

- **按需轻量刷新**：工作台首次载入使用完整配置；重新聚焦、恢复可见或输入模式改变时调用 `GET /preset-enhance/api?connectionOnly=1`，只刷新连接、模式、系统模板及相关设置，不读取工具目录或下发预设库与编译历史。
- **草稿与实际快照**：草稿预览复用动态解析与编译，宏变更留在预览副本；授权解析外部动态预填充时，提供者可调用自己的生成服务。实际发送另建请求快照并捕获真正出站的请求体（两次准备之间输入或外部数据变化时，草稿与实际请求可能不同）。
- **预览渲染与索引**：预览按角色与正文哈希建立索引，同角色同内容依原顺序逐条匹配，无法确定来源的消息保持展开；消息卡片与 Raw 读取同一快照，折叠和切换视图不触发重新解析。

### 代码对应关系

| 模块 | 职责 |
| --- | --- |
| 客户端入口及正则、Raw、折叠与滚动偏好源码 `src/client/`；其余工作台 `web/` | 侧边栏与会话入口，预设编辑、预览、工具管理和保存交互 |
| `src/index.mts`、`src/mode.mts` | 插件入口、API、命令、请求拦截、预设模式与生命周期管理 |
| `src/lib/store.mts`、`src/lib/preset-package.mts` | 状态持久化、版本校验、单文件导入导出 |
| `src/lib/dsh-system-template.mts`、`src/lib/request-settings.mts`、`src/lib/buffered-response.mts` | 模式系统模板与动态 DSH 宏、请求参数与非流式响应接入 |
| `src/lib/dsh-assembly.mts`、`src/lib/dsh-template-source.mts`、`src/client/dsh-template-editor.ts` | 本轮组装关联、共享段落选择、分段编辑和只读上下文预览 |
| `src/lib/context-files.mts`、`src/lib/preset-context.mts`、`src/client/context-attachments.ts` | 附件校验、请求期宿主入库与两个编辑器共用预览 |
| `src/lib/preset.mts`、`src/lib/macros.mts` | 顺序表、深度注入、变量宏、最终消息和预填充判定 |
| `src/lib/spreset-tools.mts`、`src/lib/spreset-script.mts`、`src/client/spreset-tools.ts` | 实验性工具注册、输出调用消费、受限脚本执行与编辑界面 |
| `src/lib/tool-presets.mts`、`src/lib/tool-restrictions.mts` | 工具策略、分组、会话作用域限制和 PTC 工具可见性 |
| `src/lib/connection.mts`、`src/lib/protocol.mts`、`src/lib/messages.mts` | 读取实际连接协议、记录协议观察结果、Messages 消息适配 |
| `src/lib/deepseek-beta.mts`、`src/lib/toolcall-prefill.mts`、`src/lib/output-extractor.mts` | 请求匹配、预填充兼容、DSML 转换和实验性正文提取 |
| `src/templates.mts`、`src/template-api.d.mts`、`src/lib/template-registry.mts`、`src/lib/template-bindings.mts`、`src/lib/dynamic-templates.mts`、`src/lib/external-prefill.mts` | 外部模板公开入口、注册、关联、动态解析、正文投影和预填充轮次跟踪；契约见[模板 API](api/TEMPLATE_API.md) |
| `src/lib/request-preview.mts`、`src/client/request-preview.ts`、`src/client/request-events.ts` | 请求快照、Raw JSON 树和活动页订阅；来源区别见[请求预览](guides/REQUEST_PREVIEW.md) |
| `src/lib/preset-reader.mts` | 内部 agent 的预设查询、字段裁剪与权限边界；见[只读 API](api/PRESET_READ_API.md) |
| `src/lib/prompt-regex.mts`、`src/lib/display-regex.mts`、`src/lib/display-config.mts`、`src/client/regex-editor.ts` | 提示词/显示两通道的规则、配置与共享编辑器；见[正文正则](api/DISPLAY_REGEX.md) |

宿主侧以 `src/**/*.mts` 为源码，构建后生成发布包使用的 `index.mjs`、`mode.mjs` 和 `lib/*.mjs`；正文包客户端、共享 Worker 和主包正则编辑模块使用 TypeScript，构建生成原路径下的 JavaScript；工作台其余客户端代码按模块逐步迁移。包内文件入口见[包地图](../packages/README.md)。

## 上下文附件

- **编译与请求期入库**：提示词条目通过 `contextFiles` 保存图片和文件（旧 `contextFile` 读取为单项）。编译阶段仅生成带条目标识和索引的 `preset-context` 块；请求阶段再从当前记录及分享资源解析字节并交给宿主附件服务，按最多 `20` 张分批入库，同时保留同消息中的推理、工具调用及其他块（文件入库失败跳过并告警）。
- **角色与容量限制**：保存与编译阶段均要求附件条目为 `user` 角色（运行时遇到非 `user` 的附件身份块会跳过并告警），图片在入库前检查模型输入能力。单文件最多 `8 MiB`，每条目最多 `24` 项，同一预设附件合计最多 `24 MiB`（保存请求另有 `32 MiB` 上限，需为 JSON 与编码留余量）。
- **分享导出与并发保存**：两个编辑器共用附件预览模块与样式。导出时将实际引用的字节去重为 `extensions.assets`，不导出仅对本机有效的附件 ID；导入校验大小与摘要，并在编辑器草稿中恢复字节、支持复制到资源库及再导出。预设保存同时校验全局 `revision` 和该预设的 `editVersion`，防止自动重试覆盖其他窗口草稿，不自动合并冲突。

## 状态归属

| 数据 | 归属与保存边界 |
| --- | --- |
| 预设库、当前默认、会话绑定、局部及全局宏变量、全局预填充设置、工具策略 | `PresetStore` 管理的 `DSH_HOME/preset-enhance/state.json`，经事务原子提交 |
| 系统模板、请求参数、预填充目标、正则规则与两通道偏好、模板引用 | 当前预设内部；按分享格式导出 |
| Chat 适配器模型列表与插件启停 | DSH 配置；不随预设分享 |
| 模板提供者注册、正文包能力、会话编译缓存与实际请求快照 | 运行时状态；随提供者或宿主生命周期更新，不是分享数据 |
| 折叠、滚动、自动保存偏好及待确认工具草稿 | 浏览器状态；不写进分享文件 |

### 只读快照、缓存与观察者

- **只读快照与合并冷读**：存储的只读快照按文件身份、大小和纳秒级修改及状态变更时间校验，在同进程同路径下共享缓存并合并并发冷读。无论文件是否存在，命中或新建的只读快照都返回深度冻结对象；需要可编辑副本的调用方使用 `read()`。
- **写事务与观察者**：写事务始终在取得跨进程锁后从磁盘重新读取，原子替换成功后立即使同路径共享快照失效。内部同步观察者通过 `observe` 零拷贝只读访问提交状态，不得修改嵌套数据；`subscribe` 仍向每个订阅者提供独立的可变副本。
- **编译缓存上限**：旧状态文件中的完整编译结果在维护时清理，保留局部变量、所属预设和重放用轻量记录。编译缓存最多保留 `64` 个会话及 `16 MiB` 序列化内容；重复请求复用缓存或重放宏求值，没有持久化变化时跳过状态文件写盘。正文正则按会话更新深度。

### 跨进程写锁与分享边界

- **跨进程锁与原子替换**：读改写通过相邻的 `*.write-lock.sqlite` 文件串行化，该文件只承载 SQLite 锁，不存预设或附件；状态与 Chat 附件索引仍以原文件名保存。Windows 临时共享冲突会有限重试，写入失败清理本次临时文件，崩溃残留由同一写锁下的维护回收（详见[状态文件修复笔记](../.agents/notes/implemented/bug-fix/2026-11-13-windows-state-rename-conflict.md)）。
- **分享边界**：分享包可恢复其中的全局预填充配置，工具配置仍需单独应用，不是完整状态文件备份；字段及导入规则以[单文件格式](../PRESET_FORMAT.md)为准。

## 生命周期与接入边界

### 工作台页面生命周期

- **DOM 缓存与连接池保护**：`src/client/entry.ts` 将 `iframe` 保留在宿主 `document.body`，按插槽占位元素定位和裁剪。切换宿主页面仅隐藏 `iframe`、返回时复用原文档；按会话与入口隔离，最多缓存 `4` 个闲置实例并在插件停用时清理。隐藏缓存页、浏览器标签页隐藏或完整导航时会暂停模板、正文包状态及请求预览订阅，避免长连接耗尽同源连接池；离开预设页即恢复宽度手柄隐藏规则。
- **界面偏好保留**：`disclosures.ts` 保存固定区域折叠偏好；`scroll-state.ts` 为完整导航和刷新保存滚动快照（进入 SPreset 时保留上次快照，避免导航按钮引起的临时滚动覆盖返回位置），均不写入分享文件。
- **默认预设与面板交互**：模式默认预设按宿主模式 ID 存在全局状态，请求依次检查会话绑定与自动启用规则（继承默认时优先使用该模式预设，缺省则用全局预设）。输入框「预设」按钮通过右栏服务打开会话作用域页，使用宿主组件与主题并从输入框订阅模式；应用绑定期间用宿主阻塞接口暂缓该会话发送。
- **模块降级与热重载**：工作台入口以受保护的动态 `import` 加载分段编辑模块；加载失败时仅禁用 DSH 模板编辑并提示重启，主配置仍可加载。CLI 更新磁盘快照后，旧进程可能缺少新增资源路由，需确认插件重新加载或重启宿主。

### 启动与运行时启停

- **降级启动**：初始化会读取状态并根据宿主的 `standard` 组成注册预设模式；状态损坏、模式组成缺失或目录不可写时保留工作台并显示原因，停止注入和写入，绝不自动清空用户数据。
- **有序停用**：停用时先拒绝新操作，等待在途写入和流式请求收尾后再释放请求桥接；插件不可用时，预设模式会明确拒绝使用。安装或升级安装包后仍须按步骤重启宿主。

### 外部模板与只读查询

- **外部模板接入**：外部插件通过 `presetTemplates` 注册普通模板、动态模板、`marker` 关联和 `chatHistory` 深度修改；动态预填充通过 `dshDynamicPrefill` 接入。提供者启停与热重载由主包跟踪，失效引用保留用于恢复；通用提示词序列处理链、通用脚本运行时、MVU 和组件状态服务仍属规划，已实现的受限 SPreset 工具脚本不提供这些接口。
- **权限边界**：工作台编辑与显示配置 API 使用 DSH Web 登录边界；内部 agent 的只读查询由 `src/lib/preset-reader.mts` 发放绑定 agent 的短期凭证，不提供外部匿名读取。公开契约见[模板 API](api/TEMPLATE_API.md)和[只读 API](api/PRESET_READ_API.md)。

## 可选正文显示包

- **能力声明与配置推送**：正文包通过公开 `./display-api` 的 `presetDisplayRegex` 能力及 `preset-display/availability` 事件报告就绪与退出；主包 `display-config` 在同登录边界下提供有效配置查询与保存后 SSE 更新，工作台和 SPreset 的有效开关由能力就绪与预设偏好共同决定（分包暂时停用不改写预设偏好）。
- **Worker 渲染与回退**：正文客户端从 `ChatSnapshot` 读取原始 Markdown，匹配可见助手 `text` block 后在可终止 Worker 中替换，再借用宿主 `MarkdownText` 渲染（推理、工具与图片块不接管，流式按新原文重算，匹配失败、超时或配置失效时恢复原文）。
- **皮肤与 GenUI 兼容**：显示容器保留原正文样式类与层级以兼容皮肤；GenUI 围栏仍交由宿主 Markdown 和另装 GenUI 处理，正文包不实现组件执行器，改变围栏结构及宿主私有文件渲染上下文的兼容限制见[正文正则](api/DISPLAY_REGEX.md#渲染与边界)。

## 维护入口

源码与生成物分工见[包地图](../packages/README.md)，命令与 `locale` 范围见[开发验证](DEVELOPMENT.md)。用户操作以 `guides/`、接入契约以 `api/` 为准；[任务索引](plans/PACKAGE_IMPLEMENTATION_TASKS.md)区分未落地能力，测试记录保留其具体版本和证据边界。
