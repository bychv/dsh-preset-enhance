# 正文正则与独立显示包

正文正则由可选的 `dsh-preset-display-regex` 执行。主包负责编辑、保存、导入导出和有效配置；显示包只读取配置和宿主 `ChatSnapshot`，不改写会话数据。从 `0.3.6-alpha.1` 起，两包同版本发布，主包精确依赖正文包。

## 配置

```json
{
  "extensions": {
    "regex_scripts": [
      {
        "id": "example",
        "scriptName": "虚构替换",
        "findRegex": "/hello/g",
        "replaceString": "你好",
        "placement": [2],
        "markdownOnly": true,
        "promptOnly": false,
        "disabled": false
      }
    ],
    "dsh-preset-enhance": {
      "displayRegex": { "enabled": true }
    }
  }
}
```

### 编辑与优先级

- **编辑器同步**：工作台「正则配置」面板与 SPreset 附加功能均可编辑这份规则及两套总开关，保存路径一致。显示开关默认关闭，与提示词正则、预设注入分别控制；SPreset 的 `RegexBinding` 保留为兼容字段，不另行合并执行。
- **就绪降级**：正文包未安装、停用、加载失败或状态尚未确认时，两处编辑器的正文总开关显示关闭且不可操作（仍可编辑和保存规则）；分包恢复就绪后自动恢复预设中保存的开关偏好，临时停用不会被保存成预设修改。DSH 插件页启停与热重载实时同步，无需刷新。
- **规则来源与作用域**：按当前会话绑定选择预设（无绑定时使用全局当前预设），规则取自 `extensions.regex_scripts` 并按数组顺序执行。

| 字段 | 显示行为 |
| --- | --- |
| `markdownOnly: true`、`placement` 包含 `2` | 替换助手正文的显示副本 |
| `promptOnly: true` | 另由主包处理请求中的提示词副本 |
| 两个通道均开启 | 各自从对应原文计算，互不重复使用结果 |
| `disabled` | 停用当前规则 |
| `minDepth` / `maxDepth` | 最新聊天楼层为 `0`；空或 `-1` 不限。无法确定历史深度时跳过有深度限制的规则 |
| `trimStrings`、`substituteRegex` | 沿用提示词正则的捕获组、匹配内容清理和查找式宏展开 |

显示任务的 `local`/`global` 宏变量均为副本，重绘不提交变量变更；随机宏以消息身份和配置修订为种子，在同一来源与修订下保持稳定。

## 渲染与边界

### Markdown 与组件兼容

- **提取与流式重算**：运行时定位每个会话视图中的助手 `text` block，从公开 `ChatSnapshot` 读取原始 Markdown。相邻 `text` block 按换行连接；思考、图片、工具调用和其他块隔开匹配范围。新回复、历史回复和流式回复共用同一流程（流式约每 `120ms` 合并一次）。
- **Markdown 与 HTML 边界**：替换结果仍按 Markdown 展示，HTML 作为字面文本显示，不运行脚本。
- **GenUI 兼容边界**：含 `dsh-ui` / `svg` 的正文同样执行正则，再由宿主 Markdown 生成围栏供 GenUI 接管（不因发现组件自动回退，也不将新生成围栏强制转为纯文本）；显示容器提供流式状态并在更新时复用 React 根，不自行解析或执行 GenUI 组件。已在 DSH `0.2.1-alpha.2` 与 GenUI `0.11.1`（使用临时精确版本豁免）共装验证普通正文、混合代码/组件/SVG、开关、卸载及历史刷新；更改代码块数量、顺序或围栏语言可能影响 GenUI 按原始快照取语言，此类规则尚未保证兼容，其他插件自定义正文渲染器在结构无法对应时保留宿主显示。
- **皮肤兼容边界**：显示容器保留原正文节点样式类与层级，使按 Markdown 外层设置气泡的皮肤继续生效，不固定背景颜色。已在 DSH `0.2.1-alpha.2` 与 `@smalltailqwq/dsh-client-ui-skin-maid-atelier` `0.1.7` 验证明暗主题及关闭恢复，不代表所有第三方皮肤结构均已验证。

### Worker 执行限制与回退

正则在可终止的 Worker 中执行；超限、超时或出错时保留宿主原文：

| 限制项 | 上限 |
| --- | --- |
| 单任务规则数 | `200` 条 |
| 单任务输入正文 | `512 KiB` |
| 规则配置 / 输出正文 | `2 MiB` |
| 替换次数 | `20,000` 次 |
| 执行超时 | `1.5` 秒 |
| 待处理队列 | 同会话消息仅保留最新版，队列最多 `64` 个 |

- **作用域与生命周期**：仅处理可见区域及邻近消息；关闭开关、会话切换、配置失效或插件卸载时恢复宿主正文并释放订阅。
- **隔离边界**：会话历史、后续模型上下文、宿主复制与导出继续使用原始内容。独立 Markdown 根不继承宿主私有文件跳转和图片解析上下文（复杂本地文件展示留给宿主），本包不提供 HTML/组件渲染运行时；切换显示开关会在原文与显示副本间切换组件挂载位置，不承诺保留第三方组件临时输入状态。

## 浏览器配置接口

以下接口复用 DSH Web 登录边界，不是内部 agent 的预设只读授权接口，也不新增外部匿名访问。

- `GET /preset-enhance/api/display?sessionId=...`：读取当前显示配置。
- `GET /preset-enhance/api/display-events?sessionId=...`：SSE，在保存成功且有效配置变化后发送同结构快照（`15` 秒心跳）。

快照字段包含 `apiVersion: 1`、`instance`（宿主启动实例）、`revision`（有效配置哈希，用于去重而非可排序版本号）、`sessionId`、`presetId`、`enabled`（有效开关）、`configuredEnabled`（预设偏好）、`available`（能力就绪）、`scripts`、`local`、`global`、`values`、`depths`，不含预设提示词正文或聊天历史全文。无效会话返回 `400`，服务不可用返回 `503`；消费者须在断线、不可用或结构无法对应时恢复原文。

### 显示能力生命周期

- `GET /preset-enhance/api/display-status`：无需会话的正文包就绪状态。
- `GET /preset-enhance/api/display-status-events`：同状态 SSE，监听启停与实例替换。

状态结构为 `{ apiVersion: 1, available: boolean, instance: string | null }`，复用宿主 Web 登录（断线或未知版本按不可用处理；不可通过此接口修改启停）。内置编辑器复用 `template-events` 的 `display` 字段接收该状态，独立状态 SSE 留给其他消费者；页面隐藏释放订阅（包括宿主切换页面后缓存的 `iframe`，由宿主活动通知控制而非仅依赖 `pagehide`），返回时重新连接。

两包通过公开 `./display-api` 导出 `PRESET_DISPLAY_SERVICE`、`PRESET_DISPLAY_EVENT` 和类型：显示包在资源校验完成后提供 `presetDisplayRegex`，就绪或退出时发出 `preset-display/availability`；主包凭当前实例的 `ready` 判定有效能力（不含规则内容或用户数据）。

## 工作台试运行

工作台 `POST /preset-enhance/api` 的 `regex-test` 操作支持 `channel: "prompt" | "display"`（省略时保持提示词行为）：

- 正文通道固定使用 `assistant` 目标，复用显示计划、表达式与宏规则并在服务端可终止 Worker 中执行；
- 总开关仅在结果 `enabled` / `notes` 中提示，不阻止手工试运行，且不保存正文与宏变量；
- 界面切换通道后丢弃旧通道的迟到结果。

## 安装与升级

- **双包注册与平滑升级**：安装入口继续使用 `dsh-preset-enhance`，主包通过精确版本依赖携带正文包并由 Cordis patch 在同一插件详情页注册 `preset-enhance` 与 `preset-display-regex` 两个条目（无需改装 `dsh-preset-enhance-bundle`）。旧用户按原通道升级主包并重启宿主即可，包名、主条目 ID、数据路径与预设格式不变，已有预设/配置保留、正文替换默认关闭；兼容宿主版本范围见[兼容记录](../README.md#兼容与验证记录)（旧版宿主继续使用对应兼容的旧插件版本）。
- **兼容包入口边界**：`packages/bundle` 保留为开发期兼容入口，不推荐给原主包用户（DSH 不递归执行依赖包的 bundle patch，主包被引用时不会重复加载正文包）。切勿在同一 profile 同时选择主包、组合包、正文包三个入口；曾单独安装正文包的 profile 应取消该独立入口并仅保留主包。
- **本地开发与发布顺序**：开发依赖可用 `npm install --no-save --package-lock=false ./packages/display-regex`（不写入发布 manifest），本地构建执行 `npm run build`，子包未发布时用本地 tarball 在隔离 profile 验证；正式发布须同步三包版本及精确依赖，先发布正文包并确认可下载，再发布主包（最后按需发布兼容组合入口）。
