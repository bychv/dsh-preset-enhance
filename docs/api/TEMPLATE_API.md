# 外部提示词模板 API

当前完成：模板注册目录、工作台选用、固定版本保存、静态/动态正文注入、酒馆 `marker` 关联和 `chatHistory` 深度修改；模板及解析器随作用域卸载自动清理。

- **自动关联规则**：指定 `targetMarker` 的模板默认自动关联同名 `marker`；预设注入开启且条目启用时，唯一候选自动生效，多个候选时提示手动选择。没有目标标记的普通模板仍需手动选用并加入顺序表。
- **未实现范围**：渲染模板、提示词序列处理器和脚本接口仍属设计方案，当前不可调用。
- **预览与设计依据**：动态模板在发送与主动预览时解析，工作台提供同快照的可折叠 Raw JSON 视图（操作见[请求预览说明](../guides/REQUEST_PREVIEW.md)，设计边界见[动态模板与预览方案](../plans/DYNAMIC_TEMPLATE_PREVIEW_PLAN.md)）。

## 快速接入

服务名为 `presetTemplates`，契约版本为 `1`。声明依赖后，在插件自己的作用域注册：

```js
import { PRESET_TEMPLATES_SERVICE } from 'dsh-preset-enhance/templates';

export const name = 'example-choice-templates';
export const inject = [PRESET_TEMPLATES_SERVICE];

export function apply(ctx) {
  const templates = ctx.get(PRESET_TEMPLATES_SERVICE);
  const format = {
    id: 'choice-format',
    version: '1.0.0',
    title: '候选项输出格式',
    description: '供选项栏读取的候选项格式说明。',
    role: 'system',
    content: '在回复末尾输出候选行动，每个候选项放在 <option> 标签内。',
    defaults: { placement: 'afterHistory' },
  };
  const registration = templates.register(ctx, {
    providerId: 'example.choices',
    title: '候选项插件',
    templates: [format],
  });

  // 订阅回调只给修订号，读取 list() 获取最新目录。
  ctx.effect(() => templates.subscribe(() => {
    const snapshot = templates.list();
    // 使用 snapshot 刷新自己的目录视图。
  }));

  // 需要更新时使用新版本；可保留旧版本供现有的锁定引用使用。
  // registration.update([format, { ...format, version: '1.1.0', content: '新版格式说明' }]);
  // register 已绑定 ctx 的清理；也可提前 registration.dispose()。
}
```

- **作用域隔离**：本服务是宿主插件服务接口，非浏览器可写 API；运行环境须能解析本包公开子路径（或直接使用服务名字符串，勿引用内部 `lib`）。将模板子功能置于 `ctx.inject(['presetTemplates'], scoped => ...)` 并传入该 `scoped` 上下文，即可让提供者其他功能在预设插件缺失时继续运行。
- **TypeScript 类型**：可从同一公开子路径导入 `PresetTemplatesV1`、`PromptTemplateV1`、`TemplateProviderV1`、`TemplateCatalogSnapshot`、`TemplateRegistration` 和 `TemplateOwnerContext`，不依赖 DSH 私有类型，也不修改宿主全局声明（需要时将 `ctx.get()` 结果标注为 `PresetTemplatesV1`）。

## 方法

| 方法 | 结果与行为 |
| --- | --- |
| `register(ownerContext, definition, runtime?)` | 原子登记一个提供者，可另传动态解析器；返回 `update`、`dispose` 句柄；重复活跃 `providerId` 报错 |
| `registration.update(templates)` | 整批替换该提供者的目录；先校验全部条目，失败保留原目录；相同内容不增加修订 |
| `registration.dispose()` | 移除该次注册，重复调用无副作用；旧句柄不能影响重新注册的实例 |
| `list()` | 返回独立快照 `{ contractVersion, revision, providers }`，修改快照不会改变服务状态 |
| `subscribe(listener)` | 返回取消订阅函数；通知在微任务中合并，不承诺逐一送达中间修订，也不立即回放 |

需要初始数据时请先订阅再读取 `list()`，并通过自身的 `ctx.effect()` 管理取消订阅。单个监听器抛错或异步拒绝不会阻止其他监听器（根包会记录异常）。服务停用后旧服务引用失效，须等待宿主重新提供服务。

## 模板字段与限制

| 字段 | 说明 |
| --- | --- |
| `providerId` | 提供者稳定身份；不同提供者可注册同名模板 |
| `id`、`version` | 模板及版本身份；同一 `id` 可同时提供多个版本，不自动选出最新版 |
| 提供者/模板 `title` | 非空标题，最多 `200` 字符 |
| `description` | 可选文本，最多 `2,000` 字符 |
| `role` | `system`、`user` 或 `assistant` |
| `content` | 定义文本，可为空，最多 `200,000` 字符；注册时不展开宏、不执行回调 |
| `dynamic` | 可选 `{ resolverId, input, output, prefill }`。普通模板的 `input` 可选 `latest-user`（默认）、`history` 或 `conversation-text`；`text` 输出使用 `{{dynamic::body}}` 槽位；`prefill` 用于外部动态预填充 |
| `targetMarker` | 可选的酒馆 `marker` `identifier`（如 `charDescription`、`worldInfoBefore`）；声明后仅能关联该标记，不作为新增提示词插入 |
| `defaults.placement` | 可选位置建议：`beforeHistory`、`afterHistory` 或 `depth` |
| `defaults.depth` | `depth` 位置必须提供非负安全整数，其他位置不可填写 |
| `defaults.order` | `depth` 位置可选的安全整数，用于深度注入排序 |

### 标识、版本与容量上限

- **标识与不可变性**：三个身份字段各不超过 `128` 字符，以英文字母、数字或 `@` 开头，其余仅允许英文字母、数字及 `._/@+-`；`version` 仅作标识符，不做 semver 排序。同一活跃注册中相同 `providerId`/`id`/`version` 的已知内容（含标题、说明、位置建议）不可原地修改，更新需变更版本；作用域卸载后重新注册允许同版本内容更新以支持热重载。自动关联跟随当前目录，手动固定关联另存指纹并在同版本内容变化时停止注入、等待重新接受。
- **内存与容量限制**：最多同时注册 `64` 个提供者、每提供者最多 `256` 条模板（含多版本）；目录序列化总文本上限 `4,000,000` 个 JavaScript 字符单元；单次服务存活期间最多记住 `8,192` 个版本指纹及 `1,024` 个目录订阅。超限拒绝整次操作且不截断；未建模字段不进入目录。
- **生命周期**：目录只驻留内存（不写入资源库、预设文件或聊天历史），提供者卸载即撤下条目、已释放句柄不能继续 `update`；根包停用清空目录与订阅，根包初始化失败时不发布此服务。

## 只读 HTTP 目录

工作台或未来显示包可通过现有 DSH Web 服务访问：

```text
GET /preset-enhance/api/templates
```

响应包含 `list()` 字段，附带 `fingerprints`（供编辑器确认版本）与 `markers`（含 `identifier`、`name`、`role`、`marker`；无提供者时 `providers` 为空，内置标记仍可用）。响应头带 `Cache-Control: no-store`，复用宿主 Web 访问控制，无需 `sessionId`，不返回会话、变量或连接配置。

| 状态码 | 说明 |
| --- | --- |
| `200` | 当前目录快照 |
| `405` | 非 `GET` 请求；没有 HTTP 注册或写入接口 |
| `503` | 根包启动失败、正在停用或宿主不支持 `ctx.provide()` |

## 动态正文接入

先检查 `templates.capabilities?.dynamicTemplatesV1` 再注册；目录只保存动态描述，函数放在第三个 `runtime` 参数中，不通过 HTTP、预设或导出文件传递。

```js
if (!templates.capabilities?.dynamicTemplatesV1) return;
templates.register(ctx, {
  providerId: 'example.context', title: '动态上下文',
  templates: [{
    id: 'current-context', version: '1', title: '当前上下文', role: 'system',
    content: '本轮资料：{{dynamic::body}}',
    dynamic: { resolverId: 'context', input: 'history' },
    // 也可加 targetMarker: 'worldInfoBefore'，由用户关联现有标记。
  }],
}, {
  resolvers: {
    async context(input) {
      input.signal.throwIfAborted();
      // 可在这里以 input.userText 检索自己的只读数据，读取已提交变量。
      return JSON.stringify({ user: input.userText, count: input.history.length });
    },
  },
});
```

### 上下文与输入模式

普通正文解析器返回字符串或 `Promise<string>`，最多 `200,000` 字符。只读上下文包含 `sessionId`、`requestId`、`historyRevision`、`presetId`、`identifier`、`mode`、`protocol`、`purpose`、`userText`、`variables`（本次宏展开前的 `local`/`global`/`values`）、`config` 和 `signal`。消息字段随 `input` 选择变化：

| `input` | 提供的消息字段 |
| --- | --- |
| `latest-user` | `latestUser` 为最近一条实际用户消息，排除 DSH 运行时上下文、工具结果和压缩检查点 |
| `history` | `history` 为编译前的完整历史，`latestUser` 按同样规则选取并引用其中的消息，可用于按原始深度修改历史 |
| `conversation-text` | `conversationText` 为按时间顺序排列的纯正文，`userText` 也经过过滤 |

所有输入模式的 `userText` 都跳过 DSH 的时间上下文和技能目录。纯图片是有效的最新用户消息，`userText` 为空。提供 `latestUser` 的输入模式仍能读取图片块。`history` 保留原始消息顺序，供深度索引使用。

定义文本中的宏照常展开；槽位结果作为字面文本插入，不递归执行其中的宏。可用上下文类型为 `DynamicTemplateContextV1`，运行时注册类型为 `TemplateRuntimeV1`（外部模型调用由动态预填充提供者实现）。

### 执行调度、配置与持久化

- **并发与超时**：仅启用且命中触发条件的条目执行；普通动态解析器最多并发 `4` 个，共用 `5` 秒截止时间，响应取消、超时与作用域卸载并丢弃迟到结果。工具续轮重读当前历史，传输重试沿用同份准备结果；动态调用不占保存事务，期间依赖变化会停止发送并提示重试，失败不提交半成品宏变量。
- **无跨请求缓存**：根包不跨请求缓存回调结果，也不用旧静态编译缓存绕过解析；修改回调语义需发布新模板版本，运行数据变化无需 `update` 目录。
- **编辑配置与分享**：用户在两个编辑器填写配置 JSON（最多 `20,000` 字符对象）及 `failurePolicy`（`abort` 默认 / `skip`）后沿用普通保存（`template-select` 新增 `configure` 动作；锁定条目需先解锁）。动态绑定 `mode` 为 `linked-dynamic`，配置与引用字段随分享保留（不导出结果与历史，旧版跳过未知关联模式）；转为本地副本会清除动态槽位并保留其余文本，`marker` 解除关联恢复原标记来源。

## 只读纯正文历史

- 声明 `dynamic: { resolverId: 'read', input: 'conversation-text' }`，并通过 `templates.capabilities.conversationTextV1` 探测支持。解析器从 `input.conversationText` 读取按时间顺序排列的只读 `{ role, text }` 数组（实际请求含本次用户输入，草稿预览含预览输入；无正文返回空数组）。
- 该投影仅保留用户与助手正文，过滤时间上下文、技能目录、系统消息、工具调用及结果、附件、结构化推理和内联思考标签区段（工具调用所在消息即使夹带普通文本也跳过）；`userText` 同样使用过滤后的用户正文，`history` 与 `latestUser` 不提供原始消息。需按原始深度修改记录时请继续声明 `input: 'history'`。

## 外部动态预填充

面向所有宿主插件的模板扩展接口，提供者自行决定如何生成前缀（如本地规则或独立模型）。接入时检查 `templates.capabilities.externalPrefillV1`，注册目标为 `dshDynamicPrefill`、角色为 `assistant` 的动态模板并声明 `dynamic.prefill`：

```js
templates.register(ctx, {
  providerId: 'example.continuation',
  title: '续写生成器',
  templates: [{
    id: 'opening', version: '1', title: '生成开头', role: 'assistant',
    targetMarker: 'dshDynamicPrefill', content: '{{dynamic::body}}',
    dynamic: { resolverId: 'opening', prefill: {
      turns: 4, maxChars: 24000, timeoutMs: 5000, requireUserTail: true,
    } },
  }],
}, {
  resolvers: {
    async opening(input) {
      const text = await generateOpening(input.prefill.turns, input.signal, input.prefill.reuseKey);
      return text ? { status: 'generated', text } : { status: 'fallback' };
    },
  },
});
```

### 输入窗口与约束

- `generateOpening` 由提供者自行实现；使用独立模型时连接与凭据由提供者管理（配置中请使用凭据引用或外部设置，并向用户说明正文去向）。
- 回调仅接收指定窗口正文（按用户发起轮次分组，含本次输入），宿主过滤 `system`、工具调用及结果、附件、结构化推理与内联 `think`/`thinking`/`reasoning` 段；上下文不含原始 `history` / `latestUser`，`variables` 为空。
- 参数上限：`turns` 为 `1–50`，`maxChars` 为 `1–200000`（超预算报错），独立超时 `100–30000` 毫秒。

### 调用时机、复用与返回值

- **触发边界**：`input.prefill` 提供 `phase`、`turnId`、`step`、`reuseKey`、`turns`、`tailRole`、`target` 和状态 `revision`。仅在宿主确认的本轮首个请求调用（工具续轮保留静态或工具后前缀）；无法确认轮次或连接不支持当前 Chat 前缀时跳过。存在末尾 `assistant` 时拒绝叠加，`requireUserTail` 可进一步要求末尾必须是 `user`。
- **复用键**：`reuseKey` 绑定提供者激活、会话、轮次与步骤、历史、预设关联、目标和配置；相同准备再次执行时可凭此合并并发或复用结果。主包传输重试沿用已准备请求，显式授权的草稿预览不带复用键；结果不进入预设或分享包，绑定修改、取消、超时和提供者卸载会使已失效结果无法发送。
- **返回值与界面位置**：非空字符串或 `{ status: 'generated', text }` 作为字面前缀；`{ status: 'fallback' }` 回退同一条目的静态正文或会话标记值；`{ status: 'skipped' }` 跳过当前动态标记（失败沿用 `abort`/`skip`，预览提示原因，思考/正文位置沿用预设前缀目标）。两个编辑器会将内置标记及目录声明的缺失标记列于「闲置」/「未使用」，点击「加入」才插入选中顺序表。

## 工作台消息与 Raw 预览

- **草稿解析与树形视图**：仅点击「解析当前草稿」时执行草稿动态解析（外部生成器需本次授权），加载、自动保存与预填充检测只读状态。`chatHistory` 默认展示最近两条消息，完整展开沿用同一快照；「原始消息（Raw）」使用紧凑 JSON 树，默认展开消息及工具浅层结构，支持长文本就地展开、展开一层、收起全部与每批 `50` 项分页，复制返回完整原始文本。
- **实际请求快照**：点击「查看最近实际请求」读取发送边界记录（Chat、Messages 和 Beta/DSML 转换后的正文按原文保存，HTTP 失败也可查看）；工作台打开时接收新快照通知并可切换工具续轮与传输尝试。快照仅存内存（每会话最近 `4` 次、总正文最多 `32 MiB`，插件重载清空，缺失与超限明确提示）。
- **边界口径与接口**：草稿通过共用编译与序列化预览（DeepSeek-预设增强文本请求调用共用序列化与 Beta 纯转换）；官方 Messages、其他适配器、附件上传与发送期新生成的宿主提示词以捕获的实际 Raw 为准。后端：`POST /preset-enhance/api` 的 `request-snapshot` 传 `sessionId` 与可选 `snapshotId` 返回 `snapshot`；`GET /preset-enhance/api/request-events?sessionId=...` 仅通知快照 ID（复用宿主鉴权与同源限制，不含请求头或凭据）。

## 工作台选用与保存

- **添加与位置建议**：普通编辑器与 SPreset 编辑器均设独立「插件模板」区。选择版本点「加入当前顺序表」后可调位置、开关与深度（正文和角色只读）；重复添加会定位已有条目并保留启用状态。普通工作台沿用预设自动保存，SPreset 沿用「保存预设」；目录刷新不改草稿，异步添加期间草稿或顺序表变化会拒绝覆盖，锁定条目须先解锁再更新或解绑。
  - `beforeHistory`：插在 `chatHistory` 之前；无标记时放末尾。
  - `afterHistory`：放当前顺序表末尾；无 `chatHistory` 时先补入，已有但停用时要求先启用。
  - `depth`：转为现有深度注入字段，沿用工具调用/结果配对保护。
- **版本更新与缺失处理**：位置建议仅用于初次加入，更新版本不改用户配置的位置与开关；尾部 `assistant` 模板沿用预填充判定，宏在编译时展开。提供者或锁定版本缺失、指纹不符时跳过该条目并提示（不使用旧快照偷偷注入，停用和闲置条目不告警）；提供者恢复后下一请求重算并使旧缓存失效。「接受上方所选版本」更新正文快照与绑定；「转为本地副本」解除绑定并保留当前快照、顺序与开关供自由编辑。

## 引用与单文件分享

### 关联酒馆内置标记

外部模板可提供预设内 `marker` 条目正文；注册静态模板时可加 `targetMarker` 指定用途：

```js
{
  id: 'character-description', version: '1', title: '角色描述',
  role: 'system', targetMarker: 'charDescription',
  content: '角色信息：{{char}}',
}
```

- **关联规则**：在两个编辑器的「插件模板」区选择版本与现有 `marker` 点击「关联到标记条目」并保存（未指定 `targetMarker` 的通用模板也可手动关联；注册本身不自动接管条目或创建标记）。关联仅替换编译时正文，保留原 `identifier`、`marker`、角色、顺序、深度、触发条件和启用状态，不自动把闲置/停用条目加入顺序表；模板 `role`/`defaults` 对 `marker` 关联不生效，模板宏在原位置展开。`chatHistory` 仅接受下述结构化历史修改模板，内置 DSH 系统提示词控制条目不可作为目标。
- **缺失与恢复**：固定版本、指纹检查、缺失提示和锁定规则沿用普通关联（缺失或同版本变更时跳过，不回退旧快照或原标记）。「恢复原标记」解除关联并重新使用原 `markers` 输入，不会转为普通文本提示词。本接口仅提供正文，不实现世界书检索或变量插件本身。
- **存储格式与编辑动作**：标记关联在 `templateBindings[identifier]` 的普通字段上增加 `target: "marker"` 和 `contentSnapshot`（原 `prompts` 条目完整保留，正文编辑框只读显示快照；旧版不支持时会跳过并提示）。在 ST 预设内部（分享包即 `preset.data`）按提示词 `identifier` 为键保存：

```json
{
  "extensions": {
    "dsh-preset-enhance": {
      "templateBindings": {
        "plugin-template:example": {
          "mode": "linked",
          "providerId": "example.choices",
          "templateId": "choice-format",
          "templateVersion": "1.0.0",
          "fingerprint": "保存时计算的 SHA-256"
        }
      }
    }
  }
}
```

`prompts` 中同 `identifier` 的角色和正文为保存时源文本快照，`prompt_order` 仍为开关与位置权威；未知扩展字段保留。普通 JSON 与单文件分享保留引用及快照（未装提供者可查看快照、安装依赖或转为本地副本，不分享提供者目录、运行时变量或代码）。编辑器通过 `POST /preset-enhance/api` 的 `template-select` 动作（`operation`: `add` / `bind-marker` / `update` / `detach` / `configure`）在不写盘的前提下更新草稿，再走带 `revision` 的常规保存；`GET` 目录端点保持只读。

## chatHistory 按深度修改

先检查 `templates.capabilities?.historyPatchesV1`，注册时指定 `targetMarker: 'chatHistory'`、`dynamic.input: 'history'` 和 `dynamic.output: 'history-patches'`（`content` 须为空、不设 `defaults`，保留 `role` 供目录协议使用，实际插入角色由每项操作指定）：

```js
if (!templates.capabilities?.historyPatchesV1) return;
templates.register(ctx, {
  providerId: 'example.history', title: '历史上下文',
  templates: [{
    id: 'context', version: '1', title: '本轮历史补充', role: 'system',
    content: '', targetMarker: 'chatHistory',
    dynamic: { resolverId: 'history', input: 'history', output: 'history-patches' },
  }],
}, {
  resolvers: {
    history(input) {
      input.signal.throwIfAborted();
      const patches = [{
        operation: 'insert', depth: 0, role: 'system',
        text: '本轮上下文：' + JSON.stringify(input.config),
      }];
      const index = input.history.findLastIndex(message => message === input.latestUser);
      if (index >= 0) patches.push({
        operation: 'append-text', depth: input.history.length - 1 - index,
        text: '\n请结合补充上下文作答。',
      });
      return { patches };
    },
  },
});
```

唯一历史修改模板自动关联已有 `chatHistory`，多个候选时在「插件模板」手动选定；一个 `chatHistory` 当前关联一个提供者模板，可在单次返回中给出多项操作（原有锁定、启用、触发条件、配置 JSON、更新与解绑行为继续生效，解绑恢复原历史）。

| 操作 | 深度含义 | 其他字段 |
| --- | --- | --- |
| `insert` | `0` 为历史尾部、后置预设提示词之前；`1` 为最后一条消息之前；超过历史长度时放最前面 | `role` 为 `system`/`user`/`assistant`；`text` 为空白时不插入 |
| `replace-text` | `0` 为最后一条原消息，`1` 为倒数第二条；越界报错 | `text` 替换指定文本块；`textIndex` 默认 `0`，只计算 `text` 块 |
| `append-text` | 与 `replace-text` 相同 | 向指定文本块末尾原样追加 `text`；仅当原消息没有文本块且 `textIndex` 为 `0` 时新建文本块 |

- **深度坐标与配对保护**：深度基于 `input.history`（含工具消息，按消息对象而非轮次计数），所有操作共享同一原始深度坐标、互不偏移；多个操作按返回顺序处理，同一边界插入保持顺序并复用预设深度排序（`order` 固定 `100`）。工具结果消息不可修改；助手工具调用消息可改普通文本（保留调用块、图片、附件、角色、来源与 ID），落在调用与结果之间的插入会移到调用前并在预览警告；历史为空仍可插入，尾部插入 `assistant` 沿用预填充判断。
- **批量校验与作用域**：返回 `{ patches: HistoryPatchV1[] }` 或对应 `Promise`，最多 `256` 项、合计 `200,000` 个 JavaScript 字符单元（空数组表示不修改）；整批校验，任一项无效按 `failurePolicy` 中止或跳过整批（不会部分应用或移除 `chatHistory`）。修改仅发生在请求副本，不写回存档或分享文件；操作文本为字面量（不执行宏），其他模板与宏仍取原历史，后续再应用提示词正则与适配器转换（原历史保留 ID 与正则深度，新增消息作插件注入处理）。类型 `HistoryPatchV1`、`HistoryPatchResultV1`、`DynamicTemplateResultV1` 从公开 `templates` 子路径导入。
- **预览、续轮与缓存**：预览与发送共用准备及编译流程（工具续轮重读当时原历史，传输重试复用已准备结果）；回调不跨请求缓存，操作内容计入编译缓存键，提供者缺失或卸载时不再沿用上次 `patch`。

## 默认关联与插件生命周期

- **自动匹配与冲突**：指定 `targetMarker` 且预设存在同名 `marker` 时，唯一候选自动关联且不写入预设（DSH 系统提示词条目不接受外部关联；不自动启用预设或顺序表条目，保持条目角色、位置、开关与触发条件）。多个提供者/模板/版本竞争同一标记时记为冲突并保留原 `marker` 来源，由用户在工作台手动选择。
- **手动固定与取消**：手动选择优先并固定提供者、模板、版本与指纹。「恢复自动关联」清除固定选择；「恢复原标记」解除关联并把该标记 `identifier` 记入 `extensions['dsh-preset-enhance'].autoTemplateDisabled`（随分享保留，可由 `restore-auto` 恢复）。自动关联仅在保存配置/失败策略时写入 `automatic: true`（不固定目录版本），同一提供者/模板热重载后保留配置。
- **热重载与目录监听**：提供者在自身 `ctx.effect` 作用域注册；热重载或停用时清理目录并取消旧解析器，旧作用域清理不会撤销新作用域关联，用户关闭的关联不会被启用事件重置。工作台通过 `GET /preset-enhance/api/template-events` 接收仅含 `revision` 的 SSE 通知后重读目录（断线重连及前台定期刷新兜底；不触发解析器、保存或重新发送）。每个请求固定目录与解析器作用域快照，解析期间卸载按失败策略停止或跳过，已发出 Raw 保留当时内容。

## 实现与源码入口

- **服务端**：注册与目录位于 `src/lib/template-registry.mts`；宿主发布及 HTTP 路由位于 `src/index.mts`；公开类型定义位于 `src/template-api.d.mts`（构建为 `templates.d.mts` 随 npm 包发布）；公开运行时入口 `templates.mjs` 仅导出服务名，导入不会启动插件。
- **选用与编译**：选用与解析在 `src/lib/template-bindings.mts`，两个编辑器共用 `web/plugin-templates.js`，实际请求和预览均经过 `compilePreset`。后续 `T03` 实现提示词序列处理链；显示包与脚本系统另行实施。
