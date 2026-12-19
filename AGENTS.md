# Agent 工作指引

## 开始工作

先确认分支、工作树和已有修改。不同分支的能力可能不同，不从分支名或其他工作树推断当前实现，也不要覆盖与任务无关的改动。

- 从 [文档导航](docs/README.md) 找当前功能说明。
- 源码分工见 [架构](docs/ARCHITECTURE.md)，命令见 [开发验证](docs/DEVELOPMENT.md)。
- 接口以 `docs/api/` 和公开类型为准；`docs/plans/` 包含尚未落地的设计。
- 涉及结构、持久化、协议或跨插件边界时，先搜索 [.agents/notes](.agents/notes/README.md) 中相关决策。提案不能当成已实现行为。

本机沙盒位置、槽位与实际调用边界见 [沙盒环境](.agents/SANDBOX.md)。

## 修改与验证

宿主源码在 `src/**/*.mts`，发布产物在根目录及 `lib/`、`vendor/`。修改源码后运行 `npm run build` 更新产物，不只修改生成文件。正文包客户端、共享 Worker 和正则编辑模块源码位于各包的 `src/client/`；构建生成原路径产物。主包客户端入口源码为 `src/client/entry.ts`，构建生成根目录 `client.js`；工作台 `web/` 仍有部分手写 JavaScript。新增实现代码使用 TypeScript（`.ts` / `.mts`，需要 JSX 时使用 `.tsx`），包括宿主、客户端与 Worker；JavaScript 作为构建产物。修改已有 JavaScript 时按涉及模块逐步迁移，避免为局部改动一次性重写全仓。保留现有分包，优先整理包内文件；文件整理与迁移约定见 [文件整理与 TypeScript](.agents/notes/implemented/architecture/2026-10-12-package-layout-typescript.md)。

选择能覆盖行为变化的测试；简单文档和图标调整检查链接、格式及打包即可，不必重复整套运行测试。跨协议、会话状态或生命周期改动应覆盖对应边界；使用沙盒时确认槽位，避免影响日常 DSH。

不得把 `sample/`、真实预设内容、API 密钥、请求全文或临时验证产物提交、打包到发布包。公开示例使用虚构数据。

## 文档与交接

接口和用户行为变化时，同步相应文档。值得保留的决策依据按 [Agent Notes 约定](.agents/notes/README.md) 记录；局部修复、文案或机械调整不强制新增笔记。

结束时说明实际完成内容、验证范围和未完成项，不把计划写成结果。提交、推送和发布遵循当前用户授权，Agent Note 的状态不构成额外审批流程。

用户已授权后续开发按适当频率自行进行本地 Git 提交：完成一组可独立验证的改动后提交，便于回溯；只纳入本次任务相关文件。推送和发布仍遵循对应用户授权。

发版优先使用 [双包发版脚本](docs/DEVELOPMENT.md#双包发版)。按基线差异写中文更新记录，获得发布授权后使用 `npm run release -- <版本> --publish`。npm 网页授权期间保持原进程运行，等待脚本自行校验，不重复执行已完成的步骤。
