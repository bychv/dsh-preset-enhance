# 开发与验证

```powershell
npm install --no-save --package-lock=false ./packages/display-regex
npm run build       # 类型检查并生成发布用 JavaScript
npm test            # 本地回归用例
npm run pack:check  # 检查 npm 打包内容
```

构建后可用 `node scripts/runtime-check.mjs "<DSH 沙盒槽位>/app/node_modules"` 运行宿主的 AgentLoop。脚本从同一安装目录加载会话服务和原生工具组件，用内存适配器检查两轮注入、宏计数、历史隔离和标题请求旁路，无需模型凭据。该检查不覆盖 Web 加载和真实模型响应。

本地双协议端点可用于观察 Chat Completions 与 Messages 的流式响应和请求记录：

```powershell
node tests/fixtures/protocol-server.mjs --demo
node tests/fixtures/protocol-server.mjs
```

工具预设验证可运行 `node scripts/sandbox-verify.mjs runtime --slot <槽位>`。该命令用当前检出的插件接入槽位的真实宿主组件，核对请求工具列表和执行守卫。若要比对槽位中已经安装的插件，运行 `revision` 模式。

双 MCP 验证可运行 `node scripts/sandbox-verify.mjs mcp --slot <槽位>`，用两个独立的 stdio 服务检查发现、调用和分组。服务在检查结束后关闭。

## 工作台资源加载检查

- **热重载与重启**：通过沙盒 CLI 安装新快照后，确认运行中的 DSH 已完成插件热重载；未重新加载时重启对应槽位（磁盘资源更新不代表进程内的新静态路由已注册）。
- **核对实际加载版本**：检查测试 profile 的 `pnpm-workspace.yaml` 是否仍将正文包指向旧 tarball。同版本重打包时还需比对安装目录与本次产物的文件哈希。共享环境有旧覆盖时，使用独立测试 profile 验证双包。
- **依赖连通校验**：新增工作台模块时，需沿工作台入口递归检查所有实际 HTTP 模块依赖，确认全部返回 `200` 且响应类型为 JavaScript，不能只验证配置 API、依赖内联模拟 DOM 测试，或把返回 HTML 页面的 `200` 当成成功。
- **分段编辑模块**：相关路由为 `/preset-enhance/dsh-template-editor.js`、`/preset-enhance/regex/dsh-template-source.mjs` 和 `/preset-enhance/regex/macros.mjs`。模块缺失时入口应继续加载预设，仅在 DSH 模板编辑区提示错误。检查时使用当前测试槽位及其 Web 认证，勿将登录凭证写入文档。
- **定向回归**：系统模板回归入口为 `node --test tests/dsh-assembly.test.mjs tests/dsh-system-template.test.mjs tests/regex-ui.test.mjs tests/preset-package.test.mjs`；历史验证与浏览器检查边界见[系统模板验证](testing/2026-10-28-SYSTEM_TEMPLATE_SECTIONS.md)。

## 双包发版

从目标分支运行，需 Node.js 22.19+、npm、Git 和已登录的 GitHub CLI。以下版本仅作示例。

```powershell
npm run release -- 0.3.8-rc.3
npm run release -- 0.3.8-rc.3 --publish
```

第一条命令临时同步三个 manifest、精确依赖和 README 版本，运行验证与双包打包，结束后恢复版本文件。需要验证 DSH 时可追加 `--sandbox <槽位的 app/node_modules 路径>`。构建产物照常更新。

查看 `.test-data/release/v0.3.8-rc.3/changes.txt`，按文件差异核对提交，尤其注意已撤回的功能。RC 对比上一个 RC，alpha 对比上一次发布，按 GitHub 发布时间选择。把中文更新记录写到同目录 `notes.md`，或通过 `--notes <路径>` 指定。比较链接由脚本追加。

第二条命令要求当前分支已提交代码，使用 GitHub no-reply 邮箱。它会重新验证、提交版本变更、推送当前分支、创建 GitHub 预发布并上传归档。随后先发正文包，下载校验通过后再发主包。RC 更新 `next`，alpha 更新 `alpha`，保留 `latest`。组合包仅同步版本。按 npm 提示完成登录及逐包授权。

中断后在同一发布提交重跑第二条命令。已有 Release 时复用经 SHA-256 校验的附件，缺失的本地归档会从 GitHub 下载。npm 已接受的包会留下 `.pending` 文件，脚本最多等待十分钟，索引可见后核对下载内容和标签。等待超时可再次运行，保留该目录直到完成。

## 本地化与文档维护

- **Locale 元数据**：三个包各自的 `locale/en.json` 和 `locale/zh-CN.json` 为 DSH 插件管理器提供 `meta.title` 与 `meta.description`。英文文件使用英文名称和简介，中文文件保留中文，并保持键结构一致。适配器名称、工作台及 SPreset 的中文界面文案仍在源码中，修改 locale 不会自动切换为英文界面。
- **文档更新顺序**：功能或字段变化时，先更新 `docs/guides/` 操作说明、`docs/api/` 接口契约或根目录 `PRESET_FORMAT.md`，再按需调整[架构入口](ARCHITECTURE.md#代码对应关系)与[文档导航](README.md)。`docs/plans/` 标明已落地与待实施范围；`docs/testing/` 保留当次版本、测试数量和验证边界，不将历史记录改写为当前版本已全部复测。
- **变更后校验**：仅修改 `locale` 或文档时，检查 JSON 键与语言、相对链接以及三个包的 `npm pack --dry-run --ignore-scripts` 清单即可，无需重跑模型调用或完整测试；改变 TypeScript 源码时仍需构建。

## 正文显示子包

- **构建与源码分工**：根目录 `npm run build` 会同时检查主包宿主、子包宿主和浏览器 TypeScript 项目，并生成主包与显示包的运行产物。`src/client/` 保存客户端入口、折叠与滚动状态、正则编辑器、Raw 预览、可用性订阅和共享 Worker；正文包浏览器源码位于 `packages/display-regex/src/client/`。既有资源 URL 保持不变，无需另装共享运行包；其余旧 JavaScript 按模块继续迁移。
- **打包清单检查**：主包现在携带正文包，无需换装组合入口。子包未发布时，文首安装命令用本地子包满足依赖，沙盒使用本地 tarball 或构建快照；发布 manifest 保持精确版本。可分别在根目录、`packages/display-regex` 和 `packages/bundle` 执行 `npm pack --dry-run` 检查清单。安装边界和发布顺序见[正文正则](api/DISPLAY_REGEX.md#安装与升级)。
- **正则与生命周期回归**：可运行 `node --test tests/display-regex.test.mjs tests/display-regex-runtime.test.mjs tests/display-lifecycle.test.mjs`；真实宿主检查见[正则验证](testing/2026-10-12-DISPLAY_REGEX.md)。

## 未发布分包的本地安装

正文包尚未发布时，不要直接运行 `dsh plugin ... add .` 请求 registry。按以下顺序构建、打包并在独立测试 profile 验证：

1. 先执行文首的本地依赖安装与 `npm run build`，构建通过后生成两个运行包 tarball：

```powershell
New-Item -ItemType Directory -Force artifacts
npm pack ./packages/display-regex --ignore-scripts --pack-destination ./artifacts
npm pack . --ignore-scripts --pack-destination ./artifacts
```

2. 在独立测试 profile 中配置本地依赖覆盖，将 `dsh-preset-display-regex` 指向生成的子包 tarball，再安装主包 tarball。当前沙盒使用 `pnpm` 11，覆盖应写在该测试 profile 的 `pnpm-workspace.yaml` 的 `overrides` 中，值为子包 tarball 的绝对 `file:` 路径（旧式 `package.json.pnpm.overrides` 不再读取）。
3. profile 顶层仅选择 `dsh-preset-enhance`：不要把正文包再选为独立 bundle，也不要将发布 manifest 改为本地路径。已验证此方式可从旧主包平滑升级，保留预设、配置及主条目 ID（操作范围与结果见[升级验证](testing/2026-10-13-PACKAGE_LIFECYCLE.md#原主包入口平滑升级)）。
4. 正式发布须同步版本和精确依赖：先发布正文包并确认可下载，再发布主包，之后用户继续按原入口升级。`packages/bundle` 保留为开发期兼容入口，不是新用户的必装包。
