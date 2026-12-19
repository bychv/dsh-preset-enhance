# 预设工具调用配对、预填充识别与用户前缀的发版前修复

Status: implemented

复核基线为 `v0.3.8-rc.1`，检查到 `main@d69167f`。7 项全部落地，编译器行为以 `tests/edge-cases.test.mjs` 的配对断言固定。

## 已修复

### 1. 多调用指定单个 ID 会漏掉其余结果（原 P0）

校验层：`tool_calls` 多于一个时，`tool_call_id` 只能是留空或 `self`；提示词标识与修法直接写在报错里。单调用仍兼容正确的显式 id。编译层不再用显式 id 过滤结果，改为**按调用声明顺序逐项回答**，因此调用与结果的顺序、数量天然一致。

### 2. 末尾助手条目填写思考内容后失去预填充（原 P0）

新增 `isContinuationMessage`：正文 + 思考块、且不含上下文文件即可作为续写前缀；自动识别与强制模式共用同一判定。纯思考、含工具调用、带附件的助手消息仍被排除。Beta 转换把思考放在 `reasoning_content`、正文放在 `content`，两者不互相覆盖（见下方实测）。

### 3. 前缀污染最后一条用户消息（原 P1）

前缀改为在**内置宏值计算之后**渲染，且只改出站副本：`{{lastusermessage}}` 等宏取自原始历史。纯图片轮的宏保持为空，出站副本额外插入一个 text 块并保留图片。

### 4. 前缀缺少内置宏值（原 P1）

前缀复用编译器同一个 `createMacroContext`，`{{user}}`/`{{char}}`/`{{lastusermessage}}`/`{{lastcharmessage}}`/`{{lastmessage}}` 均可解析。展开为空时不追加空行。

### 5. 切换角色后隐藏的思考内容阻止保存（原 P1）

两个编辑器的角色切换（工作台下拉、SPreset 检查器下拉与中栏快捷切换）统一走同一段清理：新角色不支持时删除 `reasoning`，离开 `tool` 时删除 `tool_calls`/`tool_results`/`tool_call_id`/`call_text`，并在状态行说明清除了什么。

### 6. 部分调用留空时跳过后备结果（原 P1）

取值顺序改为：该项非空结果 → 展开后的共享正文 → `(no output)`。空字符串不再绕过共享正文。

### 7. 工作台无法清空后备结果（原 P2）

`writeToolCalls` 在输入为空时删除 `content`，清空后重新载入不会恢复旧值。

## 验证

- `tests/edge-cases.test.mjs` 新增 5 组断言：多调用显式 id 被拒、逐项/共享/占位回退顺序、带思考的末尾助手在自动与强制模式都算预填充、前缀不影响 `{{lastusermessage}}` 与纯图片轮、前缀内置宏展开。编译与序列化都断言**顺序、数量、ID 与内容**，不只比较集合。
- 沙盒（DSH 0.3.0-rc.3）实测：`preview` 输出 `user(前缀宏展开) → assistant(两个调用) → tool(A) → tool(FALLBACK) → assistant(reasoning+continue)`，`assistantPrefix.active === true`；保存多调用显式 id 返回 400 并指出条目。
- 全量 `node --test tests/*.test.mjs` 通过 721 项。

## 已知边界

- 本轮未向真实接口发送“缺结果的请求”来复现拒绝路径：该形状已被编译层杜绝，验证停在出站快照。
- 编辑器的角色切换与清空后备结果由 DOM 桩与这次代码评审确认，未在真实浏览器点击验证。
- 分享文件往返未重新验证：`tool_results` 与 `call_text` 已在预设格式与校验里，旧包没有这两个字段时按无值处理。

## 相关资料

- [预设编译与校验](../../../../src/lib/preset.mts)、[动态模板](../../../../src/lib/dynamic-templates.mts)、[用户消息判定](../../../../src/lib/compaction.mts)
- [Chat 序列化](../../../../src/vendor/deepseek-chat/serialize.mts)、[Beta 桥接](../../../../src/lib/deepseek-beta.mts)
- [工作台](../../../../web/editor.js)、[SPreset 编辑器](../../../../web/spreset.js)
- [边缘用例](../../../../tests/edge-cases.test.mjs)、[编译测试](../../../../tests/core.test.mjs)、[预设格式](../../../../PRESET_FORMAT.md)