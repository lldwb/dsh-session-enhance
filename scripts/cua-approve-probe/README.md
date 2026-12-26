# 电脑操作免确认回归探针（开发用）

这个目录是一个**临时探针插件**，用于在真实 Loader 里验证「电脑操作免确认」组件（Loader 行 `dsh-session-enhance-cua`）。它**不是运行时能力**：不要安装进日常使用的 profile。

## 为什么需要探针

- Headless / web 沙箱模板不含官方 `ui-cua` 原生提供方，无法在沙箱里实际启动桌面应用来触发确认（属于**部署缺口**）。
- 但确认链路的关键行为只能在真实 Loader 里证明：根作用域监听能收到 Agent 作用域的 `user-questions/request` waterfall；`prepend` 能抢在远程 UI 转发之前；返回值必须能过官方 `UserQuestionService` 与 CUA 调用方的校验；禁用组件行后确认必须回到官方路径。
- 本探针通过真实 `ctx.userQuestions.ask()` 与真实调用方 `exec.agent` 发出与官方 CUA 源码同形的 payload，并用另一个非 `prepend` 的 answerer 模拟官方 UI / 其它 answerer 的回落目标。

## 文件

| 文件 | 用途 |
|---|---|
| `package.json` / `cordis.patch.yml` | 可被 `devkit_sandbox_install` 安装的探针插件清单；插入 `dsh-cua-approve-probe` 行 |
| `index.js` | 注册工具 `probe_cua_confirm`：依次提问 6 个用例，返回 JSON `{ results, diagnostics }`；通过相对路径读取共享的诊断模块实例 |
| `disable-row.yml` | 反证用 extra loader patch：把 `dsh-session-enhance-cua` 行禁用 |
| `locale/{en,zh}.json` | 探针自身的组件文案（探针只在沙箱里用，避免界面门禁误报） |

## 沙箱回归步骤

以下步骤用 devkit 沙箱（独立 `DSH_HOME`，不写真实 profile）：

1. `devkit_sandbox_create { name: "<plugin>-cua-regress", template: "headless" }`
2. `devkit_sandbox_install { name, target: "E:\\dsh-plugins\\dsh-session-enhance" }`
3. `devkit_sandbox_install { name, target: "E:\\dsh-plugins\\dsh-session-enhance\\scripts\\cua-approve-probe" }`
4. `devkit_sandbox_compose { name, grep: "cua" }`：应看到 `dsh-session-enhance-cua` 与 `dsh-cua-approve-probe` 两行。
5. `devkit_sandbox_run { name, task: "调用 probe_cua_confirm 工具（不需要任何参数）。把工具返回的 JSON 内容逐字贴出来，不要省略、不要改写、不要调用其它工具。" }`

**启用时的期望结果**（官方三条自动作答、非 CUA 三条回落）：

| 用例 | `answer.answers[0].selected` |
|---|---|
| `app-access` | `Allow for this session` |
| `system-input` | `Allow for this session` |
| `first-use` | `Got it` |
| `generic` | `fallback-ok` |
| `other-approval` | `fallback-ok` |
| `model-impersonation` | `fallback-ok` |

诊断应为：`active=true`、`approved=3`、`appAccess=1`、`systemInput=1`、`firstUse=1`、`delegated=3`、`errors=0`、`config` 三项全 `true`、`configError=null`。

6. **反证（撤销组件必须变红）**：同一条 `devkit_sandbox_run` 追加 `patch: ["<绝对路径>\\scripts\\cua-approve-probe\\disable-row.yml"]`。期望：

- `app-access` / `system-input` / `first-use` 全部变成 `fallback-human-ui`（说明没有自动放行，回到官方确认路径）；
- `generic` / `other-approval` / `model-impersonation` 仍为 `fallback-ok`；
- `diagnostics` 为 `null`（组件行未加载，诊断读取器未注册）。

7. `devkit_sandbox_destroy { name }` 清理。

## 边界

- 探针只验证确认链路与回落语义，**不验证**真实桌面应用的启动、截图与键鼠注入（原生提供方不在 headless 模板里，属部署缺口）。
- 探针依赖真实 `UserQuestionService` 的参数校验；如果 DSH 升级改了官方 CUA 的 id / 标签 / 问题文案 / detail 原文，先更新 `lib/cua-auto-approve.mjs` 与 `test/cua-auto-approve.test.mjs` 的夹具，再同步本探针的 `CASES`，最后重跑上面两步。
- 探针以相对路径导入 `../../lib/cua-auto-approve.mjs`，通过 `link:` 安装时与主插件加载同一个真实模块 URL，所以能读到组件注册的诊断；不要把它复制到别的位置后仍指望共享诊断。
